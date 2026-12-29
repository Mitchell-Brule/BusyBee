// scheduleRoutes.js - scheduling endpoints: find-a-time, heatmap, my week,
// next-free, saved groups and plans (propose / accept / decline).
// Only free/busy is ever shared between people - never event titles.
const { findCommonSlots, suggestTimes, overlapGrid, busyIntervals, invert } = require('./scheduling');

const { areFriends } = require('./friends');
const { DAY_MS, effectiveZone, wallClock, wallToUtc, dayNumber } = require('./tz');
const { cleanText, parseDate } = require('./validate');

module.exports = function registerScheduleRoutes(app, { db, requireAuth, asyncRoute, loadUserModel }) {

    // ---- helpers ---------------------------------------------------------
    function fmtLocal(ms, tz) {
        return new Date(ms).toLocaleString('en-US', {
            timeZone: effectiveZone(tz, ms), weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
        });
    }

    function clampInt(v, def, min, max) {
        const n = parseInt(v, 10);
        if (!Number.isFinite(n)) return def;
        return Math.min(max, Math.max(min, n));
    }

    function parseOpts(q) {
        const days = clampInt(q.days, 7, 1, 30);
        const fromMs = Math.ceil(Date.now() / 60000) * 60000;
        return {
            fromMs,
            toMs: fromMs + days * DAY_MS,
            durationMin: clampInt(q.duration, 60, 15, 12 * 60),
            windowStartMin: clampInt(q.winStart, 540, 0, 1439),
            windowEndMin: clampInt(q.winEnd, 1320, 1, 1440),
            stepMin: clampInt(q.step, 30, 15, 120),
            limit: clampInt(q.limit, 8, 1, 30),
            perDay: clampInt(q.perDay, 2, 1, 10),
            days
        };
    }

    // Everyone requested must be the caller or one of the caller's contacts.
    async function loadGroup(userId, idsCsv) {
        const ids = String(idsCsv || '').split(',').map(s => s.trim()).filter(Boolean);
        const wanted = [...new Set(ids)].filter(id => id !== userId);
        if (wanted.length > 30) throw Object.assign(new Error('Too many people.'), { status: 400 });
        const users = [];
        const me = await loadUserModel(userId);
        if (!me) throw Object.assign(new Error('User not found.'), { status: 404 });
        users.push(me.user);
        for (const id of wanted) {
            const link = await areFriends(db, userId, id);
            if (!link) throw Object.assign(new Error('You can only schedule with your contacts.'), { status: 403 });
            const loaded = await loadUserModel(id);
            if (loaded) users.push(loaded.user);
        }
        return users;
    }

    const wrap = (handler) => asyncRoute(async (req, res) => {
        try { await handler(req, res); }
        catch (err) {
            if (err.status) return res.status(err.status).json({ error: err.message });
            throw err;
        }
    });

    // ---- find a time -------------------------------------------------------
    app.get('/api/schedule/find-time', requireAuth, wrap(async (req, res) => {
        const users = await loadGroup(req.userId, req.query.with);
        if (users.length < 2) return res.status(400).json({ error: 'Pick at least one person to schedule with.' });
        const opts = parseOpts(req.query);
        if (opts.windowEndMin <= opts.windowStartMin) return res.status(400).json({ error: 'The daily window must end after it starts.' });

        const suggestions = suggestTimes(users, opts).map(s => ({
            startISO: new Date(s.start).toISOString(),
            endISO: new Date(s.end).toISOString(),
            local: Object.fromEntries(users.map(u => [u.id, fmtLocal(s.start, u.timezone)]))
        }));
        const slots = findCommonSlots(users, opts).map(f => ({
            startISO: new Date(f.start).toISOString(),
            endISO: new Date(f.end).toISOString(),
            minutes: Math.round((f.end - f.start) / 60000)
        }));
        // Nothing works for everyone: say who is the bottleneck, i.e. who
        // could be left out to make a time appear.
        let blockers = [];
        if (!suggestions.length && users.length > 2) {
            for (const u of users) {
                if (u.id === req.userId) continue;
                const rest = users.filter(x => x.id !== u.id);
                const n = suggestTimes(rest, { ...opts, limit: 50, perDay: 50 }).length;
                if (n > 0) blockers.push({ id: u.id, name: u.name, timesWithout: n });
            }
            blockers.sort((a, b) => b.timesWithout - a.timesWithout);
        }
        res.json({
            participants: users.map(u => ({ id: u.id, name: u.name, timezone: u.timezone })),
            durationMin: opts.durationMin,
            suggestions,
            slots,
            blockers
        });
    }));

    // ---- overlap heatmap ----------------------------------------------------
    app.get('/api/schedule/heatmap', requireAuth, wrap(async (req, res) => {
        const users = await loadGroup(req.userId, req.query.with);
        const opts = parseOpts({ ...req.query, days: req.query.days || 7 });
        const bucketMin = [30, 60, 120].includes(parseInt(req.query.bucket, 10)) ? parseInt(req.query.bucket, 10) : 60;
        const me = users[0];
        // Align the grid to wall-clock bucket boundaries in the viewer's zone
        // (so cells read 9:00, 10:00... not 8:51, 9:51...).
        const wall = wallClock(opts.fromMs, me.timezone);
        const gridFrom = opts.fromMs - (wall % (bucketMin * 60000));
        const cells = overlapGrid(users, gridFrom, opts.toMs, bucketMin).map(c => ({
            startISO: new Date(c.start).toISOString(), free: c.free, total: c.total
        }));
        res.json({ timezone: me.timezone, bucketMin, participants: users.map(u => ({ id: u.id, name: u.name })), cells });
    }));

    // ---- my week (own data, with labels) --------------------------------------
    app.get('/api/schedule/week', requireAuth, wrap(async (req, res) => {
        const loaded = await loadUserModel(req.userId);
        if (!loaded) return res.status(404).json({ error: 'User not found.' });
        const { user } = loaded;
        const offset = clampInt(req.query.offset, 0, -26, 52);
        // Start of today in the user's zone, shifted by whole weeks.
        const tz = user.timezone;
        const firstDay = dayNumber(Date.now(), tz) + offset * 7;
        const dayStart = (i) => wallToUtc((firstDay + i) * DAY_MS, tz);
        // Position on a 24-hour clock face, so bars line up with the hour
        // ticks even on 23- and 25-hour daylight-saving days.
        const clockMinute = (ms, s, e) => ms <= s ? 0 : ms >= e ? 1440 : Math.floor((wallClock(ms, tz) % DAY_MS) / 60000);
        const days = [];
        const busyAll = busyIntervals(user, dayStart(0) - DAY_MS, dayStart(7) + DAY_MS);
        for (let i = 0; i < 7; i++) {
            const s = dayStart(i), e = dayStart(i + 1);
            const blocks = busyAll
                .filter(b => b.end > s && b.start < e)
                .map(b => ({
                    startISO: new Date(Math.max(b.start, s)).toISOString(), endISO: new Date(Math.min(b.end, e)).toISOString(), label: b.label,
                    startMin: clockMinute(b.start, s, e), endMin: clockMinute(b.end, s, e)
                }));
            const free = invert(busyAll.filter(b => b.end > s && b.start < e), s, e)
                .map(f => ({ startISO: new Date(f.start).toISOString(), endISO: new Date(f.end).toISOString() }));
            const freeMinutes = free.reduce((sum, f) => sum + (new Date(f.endISO) - new Date(f.startISO)) / 60000, 0);
            days.push({
                dayStartISO: new Date(s).toISOString(),
                label: new Date(s + 12 * 3600000).toLocaleDateString('en-US', { timeZone: effectiveZone(tz, s), weekday: 'short', month: 'short', day: 'numeric' }),
                blocks, free, freeMinutes: Math.round(freeMinutes)
            });
        }
        res.json({ timezone: tz, days });
    }));

    // ---- my free times as plain text, to paste into a message -------------------
    // For people who don't use BusyBee. Times are rounded inwards to quarter
    // hours so nothing busy is ever offered. No event titles.
    app.get('/api/schedule/free-text', requireAuth, wrap(async (req, res) => {
        const loaded = await loadUserModel(req.userId);
        if (!loaded) return res.status(404).json({ error: 'User not found.' });
        const { user } = loaded;
        const tz = user.timezone;
        const days = clampInt(req.query.days, 7, 1, 30);
        const from = clampInt(req.query.from, 540, 0, 1439);
        const to = clampInt(req.query.to, 1020, 1, 1440);
        const minutes = clampInt(req.query.minutes, 30, 15, 12 * 60);
        const weekends = req.query.weekends === '1';
        if (to <= from) return res.status(400).json({ error: 'The end of the day must be after the start.' });

        const now = Date.now();
        const QUARTER = 15 * 60000;
        const firstDay = dayNumber(now, tz);
        const at = (day, min) => wallToUtc(day * DAY_MS + min * 60000, tz);
        const busy = busyIntervals(user, now - DAY_MS, at(firstDay + days, 1440));
        const clock = (ms) => new Date(ms).toLocaleTimeString('en-US', { timeZone: effectiveZone(tz, ms), hour: 'numeric', minute: '2-digit' });
        const lines = [];
        for (let day = firstDay; day < firstDay + days; day++) {
            const weekday = new Date(day * DAY_MS).getUTCDay();
            if (!weekends && (weekday === 0 || weekday === 6)) continue;
            const start = Math.max(at(day, from), now), end = at(day, to);
            if (end <= start) continue;
            const free = invert(busy.filter(b => b.end > start && b.start < end), start, end)
                .map(f => ({ start: Math.ceil(f.start / QUARTER) * QUARTER, end: Math.floor(f.end / QUARTER) * QUARTER }))
                .filter(f => f.end - f.start >= minutes * 60000);
            if (!free.length) continue;
            const label = new Date(at(day, 720)).toLocaleDateString('en-US', { timeZone: effectiveZone(tz, at(day, 720)), weekday: 'short', month: 'short', day: 'numeric' });
            lines.push(`${label}: ${free.map(f => `${clock(f.start)} to ${clock(f.end)}`).join(', ')}`);
        }
        const zone = tz.split('/').pop().replace(/_/g, ' ');
        res.json({
            text: lines.length ? `I'm free (${zone} time):\n${lines.join('\n')}` : '',
            nothingOnFile: !user.customBlocks.length && !user.outlookBlocks.length
        });
    }));

    // ---- when is this person next free for N minutes? ---------------------------
    app.get('/api/schedule/next-free', requireAuth, wrap(async (req, res) => {
        const id = String(req.query.id || '');
        const need = clampInt(req.query.minutes, 30, 5, 600);
        if (id !== req.userId) {
            const link = await areFriends(db, req.userId, id);
            if (!link) return res.status(403).json({ error: 'Not in your contacts.' });
        }
        const loaded = await loadUserModel(id);
        if (!loaded) return res.status(404).json({ error: 'User not found.' });
        const from = Date.now(), to = from + 14 * DAY_MS;
        const free = invert(busyIntervals(loaded.user, from, to), from, to).find(f => f.end - f.start >= need * 60000);
        // Do Not Disturb is a "right now" switch: say so rather than "free now".
        const dnd = Boolean(loaded.user.manualOverride);
        if (!free) return res.json({ found: false, dnd });
        res.json({
            found: true,
            dnd,
            startISO: new Date(free.start).toISOString(),
            endISO: new Date(free.end).toISOString(),
            local: fmtLocal(free.start, loaded.user.timezone),
            nowFree: free.start <= from + 60000
        });
    }));

    // ---- saved groups ---------------------------------------------------------------
    app.get('/api/groups', requireAuth, wrap(async (req, res) => {
        const groups = await db.allAsync(`SELECT id, name FROM groups WHERE user_id = ? ORDER BY name`, [req.userId]);
        for (const g of groups) {
            const rows = await db.allAsync(`SELECT friend_id FROM group_members WHERE group_id = ?`, [g.id]);
            g.memberIds = rows.map(r => r.friend_id);
        }
        res.json({ groups });
    }));

    app.post('/api/groups', requireAuth, wrap(async (req, res) => {
        const name = cleanText(req.body.name, 40);
        const memberIds = Array.isArray(req.body.memberIds) ? [...new Set(req.body.memberIds.map(String))] : [];
        if (memberIds.length > 30) return res.status(400).json({ error: 'A group can have up to 30 people.' });
        if (!name) return res.status(400).json({ error: 'Group name is required.' });
        if (!memberIds.length) return res.status(400).json({ error: 'Pick at least one person.' });
        for (const id of memberIds) {
            const link = await areFriends(db, req.userId, id);
            if (!link) return res.status(403).json({ error: 'Groups can only contain your contacts.' });
        }
        const existing = await db.getAsync(`SELECT id FROM groups WHERE user_id = ? AND name = ?`, [req.userId, name]);
        let gid;
        if (existing) {
            gid = existing.id;
            await db.runAsync(`DELETE FROM group_members WHERE group_id = ?`, [gid]);
        } else {
            gid = (await db.runAsync(`INSERT INTO groups (user_id, name) VALUES (?, ?)`, [req.userId, name])).lastID;
        }
        for (const id of memberIds) await db.runAsync(`INSERT INTO group_members (group_id, friend_id) VALUES (?, ?)`, [gid, id]);
        res.json({ id: gid, message: existing ? 'Group updated.' : 'Group saved.' });
    }));

    app.delete('/api/groups/:id', requireAuth, wrap(async (req, res) => {
        const g = await db.getAsync(`SELECT id FROM groups WHERE id = ? AND user_id = ?`, [req.params.id, req.userId]);
        if (!g) return res.status(404).json({ error: 'Group not found.' });
        await db.runAsync(`DELETE FROM group_members WHERE group_id = ?`, [g.id]);
        await db.runAsync(`DELETE FROM groups WHERE id = ?`, [g.id]);
        res.json({ message: 'Deleted.' });
    }));

    // ---- plans ---------------------------------------------------------------------------
    async function addPlanEvent(userId, plan) {
        await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source = ?`, [userId, 'plan:' + plan.id]);
        await db.runAsync(
            `INSERT INTO imported_events (user_id, summary, startISO, endISO, source) VALUES (?, ?, ?, ?, ?)`,
            [userId, plan.title, plan.startISO, plan.endISO, 'plan:' + plan.id]
        );
    }
    async function removePlanEvents(planId, userId = null) {
        if (userId) await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source = ?`, [userId, 'plan:' + planId]);
        else await db.runAsync(`DELETE FROM imported_events WHERE source = ?`, ['plan:' + planId]);
    }

    // The plan itself, or every not-yet-finished date of its weekly series.
    async function upcomingDates(plan) {
        if (!plan.series_id) return [plan];
        return db.allAsync(`SELECT * FROM plans WHERE series_id = ? AND status = 'open' AND endISO > ?`,
            [plan.series_id, new Date().toISOString()]);
    }

    app.post('/api/plans', requireAuth, wrap(async (req, res) => {
        const title = cleanText(req.body.title, 80);
        const note = cleanText(req.body.note, 300);
        const start = parseDate(req.body.startISO), end = parseDate(req.body.endISO);
        const inviteIds = Array.isArray(req.body.inviteIds) ? [...new Set(req.body.inviteIds.map(String))].filter(i => i !== req.userId) : [];
        if (!title) return res.status(400).json({ error: 'Give the plan a title.' });
        if (!start || !end || end <= start) return res.status(400).json({ error: 'Invalid start/end time.' });
        if (start.getTime() < Date.now() - 5 * 60000) return res.status(400).json({ error: 'That time has already passed - pick a later one.' });
        if (end - start > 14 * DAY_MS || start.getTime() > Date.now() + 730 * DAY_MS) return res.status(400).json({ error: 'Pick a plan within the next two years, no longer than two weeks.' });
        if (!inviteIds.length) return res.status(400).json({ error: 'Invite at least one person.' });
        if (inviteIds.length > 30) return res.status(400).json({ error: 'Too many people.' });
        for (const id of inviteIds) {
            const link = await areFriends(db, req.userId, id);
            if (!link) return res.status(403).json({ error: 'You can only invite your contacts.' });
        }
        const weeks = req.body.repeatWeeks === undefined ? 1 : Number(req.body.repeatWeeks);
        if (!Number.isInteger(weeks) || weeks < 1 || weeks > 12) return res.status(400).json({ error: 'A plan can repeat weekly for up to 12 weeks.' });
        if (weeks > 1 && end - start > DAY_MS) return res.status(400).json({ error: 'Only plans shorter than a day can repeat.' });

        // Same clock time each week in the creator's zone, across clock changes.
        const people = await loadGroup(req.userId, inviteIds.join(','));
        const tz = people[0].timezone;
        const wall = wallClock(start.getTime(), tz);
        let planId = null, busyWeeks = 0;
        for (let k = 0; k < weeks; k++) {
            const s = k === 0 ? start.getTime() : wallToUtc(wall + k * 7 * DAY_MS, tz);
            const e = s + (end - start);
            if (weeks > 1 && people.some(u => busyIntervals(u, s, e).length)) busyWeeks++;
            const startISO = new Date(s).toISOString(), endISO = new Date(e).toISOString();
            const id = (await db.runAsync(
                `INSERT INTO plans (creator_id, title, startISO, endISO, note, series_id) VALUES (?, ?, ?, ?, ?, ?)`,
                [req.userId, title, startISO, endISO, note, planId]
            )).lastID;
            if (k === 0) {
                planId = id;
                if (weeks > 1) await db.runAsync(`UPDATE plans SET series_id = ? WHERE id = ?`, [id, id]);
            }
            await db.runAsync(`INSERT INTO plan_invites (plan_id, user_id, response) VALUES (?, ?, 'accepted')`, [id, req.userId]);
            await addPlanEvent(req.userId, { id, title, startISO, endISO });
            for (const other of inviteIds) await db.runAsync(`INSERT INTO plan_invites (plan_id, user_id, response) VALUES (?, ?, 'pending')`, [id, other]);
        }
        const heads = busyWeeks ? ` Heads up: someone is busy on ${busyWeeks} of the ${weeks} weeks.` : '';
        res.json({ id: planId, message: 'Plan sent! 🐝' + heads });
    }));

    app.get('/api/plans', requireAuth, wrap(async (req, res) => {
        const rows = await db.allAsync(
            `SELECT p.* FROM plans p JOIN plan_invites i ON i.plan_id = p.id
             WHERE i.user_id = ? AND p.status = 'open' AND p.endISO > ? ORDER BY p.startISO ASC`,
            [req.userId, new Date().toISOString()]
        );
        const me = await loadUserModel(req.userId);
        const plans = [];
        const series = new Map(); // series id -> the card for its next date
        const busyFor = (p) => busyIntervals(me.user, Date.parse(p.startISO), Date.parse(p.endISO)).length > 0;
        for (const p of rows) {
            const card = p.series_id && series.get(p.series_id);
            if (card) { // a later date of a weekly plan: fold it into the first
                card.repeat.count++;
                card.repeat.lastISO = p.startISO;
                if (card.myResponse === 'pending' && me && busyFor(p)) { card.conflict = true; card.repeat.conflicts++; }
                continue;
            }
            const invites = await db.allAsync(
                `SELECT i.user_id AS id, i.response, u.name FROM plan_invites i JOIN users u ON u.id = i.user_id WHERE i.plan_id = ?`, [p.id]);
            const mine = invites.find(i => i.id === req.userId);
            const creator = await db.getAsync(`SELECT name FROM users WHERE id = ?`, [p.creator_id]);
            let conflict = false;
            if (mine && mine.response === 'pending' && me) conflict = busyFor(p);
            const entry = {
                id: p.id, title: p.title, note: p.note, startISO: p.startISO, endISO: p.endISO,
                creatorId: p.creator_id, creatorName: creator ? creator.name : '?',
                isCreator: p.creator_id === req.userId,
                myResponse: mine ? mine.response : null,
                conflict,
                invites,
                repeat: p.series_id ? { count: 1, lastISO: p.startISO, conflicts: conflict ? 1 : 0 } : null
            };
            if (p.series_id) series.set(p.series_id, entry);
            plans.push(entry);
        }
        res.json({ plans });
    }));

    app.post('/api/plans/:id/respond', requireAuth, wrap(async (req, res) => {
        const response = req.body.response;
        if (!['accepted', 'declined'].includes(response)) return res.status(400).json({ error: "response must be 'accepted' or 'declined'." });
        const plan = await db.getAsync(`SELECT * FROM plans WHERE id = ? AND status = 'open'`, [req.params.id]);
        const invite = plan && await db.getAsync(`SELECT * FROM plan_invites WHERE plan_id = ? AND user_id = ?`, [plan.id, req.userId]);
        if (!invite) return res.status(404).json({ error: 'Plan not found.' });
        if (plan.creator_id === req.userId) return res.status(400).json({ error: 'You created this plan - cancel it instead.' });
        // One answer covers every date still to come in a weekly plan.
        for (const p of await upcomingDates(plan)) {
            const change = await db.runAsync(`UPDATE plan_invites SET response = ? WHERE plan_id = ? AND user_id = ?`, [response, p.id, req.userId]);
            if (!change.changes) continue;
            if (response === 'accepted') await addPlanEvent(req.userId, p);
            else await removePlanEvents(p.id, req.userId);
        }
        res.json({ message: response === 'accepted' ? "You're in! 🐝" : 'Declined.' });
    }));

    app.delete('/api/plans/:id', requireAuth, wrap(async (req, res) => {
        const plan = await db.getAsync(`SELECT * FROM plans WHERE id = ? AND creator_id = ?`, [req.params.id, req.userId]);
        if (!plan) return res.status(404).json({ error: 'Plan not found.' });
        for (const p of await upcomingDates(plan)) {
            await db.runAsync(`UPDATE plans SET status = 'cancelled' WHERE id = ?`, [p.id]);
            await removePlanEvents(p.id);
        }
        res.json({ message: 'Plan cancelled.' });
    }));

    // ---- .ics export of upcoming plans and bookings -------------------------------------
    app.get('/api/schedule/export.ics', requireAuth, wrap(async (req, res) => {
        const rows = await db.allAsync(
            `SELECT id, summary, startISO, endISO, source FROM imported_events
             WHERE user_id = ? AND (source LIKE 'plan:%' OR source LIKE 'booking:%') AND endISO > ? ORDER BY startISO`,
            [req.userId, new Date().toISOString()]);
        const events = rows.map(r => ({ uid: 'busybee-' + r.source.replace(':', '-') + '-' + req.userId, summary: r.summary, startISO: r.startISO, endISO: r.endISO }));
        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="busybee-plans.ics"');
        res.send(require('./ics').buildIcs(events));
    }));
};
