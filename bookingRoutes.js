// bookingRoutes.js - shareable booking link. The public side exposes ONLY
// free slots (no titles, no email, no user id); the owner approves every
// request before anything lands on their calendar.
const crypto = require('crypto');
const path = require('path');
const rateLimit = require('express-rate-limit');
const { suggestTimes, busyIntervals, findCommonSlots } = require('./scheduling');
const { cleanText, isEmail, parseDate } = require('./validate');
const { DURATIONS, checkPrefs, readPrefs } = require('./bookingPrefs');
const { buildIcs } = require('./ics');
const { wallClock } = require('./tz');
const { visitorNet, netTag, isThisComputer } = require('./access');

const DAY_MS = 86400000;
const HOUR_MS = 3600000;
// Unanswered requests, so made-up ones cannot take over a calendar. One network
// may hold a few, and only one once the queue is filling up, so reaching the
// total takes many separate networks.
const MAX_WAITING = 25;
const PER_VISITOR = 3;
const FILLING_UP = 10;
const PER_VISITOR_DAY = 6;

module.exports = function registerBookingRoutes(app, { db, requireAuth, asyncRoute, loadUserModel, secret }) {

    const limiter = (windowMs, max) => rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, keyGenerator: visitorNet });
    const publicLimiter = limiter(60 * 1000, 60);
    const requestLimiter = limiter(60 * 60 * 1000, 10);

    function clampInt(v, def, min, max) {
        const n = parseInt(v, 10);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
    }
    // Is that instant on a day of the week the owner takes bookings (in their zone)?
    const bookableDay = (ms, zone, prefs) => prefs.days.includes(new Date(wallClock(ms, zone)).getUTCDay());
    function bookableSlots(user, prefs, durationMin, days) {
        const fromMs = Math.ceil((Date.now() + prefs.noticeHours * HOUR_MS) / 900000) * 900000; // 15-min grid
        // The notice period must not eat into the days on offer.
        const toMs = fromMs + days * DAY_MS;
        return suggestTimes([user], {
            fromMs, toMs, durationMin,
            stepMin: durationMin >= 60 ? 30 : durationMin, windowStartMin: prefs.startMin, windowEndMin: prefs.endMin,
            limit: days * 100, perDay: 96
        }).filter(s => bookableDay(s.start, user.timezone, prefs));
    }
    async function ownerByToken(token) {
        if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
        return db.getAsync(`SELECT id, name, bookingPrefs FROM users WHERE shareToken = ?`, [token]);
    }
    async function myPrefs(userId) {
        const row = await db.getAsync(`SELECT bookingPrefs FROM users WHERE id = ?`, [userId]);
        return readPrefs(row && row.bookingPrefs);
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
        return db.allAsync(`SELECT startISO, endISO, visitorNet FROM booking_requests WHERE owner_id = ? AND status = 'pending' AND endISO > ?`,
            [ownerId, new Date().toISOString()]);
    }
    // Held with the owner's grace periods, as it will be once accepted.
    const held = (list, user) => list.map(p => ({
        startISO: new Date(Date.parse(p.startISO) - (user.bufferBefore || 0) * 60000).toISOString(),
        endISO: new Date(Date.parse(p.endISO) + (user.bufferAfter || 0) * 60000).toISOString()
    }));
    // An old or empty calendar makes every slot look free. Null when all is well;
    // someone who runs on a weekly routine alone has nothing to be warned about.
    async function calendarGap(ownerId) {
        const cal = await db.getAsync(`SELECT MAX(endISO) AS last FROM imported_events
            WHERE user_id = ? AND source NOT LIKE 'plan:%' AND source NOT LIKE 'booking:%'`, [ownerId]);
        if (cal.last && cal.last > new Date().toISOString()) return null;
        if (!cal.last && (await db.getAsync(`SELECT COUNT(*) AS n FROM custom_blocks WHERE user_id = ? AND enabled = 1`, [ownerId])).n) return null;
        return { lastEventISO: cal.last || null };
    }
    const overlaps = (list, startMs, endMs) => list.some(p => Date.parse(p.startISO) < endMs && Date.parse(p.endISO) > startMs);

    // ---- owner: manage link ---------------------------------------------------
    app.get('/api/booking-link', requireAuth, asyncRoute(async (req, res) => {
        const row = await db.getAsync(`SELECT shareToken, bookingPrefs FROM users WHERE id = ?`, [req.userId]);
        res.json({ token: row && row.shareToken ? row.shareToken : null, prefs: readPrefs(row && row.bookingPrefs), calendarGap: await calendarGap(req.userId) });
    }));
    app.put('/api/booking-settings', requireAuth, asyncRoute(async (req, res) => {
        const { prefs, error } = checkPrefs(req.body);
        if (error) return res.status(400).json({ error });
        await db.runAsync(`UPDATE users SET bookingPrefs = ? WHERE id = ?`, [JSON.stringify(prefs), req.userId]);
        res.json({ message: 'Booking page saved.', prefs });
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
        const upcoming = await db.allAsync(
            `SELECT id, name, email, note, startISO, endISO, status FROM booking_requests
             WHERE owner_id = ? AND status = 'accepted' AND endISO > ? ORDER BY startISO ASC`,
            [req.userId, new Date().toISOString()]);
        const { location } = await myPrefs(req.userId);
        res.json({ requests, upcoming: upcoming.map(u => ({ ...u, location })) });
    }));

    // A calendar file for one confirmed booking, to attach to the confirmation email.
    app.get('/api/booking-requests/:id/invite.ics', requireAuth, asyncRoute(async (req, res) => {
        const r = await db.getAsync(`SELECT * FROM booking_requests WHERE id = ? AND owner_id = ? AND status = 'accepted'`, [req.params.id, req.userId]);
        if (!r) return res.status(404).json({ error: 'Booking not found.' });
        const owner = await db.getAsync(`SELECT name, bookingPrefs FROM users WHERE id = ?`, [req.userId]);
        const ics = buildIcs([{
            uid: `booking-${r.id}-${new Date(r.createdAt || r.startISO).getTime() || r.id}`,
            summary: `${owner.name} and ${r.name}`, startISO: r.startISO, endISO: r.endISO,
            location: readPrefs(owner.bookingPrefs).location, description: r.note
        }]);
        res.set('Content-Type', 'text/calendar; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="booking-${r.id}.ics"`);
        res.send(ics);
    }));

    app.post('/api/booking-requests/:id/cancel', requireAuth, asyncRoute(async (req, res) => {
        const r = await db.getAsync(`SELECT * FROM booking_requests WHERE id = ? AND owner_id = ? AND status = 'accepted'`, [req.params.id, req.userId]);
        if (!r) return res.status(404).json({ error: 'Booking not found.' });
        const change = await db.runAsync(`UPDATE booking_requests SET status = 'cancelled' WHERE id = ? AND status = 'accepted'`, [r.id]);
        if (!change.changes) return res.status(404).json({ error: 'Booking not found.' });
        await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source = ?`, [req.userId, 'booking:' + r.id]);
        res.json({
            message: `Cancelled. ${r.name} isn't told automatically.`,
            status: 'cancelled', id: r.id, name: r.name, email: r.email, startISO: r.startISO, endISO: r.endISO
        });
    }));

    app.post('/api/booking-requests/:id/respond', requireAuth, asyncRoute(async (req, res) => {
        const response = req.body.response;
        if (!['accepted', 'declined'].includes(response)) return res.status(400).json({ error: "response must be 'accepted' or 'declined'." });
        const r = await db.getAsync(`SELECT * FROM booking_requests WHERE id = ? AND owner_id = ? AND status = 'pending'`, [req.params.id, req.userId]);
        if (!r) return res.status(404).json({ error: 'Request not found.' });
        if (response === 'accepted' && Date.parse(r.endISO) <= Date.now()) return res.status(409).json({ error: 'That time has already passed.' });
        // Queued with the visitors' requests: between "no longer pending" and
        // "on the calendar" the time would look free to one arriving then.
        const answered = await oneAtATime(req.userId, async () => {
            // Double booking is allowed, but only when asked for: the list on
            // screen can be out of date, so the check is made here and now.
            if (response === 'accepted' && req.body.doubleBook !== true) {
                const me = await loadUserModel(req.userId);
                if (me && busyIntervals(me.user, Date.parse(r.startISO), Date.parse(r.endISO)).length) return 'clash';
            }
            // "AND status = 'pending'": a double click must not book it twice.
            const change = await db.runAsync(`UPDATE booking_requests SET status = ? WHERE id = ? AND status = 'pending'`, [response, r.id]);
            if (change.changes && response === 'accepted') {
                await db.runAsync(
                    `INSERT INTO imported_events (user_id, summary, startISO, endISO, source) VALUES (?, ?, ?, ?, ?)`,
                    [req.userId, 'Booked: ' + r.name, r.startISO, r.endISO, 'booking:' + r.id]);
            }
            return change.changes;
        });
        if (answered === 'clash') return res.status(409).json({ error: 'That time overlaps something on your calendar.', conflict: true });
        if (!answered) return res.status(404).json({ error: 'Request not found.' });
        // BusyBee sends no email itself; the app offers a pre-written one.
        const { location } = await myPrefs(req.userId);
        res.json({
            message: response === 'accepted' ? `Booked with ${r.name}. They aren't told automatically.` : `Declined. ${r.name} isn't told automatically.`,
            status: response, id: r.id, name: r.name, email: r.email, startISO: r.startISO, endISO: r.endISO, location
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
        const prefs = readPrefs(owner.bookingPrefs);
        const asked = parseInt(req.query.duration, 10);
        const durationMin = prefs.durations.includes(asked) ? asked : prefs.durations.includes(30) ? 30 : prefs.durations[0];
        const days = clampInt(req.query.days, prefs.daysAhead, 1, prefs.daysAhead);
        const pending = held(await pendingFor(owner.id), loaded.user);
        const slots = bookableSlots(loaded.user, prefs, durationMin, days)
            .filter(s => !overlaps(pending, s.start, s.end))
            .map(s => ({ startISO: new Date(s.start).toISOString(), endISO: new Date(s.end).toISOString() }));
        // "location" stays private until a booking is confirmed.
        res.json({ name: owner.name, timezone: loaded.user.timezone, durations: prefs.durations, durationMin, days, message: prefs.message, slots });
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
        // Read again: the owner may have changed the page since the visitor opened it.
        const prefs = readPrefs((await ownerByToken(req.params.token) || owner).bookingPrefs);
        const minStart = Date.now() + prefs.noticeHours * HOUR_MS;
        const maxStart = minStart + (prefs.daysAhead + 1) * DAY_MS;
        const offered = prefs.durations.includes(durationMin) && start.getTime() >= minStart && start.getTime() <= maxStart &&
            bookableDay(start.getTime(), loaded.user.timezone, prefs);
        const free = offered && findCommonSlots([loaded.user], {
            fromMs: start.getTime(), toMs: start.getTime() + durationMin * 60000, durationMin,
            windowStartMin: prefs.startMin, windowEndMin: prefs.endMin
        });
        if (!free || free.length !== 1) {
            return res.status(409).json({ error: 'That time is no longer available - please pick another.' });
        }
        const mine = await db.getAsync(`SELECT COUNT(*) AS n FROM booking_requests WHERE owner_id = ? AND email = ? AND status = 'pending' AND endISO > ?`, [owner.id, email, new Date().toISOString()]);
        if (mine.n >= 3) return res.status(429).json({ error: 'You already have pending requests - wait for a reply.' });
        const endMs = start.getTime() + durationMin * 60000;
        const waiting = await pendingFor(owner.id);
        // Stops a flood of made-up requests from burying (or blocking) a calendar.
        const from = netTag(req, secret);
        if (!isThisComputer(req)) {
            const held = waiting.filter(w => w.visitorNet === from).length;
            const today = await db.getAsync(`SELECT COUNT(*) AS n FROM booking_requests WHERE owner_id = ? AND visitorNet = ? AND createdAt > datetime('now', '-1 day')`, [owner.id, from]);
            if (held >= (waiting.length < FILLING_UP ? PER_VISITOR : 1) || today.n >= PER_VISITOR_DAY) {
                return res.status(429).json({ error: 'You already have requests waiting - wait for a reply.' });
            }
        }
        if (waiting.length >= MAX_WAITING) return res.status(429).json({ error: `${owner.name} has too many unanswered requests right now - try again later.` });
        if (overlaps(held(waiting, loaded.user), start.getTime(), endMs)) {
            return res.status(409).json({ error: 'Someone just requested that time - please pick another.' });
        }

        await db.runAsync(
            `INSERT INTO booking_requests (owner_id, name, email, note, startISO, endISO, visitorNet) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [owner.id, name, email, note, start.toISOString(), new Date(endMs).toISOString(), from]);
        res.json({ message: `Request sent to ${owner.name}. It isn't booked until they reply to ${email}.` });
        });
    }));
};
