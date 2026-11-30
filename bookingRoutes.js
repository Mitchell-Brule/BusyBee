// bookingRoutes.js - shareable booking link. The public side exposes ONLY
// free slots (no titles, no email, no user id); the owner approves every
// request before anything lands on their calendar.
const crypto = require('crypto');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { suggestTimes, busyIntervals, findCommonSlots } = require('./scheduling');
const { cleanText, isEmail, parseDate } = require('./validate');

const DAY_MS = 86400000;
const DURATIONS = [15, 30, 45, 60, 90];

module.exports = function registerBookingRoutes(app, { db, requireAuth, asyncRoute, loadUserModel }) {

    const publicLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
    const requestLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false });

    function clampInt(v, def, min, max) {
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
    }
    function bookableSlots(user, { durationMin, days, winStart, winEnd }) {
        const fromMs = Math.ceil((Date.now() + 2 * 3600000) / 900000) * 900000; // 2h notice, 15-min grid
        return suggestTimes([user], {
            fromMs, toMs: fromMs + days * DAY_MS, durationMin,
            stepMin: durationMin >= 60 ? 30 : durationMin, windowStartMin: winStart, windowEndMin: winEnd,
            limit: 1000, perDay: 48
        });
    }
    function ownerPrefs(q) {
        return {
            durationMin: DURATIONS.includes(parseInt(q.duration, 10)) ? parseInt(q.duration, 10) : 30,
            days: clampInt(q.days, 7, 1, 21),
            winStart: 540, winEnd: 1080 // 9:00-18:00 in the owner's zone
        };
    }
    async function ownerByToken(token) {
        if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
        return db.getAsync(`SELECT id, name FROM users WHERE shareToken = ?`, [token]);
    }

    // One booking request at a time per owner, so two visitors submitting
    // together can't both pass the "is it still free" checks.
    const queues = new Map();
    function oneAtATime(key, task) {
        const run = (queues.get(key) || Promise.resolve()).then(task);
        const tail = run.catch(() => {});
        queues.set(key, tail);
        tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
        return run;
    }
    // Times somebody has already asked for and the owner hasn't answered.
    function pendingFor(ownerId) {
        return db.allAsync(`SELECT startISO, endISO FROM booking_requests WHERE owner_id = ? AND status = 'pending' AND endISO > ?`,
            [ownerId, new Date().toISOString()]);
    }
    const overlaps = (list, startMs, endMs) => list.some(p => Date.parse(p.startISO) < endMs && Date.parse(p.endISO) > startMs);

    // ---- owner: manage link ---------------------------------------------------
    app.get('/api/booking-link', requireAuth, asyncRoute(async (req, res) => {
        const row = await db.getAsync(`SELECT shareToken FROM users WHERE id = ?`, [req.userId]);
        res.json({ token: row && row.shareToken ? row.shareToken : null });
    }));
    app.post('/api/booking-link', requireAuth, asyncRoute(async (req, res) => {
        const token = crypto.randomBytes(16).toString('hex');
        await db.runAsync(`UPDATE users SET shareToken = ? WHERE id = ?`, [token, req.userId]);
        res.json({ token });
    }));
    app.delete('/api/booking-link', requireAuth, asyncRoute(async (req, res) => {
        await db.runAsync(`UPDATE users SET shareToken = NULL WHERE id = ?`, [req.userId]);
        res.json({ message: 'Booking link turned off.' });
    }));

    // ---- owner: requests -----------------------------------------------------------
    app.get('/api/booking-requests', requireAuth, asyncRoute(async (req, res) => {
        const rows = await db.allAsync(
            `SELECT id, name, email, note, startISO, endISO, status FROM booking_requests
             WHERE owner_id = ? AND status = 'pending' AND endISO > ? ORDER BY startISO ASC`,
            [req.userId, new Date().toISOString()]);
        const me = await loadUserModel(req.userId);
        const requests = rows.map(r => ({
            ...r,
            conflict: me ? busyIntervals(me.user, new Date(r.startISO).getTime(), new Date(r.endISO).getTime()).length > 0 : false
        }));
        res.json({ requests });
    }));

    app.post('/api/booking-requests/:id/respond', requireAuth, asyncRoute(async (req, res) => {
        const response = req.body.response;
        if (!['accepted', 'declined'].includes(response)) return res.status(400).json({ error: "response must be 'accepted' or 'declined'." });
        const r = await db.getAsync(`SELECT * FROM booking_requests WHERE id = ? AND owner_id = ? AND status = 'pending'`, [req.params.id, req.userId]);
        if (!r) return res.status(404).json({ error: 'Request not found.' });
        if (response === 'accepted' && Date.parse(r.endISO) <= Date.now()) return res.status(409).json({ error: 'That time has already passed.' });
        // "AND status = 'pending'": a double click must not book it twice.
        const change = await db.runAsync(`UPDATE booking_requests SET status = ? WHERE id = ? AND status = 'pending'`, [response, r.id]);
        if (!change.changes) return res.status(404).json({ error: 'Request not found.' });
        if (response === 'accepted') {
            await db.runAsync(
                `INSERT INTO imported_events (user_id, summary, startISO, endISO, source) VALUES (?, ?, ?, ?, ?)`,
                [req.userId, 'Booked: ' + r.name, r.startISO, r.endISO, 'booking:' + r.id]);
        }
        // BusyBee sends no email itself; the app offers a pre-written one.
        res.json({
            message: response === 'accepted' ? `Booked with ${r.name}. They aren't told automatically.` : `Declined. ${r.name} isn't told automatically.`,
            status: response, name: r.name, email: r.email, startISO: r.startISO, endISO: r.endISO
        });
    }));

    // ---- public ---------------------------------------------------------------------------
    app.get('/book/:token', publicLimiter, (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'book.html'));
    });

    app.get('/api/public/:token/slots', publicLimiter, asyncRoute(async (req, res) => {
        const owner = await ownerByToken(req.params.token);
        if (!owner) return res.status(404).json({ error: 'This booking link is not active.' });
        const loaded = await loadUserModel(owner.id);
        const prefs = ownerPrefs(req.query);
        const pending = await pendingFor(owner.id);
        const slots = bookableSlots(loaded.user, prefs)
            .filter(s => !overlaps(pending, s.start, s.end))
            .map(s => ({ startISO: new Date(s.start).toISOString(), endISO: new Date(s.end).toISOString() }));
        res.json({ name: owner.name, timezone: loaded.user.timezone, durations: DURATIONS, durationMin: prefs.durationMin, slots });
    }));

    app.post('/api/public/:token/request', requestLimiter, asyncRoute(async (req, res) => {
        const owner = await ownerByToken(req.params.token);
        if (!owner) return res.status(404).json({ error: 'This booking link is not active.' });
        const name = cleanText(req.body.name, 60);
        const email = cleanText(req.body.email, 121).toLowerCase();
        const note = cleanText(req.body.note, 300);
        const start = parseDate(req.body.startISO);
        const durationMin = DURATIONS.includes(Number(req.body.durationMin)) ? Number(req.body.durationMin) : null;
        if (!name) return res.status(400).json({ error: 'Please enter your name.' });
        if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email so they can reply.' });
        if (!start || !durationMin) return res.status(400).json({ error: 'Pick a time slot.' });

        await oneAtATime(owner.id, async () => {
        // The slot must still be one the owner would actually offer: inside
        // the notice period and daily window, and free of anything busy.
        const loaded = await loadUserModel(owner.id);
        const prefs = ownerPrefs({ duration: durationMin });
        const minStart = Date.now() + 2 * 3600000;
        const maxStart = Date.now() + 22 * DAY_MS; // the page offers at most 21 days
        const free = start.getTime() >= minStart && start.getTime() <= maxStart && findCommonSlots([loaded.user], {
            fromMs: start.getTime(), toMs: start.getTime() + durationMin * 60000, durationMin,
            windowStartMin: prefs.winStart, windowEndMin: prefs.winEnd
        });
        if (!free || free.length !== 1) {
            return res.status(409).json({ error: 'That time is no longer available - please pick another.' });
        }
        const mine = await db.getAsync(`SELECT COUNT(*) AS n FROM booking_requests WHERE owner_id = ? AND email = ? AND status = 'pending' AND endISO > ?`, [owner.id, email, new Date().toISOString()]);
        if (mine.n >= 3) return res.status(429).json({ error: 'You already have pending requests - wait for a reply.' });
        const endMs = start.getTime() + durationMin * 60000;
        const waiting = await pendingFor(owner.id);
        // Stops a flood of made-up requests from burying (or blocking) a calendar.
        if (waiting.length >= 25) return res.status(429).json({ error: `${owner.name} has too many unanswered requests right now - try again later.` });
        if (overlaps(waiting, start.getTime(), endMs)) {
            return res.status(409).json({ error: 'Someone just requested that time - please pick another.' });
        }

        await db.runAsync(
            `INSERT INTO booking_requests (owner_id, name, email, note, startISO, endISO) VALUES (?, ?, ?, ?, ?, ?)`,
            [owner.id, name, email, note, start.toISOString(), new Date(endMs).toISOString()]);
        res.json({ message: `Request sent to ${owner.name}. It isn't booked until they reply to ${email}.` });
        });
    }));
};
