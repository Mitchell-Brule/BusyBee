// Run: node test-booking.js - booking page settings, confirmations, cancelling
// and the data backup. Starts its own server on a throwaway database.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { checkPrefs, readPrefs, DEFAULTS } = require('./bookingPrefs');
const { wallClock } = require('./tz');

const PORT = 3700 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `busybee-booking-${Date.now()}.db`);
const BASE = `http://localhost:${PORT}`;
const HOUR = 3600000, DAY = 24 * HOUR;
const ZONE = 'America/Los_Angeles';

async function api(method, url, token, body) {
    const res = await fetch(BASE + url, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text, headers: res.headers };
}

let passed = 0;
async function t(name, fn) {
    try { await fn(); passed++; console.log('ok  -', name); }
    catch (e) { console.error('FAIL -', name, '\n   ', e.message); process.exitCode = 1; }
}
const local = (iso) => {
    const d = new Date(wallClock(Date.parse(iso), ZONE));
    return { day: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
};

(async () => {
    await t('settings: defaults match the old link, bad values are refused', async () => {
        assert.deepStrictEqual(readPrefs(null), { ...DEFAULTS });
        assert.deepStrictEqual(readPrefs('{not json'), { ...DEFAULTS });
        assert.deepStrictEqual(readPrefs('{"days":[]}'), { ...DEFAULTS });
        assert.deepStrictEqual([DEFAULTS.startMin, DEFAULTS.endMin, DEFAULTS.noticeHours, DEFAULTS.daysAhead], [540, 1080, 2, 10]);
        for (const bad of [{ days: [] }, { days: [7] }, { durations: [17] }, { durations: [] }, { startMin: 601 },
            { startMin: 600, endMin: 600 }, { startMin: 600, endMin: 630, durations: [60] }, { noticeHours: 3 },
            { daysAhead: 0 }, { daysAhead: 61 }, { daysAhead: 2.5 }, { startMin: '540' }]) {
            assert.ok(checkPrefs(bad).error, JSON.stringify(bad));
        }
        const ok = checkPrefs({ days: [5, 1, 1], message: 'a\r\nb', location: 'x'.repeat(400), extra: 1 }).prefs;
        assert.deepStrictEqual(ok.days, [1, 5]);
        assert.strictEqual(ok.message, 'a b');
        assert.strictEqual(ok.location.length, 200);
        assert.ok(!('extra' in ok));
    });

    const server = spawn(process.execPath, ['index.js'], {
        cwd: __dirname,
        env: { ...process.env, PORT: String(PORT), DB_PATH: DB, JWT_SECRET: 'test-secret' },
        stdio: 'ignore'
    });
    try {
        for (let i = 0; i < 50; i++) {
            try { if ((await fetch(BASE + '/api/status')).ok) break; } catch (_) {}
            await new Promise(r => setTimeout(r, 200));
        }
        const mk = async (email, name) => {
            const r = await api('POST', '/api/auth/signup', null, { email, password: 'testpass123', name, timezone: ZONE });
            assert.ok(r.json.token, JSON.stringify(r.json));
            return { token: r.json.token, id: r.json.user.id };
        };
        const owner = await mk('own@t.com', 'Olive');
        const other = await mk('oth@t.com', 'Otto');
        const link = (await api('POST', '/api/booking-link', owner.token)).json.token;
        const page = (q = '') => api('GET', `/api/public/${link}/slots${q}`);
        const ask = (startISO, durationMin, email = 'g@x.com', extra = {}) =>
            api('POST', `/api/public/${link}/request`, null, { name: 'Gina', email, startISO, durationMin, ...extra });

        const before = (await page()).json;
        const prefs = {
            days: [2, 4], startMin: 600, endMin: 720, noticeHours: 48, daysAhead: 21, durations: [45, 60],
            message: 'Quick intro call', location: 'https://meet.example/olive'
        };
        await t('settings: only the owner changes them, and errors say why', async () => {
            assert.strictEqual((await api('PUT', '/api/booking-settings', null, prefs)).status, 401);
            const bad = await api('PUT', '/api/booking-settings', owner.token, { ...prefs, days: [] });
            assert.strictEqual(bad.status, 400);
            assert.match(bad.json.error, /day/);
            assert.strictEqual((await api('PUT', '/api/booking-settings', owner.token, prefs)).status, 200);
            assert.deepStrictEqual((await api('GET', '/api/booking-link', owner.token)).json.prefs, prefs);
            assert.deepStrictEqual((await api('GET', '/api/booking-link', other.token)).json.prefs.days, DEFAULTS.days);
        });

        let slots;
        await t('visitor page offers only the chosen days, hours, lengths and notice', async () => {
            assert.strictEqual(before.days, 10);
            const r = await page('?duration=30&days=60');
            slots = r.json.slots;
            assert.strictEqual(r.json.durationMin, 45, 'a length not offered falls back to one that is');
            assert.deepStrictEqual(r.json.durations, [45, 60]);
            assert.strictEqual(r.json.days, 21);
            assert.strictEqual(r.json.message, 'Quick intro call');
            assert.ok(!r.text.includes('meet.example'), 'the meeting place leaked');
            assert.ok(slots.length > 0);
            for (const s of slots) {
                const a = local(s.startISO), b = local(s.endISO);
                assert.ok([2, 4].includes(a.day), 'day ' + a.day);
                assert.ok(a.min >= 600 && b.min <= 720, `time ${a.min}-${b.min}`);
                assert.ok(Date.parse(s.startISO) >= Date.now() + 48 * HOUR - 60000, 'inside the notice period');
                assert.ok(Date.parse(s.startISO) <= Date.now() + 24 * DAY, 'too far ahead');
            }
            assert.ok(Date.parse(slots[slots.length - 1].startISO) > Date.now() + 15 * DAY, 'far days missing');
        });

        await t('requests outside the settings are refused', async () => {
            const good = Date.parse(slots[0].startISO);
            assert.strictEqual((await ask(slots[0].startISO, 30)).status, 409, 'length not offered');
            assert.strictEqual((await ask(new Date(good + DAY).toISOString(), 45)).status, 409, 'wrong weekday');
            assert.strictEqual((await ask(new Date(good + 3 * HOUR).toISOString(), 45)).status, 409, 'outside hours');
            assert.strictEqual((await ask(new Date(good + 35 * DAY).toISOString(), 45)).status, 409, 'too far ahead');
        });

        let id;
        await t('accept: confirmation carries the meeting place; upcoming lists it', async () => {
            assert.strictEqual((await ask(slots[0].startISO, 45, 'g@x.com', { note: 'About; pins, and\nmore' })).status, 200);
            const list = (await api('GET', '/api/booking-requests', owner.token)).json;
            assert.strictEqual(list.upcoming.length, 0);
            id = list.requests[0].id;
            assert.strictEqual((await api('GET', `/api/booking-requests/${id}/invite.ics`, owner.token)).status, 404, 'not confirmed yet');
            const done = (await api('POST', `/api/booking-requests/${id}/respond`, owner.token, { response: 'accepted' })).json;
            assert.strictEqual(done.location, prefs.location);
            const after = (await api('GET', '/api/booking-requests', owner.token)).json;
            assert.strictEqual(after.requests.length, 0);
            assert.deepStrictEqual(after.upcoming.map(u => [u.id, u.location]), [[id, prefs.location]]);
        });

        await t('invite file: right time and place, only for the owner', async () => {
            const r = await api('GET', `/api/booking-requests/${id}/invite.ics`, owner.token);
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /text\/calendar/);
            const stamp = slots[0].startISO.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
            assert.ok(r.text.includes('DTSTART:' + stamp), r.text);
            assert.ok(r.text.includes('LOCATION:https://meet.example/olive'));
            assert.ok(r.text.includes('SUMMARY:Olive and Gina'));
            assert.ok(r.text.includes('DESCRIPTION:About\\; pins\\, and more'), r.text);
            assert.strictEqual((await api('GET', `/api/booking-requests/${id}/invite.ics`, other.token)).status, 404);
            assert.strictEqual((await api('GET', `/api/booking-requests/${id}/invite.ics`)).status, 401);
        });

        await t('backup: holds my data, no password or link secret, nobody else\'s', async () => {
            await api('POST', '/api/events', owner.token, { summary: 'Dentist', startISO: '2027-01-05T18:00:00Z', endISO: '2027-01-05T19:00:00Z' });
            await api('POST', '/api/events', other.token, { summary: 'OttoSecret', startISO: '2027-01-05T18:00:00Z', endISO: '2027-01-05T19:00:00Z' });
            await api('POST', '/api/blocks', owner.token, { type: 'sleep', label: 'Sleep', startMinutes: 1380, endMinutes: 420, days: ['Mon'] });
            const r = await api('GET', '/api/account/export', owner.token);
            assert.strictEqual(r.status, 200, r.text);
            assert.match(r.headers.get('content-disposition'), /busybee-backup\.json/);
            const f = r.json;
            assert.strictEqual(f.account.email, 'own@t.com');
            assert.ok(f.events.some(e => e.summary === 'Dentist'));
            assert.ok(f.routine.some(b => b.label === 'Sleep'), JSON.stringify(f.routine));
            assert.strictEqual(f.bookings.length, 1);
            assert.strictEqual(f.bookingPage.location, prefs.location);
            assert.ok(!/passwordHash|\$2[aby]\$|shareToken/.test(r.text) && !r.text.includes(link));
            assert.ok(!r.text.includes('OttoSecret') && !r.text.includes('oth@t.com'));
            assert.strictEqual((await api('GET', '/api/account/export')).status, 401);
        });

        await t('cancel: frees the time, only the owner, only once', async () => {
            assert.ok(!(await page('?duration=45')).json.slots.some(s => s.startISO === slots[0].startISO));
            assert.strictEqual((await api('POST', `/api/booking-requests/${id}/cancel`, other.token)).status, 404);
            const r = await api('POST', `/api/booking-requests/${id}/cancel`, owner.token);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.json.status, 'cancelled');
            assert.strictEqual(r.json.email, 'g@x.com');
            assert.strictEqual((await api('POST', `/api/booking-requests/${id}/cancel`, owner.token)).status, 404);
            assert.ok(!(await api('GET', '/api/my-events', owner.token)).json.events.some(e => e.source === 'booking:' + id));
            assert.ok((await page('?duration=45')).json.slots.some(s => s.startISO === slots[0].startISO), 'time not offered again');
            assert.strictEqual((await api('GET', '/api/booking-requests', owner.token)).json.upcoming.length, 0);
        });

        await t('a changed setting applies to a visitor who already has the page open', async () => {
            await api('PUT', '/api/booking-settings', owner.token, { ...prefs, days: [1] });
            assert.strictEqual((await ask(slots[0].startISO, 45, 'late@x.com')).status, 409);
        });
    } finally {
        server.kill();
        setTimeout(() => { try { fs.unlinkSync(DB); } catch (_) {} }, 500);
    }
    console.log(`\n${passed} booking tests passed`);
})();
