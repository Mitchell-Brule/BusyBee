// Run: node test-online.js - what a stranger can do over Wi-Fi or a tunnel.
// Starts its own servers on throwaway databases. A tunnel is imitated the way
// cloudflared and Tailscale reach the app: from this computer, with a public
// host name and the visitor's address added to X-Forwarded-For.
const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const assert = require('assert');

const APP = path.resolve(process.env.APP_DIR || __dirname);
const PUBLIC_HOST = 'quiet-bee.trycloudflare.com';
const DAY = 86400000;
const lan = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);

function call(port, method, url, { token, body, headers = {}, raw, via = '127.0.0.1' } = {}) {
    const data = raw !== undefined ? raw : body ? JSON.stringify(body) : null;
    const h = { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers };
    if (data !== null) {
        h['content-type'] = h['content-type'] || 'application/json';
        h['content-length'] = Buffer.byteLength(data);
    }
    return new Promise((resolve, reject) => {
        const req = http.request({ host: via, port, method, path: url, headers: h }, (res) => {
            let text = '';
            res.on('data', c => { text += c; });
            res.on('end', () => {
                let json = {};
                try { json = JSON.parse(text); } catch (_) {}
                resolve({ status: res.statusCode, json, text, headers: res.headers });
            });
        });
        req.on('error', reject);
        req.end(data === null ? undefined : data);
    });
}
const tunnel = (ip, extra = {}) => ({ host: PUBLIC_HOST, 'x-forwarded-for': ip, ...extra });

async function start(port, env = {}) {
    const db = path.join(os.tmpdir(), `busybee-online-${process.pid}-${port}.db`);
    const server = spawn(process.execPath, ['index.js'], {
        cwd: APP, stdio: 'ignore',
        env: { ...process.env, PORT: String(port), DB_PATH: db, JWT_SECRET: 'test-secret', REMOTE_APP: '', ...env }
    });
    for (let i = 0; i < 60; i++) {
        try { if ((await call(port, 'GET', '/api/status')).status === 200) break; } catch (_) {}
        await new Promise(r => setTimeout(r, 200));
    }
    const stop = async () => {
        server.kill();
        await new Promise(r => setTimeout(r, 500));
        try { fs.unlinkSync(db); } catch (_) {}
    };
    const signup = async (email, name, opts = {}) => call(port, 'POST', '/api/auth/signup',
        { ...opts, body: { email, password: 'testpass123', name, timezone: 'America/Vancouver' } });
    const mk = async (email, name) => {
        const r = await signup(email, name);
        assert.ok(r.json.token, r.text);
        return { token: r.json.token, id: r.json.user.id, email };
    };
    const link = async (user) => (await call(port, 'POST', '/api/booking-link', { token: user.token })).json.token;
    const slots = async (t) => (await call(port, 'GET', `/api/public/${t}/slots?duration=30`)).json.slots;
    return { port, call: (m, u, o) => call(port, m, u, o), signup, mk, link, slots, stop };
}

let passed = 0, failed = 0;
async function t(name, fn) {
    try { await fn(); passed++; console.log('ok  -', name); }
    catch (e) { failed++; console.error('FAIL -', name, '\n    ', String(e.message).split('\n')[0]); process.exitCode = 1; }
}
const base = 3100 + Math.floor(Math.random() * 80);
async function withServer(offset, env, fn) {
    const s = await start(base + offset, env);
    try { await fn(s); } finally { await s.stop(); }
}

