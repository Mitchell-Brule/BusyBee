// calendarLinks.js - subscribe to a calendar by its private .ics address
// (Google "secret address in iCal format", Outlook "publish calendar") so it
// stays up to date without uploading files.
//
// The server fetches an address a user typed, so it must never be usable to
// reach this PC or anything else on the home network: https only, standard
// port, every resolved address must be public, and each redirect is rechecked.
const https = require('https')
const dns = require('dns')
const net = require('net')
const zlib = require('zlib')
const { isNearby } = require('./access')
const { parseCalendar } = require('./icsImport')
const { cleanText } = require('./validate')

const MAX_BYTES = 5 * 1024 * 1024
const DEADLINE_MS = 15000
const MAX_REDIRECTS = 3
const MAX_LINKS = 5
const REFRESH_MS = 3 * 3600000

const notPublic = new net.BlockList()
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) {
    notPublic.addSubnet(address, bits, 'ipv4')
}
const globalV6 = new net.BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const tunnelledV6 = new net.BlockList() // carry an IPv4 address inside
tunnelledV6.addSubnet('2002::', 16, 'ipv6')
tunnelledV6.addSubnet('2001::', 32, 'ipv6')

function isPublicAddress(ip) {
    const family = net.isIP(ip)
    if (family === 4) return !notPublic.check(ip, 'ipv4') && !isNearby(ip)
    if (family === 6) return globalV6.check(ip, 'ipv6') && !tunnelledV6.check(ip, 'ipv6') && !isNearby(ip)
    return false
}

class LinkError extends Error {}

// webcal:// is what calendar sites often hand out; it is https underneath.
function checkUrl(raw) {
    const text = String(raw || '').trim().replace(/^webcals?:\/\//i, 'https://')
    if (!text || text.length > 2000) throw new LinkError('Paste the calendar address (it usually ends in .ics).')
    let url
    try { url = new URL(text) } catch (_) { throw new LinkError("That isn't a web address.") }
    if (url.protocol !== 'https:') throw new LinkError('The address must start with https:// or webcal://.')
    if (url.port && url.port !== '443') throw new LinkError('That address uses an unusual port.')
    if (url.username || url.password) throw new LinkError("Addresses with a user name or password aren't supported.")
    const host = url.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(host) && !isPublicAddress(host)) throw new LinkError('That address points inside a private network.')
    return url
}

// Runs at connect time, so the address checked is the address connected to.
function publicLookup(hostname, options, callback) {
    dns.lookup(hostname, { all: true }, (err, found) => {
        if (err) return callback(err)
        if (!found.length || !found.every(a => isPublicAddress(a.address))) {
            return callback(new LinkError('That address points inside a private network.'))
        }
        if (options && options.all) return callback(null, found)
        callback(null, found[0].address, found[0].family)
    })
}

// Tests swap transport.get for a fake; nothing in the app changes it.
const transport = { get: (url, options, onResponse) => https.get(url, options, onResponse) }

function getOnce(url, signal) {
    return new Promise((resolve, reject) => {
        const req = transport.get(url, {
            lookup: publicLookup, signal, agent: false,
            headers: { 'User-Agent': 'BusyBee calendar sync', Accept: 'text/calendar, */*;q=0.5' }
        }, (res) => {
            const fail = (message) => { res.destroy(); reject(new LinkError(message)) }
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
                res.resume()
                return resolve({ redirect: res.headers.location })
            }
            if (res.statusCode !== 200) return fail(`The calendar site answered ${res.statusCode}. Check the address is still current.`)
            const chunks = []
            let size = 0
            res.on('data', (c) => {
                size += c.length
                if (size > MAX_BYTES) return fail('That calendar is larger than 5 MB.')
                chunks.push(c)
            })
            res.on('error', reject)
            res.on('end', () => {
                try {
                    let body = Buffer.concat(chunks)
                    if (res.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body, { maxOutputLength: MAX_BYTES })
                    resolve({ text: body.toString('utf8') })
                } catch (_) { reject(new LinkError("Couldn't unpack that calendar (too large or damaged).")) }
            })
        })
        req.on('error', reject)
    })
}

