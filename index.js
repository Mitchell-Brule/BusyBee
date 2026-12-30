const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { isValidTimeZone, effectiveZone } = require('./tz');
const { parseCalendar } = require('./icsImport');
const calendarLinks = require('./calendarLinks');
const { cleanText, isEmail, parseDate } = require('./validate');
const { readPrefs } = require('./bookingPrefs');
const { zoneOf, isThisComputer, visitorNet, gate } = require('./access');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    console.error('❌ Missing JWT_SECRET in .env - copy .env.example to .env and set one.');
    process.exit(1);
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 3, fieldSize: 1000, parts: 5 } });

// A tunnel on this computer may say who the visitor is; nothing else may.
const PUBLIC_SITE = process.env.PUBLIC_SITE === '1';
app.set('trust proxy', PUBLIC_SITE ? 1 : 'loopback');
app.disable('x-powered-by');

// Extension pages call this API cross-origin (chrome-extension://... ->
// http://localhost:3000); the web app is same-origin. No other website open in
// the browser gets to talk to this server.
app.use(cors({ origin: (origin, done) => done(null, !origin || /^(chrome|moz)-extension:\/\//.test(origin)) }));
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer'); // booking tokens live in URLs
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
    if (req.path.toLowerCase().startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
});
// Through a tunnel only the booking page answers, unless REMOTE_APP=1.
app.use(gate({ remoteApp: PUBLIC_SITE || process.env.REMOTE_APP === '1' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const { computeStatus } = require('./availability');
const { User, OutlookBusyBlock, CustomBlock } = require('./models');
const db = require('./db');
const { areFriends, mutualFriendIds } = require('./friends');

const DAY_CODES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const BLOCK_TYPES = ['work', 'meal', 'sleep', 'activity', 'commute', 'custom'];
const MAX_BUFFER_MIN = 720;

// Phone numbers arrive in every format under the sun (spaces, dashes,
// parens, +country code or not). Store them digit-only (keeping a leading
// "+" if given) and match on the last 10 digits, so "+1 250-555-0123" and
// "2505550123" are recognized as the same number.
function normalizePhone(raw) {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length < 7) return null;
    return (trimmed.startsWith('+') ? '+' : '') + digits;
}
function phoneMatchKey(raw) {
    if (!raw) return null;
    const digits = String(raw).replace(/\D/g, '');
    return digits.length >= 7 ? digits.slice(-10) : null;
}

function signToken(userId, version = 0) {
    return jwt.sign({ sub: userId, v: version }, JWT_SECRET, { expiresIn: '30d' });
}

function requireAuth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Not authenticated.' });
    let session;
    try {
        session = jwt.verify(token, JWT_SECRET);
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired session.' });
    }
    // Signed before the password was last changed: no longer good.
    db.get(`SELECT sessionVersion FROM users WHERE id = ?`, [session.sub], (err, row) => {
        if (err) return res.status(500).json({ error: 'Something went wrong on the server.' });
        if (row && (row.sessionVersion || 0) !== (session.v || 0)) {
            return res.status(401).json({ error: 'Invalid or expired session.' });
        }
        req.userId = session.sub;
        next();
    });
}

function asyncRoute(handler) {
    return (req, res) => handler(req, res).catch(err => {
        console.error(err);
        res.status(500).json({ error: 'Something went wrong on the server.' });
    });
}

// Builds a fully-populated User model (recurring blocks + imported events)
// for the given id and runs it through the availability engine.
async function loadUserModel(userId) {
    const userRow = await db.getAsync(`SELECT * FROM users WHERE id = ?`, [userId]);
    if (!userRow) return null;

    const user = new User({
        id: userRow.id,
        name: userRow.name,
        // One account with a bad zone must not break everyone's friend list.
        timezone: isValidTimeZone(userRow.timezone) ? userRow.timezone : 'UTC',
        bufferBefore: userRow.bufferBefore,
        bufferAfter: userRow.bufferAfter,
        manualOverride: userRow.manualOverride
    });

    const blockRows = await db.allAsync(`SELECT * FROM custom_blocks WHERE user_id = ?`, [userId]);
    user.customBlocks = blockRows.map(row => new CustomBlock({
        type: row.type,
        label: row.label,
        startMinutes: row.startMinutes,
        endMinutes: row.endMinutes,
        days: JSON.parse(row.days),
        bufferBeforeMinutes: row.bufferBeforeMinutes,
        bufferAfterMinutes: row.bufferAfterMinutes,
        enabled: row.enabled === 1
    }));

    const eventRows = await db.allAsync(`SELECT * FROM imported_events WHERE user_id = ?`, [userId]);
    user.outlookBlocks = eventRows.map(row => new OutlookBusyBlock({
        summary: row.summary,
        startISO: row.startISO,
        endISO: row.endISO
    }));

    return { user, userRow };
}

// forSelf: only the owner may see WHY they are busy (event titles, routine
// labels). Everyone else gets free/busy and the time it ends.
async function computeStatusFor(userId, { forSelf = false } = {}) {
    const loaded = await loadUserModel(userId);
    if (!loaded) return null;
    const { user, userRow } = loaded;

    const availability = computeStatus(user, new Date());
    if (!forSelf) availability.reason = null;

    return {
        id: userRow.id,
        name: userRow.name,
        timezone: user.timezone,
        bufferBefore: userRow.bufferBefore,
        bufferAfter: userRow.bufferAfter,
        phone: userRow.phone || null,
        dnd: userRow.manualOverride === 'DND',
        localTime: new Date().toLocaleTimeString('en-US', { timeZone: effectiveZone(user.timezone, Date.now()), hour: '2-digit', minute: '2-digit' }),
        availability
    };
}

// A person is reachable/free right now if their computed status isn't
// actively blocking them - used by both the "Call" button and the
// reminder-firing check below.
function isFree(availability) {
    return availability.status === 'Available' || availability.status === 'Available Soon';
}

// --- Landing page (the extension is the real client now) ----------------
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/api/status', (req, res) => {
    res.json({ status: 'BusyBee is running! 🐝', timestamp: new Date().toISOString() });
});

// --- Accounts ------------------------------------------------------------
const limiter = (options) => rateLimit({ standardHeaders: true, legacyHeaders: false, keyGenerator: visitorNet, ...options });
// Slows down password guessing; successful logins don't count against it.
const tooMany = { error: 'Too many failed attempts. Wait 15 minutes and try again.' };
const loginLimiter = limiter({ windowMs: 15 * 60 * 1000, max: 20, skipSuccessfulRequests: true, message: tooMany });
// The same for one account guessed at from many addresses. This computer is
// left out, so a stranger cannot lock the owner out of their own PC.
const accountLimiter = limiter({
    windowMs: 15 * 60 * 1000, max: 50, skipSuccessfulRequests: true, message: tooMany, skip: isThisComputer,
    keyGenerator: (req) => String((req.body && req.body.email) || '').trim().toLowerCase().slice(0, 120)
});
// New accounts from other devices: a few per device, and a daily total.
const noSignups = { error: 'Too many new accounts from the network. Try again later, or sign up on the computer running BusyBee.' };
const signupLimiter = limiter({ windowMs: 60 * 60 * 1000, max: 5, message: noSignups, skip: isThisComputer });
const signupTotal = limiter({ windowMs: 24 * 60 * 60 * 1000, max: 20, message: noSignups, skip: isThisComputer, keyGenerator: () => 'everyone' });
function noInternetSignup(req, res, next) {
    if (PUBLIC_SITE || zoneOf(req) !== 'internet') return next();
    res.status(403).json({ error: 'New accounts can only be made on the computer running BusyBee or its own network.' });
}
const signupsInProgress = new Set();
// The server listens on the whole network (so a phone can reach it). Three
// things are only for whoever is sitting at this computer (see access.js):
// claiming the original local profile, matching a contacts file, and the demo
// accounts with their published password.
const LOCAL_ONLY_IDS = ['user-2', 'user-3', 'user-4'];
// Compared against when there is no such account, so the answer takes as long.
const NO_ACCOUNT_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

app.post('/api/auth/signup', noInternetSignup, signupLimiter, signupTotal, asyncRoute(async (req, res) => {
    const { password, timezone } = req.body;
    const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const name = cleanText(req.body.name, 60);

    if (!isEmail(email)) return res.status(400).json({ error: 'Enter a valid email.' });
    if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    if (Buffer.byteLength(password) > 72) return res.status(400).json({ error: 'Password is too long (72 characters max).' });
    if (!name) return res.status(400).json({ error: 'Name is required.' });
    if (!isValidTimeZone(timezone)) return res.status(400).json({ error: 'Pick a valid timezone.' });

    const taken = { error: 'An account with that email already exists.' };
    if (signupsInProgress.has(email)) return res.status(409).json(taken);
    signupsInProgress.add(email);
    try {
        const existing = await db.getAsync(`SELECT id FROM users WHERE lower(email) = ?`, [email]);
        if (existing) return res.status(409).json(taken);

        const passwordHash = await bcrypt.hash(password, 10);

        // The app used to have one implicit local profile ("user-1") holding
        // real calendar/routine data, before accounts existed. The first real
        // signup adopts that row in place instead of orphaning its data.
        const legacy = isThisComputer(req) && await db.getAsync(`SELECT id FROM users WHERE id = 'user-1' AND email IS NULL`);

        let userId = null;
        if (legacy) {
            // "AND email IS NULL": only one of two simultaneous signups wins.
            const claim = await db.runAsync(`UPDATE users SET name = ?, email = ?, passwordHash = ?, timezone = ? WHERE id = 'user-1' AND email IS NULL`,
                [name, email, passwordHash, timezone]);
            if (claim.changes) userId = 'user-1';
        }
        if (!userId) {
            userId = crypto.randomUUID();
            // Default grace period: 15 minutes before, 30 minutes after - the
            // "give me half an hour after this ends before I'm really free".
            await db.runAsync(`INSERT INTO users (id, name, email, passwordHash, timezone, bufferBefore, bufferAfter) VALUES (?, ?, ?, ?, ?, 15, 30)`,
                [userId, name, email, passwordHash, timezone]);
        }

        const made = await db.getAsync(`SELECT sessionVersion FROM users WHERE id = ?`, [userId]);
        res.json({ token: signToken(userId, made.sessionVersion || 0), user: { id: userId, name, email, timezone, phone: null } });
    } finally {
        signupsInProgress.delete(email);
    }
}));

app.post('/api/auth/login', loginLimiter, accountLimiter, asyncRoute(async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password are required.' });

    const row = await db.getAsync(`SELECT * FROM users WHERE lower(email) = ?`, [String(email).trim().toLowerCase()]);
    const matches = await bcrypt.compare(String(password), (row && row.passwordHash) || NO_ACCOUNT_HASH);
    if (!row || !row.passwordHash || !matches) {
        return res.status(401).json({ error: 'Incorrect email or password.' });
    }
    // Judged by the stored password, not the text sent: a list ["busybee123"] and
    // some longer strings match the same hash.
    if (LOCAL_ONLY_IDS.includes(row.id) && !isThisComputer(req) && await bcrypt.compare('busybee123', row.passwordHash)) {
        return res.status(403).json({ error: 'Demo accounts only work on the computer running BusyBee.' });
    }

    // phone included: Settings is filled from this, and saving it re-sends it.
    res.json({ token: signToken(row.id, row.sessionVersion || 0), user: { id: row.id, name: row.name, email: row.email, timezone: row.timezone, phone: row.phone || null } });
}));

app.get('/api/auth/me', requireAuth, asyncRoute(async (req, res) => {
    const row = await db.getAsync(`SELECT id, name, email, timezone, phone FROM users WHERE id = ?`, [req.userId]);
    if (!row) return res.status(404).json({ error: 'User not found.' });
    res.json({ user: row });
}));

app.patch('/api/account', requireAuth, asyncRoute(async (req, res) => {
    const { name, timezone, phone } = req.body;
    const fields = [];
    const values = [];
    if (name != null) {
        const clean = cleanText(name, 60);
        if (!clean) return res.status(400).json({ error: 'Name cannot be empty.' });
        fields.push('name = ?'); values.push(clean);
    }
    if (timezone != null) {
        if (!isValidTimeZone(timezone)) return res.status(400).json({ error: 'Pick a valid timezone.' });
        fields.push('timezone = ?'); values.push(timezone);
    }
    if (phone != null) {
        const text = String(phone).trim();
        if (text.length > 30 || (text && !normalizePhone(text))) return res.status(400).json({ error: "That doesn't look like a valid phone number." });
        fields.push('phone = ?'); values.push(normalizePhone(text));
    }
    if (!fields.length) return res.status(400).json({ error: 'Nothing to update.' });

    values.push(req.userId);
    await db.runAsync(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, values);
    res.json({ message: 'Account updated.' });
}));

app.post('/api/account/password', requireAuth, loginLimiter, asyncRoute(async (req, res) => {
    const current = String(req.body.current || '');
    const next = req.body.next;
    if (typeof next !== 'string' || next.length < 8) return res.status(400).json({ error: 'The new password must be at least 8 characters.' });
    if (Buffer.byteLength(next) > 72) return res.status(400).json({ error: 'The new password is too long (72 characters max).' });
    const row = await db.getAsync(`SELECT passwordHash, sessionVersion FROM users WHERE id = ?`, [req.userId]);
    // 400, not 401: the session is fine, the app must not sign the user out.
    if (!row || !row.passwordHash || !await bcrypt.compare(current, row.passwordHash)) {
        return res.status(400).json({ error: 'Your current password is not right.' });
    }
    const version = (row.sessionVersion || 0) + 1;
    await db.runAsync(`UPDATE users SET passwordHash = ?, sessionVersion = ? WHERE id = ?`, [await bcrypt.hash(next, 10), version, req.userId]);
    res.json({ token: signToken(req.userId, version), message: 'Password changed. Other devices have been signed out.' });
}));

// Everything this account has put into BusyBee, as one file to keep.
app.get('/api/account/export', requireAuth, asyncRoute(async (req, res) => {
    const me = req.userId;
    const profile = await db.getAsync(
        `SELECT name, email, timezone, phone, bufferBefore, bufferAfter, bookingPrefs FROM users WHERE id = ?`, [me]);
    if (!profile) return res.status(404).json({ error: 'User not found.' });
    const { bookingPrefs, ...account } = profile;
    const groups = await db.allAsync(`SELECT id, name FROM groups WHERE user_id = ?`, [me]);
    const contacts = await mutualFriendIds(db, me);
    for (const g of groups) {
        // Only people who are still contacts: names of anyone else are not ours to keep.
        const members = await db.allAsync(
            `SELECT u.id, u.name FROM group_members m JOIN users u ON u.id = m.friend_id WHERE m.group_id = ?`, [g.id]);
        g.members = members.filter(m => contacts.includes(m.id)).map(m => m.name);
        delete g.id;
    }
    const file = {
        app: 'BusyBee', exportedAt: new Date().toISOString(), account,
        bookingPage: readPrefs(bookingPrefs),
        routine: (await db.allAsync(`SELECT * FROM custom_blocks WHERE user_id = ?`, [me])).map(({ id, user_id, ...b }) => b),
        events: await db.allAsync(`SELECT summary, startISO, endISO, source FROM imported_events WHERE user_id = ? ORDER BY startISO`, [me]),
        groups,
        plans: await db.allAsync(
            `SELECT p.title, p.startISO, p.endISO, p.note, p.status, CASE WHEN p.creator_id = ? THEN 'organiser' ELSE i.response END AS you
             FROM plans p LEFT JOIN plan_invites i ON i.plan_id = p.id AND i.user_id = ?
             WHERE p.creator_id = ? OR i.user_id IS NOT NULL ORDER BY p.startISO`, [me, me, me]),
        bookings: await db.allAsync(
            `SELECT name, email, note, startISO, endISO, status, createdAt FROM booking_requests WHERE owner_id = ? ORDER BY startISO`, [me])
    };
    res.set('Content-Disposition', 'attachment; filename="busybee-backup.json"');
    res.json(file);
}));

// --- My presence -------------------------------------------------------
app.get('/api/me/status', requireAuth, asyncRoute(async (req, res) => {
    const status = await computeStatusFor(req.userId, { forSelf: true });
    if (!status) return res.status(404).json({ error: 'User not found.' });
    res.json(status);
}));

app.post('/api/dnd', requireAuth, asyncRoute(async (req, res) => {
    const dnd = Boolean(req.body.dnd);
    await db.runAsync(`UPDATE users SET manualOverride = ? WHERE id = ?`, [dnd ? 'DND' : null, req.userId]);
    res.json({ dnd });
}));

// --- Buffer settings -----------------------------------------------------
app.post('/api/update-buffers', requireAuth, asyncRoute(async (req, res) => {
    const bufferBefore = Number(req.body.bufferBefore);
    const bufferAfter = Number(req.body.bufferAfter);

    if (![bufferBefore, bufferAfter].every(n => Number.isInteger(n) && n >= 0 && n <= MAX_BUFFER_MIN)) {
        return res.status(400).json({ error: `Grace periods must be whole minutes between 0 and ${MAX_BUFFER_MIN}.` });
    }

    const result = await db.runAsync(`UPDATE users SET bufferBefore = ?, bufferAfter = ? WHERE id = ?`, [bufferBefore, bufferAfter, req.userId]);
    if (result.changes === 0) return res.status(404).json({ error: 'User not found.' });
    res.json({ message: 'Buffers saved successfully! 🚗💨' });
}));

// --- Routine blocks (work, meals, sleep, workouts...) -------------------
app.get('/api/blocks', requireAuth, asyncRoute(async (req, res) => {
    const rows = await db.allAsync(`SELECT * FROM custom_blocks WHERE user_id = ? ORDER BY startMinutes ASC`, [req.userId]);
    res.json({
        blocks: rows.map(r => ({
            id: r.id,
            type: r.type,
            label: r.label,
            startMinutes: r.startMinutes,
            endMinutes: r.endMinutes,
            days: JSON.parse(r.days),
            bufferBeforeMinutes: r.bufferBeforeMinutes,
            bufferAfterMinutes: r.bufferAfterMinutes,
            enabled: r.enabled === 1
        }))
    });
}));

app.post('/api/blocks', requireAuth, asyncRoute(async (req, res) => {
    const { startMinutes, endMinutes, days, bufferBeforeMinutes, bufferAfterMinutes } = req.body;
    const label = cleanText(req.body.label, 60);
    const type = BLOCK_TYPES.includes(req.body.type) ? req.body.type : 'custom';

    if (!label) return res.status(400).json({ error: 'label is required.' });
    if (!Array.isArray(days) || days.length === 0) return res.status(400).json({ error: 'Pick at least one day.' });
    if (!days.every(d => DAY_CODES.includes(d))) return res.status(400).json({ error: 'Unknown day name.' });
    // null/'' must not silently become midnight (an empty time box in the form).
    const minute = (v) => (v === null || v === '' || v === undefined ? NaN : Number(v));
    const start = minute(startMinutes), end = minute(endMinutes);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= 1440 || end < 0 || end > 1440) {
        return res.status(400).json({ error: 'Set both a start and an end time.' });
    }
    if (start === end) return res.status(400).json({ error: 'Start and end time cannot be the same.' });

    const grace = (v) => (v === '' || v == null ? null : Number(v));
    const before = grace(bufferBeforeMinutes), after = grace(bufferAfterMinutes);
    if (![before, after].every(n => n === null || (Number.isInteger(n) && n >= 0 && n <= MAX_BUFFER_MIN))) {
        return res.status(400).json({ error: `Grace periods must be whole minutes between 0 and ${MAX_BUFFER_MIN}.` });
    }

    const count = await db.getAsync(`SELECT COUNT(*) AS n FROM custom_blocks WHERE user_id = ?`, [req.userId]);
    if (count.n >= 100) return res.status(400).json({ error: 'You have 100 routine blocks - delete some first.' });

    const result = await db.runAsync(
        `INSERT INTO custom_blocks (user_id, type, label, startMinutes, endMinutes, days, bufferBeforeMinutes, bufferAfterMinutes, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [req.userId, type, label, start, end, JSON.stringify([...new Set(days)]), before, after]
    );
    res.json({ id: result.lastID, message: 'Block added.' });
}));

app.patch('/api/blocks/:id', requireAuth, asyncRoute(async (req, res) => {
    if (typeof req.body.enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) is required.' });
    const result = await db.runAsync(
        `UPDATE custom_blocks SET enabled = ? WHERE id = ? AND user_id = ?`,
        [req.body.enabled ? 1 : 0, req.params.id, req.userId]
    );
    if (result.changes === 0) return res.status(404).json({ error: 'Block not found.' });
    res.json({ message: 'Updated.' });
}));

app.delete('/api/blocks/:id', requireAuth, asyncRoute(async (req, res) => {
    const result = await db.runAsync(`DELETE FROM custom_blocks WHERE id = ? AND user_id = ?`, [req.params.id, req.userId]);
    if (result.changes === 0) return res.status(404).json({ error: 'Block not found.' });
    res.json({ message: 'Deleted.' });
}));

// --- Friends / contacts --------------------------------------------------
app.get('/api/friends', requireAuth, asyncRoute(async (req, res) => {
    const ids = await mutualFriendIds(db, req.userId);
    const friends = await Promise.all(ids.map(id => computeStatusFor(id)));
    res.json({ friends: friends.filter(Boolean) });
}));

// Asking is answered the same way whether or not anyone has that email or
// number: nobody learns who is behind it until they accept.
const MAX_WAITING = 50;
// Rows of mine that stand for "asked, no account yet" - see below.
const inviteKeys = (email, phone) => [email && 'invite:' + email.toLowerCase(), phone && 'invite:' + phoneMatchKey(phone)].filter(Boolean);
async function dropInvites(me, otherId) {
    const other = await db.getAsync(`SELECT email, phone FROM users WHERE id = ?`, [otherId]);
    for (const key of other ? inviteKeys(other.email, other.phone) : []) {
        await db.runAsync(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`, [me, key]);
    }
}

app.post('/api/friends', requireAuth, asyncRoute(async (req, res) => {
    // Accepts either an email or a phone number in the same field, like
    // adding a contact by number or handle in a messaging app.
    const query = String(req.body.query || req.body.email || '').trim();
    if (!query) return res.status(400).json({ error: 'Enter an email or phone number.' });

    let target, asked, inviteKey;
    if (isEmail(query)) {
        asked = query.toLowerCase();
        inviteKey = 'invite:' + asked;
        target = await db.getAsync(`SELECT id, name FROM users WHERE lower(email) = ?`, [asked]);
    } else {
        const key = query.length <= 30 && phoneMatchKey(query);
        if (!key) return res.status(400).json({ error: 'Enter a valid email or phone number.' });
        asked = query;
        inviteKey = 'invite:' + key;
        target = await db.getAsync(`SELECT id, name FROM users WHERE phone IS NOT NULL AND substr(replace(phone, '+', ''), -10) = ?`, [key]);
    }
    if (target && target.id === req.userId) return res.status(400).json({ error: "That's your own account." });
    if (target && await areFriends(db, req.userId, target.id)) return res.status(409).json({ error: 'Already in your contacts.' });

    const add = (friendId) => db.runAsync(`INSERT OR IGNORE INTO friends (user_id, friend_id, asked) VALUES (?, ?, ?)`, [req.userId, friendId, asked]);
    // They had already asked you, so their name is no news.
    if (target && await db.getAsync(`SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?`, [target.id, req.userId])) {
        await add(target.id);
        await dropInvites(req.userId, target.id);
        await dropInvites(target.id, req.userId);
        return res.json({ pending: false, message: `${target.name} added! 🐝` });
    }

    const waiting = await db.getAsync(
        `SELECT COUNT(*) AS n FROM friends f WHERE f.user_id = ?
         AND NOT EXISTS (SELECT 1 FROM friends r WHERE r.user_id = f.friend_id AND r.friend_id = f.user_id)`, [req.userId]);
    if (waiting.n >= MAX_WAITING) return res.status(429).json({ error: 'You have many unanswered requests - cancel some first.' });

    if (!target) await add(inviteKey);
    else {
        await db.runAsync(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`, [req.userId, inviteKey]);
        const added = await add(target.id);
        // Already asked under their other address: list this one too, as it
        // would be listed if nobody had it.
        if (!added.changes) {
            const same = await db.getAsync(`SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ? AND asked = ?`, [req.userId, target.id, asked]);
            if (!same) await add(inviteKey);
        }
    }
    res.json({ pending: true, message: `Request sent. If ${asked} is on BusyBee, they'll show up once they accept.` });
}));

// Friend requests: someone added you but you have not added them back.
app.get('/api/friends/requests', requireAuth, asyncRoute(async (req, res) => {
    const incoming = await db.allAsync(
        `SELECT u.id, u.name, u.email FROM friends f JOIN users u ON u.id = f.user_id
         WHERE f.friend_id = ? AND NOT EXISTS (SELECT 1 FROM friends r WHERE r.user_id = f.friend_id AND r.friend_id = f.user_id)`,
        [req.userId]);
    // Listed by what you typed, under the row's own number, so a request to
    // nobody looks like any other. Older rows have only the name.
    const outgoing = await db.allAsync(
        `SELECT 'req:' || f.id AS id, COALESCE(f.asked, u.name) AS name FROM friends f LEFT JOIN users u ON u.id = f.friend_id
         WHERE f.user_id = ? AND (u.id IS NOT NULL OR f.friend_id LIKE 'invite:%')
         AND NOT EXISTS (SELECT 1 FROM friends r WHERE r.user_id = f.friend_id AND r.friend_id = f.user_id)`,
        [req.userId]);
    res.json({ incoming, outgoing });
}));

app.post('/api/friends/requests/:id/accept', requireAuth, asyncRoute(async (req, res) => {
    const pending = await db.getAsync(`SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?`, [req.params.id, req.userId]);
    if (!pending) return res.status(404).json({ error: 'No request from that person.' });
    await db.runAsync(`INSERT OR IGNORE INTO friends (user_id, friend_id) VALUES (?, ?)`, [req.userId, req.params.id]);
    await dropInvites(req.userId, req.params.id);
    await dropInvites(req.params.id, req.userId);
    res.json({ message: 'Connected! 🐝' });
}));

app.delete('/api/friends/requests/:id', requireAuth, asyncRoute(async (req, res) => {
    await db.runAsync(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`, [req.params.id, req.userId]);
    res.json({ message: 'Request ignored.' });
}));

app.delete('/api/friends/:friendId', requireAuth, asyncRoute(async (req, res) => {
    // Cancelling a request that is still waiting.
    const sent = /^req:(\d+)$/.exec(req.params.friendId);
    if (sent) {
        const gone = await db.runAsync(`DELETE FROM friends WHERE id = ? AND user_id = ?`, [sent[1], req.userId]);
        if (!gone.changes) return res.status(404).json({ error: 'No such request.' });
        return res.json({ message: 'Removed.' });
    }
    // Unfriending (or cancelling a request) removes both directions.
    const result = await db.runAsync(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`, [req.userId, req.params.friendId]);
    await db.runAsync(`DELETE FROM friends WHERE user_id = ? AND friend_id = ?`, [req.params.friendId, req.userId]);
    await db.runAsync(`DELETE FROM reminders WHERE (user_id = ? AND target_id = ?) OR (user_id = ? AND target_id = ?)`, [req.userId, req.params.friendId, req.params.friendId, req.userId]);
    await severSharedData(req.userId, req.params.friendId);
    await severSharedData(req.params.friendId, req.userId);
    if (result.changes === 0) return res.status(404).json({ error: 'Not in your contacts.' });
    res.json({ message: 'Removed.' });
}));

// After unfriending, neither side keeps the other in saved groups or in plans
// (and the plan disappears from the removed person's calendar).
async function severSharedData(owner, other) {
    await db.runAsync(`DELETE FROM group_members WHERE friend_id = ? AND group_id IN (SELECT id FROM groups WHERE user_id = ?)`, [other, owner]);
    const theirs = `SELECT id FROM plans WHERE creator_id = ?`;
    await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source IN (SELECT 'plan:' || id FROM plans WHERE creator_id = ?)`, [other, owner]);
    await db.runAsync(`DELETE FROM plan_invites WHERE user_id = ? AND plan_id IN (${theirs})`, [other, owner]);
}

// Very small vCard (.vcf) reader - the export format every major contacts
// system (Google Contacts, iCloud, Android, Outlook) produces. Handles
// line-folding (RFC 6350) and multiple concatenated cards in one file.
function parseVCard(text) {
    const unfolded = text.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
    const lines = unfolded.split(/\r\n|\n|\r/);
    const cards = [];
    let current = null;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (/^BEGIN:VCARD$/i.test(line)) { current = { name: null, emails: [], phones: [] }; continue; }
        if (/^END:VCARD$/i.test(line)) { if (current) cards.push(current); current = null; continue; }
        if (!current) continue;

        const idx = line.indexOf(':');
        if (idx === -1) continue;
        // iCloud and others prefix properties with a group: "item1.EMAIL".
        const key = line.slice(0, idx).replace(/^[A-Za-z0-9-]+\./, '');
        const value = line.slice(idx + 1).trim();

        if (/^FN/i.test(key) && value) current.name = value;
        else if (/^EMAIL/i.test(key) && value) current.emails.push(value.toLowerCase());
        else if (/^TEL/i.test(key) && value) current.phones.push(value);
    }
    return cards;
}

// Reads a phone/email contacts export, matches its emails and phone
// numbers against real BusyBee accounts, and reports which of your
// contacts are already on here - nothing is added automatically, and
// nothing from the file is stored.
// It answers "who is behind these addresses" in bulk, so only the owner of
// this computer gets to ask.
function contactsHereOnly(req, res, next) {
    if (isThisComputer(req)) return next();
    res.status(403).json({ error: 'Contact matching works only on the computer running BusyBee. Add people one at a time by email or phone.' });
}
app.post('/api/contacts/import', requireAuth, contactsHereOnly, upload.single('contacts'), asyncRoute(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    const me = await db.getAsync(`SELECT lower(email) as email, phone FROM users WHERE id = ?`, [req.userId]);
    const myEmail = me ? me.email : null;
    const myPhoneKey = me && me.phone ? phoneMatchKey(me.phone) : null;

    const contacts = parseVCard(req.file.buffer.toString('utf8'))
        .map(c => ({
            name: c.name,
            emails: Array.from(new Set(c.emails)),
            phoneKeys: Array.from(new Set(c.phones.map(phoneMatchKey).filter(Boolean)))
        }))
        .filter(c => c.emails.length || c.phoneKeys.length)
        .filter(c => !c.emails.includes(myEmail) && !(myPhoneKey && c.phoneKeys.includes(myPhoneKey)));

    if (contacts.length === 0) return res.json({ matched: [], unmatchedCount: 0, totalParsed: 0 });

    const allEmails = Array.from(new Set(contacts.flatMap(c => c.emails)));
    const allPhoneKeys = Array.from(new Set(contacts.flatMap(c => c.phoneKeys)));

    const clauses = [];
    const params = [];
    if (allEmails.length) { clauses.push(`lower(email) IN (${allEmails.map(() => '?').join(',')})`); params.push(...allEmails); }
    if (allPhoneKeys.length) { clauses.push(`(phone IS NOT NULL AND substr(replace(phone, '+', ''), -10) IN (${allPhoneKeys.map(() => '?').join(',')}))`); params.push(...allPhoneKeys); }

    const accounts = clauses.length ? await db.allAsync(`SELECT id, name, email, phone FROM users WHERE ${clauses.join(' OR ')}`, params) : [];
    const existingFriends = new Set((await db.allAsync(`SELECT friend_id FROM friends WHERE user_id = ?`, [req.userId])).map(r => r.friend_id));

    const emailToAccount = new Map(accounts.filter(a => a.email).map(a => [a.email.toLowerCase(), a]));
    const phoneToAccount = new Map(accounts.filter(a => a.phone).map(a => [phoneMatchKey(a.phone), a]));

    const matched = [];
    const seenAccountIds = new Set();
    let matchedContactCount = 0;

    for (const c of contacts) {
        const email = c.emails.find(e => emailToAccount.has(e));
        const phoneKey = email ? null : c.phoneKeys.find(k => phoneToAccount.has(k));
        const account = email ? emailToAccount.get(email) : phoneToAccount.get(phoneKey);
        if (!account) continue;
        matchedContactCount++;
        if (seenAccountIds.has(account.id)) continue;
        seenAccountIds.add(account.id);
        // "contact" is what matched, taken from the uploaded file itself.
        matched.push({ id: account.id, name: account.name, contact: email || phoneKey, alreadyFriend: existingFriends.has(account.id) });
    }

    res.json({ matched, unmatchedCount: contacts.length - matchedContactCount, totalParsed: contacts.length });
}));

// --- "Remind me when they're free" ---------------------------------------
app.get('/api/reminders', requireAuth, asyncRoute(async (req, res) => {
    const rows = await db.allAsync(`SELECT target_id FROM reminders WHERE user_id = ? AND firedAt IS NULL`, [req.userId]);
    res.json({ targetIds: rows.map(r => r.target_id) });
}));

app.post('/api/reminders', requireAuth, asyncRoute(async (req, res) => {
    const targetId = req.body.targetId;
    if (!targetId) return res.status(400).json({ error: 'targetId is required.' });

    const isFriend = await areFriends(db, req.userId, targetId);
    if (!isFriend) return res.status(404).json({ error: 'Not in your contacts.' });

    // Re-arming a reminder that already fired (or already exists) just
    // clears firedAt so it can fire again.
    await db.runAsync(
        `INSERT INTO reminders (user_id, target_id) VALUES (?, ?)
         ON CONFLICT(user_id, target_id) DO UPDATE SET firedAt = NULL, createdAt = CURRENT_TIMESTAMP`,
        [req.userId, targetId]
    );
    res.json({ message: 'We\'ll let you know when they\'re free.' });
}));

app.delete('/api/reminders/:targetId', requireAuth, asyncRoute(async (req, res) => {
    await db.runAsync(`DELETE FROM reminders WHERE user_id = ? AND target_id = ?`, [req.userId, req.params.targetId]);
    res.json({ message: 'Reminder cancelled.' });
}));

// Polled by the extension's background worker (and, best-effort, the web
// app while a tab is open) to learn which pending reminders should fire
// right now. Firing is idempotent: once returned here, firedAt is set so
// the same reminder is never reported twice.
app.get('/api/reminders/check', requireAuth, asyncRoute(async (req, res) => {
    const pending = await db.allAsync(`SELECT id, target_id FROM reminders WHERE user_id = ? AND firedAt IS NULL`, [req.userId]);
    const ready = [];

    for (const reminder of pending) {
        // Either side can end a contact; only mutual ones may see free/busy.
        if (!(await areFriends(db, req.userId, reminder.target_id))) continue;
        const status = await computeStatusFor(reminder.target_id);
        if (status && isFree(status.availability)) {
            await db.runAsync(`UPDATE reminders SET firedAt = CURRENT_TIMESTAMP WHERE id = ?`, [reminder.id]);
            ready.push({ targetId: reminder.target_id, name: status.name, status: status.availability.status });
        }
    }

    res.json({ ready });
}));

// --- Calendar: multiple layered sources + manual events -------------------
// Each uploaded .ics keeps its own "source" label (the file name by
// default). Re-uploading a source only replaces that source's events -
// your other calendars stay put. 'manual' holds one-off events you add
// by hand directly in the app.
app.post('/api/upload-ics', requireAuth, upload.single('calendar'), asyncRoute(async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

    let source = cleanText(req.body.source || req.file.originalname.replace(/\.ics$/i, ''), 60) || 'Calendar';
    // These names belong to BusyBee's own entries; an upload must not replace them.
    if (/^(manual$|plan:|booking:)/i.test(source)) source = ('Calendar ' + source.replace(/:/g, ' ')).slice(0, 60);
    // Nor a linked calendar, which the next refresh would overwrite again.
    if (await db.getAsync(`SELECT 1 FROM calendar_links WHERE user_id = ? AND source = ?`, [req.userId, source])) {
        source = source.slice(0, 53) + ' (file)';
    }

    const me = await loadUserModel(req.userId);
    if (!me) return res.status(404).json({ error: 'User not found.' });

    let parsed;
    try {
        parsed = parseCalendar(req.file.buffer.toString('utf8'), me.user.timezone);
    } catch (error) {
        console.error('Calendar parse failed:', error.message);
        parsed = null;
    }
    // A broken file must not wipe the copy imported earlier.
    if (!parsed) return res.status(400).json({ error: "Couldn't read that as a calendar (.ics) file. Nothing was changed." });

    await calendarLinks.replaceSource(db, req.userId, source, parsed.events);

    if (parsed.events.length === 0) {
        return res.json({ message: `"${source}" uploaded, but no busy events were found in it.` });
    }

    const note = parsed.truncated ? ' Some entries could not be read or were too large to include.' : '';
    const zoneNote = parsed.pacificNamed ? ' This file names the time zone "Pacific Standard Time", which Outlook also uses for Seattle and Los Angeles: check one winter class time. If one is an hour late, tell the app owner.' : '';
    res.json({ message: `Imported ${parsed.events.length} events from "${source}".${note}${zoneNote}` });
}));

app.get('/api/my-events', requireAuth, (req, res) => {
    db.all(`SELECT id, summary, startISO, endISO, source FROM imported_events WHERE user_id = ? ORDER BY startISO ASC`, [req.userId], (err, rows) => {
        if (err) return res.status(500).json({ error: 'Database error' });
        res.json({ events: rows });
    });
});

// Distinct calendar sources with counts, so the UI can list "Work
// Calendar (12 events)", "School (8 events)", "Manual (2)" as separate,
// individually-removable layers.
app.get('/api/calendar-sources', requireAuth, asyncRoute(async (req, res) => {
    const rows = await db.allAsync(
        // Plans and bookings are managed on the Plan tab, not as calendars.
        `SELECT source, COUNT(*) as count FROM imported_events
         WHERE user_id = ? AND source NOT LIKE 'plan:%' AND source NOT LIKE 'booking:%'
         AND source NOT IN (SELECT source FROM calendar_links WHERE user_id = ?) GROUP BY source ORDER BY source ASC`,
        [req.userId, req.userId]
    );
    res.json({ sources: rows });
}));

app.delete('/api/calendar-sources/:source', requireAuth, asyncRoute(async (req, res) => {
    if (/^(plan|booking):/i.test(req.params.source)) return res.status(400).json({ error: 'Manage plans and bookings from the Plan tab.' });
    const result = await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source = ?`, [req.userId, req.params.source]);
    await db.runAsync(`DELETE FROM calendar_links WHERE user_id = ? AND source = ?`, [req.userId, req.params.source]);
    if (result.changes === 0) return res.status(404).json({ error: 'No events from that source.' });
    res.json({ message: 'Removed.' });
}));

