// Run: node test-refine.js   (privacy, time zones, calendar import, input
// checks, booking safety and UI escaping; uses its own server + throwaway DB)
// APP_DIR=<folder> points the same checks at another copy of the app.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const APP = path.resolve(process.env.APP_DIR || __dirname);
const PORT = 3800 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `busybee-refine-${process.pid}-${Date.now()}.db`);
const BASE = `http://localhost:${PORT}`;
const HOUR = 3600000, DAY = 24 * HOUR;
const ALL = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const appRequire = (name) => require(path.join(APP, name));

async function api(method, url, token, body, raw) {
    const headers = token ? { authorization: 'Bearer ' + token } : {};
    if (!(body instanceof FormData)) headers['content-type'] = 'application/json';
    const res = await fetch(BASE + url, { method, headers, body: raw !== undefined ? raw : body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, json, text };
}
function fileForm(field, name, content) {
    const f = new FormData();
    f.append(field, new Blob([content]), name);
    return f;
}
const icsStamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const calendar = (...events) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events.flatMap((e, i) => ['BEGIN:VEVENT', `UID:t${i}-${e[0].length}@x`, ...e, 'END:VEVENT']), 'END:VCALENDAR'].join('\r\n');

let passed = 0, failed = 0;
async function t(name, fn) {
    try { await fn(); passed++; console.log('ok  -', name); }
    catch (e) { failed++; console.error('FAIL -', name, '\n    ', String(e.message).split('\n')[0]); process.exitCode = 1; }
}

// Loads the browser scripts into a bare sandbox with a stand-in DOM, so the
// HTML they build can be inspected without a browser.
function loadUi(responses) {
    const elements = {};
    const element = (id) => elements[id] || (elements[id] = {
        id, innerHTML: '', innerText: '', value: '', hidden: false, dataset: {}, options: [],
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        querySelectorAll: () => [], appendChild() {}, addEventListener() {}
    });
    const ctx = {
        console, URL, Date, Intl, setTimeout: () => 0, setInterval: () => 0, clearInterval() {},
        location: { protocol: 'http:', origin: 'http://localhost:3000', reload() {} },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        document: { getElementById: element, addEventListener() {}, querySelectorAll: () => [], createElement: () => element('_new' + Math.random()) }
    };
    vm.createContext(ctx);
    for (const f of ['app.js', 'plan.js']) vm.runInContext(fs.readFileSync(path.join(APP, 'public', f), 'utf8'), ctx);
    ctx.apiFetch = async (url) => {
        const key = Object.keys(responses).find(k => url.startsWith(k));
        return key ? responses[key] : { incoming: [], outgoing: [] };
    };
    return { ctx, element };
}

