const express = require('express');
const session = require('express-session');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const app = express();

const ADMIN_SECRET = process.env.ADMIN_SECRET || 'lakace07';

// ─── Пути ────────────────────────────────────────────────────
const isVercel = !!process.env.VERCEL;
const dataDir  = isVercel ? '/tmp/nr-data' : path.join(__dirname, 'data');
const dbPath   = path.join(dataDir, 'db.json');
const uploadDir = isVercel ? '/tmp/nr-uploads' : path.join(__dirname, 'uploads');

try {
    fs.mkdirSync(dataDir,  { recursive: true });
    fs.mkdirSync(uploadDir, { recursive: true });
} catch (error) {
    console.log('Directory creation error:', error.message);
}

// ─── Default DB ───────────────────────────────────────────────
const defaultDb = {
    artists: [],
    releases: [],
    listens: {}, // track listens: { releaseId: count }
    promoCodes: [], // { code, discountPercent, validUntil, usedBy: [] }
    chatMessages: [], // { id, nickname, message, timestamp, moderated: true/false }
    siteSettings: { // global settings
        backgroundColor: '#0b0b0f',
        accentColor: '#ffffff',
        sections: ['top-artists', 'stats', 'chat']
    },
    userSettings: {} // per user: { nickname: { bgColor, etc } }
};

async function readDb() {
    try {
        if (!fs.existsSync(dbPath)) {
            await fs.promises.writeFile(dbPath, JSON.stringify(defaultDb, null, 2));
        }
        return JSON.parse(await fs.promises.readFile(dbPath, 'utf8'));
    } catch (error) {
        console.log('Database read error:', error.message);
        return defaultDb;
    }
}
async function writeDb(data) {
    try {
        await fs.promises.writeFile(dbPath, JSON.stringify(data, null, 2));
    } catch (error) {
        console.log('Database write error:', error.message);
    }
}

// ─── Multer storage ───────────────────────────────────────────
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
        const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, Date.now() + '_' + safe);
    }
});
const upload = multer({
    storage,
    limits: { fileSize: 200 * 1024 * 1024 }, // 200 MB
    fileFilter: (req, file, cb) => {
        const allowed = ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3',
                         'image/jpeg', 'image/png', 'image/webp'];
        cb(null, allowed.includes(file.mimetype) || file.fieldname === 'cover');
    }
});

// ─── Middleware ────────────────────────────────────────────────
app.use(express.json());
app.use(express.static(path.join(__dirname)));
app.use('/uploads', express.static(uploadDir));

app.use(session({
    secret: 'nameless-records-2026-ultra',
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 30 * 24 * 60 * 60 * 1000 } // 30 дней
}));

// ─── AUTH ──────────────────────────────────────────────────────
app.post('/api/auth', async (req, res) => {
    const { nickname, password, spotifyProfile, action, roleMode, adminCode } = req.body;
    if (!nickname?.trim()) return res.status(400).json({ success: false, message: 'Nickname required' });
    const nick = nickname.trim();

    // Admin login
    if (roleMode === 'admin') {
        if (adminCode !== ADMIN_SECRET) return res.status(403).json({ success: false, message: 'Wrong admin code' });
        req.session.user = { nickname: nick, role: 'admin' };
        return res.json({ success: true, user: req.session.user });
    }

    // Artist login/register
    if (!password?.trim()) return res.status(400).json({ success: false, message: 'Password required' });
    const pwd = password.trim();
    const db = await readDb();
    let artist = db.artists.find(a => a.nickname === nick);

    if (action === 'register') {
        if (!spotifyProfile?.trim()) return res.status(400).json({ success: false, message: 'Spotify required' });
        if (!artist) {
            artist = { nickname: nick, password: pwd, spotifyProfile: spotifyProfile.trim(), approved: false, registeredAt: Date.now() };
            db.artists.push(artist);
        } else {
            // Re-register updates data but keeps approval status
            artist.password = pwd;
            artist.spotifyProfile = spotifyProfile.trim();
        }
        await writeDb(db);
        req.session.user = { nickname: nick, role: 'artist', spotifyProfile: artist.spotifyProfile, approved: artist.approved };
        return res.json({ success: true, user: req.session.user, message: artist.approved ? 'Welcome back!' : 'Request sent to admin' });
    }

    // Sync / login
    if (!artist) return res.status(404).json({ success: false, message: 'Artist not found. Register first.' });
    if (artist.password !== pwd) return res.status(403).json({ success: false, message: 'Wrong password' });
    if (spotifyProfile?.trim()) artist.spotifyProfile = spotifyProfile.trim();
    await writeDb(db);

    req.session.user = { nickname: nick, role: 'artist', spotifyProfile: artist.spotifyProfile, approved: artist.approved };
    return res.json({ success: true, user: req.session.user });
});

app.get('/api/me', async (req, res) => {
    if (!req.session.user) return res.json({ user: null });
    // Refresh approval status from DB
    if (req.session.user.role === 'artist') {
        const db = await readDb();
        const artist = db.artists.find(a => a.nickname === req.session.user.nickname);
        if (artist) req.session.user.approved = artist.approved;
    }
    res.json({ user: req.session.user });
});

