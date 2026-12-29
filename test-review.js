// Run: node test-review.js - fetch limits for linked calendars, and never losing the good copy.
const assert = require('assert')
const dns = require('dns')
const http = require('http')
const zlib = require('zlib')
const os = require('os')
const path = require('path')
const fs = require('fs')
const DB = path.join(os.tmpdir(), `busybee-review-${process.pid}.db`)
process.env.DB_PATH = DB
const db = require('./db')
const bb = require('./calendarLinks')

const event = (title) => `BEGIN:VEVENT\r\nUID:${title}\r\nSUMMARY:${title}\r\nDTSTART:20300110T100000Z\r\nDTEND:20300110T110000Z\r\nEND:VEVENT\r\n`
let passed = 0, failed = 0
async function t(name, fn) {
    try { await fn(); passed++; console.log('ok  -', name) }
    catch (e) { failed++; console.error('FAIL -', name, '\n    ', e.message); process.exitCode = 1 }
}

;(async () => {
    let reply // (res) => void
    const site = http.createServer((req, res) => reply(res))
    await new Promise(r => site.listen(0, '127.0.0.1', r))
    const real = bb.transport.get
    const local = (url, { lookup, ...options }, cb) => http.get(`http://127.0.0.1:${site.address().port}/`, options, cb)

    await t('a name with any private address is refused (DNS rebinding)', async () => {
        const lookup = dns.lookup
        dns.lookup = (h, o, cb) => cb(null, [{ address: '142.250.69.78', family: 4 }, { address: '127.0.0.1', family: 4 }])
        try {
            await new Promise((resolve, reject) => bb.publicLookup('x.test', {}, (err) => err ? resolve() : reject(new Error('allowed'))))
        } finally { dns.lookup = lookup }
    })

    bb.transport.get = local
    await t('oversized, gzip-bomb and endless-redirect answers are refused', async () => {
        reply = (res) => res.end(Buffer.alloc(6 * 1024 * 1024, 'a'))
        await assert.rejects(bb.fetchCalendar('https://example.com/a.ics'), /larger than 5 MB/)
        reply = (res) => { res.writeHead(200, { 'content-encoding': 'gzip' }); res.end(zlib.gzipSync(Buffer.alloc(20 * 1024 * 1024))) }
        await assert.rejects(bb.fetchCalendar('https://example.com/a.ics'), /unpack/)
        reply = (res) => { res.writeHead(302, { location: '/again' }); res.end() }
        await assert.rejects(bb.fetchCalendar('https://example.com/a.ics'), /too many times/)
    })

    await new Promise(r => setTimeout(r, 1500)) // let db.js finish setting up
    await db.runAsync(`INSERT INTO calendar_links (user_id, source, url) VALUES ('user-1', 'Work', 'https://example.com/a.ics')`)
    const { id } = await db.getAsync(`SELECT id FROM calendar_links`)
    const titles = async () => (await db.allAsync(`SELECT summary FROM imported_events WHERE user_id = 'user-1' ORDER BY id`)).map(r => r.summary)

    await t('a download cut off part way keeps the last good copy', async () => {
        reply = (res) => res.end('BEGIN:VCALENDAR\r\n' + event('one') + event('two') + 'END:VCALENDAR\r\n')
        assert.strictEqual((await bb.syncLink(db, id)).ok, true)
        // no length and not chunked: the connection closing looks like the end of the file
        reply = (res) => { res.socket.write('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nBEGIN:VCALENDAR\r\n' + event('one')); res.socket.end() }
        assert.strictEqual((await bb.syncLink(db, id)).ok, false)
        assert.deepStrictEqual(await titles(), ['one', 'two'])
    })
    await t('a failed save keeps the last good copy', async () => {
        await db.runAsync(`CREATE TRIGGER full BEFORE INSERT ON imported_events WHEN NEW.summary = 'boom' BEGIN SELECT RAISE(ABORT, 'disk full'); END`)
        const ev = (summary) => ({ summary, startISO: '2030-01-10T10:00:00.000Z', endISO: '2030-01-10T11:00:00.000Z' })
        await assert.rejects(bb.replaceSource(db, 'user-1', 'Work', [ev('new'), ev('boom'), ev('newer')]))
        assert.deepStrictEqual(await titles(), ['one', 'two'])
        await bb.replaceSource(db, 'user-1', 'Work', [ev('three')])
        assert.deepStrictEqual(await titles(), ['three'])
    })

    bb.transport.get = real
    site.closeAllConnections(); site.close()
    console.log(`\n${passed} review tests passed, ${failed} failed`)
    db.close(() => { try { fs.unlinkSync(DB) } catch (_) {} })
})()
