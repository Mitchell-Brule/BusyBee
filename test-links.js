// Run: node test-links.js - linked calendars, password change and reset, free-times text.
const { spawn, execFileSync } = require('child_process')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { checkUrl, isPublicAddress, publicLookup, fetchCalendar, transport } = require('./calendarLinks')

const PORT = 3300 + Math.floor(Math.random() * 80)
const DB = path.join(os.tmpdir(), `busybee-links-${process.pid}.db`)
const ICS = path.join(os.tmpdir(), `busybee-links-${process.pid}.ics`)
const env = { ...process.env, PORT: String(PORT), DB_PATH: DB, JWT_SECRET: 'test-secret', FAKE_ICS_FILE: ICS, REMOTE_APP: '' }

const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
const calendar = (...titles) => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + titles.map((title, i) => {
    const start = Date.now() + (i + 1) * 86400000
    return `BEGIN:VEVENT\r\nUID:${i}@test\r\nSUMMARY:${title}\r\nDTSTART:${stamp(start)}\r\nDTEND:${stamp(start + 3600000)}\r\nEND:VEVENT\r\n`
}).join('') + 'END:VCALENDAR\r\n'

let token
async function call(method, url, body, auth = token) {
    const headers = auth ? { authorization: 'Bearer ' + auth } : {}
    if (body) headers['content-type'] = 'application/json'
    const res = await fetch(`http://127.0.0.1:${PORT}${url}`, { method, headers, body: body && JSON.stringify(body) })
    return { status: res.status, json: await res.json().catch(() => ({})) }
}

let passed = 0, failed = 0
async function t(name, fn) {
    try { await fn(); passed++; console.log('ok  -', name) }
    catch (e) { failed++; console.error('FAIL -', name, '\n    ', e.message); process.exitCode = 1 }
}