app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ success: true })));

// ─── ARTIST ───────────────────────────────────────────────────
app.get('/api/my-releases', async (req, res) => {
    if (req.session.user?.role !== 'artist') return res.status(403).json([]);
    const db = await readDb();
    res.json(db.releases.filter(r => r.artistNickname === req.session.user.nickname));
});

// Upload release (multipart)
const releaseUpload = upload.fields([
    { name: 'cover', maxCount: 1 },
    { name: 'wav_main', maxCount: 1 },
    { name: 'wav_inst', maxCount: 1 },
    { name: 'wav_acapella', maxCount: 1 }
]);

app.post('/api/upload-release', releaseUpload, async (req, res) => {
    if (!req.session.user || req.session.user.role !== 'artist') return res.status(401).json({ success: false });
    const db = await readDb();
    const artist = db.artists.find(a => a.nickname === req.session.user.nickname);
    if (!artist?.approved) return res.status(403).json({ success: false, message: 'Wait for admin approval' });

    const { trackTitle, artistFullName, genre, mood } = req.body;
    if (!trackTitle?.trim()) return res.status(400).json({ success: false, message: 'Track title required' });
    if (!artistFullName?.trim()) return res.status(400).json({ success: false, message: 'Artist full name required' });

    const files = req.files || {};
    const release = {
        id: Date.now(),
        trackTitle: trackTitle.trim(),
        artistFullName: artistFullName.trim(),
        artistNickname: req.session.user.nickname,
        genre: genre || '',
        mood: mood || '',
        status: 'pending',
        submittedAt: Date.now(),
        cover: files.cover?.[0]?.filename || null,
        wav_main: files.wav_main?.[0]?.filename || null,
        wav_inst: files.wav_inst?.[0]?.filename || null,
        wav_acapella: files.wav_acapella?.[0]?.filename || null,
    };
    db.releases.push(release);
    await writeDb(db);
    res.json({ success: true, release });
});

// ─── ADMIN ────────────────────────────────────────────────────
app.get('/api/admin/overview', async (req, res) => {
    if (req.session.user?.role !== 'admin') return res.status(403).json({ success: false });
    const db = await readDb();
    res.json({
        artists: db.artists,
        pendingArtists: db.artists.filter(a => !a.approved),
        pendingReleases: db.releases.filter(r => r.status === 'pending'),
        onShipReleases: db.releases.filter(r => r.status === 'on_ship'),
        releasedReleases: db.releases.filter(r => r.status === 'released'),
    });
});

app.post('/api/admin/approve-artist', async (req, res) => {
    if (req.session.user?.role !== 'admin') return res.status(403).json({ success: false });
    const db = await readDb();
    const artist = db.artists.find(a => a.nickname === req.body.nickname);
    if (!artist) return res.status(404).json({ success: false });
    artist.approved = true;
    await writeDb(db);
    res.json({ success: true });
});

app.post('/api/admin/moderate', async (req, res) => {
    if (req.session.user?.role !== 'admin') return res.status(403).json({ success: false });
    const { id, action } = req.body;
    const db = await readDb();
    const release = db.releases.find(r => r.id === Number(id));
    if (!release) return res.status(404).json({ success: false });
    const map = { ship: 'on_ship', release: 'released', reject: 'rejected' };
    if (map[action]) release.status = map[action];
    await writeDb(db);
    res.json({ success: true });
});

// Download audio
app.get('/api/download/:filename', (req, res) => {
    const fp = path.join(uploadDir, req.params.filename);
    if (!fs.existsSync(fp)) return res.status(404).send('Not found');
    res.download(fp);
});

// ─── Listen tracking ───────────────────────────────────────────
app.post('/api/track-listen', async (req, res) => {
    const { releaseId } = req.body;
    if (!releaseId) return res.status(400).json({ success: false });
    const db = await readDb();
    if (!db.listens[releaseId]) db.listens[releaseId] = 0;
    db.listens[releaseId]++;
    await writeDb(db);
    res.json({ success: true });
});

// ─── Top artists ───────────────────────────────────────────────
app.get('/api/top-artists', async (req, res) => {
    const db = await readDb();
    const artistStats = {};
    db.releases.filter(r => r.status === 'released').forEach(r => {
        const listens = db.listens[r.id] || 0;
        if (!artistStats[r.artistNickname]) {
            artistStats[r.artistNickname] = { listens: 0, tracks: 0, name: r.artistFullName };
        }
        artistStats[r.artistNickname].listens += listens;
        artistStats[r.artistNickname].tracks++;
    });
    const top = Object.entries(artistStats)
        .map(([nick, stats]) => ({ nickname: nick, ...stats }))
        .sort((a, b) => b.listens - a.listens)
        .slice(0, 10);
    res.json(top);
});