// One-off manual events - "add your own" alongside uploaded calendars.
app.post('/api/events', requireAuth, asyncRoute(async (req, res) => {
    const summary = cleanText(req.body.summary, 200);
    if (!summary) return res.status(400).json({ error: 'A title is required.' });
    const start = parseDate(req.body.startISO), end = parseDate(req.body.endISO);
    if (!start || !end || end <= start) return res.status(400).json({ error: 'The end must be after the start.' });
    if (end - start > 366 * 86400000) return res.status(400).json({ error: 'An event can be at most a year long.' });

    const result = await db.runAsync(
        `INSERT INTO imported_events (user_id, summary, startISO, endISO, source) VALUES (?, ?, ?, ?, 'manual')`,
        [req.userId, summary, start.toISOString(), end.toISOString()]
    );
    res.json({ id: result.lastID, message: 'Event added.' });
}));

app.delete('/api/events/:id', requireAuth, asyncRoute(async (req, res) => {
    const event = await db.getAsync(`SELECT source FROM imported_events WHERE id = ? AND user_id = ?`, [req.params.id, req.userId]);
    if (!event) return res.status(404).json({ error: 'Event not found.' });
    if (/^plan:/.test(event.source)) return res.status(400).json({ error: 'Manage plans from the Plan tab.' });
    await db.runAsync(`DELETE FROM imported_events WHERE id = ? AND user_id = ?`, [req.params.id, req.userId]);

    // Deleting a booking here must cancel it too, or it stays under "Upcoming"
    // while the same time is offered to the next visitor.
    const booking = /^booking:/.test(event.source) && await db.getAsync(
        `SELECT id, name, email, startISO, endISO FROM booking_requests WHERE id = ? AND owner_id = ? AND status = 'accepted' AND endISO > ?`,
        [event.source.slice('booking:'.length), req.userId, new Date().toISOString()]);
    if (!booking) return res.json({ message: 'Deleted.' });
    await db.runAsync(`UPDATE booking_requests SET status = 'cancelled' WHERE id = ?`, [booking.id]);
    res.json({ message: `Booking cancelled. ${booking.name} isn't told automatically - there's an email link on the Plan tab.`, status: 'cancelled', ...booking });
}));

