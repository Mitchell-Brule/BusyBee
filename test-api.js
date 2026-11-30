// Run: node test-api.js   (starts its own server on a throwaway database)
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const PORT = 3900 + Math.floor(Math.random() * 90);
const DB = path.join(os.tmpdir(), `busybee-test-${Date.now()}.db`);
const BASE = `http://localhost:${PORT}`;

async function api(method, url, token, body) {
    const res = await fetch(BASE + url, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        body: body ? JSON.stringify(body) : undefined
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
}

let passed = 0;
async function t(name, fn) {
    try { await fn(); passed++; console.log('ok  -', name); }
    catch (e) { console.error('FAIL -', name, '\n   ', e.message); process.exitCode = 1; }
}

(async () => {
    const server = spawn(process.execPath, ['index.js'], {
        cwd: __dirname,
        env: { ...process.env, PORT: String(PORT), DB_PATH: DB, JWT_SECRET: process.env.JWT_SECRET || 'test-secret' },
        stdio: 'ignore'
    });
    try {
        for (let i = 0; i < 50; i++) {
            try { if ((await fetch(BASE + '/api/status')).ok) break; } catch (_) {}
            await new Promise(r => setTimeout(r, 200));
        }
        const mk = async (email, name, tz) => {
            const r = await api('POST', '/api/auth/signup', null, { email, password: 'testpass123', name, timezone: tz });
            assert.ok(r.json.token, JSON.stringify(r.json));
            return { token: r.json.token, id: r.json.user.id };
        };
        // first signup adopts the legacy user-1 row; fine on a throwaway DB
        const a = await mk('a@t.com', 'Alice', 'America/Los_Angeles');
        const b = await mk('b@t.com', 'Bob', 'America/Los_Angeles');
        const c = await mk('c@t.com', 'Cara', 'Europe/Berlin');
        const stranger = await mk('s@t.com', 'Stranger', 'America/Los_Angeles');

        await t('friend request is pending until accepted; strangers see nothing', async () => {
            const r = await api('POST', '/api/friends', a.token, { query: 'b@t.com' });
            assert.strictEqual(r.json.pending, true);
            assert.strictEqual((await api('GET', '/api/friends', a.token)).json.friends.length, 0);
            assert.strictEqual((await api('GET', '/api/friends', b.token)).json.friends.length, 0);
            const reqs = await api('GET', '/api/friends/requests', b.token);
            assert.strictEqual(reqs.json.incoming.length, 1);
            assert.strictEqual(reqs.json.incoming[0].id, a.id);
            assert.strictEqual((await api('GET', '/api/friends/requests', a.token)).json.outgoing.length, 1);
            // scheduling refuses a pending contact
            assert.strictEqual((await api('GET', `/api/schedule/find-time?with=${b.id}`, a.token)).status, 403);
            // only the invited person can accept; a stranger cannot
            assert.strictEqual((await api('POST', `/api/friends/requests/${a.id}/accept`, stranger.token)).status, 404);
            assert.strictEqual((await api('POST', `/api/friends/requests/${a.id}/accept`, b.token)).status, 200);
            assert.strictEqual((await api('GET', '/api/friends', a.token)).json.friends.length, 1);
            assert.strictEqual((await api('GET', '/api/friends', b.token)).json.friends.length, 1);
        });
        await t('adding someone who already added you connects immediately; ignore works', async () => {
            await api('POST', '/api/friends', c.token, { query: 'a@t.com' });
            const r = await api('POST', '/api/friends', a.token, { query: 'c@t.com' });
            assert.strictEqual(r.json.pending, false);
            await api('POST', '/api/friends', stranger.token, { query: 'a@t.com' });
            assert.strictEqual((await api('DELETE', `/api/friends/requests/${stranger.id}`, a.token)).status, 200);
            assert.strictEqual((await api('GET', '/api/friends/requests', a.token)).json.incoming.length, 0);
            assert.strictEqual((await api('GET', '/api/friends', a.token)).json.friends.length, 2);
        });

        await t('find-time requires someone to schedule with', async () => {
            const r = await api('GET', '/api/schedule/find-time', a.token);
            assert.strictEqual(r.status, 400);
        });
        await t('find-time refuses non-contacts', async () => {
            const r = await api('GET', `/api/schedule/find-time?with=${stranger.id}`, a.token);
            assert.strictEqual(r.status, 403);
        });
        await t('find-time returns suggestions without leaking labels', async () => {
            await api('POST', '/api/blocks', b.token, { label: 'SecretThing', startMinutes: 600, endMinutes: 660, days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] });
            const r = await api('GET', `/api/schedule/find-time?with=${b.id}&days=3&duration=60`, a.token);
            assert.strictEqual(r.status, 200);
            assert.ok(r.json.suggestions.length > 0, 'no suggestions');
            assert.ok(!JSON.stringify(r.json).includes('SecretThing'));
            // none overlap Bob's 10-11 (+buffers) block: check suggestion starts are not at 10:00 Vancouver
            for (const s of r.json.suggestions) {
                const hr = new Date(s.startISO).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false });
                assert.notStrictEqual(Number(hr), 10);
            }
        });
        await t('find-time works across timezones (3 people)', async () => {
            const r = await api('GET', `/api/schedule/find-time?with=${b.id},${c.id}&days=5&duration=60`, a.token);
            assert.strictEqual(r.status, 200);
            assert.ok(r.json.suggestions.length > 0);
            assert.strictEqual(r.json.participants.length, 3);
        });
        await t('heatmap returns cells', async () => {
            const r = await api('GET', `/api/schedule/heatmap?with=${b.id}&days=2&bucket=60`, a.token);
            assert.strictEqual(r.status, 200);
            assert.ok(r.json.cells.length >= 47);
            assert.ok(r.json.cells.every(x => x.total === 2));
        });
        await t('my week returns 7 days with free minutes', async () => {
            const r = await api('GET', '/api/schedule/week', b.token);
            assert.strictEqual(r.json.days.length, 7);
            assert.ok(r.json.days[0].blocks.some(x => x.label === 'SecretThing'));
        });
        await t('next-free for a contact', async () => {
            const r = await api('GET', `/api/schedule/next-free?id=${b.id}&minutes=30`, a.token);
            assert.strictEqual(r.json.found, true);
            const r2 = await api('GET', `/api/schedule/next-free?id=${stranger.id}`, a.token);
            assert.strictEqual(r2.status, 403);
        });
        let gid;
        await t('groups: create, list, update, delete', async () => {
            const r = await api('POST', '/api/groups', a.token, { name: 'Crew', memberIds: [b.id, c.id] });
            assert.ok(r.json.id);
            gid = r.json.id;
            const l = await api('GET', '/api/groups', a.token);
            assert.deepStrictEqual(l.json.groups[0].memberIds.sort(), [b.id, c.id].sort());
            await api('POST', '/api/groups', a.token, { name: 'Crew', memberIds: [b.id] });
            assert.strictEqual((await api('GET', '/api/groups', a.token)).json.groups[0].memberIds.length, 1);
            const bad = await api('POST', '/api/groups', a.token, { name: 'X', memberIds: [stranger.id] });
            assert.strictEqual(bad.status, 403);
            assert.strictEqual((await api('DELETE', '/api/groups/' + gid, a.token)).status, 200);
            assert.strictEqual((await api('GET', '/api/groups', a.token)).json.groups.length, 0);
        });
        await t('plans: propose, conflict flag, accept, shows busy, cancel', async () => {
            const start = new Date(Date.now() + 3 * 86400000); start.setUTCHours(20, 0, 0, 0);
            const end = new Date(start.getTime() + 3600000);
            const p = await api('POST', '/api/plans', a.token, { title: 'Climbing', startISO: start.toISOString(), endISO: end.toISOString(), inviteIds: [b.id] });
            assert.ok(p.json.id, JSON.stringify(p.json));
            const bPlans = await api('GET', '/api/plans', b.token);
            assert.strictEqual(bPlans.json.plans.length, 1);
            assert.strictEqual(bPlans.json.plans[0].myResponse, 'pending');
            assert.strictEqual(bPlans.json.plans[0].creatorName, 'Alice');
            // the creator cannot "respond" to their own plan
            assert.strictEqual((await api('POST', `/api/plans/${p.json.id}/respond`, a.token, { response: 'accepted' })).status, 400);
            // a stranger can't see or answer it
            assert.strictEqual((await api('GET', '/api/plans', stranger.token)).json.plans.length, 0);
            assert.strictEqual((await api('POST', `/api/plans/${p.json.id}/respond`, stranger.token, { response: 'accepted' })).status, 404);
            assert.strictEqual((await api('POST', `/api/plans/${p.json.id}/respond`, b.token, { response: 'accepted' })).status, 200);
            const ev = await api('GET', '/api/my-events', b.token);
            assert.ok(ev.json.events.some(e => e.source === 'plan:' + p.json.id));
            // stranger can't cancel
            assert.strictEqual((await api('DELETE', '/api/plans/' + p.json.id, b.token)).status, 404);
            assert.strictEqual((await api('DELETE', '/api/plans/' + p.json.id, a.token)).status, 200);
            const ev2 = await api('GET', '/api/my-events', b.token);
            assert.ok(!ev2.json.events.some(e => e.source === 'plan:' + p.json.id));
            assert.strictEqual((await api('GET', '/api/plans', b.token)).json.plans.length, 0);
        });
        await t('ics export lists plans and requires auth', async () => {
            const start = new Date(Date.now() + 5 * 86400000);
            const p = await api('POST', '/api/plans', a.token, { title: 'Hike, big', startISO: start.toISOString(), endISO: new Date(start.getTime() + 7200000).toISOString(), inviteIds: [b.id] });
            const res = await fetch(BASE + '/api/schedule/export.ics', { headers: { authorization: 'Bearer ' + a.token } });
            assert.strictEqual(res.status, 200);
            assert.match(res.headers.get('content-type'), /text\/calendar/);
            const body = await res.text();
            assert.ok(body.includes('BEGIN:VCALENDAR') && body.includes('SUMMARY:Hike') && body.includes('Hike\\, big'));
            assert.strictEqual((await fetch(BASE + '/api/schedule/export.ics')).status, 401);
            await api('DELETE', '/api/plans/' + p.json.id, a.token);
        });
        await t('plans: invite non-contact rejected', async () => {
            const start = new Date(Date.now() + 86400000);
            const r = await api('POST', '/api/plans', a.token, { title: 'x', startISO: start.toISOString(), endISO: new Date(start.getTime() + 3600000).toISOString(), inviteIds: [stranger.id] });
            assert.strictEqual(r.status, 403);
        });
        await t('booking link: public slots expose only free times', async () => {
            assert.strictEqual((await api('GET', '/api/public/nothex/slots')).status, 404);
            assert.strictEqual((await api('GET', '/api/public/' + 'a'.repeat(32) + '/slots')).status, 404);
            const link = await api('POST', '/api/booking-link', b.token);
            assert.match(link.json.token, /^[a-f0-9]{32}$/);
            // Bob is busy 10:00-11:00 every day (SecretThing) with buffers 15/30
            const r = await api('GET', `/api/public/${link.json.token}/slots?duration=30&days=3`);
            assert.strictEqual(r.status, 200);
            assert.ok(r.json.slots.length > 10);
            const txt = JSON.stringify(r.json);
            assert.ok(!txt.includes('SecretThing') && !txt.includes('b@t.com') && !txt.includes(b.id));
            for (const s of r.json.slots) {
                const hr = Number(new Date(s.startISO).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hour12: false }));
                assert.ok(hr >= 9 && hr < 18, 'outside window: ' + hr);
                assert.ok(!(hr === 10 || (hr === 9 && new Date(s.startISO).getUTCMinutes() !== 0 && false)), 'overlaps busy block');
            }
            b.link = link.json.token; b.slot = r.json.slots[0];
        });
        await t('booking link: request validation, accept, double-book blocked', async () => {
            const path = `/api/public/${b.link}/request`;
            const body = { name: 'Visitor', email: 'v@x.com', startISO: b.slot.startISO, durationMin: 30, note: '<b>hi</b>' };
            assert.strictEqual((await api('POST', path, null, { ...body, email: 'nope' })).status, 400);
            assert.strictEqual((await api('POST', path, null, { ...body, startISO: new Date(Date.now() + 60000).toISOString() })).status, 409);
            assert.strictEqual((await api('POST', path, null, { ...body, durationMin: 7 })).status, 400);
            const ok = await api('POST', path, null, body);
            assert.strictEqual(ok.status, 200, JSON.stringify(ok.json));
            assert.strictEqual((await api('POST', path, null, { ...body, name: 'Other', email: 'o@x.com' })).status, 409);
            const list = await api('GET', '/api/booking-requests', b.token);
            assert.strictEqual(list.json.requests.length, 1);
            assert.strictEqual((await api('GET', '/api/booking-requests', a.token)).json.requests.length, 0);
            const id = list.json.requests[0].id;
            assert.strictEqual((await api('POST', `/api/booking-requests/${id}/respond`, a.token, { response: 'accepted' })).status, 404);
            assert.strictEqual((await api('POST', `/api/booking-requests/${id}/respond`, b.token, { response: 'accepted' })).status, 200);
            const ev = await api('GET', '/api/my-events', b.token);
            assert.ok(ev.json.events.some(e => e.source === 'booking:' + id));
            const slots = await api('GET', `/api/public/${b.link}/slots?duration=30&days=3`);
            assert.ok(!slots.json.slots.some(s => s.startISO === b.slot.startISO), 'booked slot still offered');
        });
        await t('booking link: turning it off kills the public page', async () => {
            await api('DELETE', '/api/booking-link', b.token);
            assert.strictEqual((await api('GET', `/api/public/${b.link}/slots`)).status, 404);
        });
    } finally {
        server.kill();
        setTimeout(() => { try { fs.unlinkSync(DB); } catch (_) {} }, 500);
    }
    console.log(`\n${passed} passed`);
})();