// ─── Statistics ────────────────────────────────────────────────
app.get('/api/stats', async (req, res) => {
    if (!req.session.user) return res.status(403).json({});
    const db = await readDb();
    const user = req.session.user;
    let stats = {};
    if (user.role === 'admin') {
        stats = {
            totalArtists: db.artists.length,
            approvedArtists: db.artists.filter(a => a.approved).length,
            totalReleases: db.releases.length,
            releasedReleases: db.releases.filter(r => r.status === 'released').length,
            totalListens: Object.values(db.listens).reduce((a, b) => a + b, 0),
            topArtists: await getTopArtists(db)
        };
    } else {
        const myReleases = db.releases.filter(r => r.artistNickname === user.nickname && r.status === 'released');
        const myListens = myReleases.reduce((sum, r) => sum + (db.listens[r.id] || 0), 0);
        stats = {
            myReleases: myReleases.length,
            myListens,
            estimatedRoyalties: myListens * 0.001 // example: $0.001 per listen
        };
    }
    res.json(stats);
});

async function getTopArtists(db) {
    const artistStats = {};
    db.releases.filter(r => r.status === 'released').forEach(r => {
        const listens = db.listens[r.id] || 0;
        if (!artistStats[r.artistNickname]) {
            artistStats[r.artistNickname] = { listens: 0, tracks: 0, name: r.artistFullName };
        }
        artistStats[r.artistNickname].listens += listens;
        artistStats[r.artistNickname].tracks++;
    });
    return Object.entries(artistStats)
        .map(([nick, stats]) => ({ nickname: nick, ...stats }))
        .sort((a, b) => b.listens - a.listens)
        .slice(0, 10);
}

// ─── User settings ─────────────────────────────────────────────
app.get('/api/user-settings', async (req, res) => {
    if (!req.session.user) return res.status(403).json({});
    const db = await readDb();
    const settings = db.userSettings[req.session.user.nickname] || {
        bgColor: '#0b0b0f',
        accentColor: '#ffffff',
        showSections: ['top-artists', 'stats', 'chat']
    };
    res.json(settings);
});

app.post('/api/user-settings', async (req, res) => {
    if (!req.session.user) return res.status(403).json({ success: false });
    const db = await readDb();
    db.userSettings[req.session.user.nickname] = req.body;
    await writeDb(db);
    res.json({ success: true });
});

// ─── Promo codes ───────────────────────────────────────────────
app.get('/api/promo-codes', async (req, res) => {
    if (req.session.user?.role !== 'admin') return res.status(403).json([]);
    const db = await readDb();
    res.json(db.promoCodes);
});

app.post('/api/promo-codes', async (req, res) => {
    if (req.session.user?.role !== 'admin') return res.status(403).json({ success: false });
    const { code, discountPercent, validUntil } = req.body;
    if (!code || !discountPercent) return res.status(400).json({ success: false });
    const db = await readDb();
    db.promoCodes.push({
        code: code.toUpperCase(),
        discountPercent: Number(discountPercent),
        validUntil: validUntil ? new Date(validUntil).getTime() : null,
        usedBy: []
    });
    await writeDb(db);
    res.json({ success: true });
});

app.post('/api/validate-promo', async (req, res) => {
    const { code } = req.body;
    if (!code) return res.status(400).json({ valid: false });
    const db = await readDb();
    const promo = db.promoCodes.find(p => p.code === code.toUpperCase());
    if (!promo) return res.json({ valid: false });
    const now = Date.now();
    if (promo.validUntil && now > promo.validUntil) return res.json({ valid: false });
    res.json({ valid: true, discountPercent: promo.discountPercent });
});

// ─── Chat ──────────────────────────────────────────────────────
app.get('/api/chat-messages', async (req, res) => {
    const db = await readDb();
    res.json(db.chatMessages.filter(m => m.moderated !== false).slice(-50)); // last 50 moderated messages
});

app.post('/api/chat-send', async (req, res) => {
    if (!req.session.user) return res.status(403).json({ success: false });
    const { message } = req.body;
    if (!message?.trim()) return res.status(400).json({ success: false });
    const db = await readDb();
    const msg = {
        id: Date.now(),
        nickname: req.session.user.nickname,
        message: message.trim(),
        timestamp: Date.now(),
        moderated: req.session.user.role === 'admin' // auto-moderate admin messages
    };
    db.chatMessages.push(msg);
    await writeDb(db);
    res.json({ success: true, message: msg });
});

app.post('/api/chat-moderate', async (req, res) => {
    if (req.session.user?.role !== 'admin') return res.status(403).json({ success: false });
    const { id, action } = req.body; // action: 'approve' or 'reject'
    const db = await readDb();
    const msg = db.chatMessages.find(m => m.id === Number(id));
    if (!msg) return res.status(404).json({ success: false });
    msg.moderated = action === 'approve';
    await writeDb(db);
    res.json({ success: true });
});

// ─── Start ────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

if (require.main === module) {
    const PORT = process.env.PORT || 4000;
    app.listen(PORT, () => console.log(`🎵 Nameless Records: http://localhost:${PORT}`));
}
module.exports = app;