(async () => {
    // ------------------------------------------------------------ tunnel
    await withServer(0, {}, async (s) => {
        const owner = await s.mk('own@t.com', 'Olive');
        const link = await s.link(owner);
        const open = await s.slots(link);
        const demo = { email: 'rocky@example.com', password: 'busybee123' };

        await t('tunnel: a visitor is not "this computer", whatever they put in the headers', async () => {
            const tries = [
                tunnel('203.0.113.5'),
                tunnel('127.0.0.1, 203.0.113.5'),
                { host: PUBLIC_HOST },                                       // no forwarding header
                { host: 'localhost:3000', 'x-forwarded-for': '127.0.0.1' }, // host header rewritten by the proxy
                { host: 'localhost:3000', 'cf-connecting-ip': '203.0.113.5' }
            ];
            for (const headers of tries) {
                const r = await s.call('POST', '/api/auth/login', { body: demo, headers });
                assert.ok(!r.json.token, `demo login from ${JSON.stringify(headers)}`);
                assert.ok(!(await s.signup('x' + tries.indexOf(headers) + '@t.com', 'X', { headers })).json.token, `signup from ${JSON.stringify(headers)}`);
            }
            assert.strictEqual((await s.call('POST', '/api/auth/login', { body: demo })).status, 200, 'this computer lost demo login');
        });

        await t('tunnel: only the booking page is reachable', async () => {
            const headers = tunnel('203.0.113.6');
            for (const [m, u] of [['GET', '/'], ['GET', '/index.html'], ['GET', '/app.js'], ['GET', '/api/status'],
                ['POST', '/api/auth/login'], ['POST', '/api/auth/signup'], ['POST', '/API/AUTH/LOGIN'], ['GET', '/api/friends'],
                ['POST', '/api/friends'], ['GET', '/icons/..%2findex.html'], ['GET', '/book/..%2f..%2f.env']]) {
                const r = await s.call(m, u, { headers, token: owner.token });
                assert.strictEqual(r.status, 404, `${m} ${u} -> ${r.status}`);
            }
            for (const u of [`/book/${link}`, '/app.css', '/icons/icon-192.png', `/api/public/${link}/slots`]) {
                assert.strictEqual((await s.call('GET', u, { headers })).status, 200, u);
            }
            const r = await s.call('POST', `/api/public/${link}/request`,
                { headers, body: { name: 'Vi', email: 'vi@x.com', startISO: open[0].startISO, durationMin: 30 } });
            assert.strictEqual(r.status, 200, r.text);
        });

        await t('tunnel: each visitor has their own rate limit, and a made-up address does not reset it', async () => {
            let last;
            for (let i = 0; i < 61; i++) {
                last = await s.call('GET', `/api/public/${link}/slots`, { headers: tunnel(`198.51.100.${i}, 203.0.113.50`) });
            }
            assert.strictEqual(last.status, 429, 'rotating the first entry dodged the limit');
            assert.strictEqual((await s.call('GET', `/api/public/${link}/slots`, { headers: tunnel('203.0.113.51') })).status, 200);
            for (let i = 0; i < 61; i++) {
                last = await s.call('GET', `/api/public/${link}/slots`, { headers: tunnel(`2001:db8:1:2::${(i + 1).toString(16)}`) });
            }
            assert.strictEqual(last.status, 429, 'one IPv6 network got a fresh limit per address');
        });
    });

    // ------------------------------------------------------------ few addresses cannot fill the queue
    await withServer(1, {}, async (s) => {
        const owner = await s.mk('own@t.com', 'Olive');
        const link = await s.link(owner);
        const open = await s.slots(link);
        // Every second start, two hours apart, so grace periods never collide.
        const free = open.filter(o => new Date(o.startISO).getUTCMinutes() === 0 && new Date(o.startISO).getUTCHours() % 2 === 0);
        let next = 0, n = 0;
        const ask = async (ip) => {
            const r = await s.call('POST', `/api/public/${link}/request`,
                { headers: tunnel(ip), body: { name: 'F', email: `f${n++}@x.com`, startISO: free[next].startISO, durationMin: 30 } });
            if (r.status === 200) next++;
            return r;
        };
        const waiting = async () => (await s.call('GET', '/api/booking-requests', { token: owner.token })).json.requests;

        await t('flood: three addresses cannot fill the queue', async () => {
            for (const ip of ['203.0.113.1', '203.0.113.2', '203.0.113.3']) for (let i = 0; i < 10; i++) await ask(ip);
            const held = (await waiting()).length;
            assert.ok(held <= 9, `three addresses hold ${held} requests`);
            const r = await ask('203.0.113.200');
            assert.strictEqual(r.status, 200, 'a real visitor was shut out: ' + r.text);
        });
        await t('flood: filling all 25 places takes at least 19 addresses', async () => {
            let used = 4;
            for (let i = 10; i < 60 && (await waiting()).length < 25; i++, used++) for (let k = 0; k < 3; k++) await ask('203.0.113.' + i);
            assert.strictEqual((await waiting()).length, 25);
            assert.ok(used >= 19, `${used} addresses were enough`);
        });
        await t('flood: declining does not let the same address refill all day', async () => {
            for (const r of await waiting()) await s.call('POST', `/api/booking-requests/${r.id}/respond`, { token: owner.token, body: { response: 'declined' } });
            let accepted = 0;
            for (let i = 0; i < 4; i++) {
                for (let k = 0; k < 3; k++) if ((await ask('198.51.100.9')).status === 200) accepted++;
                for (const r of await waiting()) await s.call('POST', `/api/booking-requests/${r.id}/respond`, { token: owner.token, body: { response: 'declined' } });
            }
            assert.ok(accepted <= 6, `${accepted} requests in a day from one address`);
        });
    });

    // ------------------------------------------------------------ name lookup, double booking
    await withServer(2, {}, async (s) => {
        const a = await s.mk('a@t.com', 'Alice');
        const b = await s.mk('b@t.com', 'Bartholomew');
        await s.call('PATCH', '/api/account', { token: b.token, body: { phone: '250 555 0142' } });
        const add = (who, query) => s.call('POST', '/api/friends', { token: who.token, body: { query } });
        const requests = async (who) => (await s.call('GET', '/api/friends/requests', { token: who.token })).json;

        await t('lookup: asking for an email or phone does not say who, or whether anyone, is behind it', async () => {
            const shape = (r, q) => [r.status, r.json.pending, r.text.split(q).join('Q')];
            for (const [real, fake] of [['b@t.com', 'nobody@t.com'], ['250-555-0142', '250-555-0999']]) {
                const x = await add(a, real), y = await add(a, fake);
                assert.ok(!x.text.includes('Bartholomew'), x.text);
                assert.deepStrictEqual(shape(x, real), shape(y, fake));
                assert.deepStrictEqual(shape(await add(a, real), real), shape(await add(a, fake), fake), 'asking twice differs');
            }
            const out = (await requests(a)).outgoing;
            assert.ok(!JSON.stringify(out).includes('Bartholomew') && !JSON.stringify(out).includes(b.id), JSON.stringify(out));
            assert.deepStrictEqual(out.map(o => o.name).sort(), ['250-555-0142', '250-555-0999', 'b@t.com', 'nobody@t.com']);
        });
        await t('lookup: requests still work - accept, connect, cancel', async () => {
            assert.strictEqual((await requests(b)).incoming[0].id, a.id);
            assert.strictEqual((await s.call('POST', `/api/friends/requests/${a.id}/accept`, { token: b.token })).status, 200);
            assert.strictEqual((await s.call('GET', '/api/friends', { token: a.token })).json.friends[0].name, 'Bartholomew');
            for (const o of (await requests(a)).outgoing) {
                assert.strictEqual((await s.call('DELETE', '/api/friends/' + encodeURIComponent(o.id), { token: b.token })).status, 404, 'cancelled by a stranger');
                assert.strictEqual((await s.call('DELETE', '/api/friends/' + encodeURIComponent(o.id), { token: a.token })).status, 200);
            }
            assert.strictEqual((await requests(a)).outgoing.length, 0);
            assert.strictEqual((await s.call('GET', '/api/friends', { token: a.token })).json.friends.length, 1);
        });

        await t('double booking: the server asks first, even if the screen never showed the clash', async () => {
            const link = await s.link(a);
            const slot = (await s.slots(link))[0];
            await s.call('POST', `/api/public/${link}/request`, { body: { name: 'Vi', email: 'vi@x.com', startISO: slot.startISO, durationMin: 30 } });
            const [req] = (await s.call('GET', '/api/booking-requests', { token: a.token })).json.requests;
            assert.strictEqual(req.conflict, false);
            await s.call('POST', '/api/events', { token: a.token, body: { summary: 'Dentist', startISO: slot.startISO, endISO: slot.endISO } });
            const accept = (extra) => s.call('POST', `/api/booking-requests/${req.id}/respond`, { token: a.token, body: { response: 'accepted', ...extra } });
            for (const extra of [{}, { doubleBook: 'false' }]) {
                const r = await accept(extra);
                assert.strictEqual(r.status, 409, 'booked without asking: ' + r.text);
                assert.strictEqual(r.json.conflict, true);
            }
            assert.strictEqual((await s.call('GET', '/api/booking-requests', { token: a.token })).json.requests.length, 1);
            assert.strictEqual((await accept({ doubleBook: true })).status, 200);
        });

        await t('stranger: pages cannot be framed, forms from other sites do nothing, forged sessions fail', async () => {
            const page = await s.call('GET', '/');
            assert.strictEqual(page.headers['x-frame-options'], 'DENY');
            assert.match(page.headers['content-security-policy'] || '', /frame-ancestors 'none'/);
            assert.strictEqual(page.headers['x-powered-by'], undefined);
            assert.strictEqual((await s.call('GET', '/api/auth/me', { token: a.token })).headers['cache-control'], 'no-store');
            const form = await s.call('POST', '/api/auth/login', { raw: 'email=a%40t.com&password=testpass123', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
            assert.ok(!form.json.token && form.status < 500, form.status + ' ' + form.text);
            const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
            assert.strictEqual((await s.call('GET', '/api/auth/me', { token: `${b64({ alg: 'none' })}.${b64({ sub: a.id })}.` })).status, 401);
            for (const u of ['/..%2f.env', '/%2e%2e/busybee.db', '/..%5c.env', '/icons/..%2f..%2fdb.js']) {
                const r = await s.call('GET', u);
                assert.ok(r.status >= 400 && r.status < 500 && !/JWT_SECRET|sqlite/i.test(r.text), `${u} -> ${r.status}`);
            }
        });

        await t('stranger: oversized forms and hostile calendar files are cut off quickly', async () => {
            const boundary = 'xx';
            const part = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
            const many = Array.from({ length: 200 }, (_, i) => part('f' + i, 'y')).join('') + `--${boundary}--\r\n`;
            const headers = { 'content-type': 'multipart/form-data; boundary=' + boundary };
            const r = await s.call('POST', '/api/upload-ics', { token: a.token, raw: many, headers });
            assert.strictEqual(r.status, 400);
            assert.match(r.text, /could not be read/, 'extra form fields were all read');
            assert.strictEqual((await s.call('POST', '/api/auth/login', { raw: JSON.stringify({ email: 'x'.repeat(200000) }) })).status, 413);
            const { parseCalendar } = require(path.join(APP, 'icsImport.js'));
            const started = Date.now();
            parseCalendar('BEGIN:VCALENDAR\n' + 'BEGIN:VEVENT\n'.repeat(40000), 'UTC');
            assert.ok(Date.now() - started < 3000, `a 500 KB file held the server for ${Date.now() - started} ms`);
        });
    });

    // ------------------------------------------------------------ remote sign-in, if switched on
    await withServer(3, { REMOTE_APP: '1' }, async (s) => {
        await s.mk('a@t.com', 'Alice');
        const login = (ip, password, email = 'a@t.com') => s.call('POST', '/api/auth/login', { headers: tunnel(ip), body: { email, password } });
        await t('REMOTE_APP=1: sign-in works from outside; signup, demo logins and contact matching stay shut', async () => {
            const r = await login('203.0.113.9', 'testpass123');
            assert.ok(r.json.token, r.text);
            assert.strictEqual((await s.signup('n@t.com', 'N', { headers: tunnel('203.0.113.9') })).status, 403);
            assert.strictEqual((await login('203.0.113.9', 'busybee123', 'rocky@example.com')).status, 403);
            const vcf = '--xx\r\nContent-Disposition: form-data; name="contacts"; filename="c.vcf"\r\n\r\nBEGIN:VCARD\r\nEMAIL:a@t.com\r\nEND:VCARD\r\n--xx--\r\n';
            const found = await s.call('POST', '/api/contacts/import', { token: r.json.token, raw: vcf, headers: tunnel('203.0.113.9', { 'content-type': 'multipart/form-data; boundary=xx' }) });
            assert.strictEqual(found.status, 403, found.text);
        });
        await t('password guessing spread over many addresses is stopped, and this computer is not locked out', async () => {
            let last;
            for (let i = 0; i < 60; i++) last = await login(`198.51.100.${i}`, 'wrong-password');
            assert.strictEqual(last.status, 429);
            assert.strictEqual((await s.call('POST', '/api/auth/login', { body: { email: 'a@t.com', password: 'testpass123' } })).status, 200);
        });
    });

    // ------------------------------------------------------------ home Wi-Fi
    await withServer(4, {}, async (s) => {
        if (!lan) return console.log('      (no network card - Wi-Fi checks skipped)');
        const opts = (extra = {}) => ({ via: lan.address, ...extra });
        await t('Wi-Fi: the app still works, but signups are limited and a made-up address does not help', async () => {
            assert.strictEqual((await s.call('GET', '/', opts())).status, 200);
            const codes = [];
            for (let i = 0; i < 12; i++) {
                codes.push((await s.signup(`w${i}@t.com`, 'W', opts({ headers: {} }))).status);
            }
            assert.strictEqual(codes[0], 200);
            assert.ok(codes.filter(c => c === 200).length <= 5, 'signups: ' + codes.join());
            assert.strictEqual((await s.call('POST', '/api/auth/login', opts({ body: { email: 'w0@t.com', password: 'testpass123' } }))).status, 200);
            assert.ok(!(await s.signup('spoof@t.com', 'S', opts({ headers: { 'x-forwarded-for': '127.0.0.1', host: 'localhost:3000' } }))).json.token);
            assert.strictEqual((await s.signup('me@t.com', 'Me')).status, 200, 'this computer is limited too');
        });
        await t('Wi-Fi: contact matching is only for this computer', async () => {
            const token = (await s.call('POST', '/api/auth/login', opts({ body: { email: 'w0@t.com', password: 'testpass123' } }))).json.token;
            const vcf = '--xx\r\nContent-Disposition: form-data; name="contacts"; filename="c.vcf"\r\n\r\nBEGIN:VCARD\r\nEMAIL:me@t.com\r\nEND:VCARD\r\n--xx--\r\n';
            const r = await s.call('POST', '/api/contacts/import', opts({ token, raw: vcf, headers: { 'content-type': 'multipart/form-data; boundary=xx' } }));
            assert.strictEqual(r.status, 403, r.text);
        });
    });

    console.log(`\n${passed} online tests passed, ${failed} failed`);
})();