async function fetchCalendar(raw) {
    let url = checkUrl(raw)
    const signal = AbortSignal.timeout(DEADLINE_MS)
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const got = await getOnce(url, signal)
            if (got.text !== undefined) return got.text
            url = checkUrl(new URL(got.redirect, url).href)
        }
        throw new LinkError('That address redirects too many times.')
    } catch (err) {
        if (err instanceof LinkError) throw err
        // Never log or repeat the address itself: it is a password of sorts.
        throw new LinkError(signal.aborted ? 'The calendar site took too long to answer.' : "Couldn't reach that address.")
    }
}

// Swaps in a fresh copy of one calendar; other calendars are untouched.
// The new events go in first and the old ones come out only once all of them
// are saved, so a failed write (full disk) never leaves the calendar empty.
const replacing = new Map() // user + source -> promise, so two swaps never interleave

function replaceSource(db, userId, source, events) {
    const key = JSON.stringify([userId, source])
    const next = (replacing.get(key) || Promise.resolve()).catch(() => {}).then(() => swap(db, userId, source, events))
    replacing.set(key, next)
    return next.finally(() => { if (replacing.get(key) === next) replacing.delete(key) })
}

async function swap(db, userId, source, events) {
    const { last } = await db.getAsync(`SELECT COALESCE(MAX(id), 0) AS last FROM imported_events`)
    let failed = null
    if (events.length) {
        const stmt = db.prepare(`INSERT INTO imported_events (user_id, summary, startISO, endISO, source) VALUES (?, ?, ?, ?, ?)`)
        // Without a callback a failed insert is an 'error' event that stops the server.
        events.forEach(ev => stmt.run([userId, ev.summary, ev.startISO, ev.endISO, source], (err) => { failed = failed || err }))
        await new Promise((resolve) => stmt.finalize(() => resolve()))
    }
    await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source = ? AND id ${failed ? '>' : '<='} ?`, [userId, source, last])
    if (failed) throw failed
}

const running = new Map() // link id -> promise, so one link never syncs twice at once

function syncLink(db, id) {
    if (!running.has(id)) running.set(id, doSync(db, id).finally(() => running.delete(id)))
    return running.get(id)
}

async function doSync(db, id) {
    const link = await db.getAsync(
        `SELECT l.*, u.timezone FROM calendar_links l JOIN users u ON u.id = l.user_id WHERE l.id = ?`, [id])
    if (!link) return { ok: false, error: 'That link no longer exists.' }
    let parsed, error = null
    try {
        const text = await fetchCalendar(link.url)
        // A dropped connection can look like the end of the file. Half a calendar
        // would show the owner as free, so it must not replace a whole one.
        if (/BEGIN:VCALENDAR/i.test(text) && !/END:VCALENDAR/i.test(text)) error = 'That calendar arrived incomplete.'
        else {
            parsed = parseCalendar(text, link.timezone)
            if (!parsed) error = "That address didn't return a calendar (.ics) file."
        }
    } catch (err) {
        if (!(err instanceof LinkError)) console.error('Calendar link sync failed:', err.message)
        error = err instanceof LinkError ? err.message : "Couldn't read that calendar."
    }
    // It may have been removed while we were fetching.
    if (!await db.getAsync(`SELECT 1 FROM calendar_links WHERE id = ?`, [id])) return { ok: false, error: 'That link was removed.' }
    const now = new Date().toISOString()
    if (error) {
        // Keep the last good copy: better slightly old than suddenly "free".
        await db.runAsync(`UPDATE calendar_links SET lastTry = ?, lastError = ? WHERE id = ?`, [now, error, id])
        return { ok: false, error }
    }
    await replaceSource(db, link.user_id, link.source, parsed.events)
    await db.runAsync(`UPDATE calendar_links SET lastTry = ?, lastSync = ?, lastError = NULL, eventCount = ? WHERE id = ?`,
        [now, now, parsed.events.length, id])
    return { ok: true, count: parsed.events.length, truncated: parsed.truncated }
}

async function syncDue(db) {
    const due = await db.allAsync(`SELECT id FROM calendar_links WHERE lastTry IS NULL OR lastTry < ?`,
        [new Date(Date.now() - REFRESH_MS).toISOString()])
    for (const row of due) await syncLink(db, row.id)
}

function register(app, { db, requireAuth, asyncRoute, limiter }) {
    const slowDown = limiter({
        windowMs: 15 * 60 * 1000, max: 30, keyGenerator: (req) => req.userId,
        message: { error: 'Too many calendar refreshes. Wait a few minutes.' }
    })
    const publicLink = (l) => ({
        id: l.id, name: l.source, host: new URL(l.url).hostname,
        lastSync: l.lastSync, lastError: l.lastError, eventCount: l.eventCount
    })

    app.get('/api/calendar-links', requireAuth, asyncRoute(async (req, res) => {
        const rows = await db.allAsync(`SELECT * FROM calendar_links WHERE user_id = ? ORDER BY source`, [req.userId])
        res.json({ links: rows.map(publicLink) }) // the address itself never goes back out
    }))

    app.post('/api/calendar-links', requireAuth, slowDown, asyncRoute(async (req, res) => {
        let url
        try { url = checkUrl(req.body.url) } catch (err) { return res.status(400).json({ error: err.message }) }
        let source = cleanText(req.body.name, 60) || 'Linked calendar'
        if (/^(manual$|plan:|booking:)/i.test(source)) source = ('Calendar ' + source.replace(/:/g, ' ')).slice(0, 60)
        const rows = await db.allAsync(`SELECT url, source FROM calendar_links WHERE user_id = ?`, [req.userId])
        if (rows.length >= MAX_LINKS) return res.status(400).json({ error: `You can link up to ${MAX_LINKS} calendars.` })
        if (rows.some(r => r.url === url.href)) return res.status(409).json({ error: 'That calendar is already linked.' })
        const clash = await db.getAsync(`SELECT 1 FROM imported_events WHERE user_id = ? AND source = ?`, [req.userId, source])
        if (clash || rows.some(r => r.source === source)) {
            return res.status(409).json({ error: `You already have a calendar called "${source}". Pick another name, or remove that one first.` })
        }
        const made = await db.runAsync(`INSERT INTO calendar_links (user_id, source, url) VALUES (?, ?, ?)`, [req.userId, source, url.href])
        const result = await syncLink(db, made.lastID)
        if (!result.ok) {
            // A link that never worked is a typo: don't keep it.
            await db.runAsync(`DELETE FROM calendar_links WHERE id = ?`, [made.lastID])
            return res.status(400).json({ error: result.error })
        }
        res.json({ id: made.lastID, message: `Linked "${source}": ${result.count} busy times. It refreshes every 3 hours while BusyBee is running.` })
    }))

    const mine = (req) => db.getAsync(`SELECT * FROM calendar_links WHERE id = ? AND user_id = ?`, [req.params.id, req.userId])

    app.post('/api/calendar-links/:id/refresh', requireAuth, slowDown, asyncRoute(async (req, res) => {
        const link = await mine(req)
        if (!link) return res.status(404).json({ error: 'Link not found.' })
        const result = await syncLink(db, link.id)
        if (!result.ok) return res.status(502).json({ error: result.error + ' The last good copy is still in use.' })
        res.json({ message: `Refreshed "${link.source}": ${result.count} busy times.` })
    }))

    app.delete('/api/calendar-links/:id', requireAuth, asyncRoute(async (req, res) => {
        const link = await mine(req)
        if (!link) return res.status(404).json({ error: 'Link not found.' })
        await db.runAsync(`DELETE FROM calendar_links WHERE id = ?`, [link.id])
        await db.runAsync(`DELETE FROM imported_events WHERE user_id = ? AND source = ?`, [req.userId, link.source])
        res.json({ message: 'Removed.' })
    }))

    const tick = () => syncDue(db).catch(err => console.error('Calendar refresh failed:', err.message))
    setTimeout(tick, 5000).unref()
    setInterval(tick, 15 * 60000).unref()
}

module.exports = { register, replaceSource, fetchCalendar, checkUrl, isPublicAddress, publicLookup, syncDue, syncLink, transport, LinkError }