calendarLinks.register(app, { db, requireAuth, asyncRoute, limiter });
require('./scheduleRoutes')(app, { db, requireAuth, asyncRoute, loadUserModel });
require('./bookingRoutes')(app, { db, requireAuth, asyncRoute, loadUserModel, secret: JWT_SECRET });

// --- Dev helper ------------------------------------------------------------
app.get('/api/test-engine', requireAuth, asyncRoute(async (req, res) => {
    const status = await computeStatusFor(req.userId, { forSelf: true });
    if (!status) return res.status(404).json({ error: 'User not found' });
    res.json({
        user: status.name,
        timezone: status.timezone,
        availability: status.availability,
        totalImportedEvents: (await db.allAsync(`SELECT id FROM imported_events WHERE user_id = ?`, [req.userId])).length,
        source: 'SQLite Database 📦'
    });
}));

// Bad JSON, oversized uploads and the like: a short JSON error, never a
// stack trace.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : (err.status || (err.code && String(err.code).startsWith('LIMIT_') ? 400 : 500));
    if (status >= 500) console.error(err);
    res.status(status).json({
        error: status === 413 ? 'That file or request is too large (5 MB max).' : status < 500 ? 'The request could not be read.' : 'Something went wrong on the server.'
    });
});

app.listen(PORT, () => {
    console.log(`🐝 BusyBee server running on port ${PORT}`);
});