;(async () => {
    await t('addresses inside this PC or network are refused', () => {
        for (const ip of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '224.0.0.1',
            '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::']) {
            assert.strictEqual(isPublicAddress(ip), false, ip)
        }
        assert.ok(isPublicAddress('142.250.69.78'))
        assert.ok(isPublicAddress('2607:f8b0:400a:800::200e'))
        for (const url of ['http://example.com/a.ics', 'file:///c:/a.ics', 'https://127.0.0.1/a.ics', 'https://[::1]/a.ics',
            'https://[::ffff:127.0.0.1]/', 'https://2130706433/', 'https://example.com:3000/a.ics', 'https://me:pw@example.com/a.ics', 'nonsense', '']) {
            assert.throws(() => checkUrl(url), Error, url)
        }
        assert.strictEqual(checkUrl('webcal://example.com/a.ics').href, 'https://example.com/a.ics')
    })
    await t('a name that resolves to this PC is refused at connect time', () => new Promise((resolve, reject) => {
        publicLookup('localhost', { all: true }, (err) => err ? resolve() : reject(new Error('allowed localhost')))
    }))
    await t('a redirect into the home network is refused', async () => {
        const real = transport.get
        transport.get = (url, options, onResponse) => {
            setImmediate(() => onResponse({ statusCode: 302, headers: { location: 'https://192.168.0.1/admin' }, resume() {}, destroy() {} }))
            return { on() {} }
        }
        try { await assert.rejects(fetchCalendar('https://example.com/a.ics'), /private network/) }
        finally { transport.get = real }
    })

    const server = spawn(process.execPath, ['-r', './test-fake-calendar.js', 'index.js'], { cwd: __dirname, env, stdio: 'ignore' })
    try {
        for (let i = 0; i < 60; i++) {
            try { if ((await call('GET', '/api/status')).status === 200) break } catch (_) {}
            await new Promise(r => setTimeout(r, 200))
        }
        const signed = await call('POST', '/api/auth/signup', { email: 'links@test.dev', password: 'testpass123', name: 'Link Tester', timezone: 'America/Vancouver' })
        token = signed.json.token
        assert.ok(token, JSON.stringify(signed.json))

        let id
        await t('linking a calendar imports it and never sends the address back', async () => {
            fs.writeFileSync(ICS, calendar('Secret dentist', 'Secret class'))
            const added = await call('POST', '/api/calendar-links', { url: 'webcal://example.com/private-abc123/basic.ics', name: 'Work' })
            assert.strictEqual(added.status, 200, JSON.stringify(added.json))
            id = added.json.id
            const list = await call('GET', '/api/calendar-links')
            assert.strictEqual(list.json.links[0].eventCount, 2)
            assert.strictEqual(list.json.links[0].host, 'example.com')
            const exported = await call('GET', '/api/account/export')
            assert.ok(!JSON.stringify([list.json, exported.json]).includes('abc123'))
            assert.strictEqual((await call('GET', '/api/my-events')).json.events.length, 2)
            assert.strictEqual((await call('GET', '/api/calendar-sources')).json.sources.length, 0)
        })
        await t('refresh picks up changes; a dead address keeps the last copy', async () => {
            fs.writeFileSync(ICS, calendar('One', 'Two', 'Three'))
            assert.strictEqual((await call('POST', `/api/calendar-links/${id}/refresh`)).status, 200)
            assert.strictEqual((await call('GET', '/api/my-events')).json.events.length, 3)
            fs.unlinkSync(ICS)
            assert.strictEqual((await call('POST', `/api/calendar-links/${id}/refresh`)).status, 502)
            assert.strictEqual((await call('GET', '/api/my-events')).json.events.length, 3)
            assert.match((await call('GET', '/api/calendar-links')).json.links[0].lastError, /404/)
            fs.writeFileSync(ICS, '<html>sign in</html>')
            assert.strictEqual((await call('POST', `/api/calendar-links/${id}/refresh`)).status, 502)
            assert.strictEqual((await call('GET', '/api/my-events')).json.events.length, 3)
        })
        await t('duplicates, typos and private addresses are not saved', async () => {
            fs.writeFileSync(ICS, calendar('One'))
            const add = (url, name) => call('POST', '/api/calendar-links', { url, name })
            assert.strictEqual((await add('https://example.com/private-abc123/basic.ics', 'Again')).status, 409)
            assert.strictEqual((await add('https://example.org/x.ics', 'Work')).status, 409)
            assert.strictEqual((await add('https://10.0.0.1/x.ics', 'Router')).status, 400)
            fs.unlinkSync(ICS)
            assert.strictEqual((await add('https://example.org/typo.ics', 'Typo')).status, 400)
            assert.strictEqual((await call('GET', '/api/calendar-links')).json.links.length, 1)
        })
        await t('another account cannot touch my link', async () => {
            const other = (await call('POST', '/api/auth/signup', { email: 'other@test.dev', password: 'testpass123', name: 'Other', timezone: 'America/Vancouver' })).json.token
            assert.strictEqual((await call('DELETE', `/api/calendar-links/${id}`, null, other)).status, 404)
            assert.strictEqual((await call('POST', `/api/calendar-links/${id}/refresh`, null, other)).status, 404)
            assert.strictEqual((await call('GET', '/api/calendar-links', null, other)).json.links.length, 0)
        })
        await t('removing the link removes its busy times', async () => {
            assert.strictEqual((await call('DELETE', `/api/calendar-links/${id}`)).status, 200)
            assert.strictEqual((await call('GET', '/api/my-events')).json.events.length, 0)
        })
        await t('free-times text lists free time without any event title', async () => {
            await call('POST', '/api/blocks', { label: 'Therapy', type: 'custom', startMinutes: 720, endMinutes: 780, days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], bufferBeforeMinutes: 0, bufferAfterMinutes: 0 })
            const r = await call('GET', '/api/schedule/free-text?days=7&from=540&to=1020&weekends=1')
            assert.strictEqual(r.status, 200)
            assert.match(r.json.text, /^I'm free \(Vancouver time\):\n/)
            assert.match(r.json.text, /9:00 AM to 12:00 PM, 1:00 PM to 5:00 PM/)
            assert.ok(!r.json.text.includes('Therapy'))
            assert.strictEqual((await call('GET', '/api/schedule/free-text?from=600&to=540')).status, 400)
            assert.strictEqual((await call('GET', '/api/schedule/free-text', null, null)).status, 401)
        })
        await t('changing the password signs other sessions out', async () => {
            const old = token
            assert.strictEqual((await call('POST', '/api/account/password', { current: 'wrong', next: 'newpassword1' })).status, 400)
            assert.strictEqual((await call('POST', '/api/account/password', { current: 'testpass123', next: 'short' })).status, 400)
            const changed = await call('POST', '/api/account/password', { current: 'testpass123', next: 'newpassword1' })
            assert.strictEqual(changed.status, 200)
            token = changed.json.token
            assert.strictEqual((await call('GET', '/api/auth/me', null, old)).status, 401)
            assert.strictEqual((await call('GET', '/api/auth/me')).status, 200)
            assert.strictEqual((await call('POST', '/api/auth/login', { email: 'links@test.dev', password: 'newpassword1' })).status, 200)
        })
        await t('reset-password.js gets a locked-out owner back in', async () => {
            const out = execFileSync(process.execPath, ['reset-password.js', 'Links@test.dev'], { cwd: __dirname, env }).toString()
            const temporary = /: (\S+)\r?\n/.exec(out)[1]
            assert.strictEqual((await call('GET', '/api/auth/me')).status, 401)
            const login = await call('POST', '/api/auth/login', { email: 'links@test.dev', password: temporary })
            assert.strictEqual(login.status, 200)
            assert.strictEqual((await call('GET', '/api/auth/me', null, login.json.token)).status, 200)
        })
    } finally {
        server.kill()
        await new Promise(r => setTimeout(r, 500))
        for (const f of [DB, ICS]) { try { fs.unlinkSync(f) } catch (_) {} }
    }
    console.log(`\n${passed} link tests passed, ${failed} failed`)
})()