(async () => {
    // ------------------------------------------------------------ pure logic
    const EVIL = '<img src=x onerror=alert(1)>';

    await t('time zones: results do not depend on the server computer clock', async () => {
        const { busyIntervals } = appRequire('scheduling.js');
        const before = process.env.TZ;
        try {
            // 02:30 does not exist in Vancouver on 8 Mar 2026 but is a normal
            // time in Tokyo; a Vancouver-hosted server must not shift it.
            process.env.TZ = 'America/Vancouver';
            const user = { timezone: 'Asia/Tokyo', customBlocks: [{ label: 'x', startMinutes: 150, endMinutes: 180, days: ALL, enabled: true }] };
            const out = busyIntervals(user, Date.parse('2026-03-07T15:00:00Z'), Date.parse('2026-03-08T14:00:00Z'));
            assert.strictEqual(new Date(out[0].start).toISOString(), '2026-03-07T17:30:00.000Z');
        } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
    });
    await t('time zones: sleep block keeps wall-clock times across both DST changes', async () => {
        const { busyIntervals } = appRequire('scheduling.js');
        const user = { timezone: 'America/Los_Angeles', customBlocks: [{ label: 's', startMinutes: 1380, endMinutes: 420, days: ALL, enabled: true }] };
        const spring = busyIntervals(user, Date.parse('2027-03-14T08:00:00Z'), Date.parse('2027-03-14T12:00:00Z'))[0];
        assert.deepStrictEqual([spring.start, spring.end].map(v => new Date(v).toISOString()), ['2027-03-14T07:00:00.000Z', '2027-03-14T14:00:00.000Z']);
        const fall = busyIntervals(user, Date.parse('2026-11-01T07:00:00Z'), Date.parse('2026-11-01T12:00:00Z'))[0];
        assert.deepStrictEqual([fall.start, fall.end].map(v => new Date(v).toISOString()), ['2026-11-01T06:00:00.000Z', '2026-11-01T15:00:00.000Z']);
    });
    await t('suggestions start on :00/:30 local time in a +5:45 zone', async () => {
        const { suggestTimes } = appRequire('scheduling.js');
        const from = Date.parse('2026-06-01T00:00:00Z');
        const u = { timezone: 'Asia/Kathmandu', customBlocks: [], outlookBlocks: [] };
        const out = suggestTimes([u], { fromMs: from, toMs: from + 3 * DAY, durationMin: 60 });
        assert.ok(out.length);
        for (const s of out) assert.ok([0, 30].includes((new Date(s.start).getUTCMinutes() + 45) % 60), new Date(s.start).toISOString());
    });
    await t('status: back-to-back commitments count as one busy stretch', async () => {
        const { computeStatus } = appRequire('availability.js');
        const user = {
            timezone: 'UTC', bufferBefore: 0, bufferAfter: 0, customBlocks: [],
            outlookBlocks: [
                { summary: 'First', startISO: '2026-06-01T10:00:00Z', endISO: '2026-06-01T11:00:00Z' },
                { summary: 'Second', startISO: '2026-06-01T11:00:00Z', endISO: '2026-06-01T12:00:00Z' }]
        };
        const s = computeStatus(user, new Date('2026-06-01T10:50:00Z'));
        assert.strictEqual(s.status, 'Busy');
        assert.strictEqual(s.reason, 'First');
        assert.strictEqual(s.validUntil.toISOString(), '2026-06-01T12:00:00.000Z');
    });

    await t('calendar import: repeats with no time zone stay at the same local hour after the clocks change', async () => {
        const { parseCalendar } = appRequire('icsImport.js');
        const out = parseCalendar(calendar(
            ['SUMMARY:Class', 'DTSTART:20261025T100000', 'DTEND:20261025T110000', 'RRULE:FREQ=WEEKLY;COUNT=2'],
            ['SUMMARY:Weekend', 'DTSTART;VALUE=DATE:20261101', 'DTEND;VALUE=DATE:20261103']),
            'America/Los_Angeles', Date.parse('2026-10-20T00:00:00Z')).events.map(e => e.startISO.slice(0, 16) + ' ' + e.endISO.slice(0, 16));
        assert.deepStrictEqual(out, ['2026-10-25T17:00 2026-10-25T18:00', '2026-11-01T18:00 2026-11-01T19:00', '2026-11-01T07:00 2026-11-03T08:00']);
    });

    await t('British Columbia: no clock change after Nov 2026 (routine, calendar import, Outlook zone name)', async () => {
        const { busyIntervals } = appRequire('scheduling.js');
        const user = { timezone: 'America/Vancouver', customBlocks: [{ label: 'n', startMinutes: 540, endMinutes: 600, days: ALL, enabled: true }] };
        const startOn = (d) => new Date(busyIntervals(user, Date.parse(d + 'T12:00:00Z'), Date.parse(d + 'T22:00:00Z'))[0].start).toISOString().slice(0, 16);
        assert.strictEqual(startOn('2026-12-07'), '2026-12-07T16:00');
        assert.strictEqual(startOn('2027-07-05'), '2027-07-05T16:00');
        assert.strictEqual(startOn('2026-01-05'), '2026-01-05T17:00', 'older dates keep the old rule');
        const { parseCalendar } = appRequire('icsImport.js');
        const at = (zone, stamp) => ['SUMMARY:x', 'DTSTART;TZID=' + zone + ':' + stamp, 'DURATION:PT1H'];
        const out = parseCalendar(calendar(at('America/Vancouver', '20261207T100000'), at('America/Vancouver', '20260105T100000'),
            at('British Columbia Standard Time', '20261208T100000'),
            [...at('America/Vancouver', '20261019T100000'), 'RRULE:FREQ=WEEKLY;INTERVAL=4;COUNT=2']), 'America/Vancouver', Date.parse('2026-10-01T00:00:00Z')).events.map(e => e.startISO.slice(0, 16)).sort();
        assert.deepStrictEqual(out, ['2026-01-05T18:00', '2026-10-19T17:00', '2026-11-16T17:00', '2026-12-07T17:00', '2026-12-08T17:00']);
    });

    await t('calendar import: an Outlook "Pacific Standard Time" file for a BC owner is flagged, other files are not', async () => {
        const { parseCalendar } = appRequire('icsImport.js');
        const ev = (zone) => ['SUMMARY:Class', 'DTSTART;TZID=' + zone + ':20261207T140000', 'DURATION:PT1H'];
        const now = Date.parse('2026-12-01T00:00:00Z');
        assert.strictEqual(parseCalendar(calendar(ev('Pacific Standard Time')), 'America/Vancouver', now).pacificNamed, true);
        assert.strictEqual(parseCalendar(calendar(ev('America/Vancouver')), 'America/Vancouver', now).pacificNamed, false);
        assert.strictEqual(parseCalendar(calendar(ev('Pacific Standard Time')), 'America/Los_Angeles', now).pacificNamed, false);
    });

    await t('calendar import: one bad entry does not sink the file; time-zone definitions are left alone', async () => {
        const { parseCalendar } = appRequire('icsImport.js');
        const zone = ['BEGIN:VCALENDAR', 'BEGIN:VTIMEZONE', 'TZID:Customized Time Zone', 'BEGIN:STANDARD', 'TZOFFSETFROM:-0800', 'TZOFFSETTO:-0800', 'DTSTART:19700101T000000', 'END:STANDARD', 'END:VTIMEZONE',
            'BEGIN:VEVENT', 'UID:z1', 'SUMMARY:Bad', 'DTSTART:garbage', 'DTEND:junk', 'END:VEVENT',
            'BEGIN:VEVENT', 'UID:z2', 'SUMMARY:Good', 'DTSTART;TZID=Customized Time Zone:20261201T100000', 'DTEND;TZID=Customized Time Zone:20261201T110000', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
        const out = parseCalendar(zone, 'Asia/Tokyo', Date.parse('2026-11-29T00:00:00Z'));
        assert.deepStrictEqual(out.events.map(e => e.summary + ' ' + e.startISO.slice(0, 16)), ['Good 2026-12-01T18:00']);
    });

    // ------------------------------------------------------------ browser code
    await t('UI: names from other people are shown as text, never as HTML', async () => {
        const friend = { id: 'f', name: EVIL, timezone: 'UTC', phone: null, localTime: '1', availability: { status: 'Busy', validUntil: '2030-01-01T00:00:00Z', reason: EVIL } };
        const { ctx, element } = loadUi({ '/api/friends/requests': { incoming: [], outgoing: [] }, '/api/friends': { friends: [friend] }, '/api/calendar-sources': { sources: [{ source: EVIL, count: 1 }] }, '/api/blocks': { blocks: [{ id: 1, label: EVIL, startMinutes: 0, endMinutes: 60, days: ['Mon'], enabled: true }] } });
        await ctx.refreshFriends();
        await ctx.renderCalendarSources();
        await ctx.renderBlocks();
        ctx.showDayDetail('Tue Jun 02 2026', [{ id: 1, summary: EVIL, source: 'booking:1', startISO: '2026-06-02T18:00:00Z', endISO: '2026-06-02T19:00:00Z' }]);
        for (const id of ['friendsList', 'sourceList', 'blockList', 'calDetail']) {
            assert.ok(element(id).innerHTML.length > 20, id + ' not rendered');
            assert.ok(!element(id).innerHTML.includes('<img'), 'raw HTML in ' + id);
        }
    });
    await t('UI: a multi-day event shows on every day it covers', async () => {
        const { ctx } = loadUi({ '/api/my-events': { events: [{ id: 1, summary: 'Trip', source: 'manual', startISO: new Date(2026, 5, 1, 9).toISOString(), endISO: new Date(2026, 5, 4, 17).toISOString() }] } });
        ctx.renderCalendarGrid = () => {};
        await ctx.fetchImportedEvents();
        assert.strictEqual(ctx.eventsOn(new Date(2026, 5, 3).toDateString()).length, 1);
        assert.strictEqual(ctx.eventsOn(new Date(2026, 5, 5).toDateString()).length, 0);
    });

    await t('reminders still show on the page when notifications throw', async () => {
        const { ctx, element } = loadUi({ '/api/reminders/check': { ready: [{ targetId: 'f', name: 'Bo', status: 'Available' }] }, '/api/friends': { friends: [] } });
        ctx.window = { Notification: true };
        vm.runInContext("var Notification = function () { throw new TypeError('Illegal constructor'); }; Notification.permission = 'granted';", ctx);
        await ctx.checkReminders();
        assert.match(element('addFriendMsg').innerText, /Bo is free now/);
    });

    // ------------------------------------------------------------ server
    const server = spawn(process.execPath, ['index.js'], {
        cwd: APP,
        env: { ...process.env, PORT: String(PORT), DB_PATH: DB, JWT_SECRET: 'test-secret' },
        stdio: 'ignore'
    });
    try {
        for (let i = 0; i < 50; i++) {
            try { if ((await fetch(BASE + '/api/status')).ok) break; } catch (_) {}
            await new Promise(r => setTimeout(r, 200));
        }
        const mk = async (email, name, tz = 'America/Vancouver') => {
            const r = await api('POST', '/api/auth/signup', null, { email, password: 'testpass123', name, timezone: tz });
            assert.ok(r.json.token, r.text);
            return { token: r.json.token, id: r.json.user.id, email };
        };
        const befriend = async (x, y) => { await api('POST', '/api/friends', x.token, { query: y.email }); await api('POST', '/api/friends', y.token, { query: x.email }); };
        const a = await mk('a@t.com', 'Alice');
        const b = await mk('b@t.com', 'Bob');
        await befriend(a, b);
        const now = Date.now();

        await t('privacy: friends see busy + end time, never the event title', async () => {
            await api('POST', '/api/events', b.token, { summary: 'Therapy appointment', startISO: new Date(now - HOUR).toISOString(), endISO: new Date(now + HOUR).toISOString() });
            const seen = await api('GET', '/api/friends', a.token);
            assert.strictEqual(seen.json.friends[0].availability.status, 'Busy');
            assert.ok(seen.json.friends[0].availability.validUntil);
            assert.ok(!seen.text.includes('Therapy'), 'title visible to friend');
            assert.ok((await api('GET', '/api/me/status', b.token)).text.includes('Therapy'), 'owner should still see it');
        });
        await t('privacy: contact import by phone does not reveal the email address', async () => {
            const hidden = await mk('private.address@t.com', 'Pia');
            await api('PATCH', '/api/account', hidden.token, { phone: '250 555 0199' });
            const r = await api('POST', '/api/contacts/import', a.token, fileForm('contacts', 'c.vcf', 'BEGIN:VCARD\r\nFN:P\r\nTEL:+1 (250) 555-0199\r\nEND:VCARD\r\n'));
            assert.strictEqual(r.json.matched.length, 1, r.text);
            assert.ok(!r.text.includes('private.address'), 'email leaked');
        });
        await t('contact import reads iCloud-style "item1.EMAIL" lines', async () => {
            const r = await api('POST', '/api/contacts/import', a.token, fileForm('contacts', 'c.vcf', 'BEGIN:VCARD\r\nFN:B\r\nitem1.EMAIL;type=INTERNET:b@t.com\r\nEND:VCARD\r\n'));
            assert.strictEqual(r.json.matched.length, 1, r.text);
        });
        await t('login returns the saved phone number (so Settings cannot wipe it)', async () => {
            await api('PATCH', '/api/account', a.token, { phone: '250-555-0100' });
            const r = await api('POST', '/api/auth/login', null, { email: 'a@t.com', password: 'testpass123' });
            assert.strictEqual(r.json.user.phone, '2505550100');
        });
        await t('a made-up time zone is refused and cannot break friend lists', async () => {
            const s = await api('POST', '/api/auth/signup', null, { email: 'z@t.com', password: 'testpass123', name: 'Z', timezone: 'Mars/Base' });
            assert.strictEqual(s.status, 400);
            assert.strictEqual((await api('PATCH', '/api/account', b.token, { timezone: 'Mars/Base' })).status, 400);
            assert.strictEqual((await api('GET', '/api/friends', a.token)).status, 200);
        });
        await t('routine blocks and grace periods reject junk', async () => {
            const good = { label: 'x', startMinutes: 600, endMinutes: 660, days: ['Mon'] };
            for (const bad of [{ startMinutes: null }, { days: ['Funday'] }, { bufferBeforeMinutes: -5 }, { bufferAfterMinutes: 1e12 }, { endMinutes: 600 }]) {
                assert.strictEqual((await api('POST', '/api/blocks', a.token, { ...good, ...bad })).status, 400, JSON.stringify(bad));
            }
            assert.strictEqual((await api('POST', '/api/update-buffers', a.token, { bufferBefore: 1e12, bufferAfter: 0 })).status, 400);
        });
        await t('broken requests get a short error, not a stack trace', async () => {
            const r = await api('POST', '/api/auth/login', null, null, '{"email":');
            assert.strictEqual(r.status, 400);
            assert.ok(r.json.error && !r.text.includes('node_modules'), r.text.slice(0, 80));
            const big = await api('POST', '/api/upload-ics', a.token, fileForm('calendar', 'big.ics', 'x'.repeat(6 * 1024 * 1024)));
            assert.strictEqual(big.status, 413);
        });

        // -------------------------------------------------------- calendars
        const cal = await mk('cal@t.com', 'Cal');
        const upload = (content, name = 'school.ics') => api('POST', '/api/upload-ics', cal.token, fileForm('calendar', name, content));
        const events = async () => (await api('GET', '/api/my-events', cal.token)).json.events;
        const first = new Date(now - 14 * DAY); first.setUTCHours(18, 0, 0, 0);
        const plus = (d, h = 0) => icsStamp(new Date(first.getTime() + d * DAY + h * HOUR));
        await t('calendar import: weekly events repeat into the future, minus deleted dates', async () => {
            const r = await upload(calendar(
                ['SUMMARY;LANGUAGE=en-US:Weekly class', `DTSTART:${plus(0)}`, `DTEND:${plus(0, 1)}`, 'RRULE:FREQ=WEEKLY;COUNT=10', `EXDATE:${plus(28)}`],
                ['SUMMARY:Dropped', 'STATUS:CANCELLED', `DTSTART:${plus(20)}`, `DTEND:${plus(20, 1)}`],
                ['SUMMARY:Birthday', 'TRANSP:TRANSPARENT', `DTSTART:${plus(21)}`, `DTEND:${plus(21, 1)}`]));
            assert.strictEqual(r.status, 200, r.text);
            const list = await events();
            assert.strictEqual(list.length, 9, `got ${list.length}: ${r.text}`);
            assert.ok(list.every(e => e.summary === 'Weekly class'), JSON.stringify(list[0]));
            assert.ok(list.some(e => Date.parse(e.startISO) > now + 30 * DAY));
        });
        await t('calendar import: all-day events use the owner\'s time zone', async () => {
            await api('PATCH', '/api/account', cal.token, { timezone: 'Asia/Tokyo' });
            await upload(calendar(['SUMMARY:Away', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270111']), 'away.ics');
            const away = (await events()).find(e => e.summary === 'Away');
            assert.strictEqual(away.startISO, '2027-01-09T15:00:00.000Z');
            assert.strictEqual(away.endISO, '2027-01-10T15:00:00.000Z');
        });
        await t('calendar import: a broken file leaves the earlier import alone', async () => {
            const n = (await events()).length;
            const r = await upload('<html>Sign in to download</html>');
            assert.strictEqual(r.status, 400);
            assert.strictEqual((await events()).length, n);
        });
        await t('calendar import: a file named manual.ics cannot replace hand-added events', async () => {
            await api('POST', '/api/events', cal.token, { summary: 'Mine', startISO: new Date(now + DAY).toISOString(), endISO: new Date(now + DAY + HOUR).toISOString() });
            await upload(calendar(['SUMMARY:Other', `DTSTART:${plus(30)}`, `DTEND:${plus(30, 1)}`]), 'manual.ics');
            assert.ok((await events()).some(e => e.summary === 'Mine'));
        });

        // -------------------------------------------------------- plans
        const soon = new Date(now + 2 * DAY); soon.setUTCMinutes(0, 0, 0);
        const planBody = (ids, start = soon) => ({ title: 'Climb', startISO: start.toISOString(), endISO: new Date(start.getTime() + HOUR).toISOString(), inviteIds: ids });
        await t('plans cannot be proposed in the past', async () => {
            assert.strictEqual((await api('POST', '/api/plans', a.token, planBody([b.id], new Date(now - 3 * DAY)))).status, 400);
        });
        await t('plans are not listed as calendars and cannot be deleted as one', async () => {
            const p = await api('POST', '/api/plans', a.token, planBody([b.id]));
            const sources = await api('GET', '/api/calendar-sources', a.token);
            assert.ok(!sources.text.includes('plan:'), sources.text);
            assert.strictEqual((await api('DELETE', `/api/calendar-sources/plan:${p.json.id}`, a.token)).status, 400);
        });
        await t('removing a contact also removes them from plans and groups', async () => {
            const c = await mk('c@t.com', 'Cy');
            await befriend(a, c);
            await api('POST', '/api/groups', a.token, { name: 'G', memberIds: [b.id, c.id] });
            const p = await api('POST', '/api/plans', a.token, planBody([c.id], new Date(soon.getTime() + DAY)));
            await api('POST', `/api/plans/${p.json.id}/respond`, c.token, { response: 'accepted' });
            await api('DELETE', `/api/friends/${c.id}`, a.token);
            assert.strictEqual((await api('GET', '/api/plans', c.token)).json.plans.length, 0);
            assert.ok(!(await api('GET', '/api/my-events', c.token)).text.includes('plan:'));
            assert.deepStrictEqual((await api('GET', '/api/groups', a.token)).json.groups[0].memberIds, [b.id]);
        });
        await t('weekly plans: same clock time each week; one answer or cancel covers the series', async () => {
            const h = await mk('h@t.com', 'Hal', 'America/Los_Angeles');
            const i = await mk('i@t.com', 'Ivy', 'America/Los_Angeles');
            await befriend(h, i);
            // Next Monday-ish at 10:00 local, then 11 more weeks (crosses a
            // clock change whenever the run of dates does).
            const { wallClock, wallToUtc } = appRequire('tz.js');
            const zone = 'America/Los_Angeles';
            const wall = (Math.floor(wallClock(Date.now(), zone) / DAY) + 3) * DAY + 10 * HOUR;
            const start = new Date(wallToUtc(wall, zone));
            const bad = await api('POST', '/api/plans', h.token, { ...planBody([i.id], start), repeatWeeks: 500 });
            assert.strictEqual(bad.status, 400);
            const p = await api('POST', '/api/plans', h.token, { ...planBody([i.id], start), repeatWeeks: 12 });
            assert.strictEqual(p.status, 200, p.text);
            let seen = (await api('GET', '/api/plans', i.token)).json.plans;
            assert.strictEqual(seen.length, 1, 'one card per series');
            assert.strictEqual(seen[0].repeat.count, 12);
            await api('POST', `/api/plans/${seen[0].id}/respond`, i.token, { response: 'accepted' });
            const mine = JSON.parse((await api('GET', '/api/my-events', i.token)).text).events;
            assert.strictEqual(mine.length, 12);
            const hours = new Set(mine.map(e => new Date(e.startISO).toLocaleString('en-US', { timeZone: zone, hour: 'numeric', hour12: false })));
            assert.deepStrictEqual([...hours], ['10']);
            await api('DELETE', `/api/plans/${p.json.id}`, h.token);
            assert.strictEqual((await api('GET', '/api/my-events', i.token)).json.events.length, 0);
            assert.strictEqual((await api('GET', '/api/plans', i.token)).json.plans.length, 0);
        });
        await t('week view gives clock positions that survive a daylight-saving day', async () => {
            const w = await mk('w@t.com', 'Wes', 'America/Los_Angeles');
            await api('POST', '/api/blocks', w.token, { label: 'Nine', startMinutes: 540, endMinutes: 600, days: ALL, bufferBeforeMinutes: 0, bufferAfterMinutes: 0 });
            const { wallClock } = appRequire('tz.js');
            const today = Math.floor(wallClock(Date.now(), 'America/Los_Angeles') / DAY);
            const target = Date.parse('2027-03-14T00:00:00Z') / DAY;
            const offset = Math.floor((target - today) / 7);
            if (offset > 52 || offset < -26) return; // outside what the week view serves
            const r = await api('GET', `/api/schedule/week?offset=${offset}`, w.token);
            const dst = r.json.days.find(d => d.label.includes('Mar 14'));
            assert.ok(dst, 'day not in range');
            assert.deepStrictEqual([dst.blocks[0].startMin, dst.blocks[0].endMin], [540, 600]);
        });

        // -------------------------------------------------------- booking
        await t('only this computer can claim the old local profile or use demo logins', async () => {
            const lan = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
            if (!lan) return console.log('      (no network card - skipped)');
            const freshDb = DB + '.lan';
            const port = PORT + 100;
            const other = spawn(process.execPath, ['index.js'], { cwd: APP, env: { ...process.env, PORT: String(port), DB_PATH: freshDb, JWT_SECRET: 'x' }, stdio: 'ignore' });
            try {
                const remote = `http://${lan.address}:${port}`;
                for (let i = 0; i < 50; i++) {
                    try { if ((await fetch(remote + '/api/status')).ok) break; } catch (_) {}
                    await new Promise(r => setTimeout(r, 200));
                }
                const post = async (base, url, body) => {
                    const res = await fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
                    return { status: res.status, json: await res.json() };
                };
                const who = (email) => ({ email, password: 'testpass123', name: 'N', timezone: 'UTC' });
                const stranger = await post(remote, '/api/auth/signup', who('lan@t.com'));
                assert.strictEqual(stranger.status, 200);
                assert.notStrictEqual(stranger.json.user.id, 'user-1', 'a network visitor took the local profile');
                assert.strictEqual((await post(remote, '/api/auth/login', { email: 'rocky@example.com', password: 'busybee123' })).status, 403);
                const local = `http://127.0.0.1:${port}`;
                assert.strictEqual((await post(local, '/api/auth/signup', who('me@t.com'))).json.user.id, 'user-1');
                assert.strictEqual((await post(local, '/api/auth/login', { email: 'rocky@example.com', password: 'busybee123' })).status, 200);
            } finally {
                other.kill();
                setTimeout(() => { try { fs.unlinkSync(freshDb); } catch (_) {} }, 300);
                await new Promise(r => setTimeout(r, 600));
            }
        });

        const o = await mk('o@t.com', 'Owner');
        const link = (await api('POST', '/api/booking-link', o.token)).json.token;
        const slots = async () => (await api('GET', `/api/public/${link}/slots?duration=60&days=5`)).json.slots;
        const offered = await slots();
        const ask = (startISO, extra = {}) => api('POST', `/api/public/${link}/request`, null, { name: 'V', email: 'v@x.com', durationMin: 60, startISO, ...extra });
        await t('booking: two visitors asking at the same moment get one yes', async () => {
            const [x, y] = await Promise.all([ask(offered[0].startISO), ask(offered[0].startISO, { email: 'w@x.com' })]);
            assert.deepStrictEqual([x.status, y.status].sort(), [200, 409]);
        });
        await t('booking: overlapping and already-requested times are not offered', async () => {
            const taken = Date.parse(offered[0].startISO);
            assert.ok((await slots()).every(s => Date.parse(s.startISO) >= taken + HOUR || Date.parse(s.endISO) <= taken), 'taken time still offered');
            assert.strictEqual((await ask(new Date(taken + HOUR / 2).toISOString(), { email: 'q@x.com' })).status, 409);
        });
        await t('booking: far-future requests are refused', async () => {
            const far = new Date(Date.parse(offered[1].startISO) + 364 * DAY);
            assert.strictEqual((await ask(far.toISOString(), { email: 'far@x.com' })).status, 409);
        });
        await t('booking: line breaks are stripped from visitor text; accept says who to email', async () => {
            const last = offered[offered.length - 1].startISO;
            const r = await ask(last, { name: 'Eve\r\nBEGIN:VEVENT', email: 'eve@x.com' });
            assert.strictEqual(r.status, 200, r.text);
            const list = (await api('GET', '/api/booking-requests', o.token)).json.requests;
            const eve = list.find(q => q.email === 'eve@x.com');
            assert.ok(!/[\r\n]/.test(eve.name));
            const done = await api('POST', `/api/booking-requests/${eve.id}/respond`, o.token, { response: 'accepted' });
            assert.strictEqual(done.json.startISO, last);
        });

        await t('next-free says Do Not Disturb instead of "free now"', async () => {
            const d = await mk('dnd@t.com', 'Dee');
            await befriend(a, d);
            await api('POST', '/api/dnd', d.token, { dnd: true });
            assert.strictEqual((await api('GET', `/api/schedule/next-free?id=${d.id}`, a.token)).json.dnd, true);
        });
        await t('booking: a flood of requests is capped', async () => {
            const f = await mk('flood@t.com', 'Flo');
            const token = (await api('POST', '/api/booking-link', f.token)).json.token;
            const open = (await api('GET', `/api/public/${token}/slots?duration=30&days=10`)).json.slots;
            // The per-visitor limit (10 an hour) is already partly used by the
            // tests above, so fill the queue straight in the database.
            const sqlite = appRequire('node_modules/sqlite3');
            const handle = new sqlite.Database(DB);
            for (let i = 0; i < 25; i++) {
                const s = open[i].startISO;
                await new Promise((res, rej) => handle.run(
                    `INSERT INTO booking_requests (owner_id, name, email, startISO, endISO) VALUES (?, 'x', ?, ?, ?)`,
                    [f.id, `x${i}@x.com`, s, new Date(Date.parse(s) + 30 * 60000).toISOString()], (e) => e ? rej(e) : res()));
            }
            await new Promise(res => handle.close(res));
            const r = await api('POST', `/api/public/${token}/request`, null, { name: 'V', email: 'n@x.com', durationMin: 30, startISO: open[30].startISO });
            assert.strictEqual(r.status, 429, r.text);
        });

        await t('other websites cannot call the API from the browser; the extension can', async () => {
            const preflight = async (origin) => (await fetch(BASE + '/api/auth/login', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } })).headers.get('access-control-allow-origin');
            assert.strictEqual(await preflight('https://evil.example'), null);
            assert.strictEqual(await preflight('chrome-extension://abcdefgh'), 'chrome-extension://abcdefgh');
        });

        await t('login: repeated wrong passwords get blocked', async () => {
            let last;
            for (let i = 0; i < 25; i++) last = await api('POST', '/api/auth/login', null, { email: 'a@t.com', password: 'wrong-password' });
            assert.strictEqual(last.status, 429);
        });
    } finally {
        server.kill();
        setTimeout(() => { try { fs.unlinkSync(DB); } catch (_) {} }, 500);
    }
    console.log(`\n${passed} passed, ${failed} failed`);
})();
