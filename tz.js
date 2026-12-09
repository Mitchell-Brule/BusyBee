// tz.js - wall-clock <-> UTC conversion for any IANA zone, built only on Intl
// so the answer never depends on the time zone of the computer running the
// server (building "fake local" Date objects breaks around the host's own
// daylight-saving changes).
const DAY_MS = 86400000
const formatters = new Map()

function formatter(tz) {
    let f = formatters.get(tz)
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, hourCycle: 'h23',
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric'
        })
        formatters.set(tz, f)
    }
    return f
}

function isValidTimeZone(tz) {
    if (typeof tz !== 'string' || !tz || tz.length > 64) return false
    try { formatter(tz); return true } catch (_) { return false }
}

// British Columbia stopped changing its clocks: from 1 Nov 2026 Vancouver
// stays on UTC-7 all year (IANA tzdata 2026b). A Node.js built with older
// zone data is an hour off every winter, so until Node is updated, read those
// instants through a zone that has been UTC-7 all along. Switches itself off
// once the runtime knows the new rule.
const BC_ZONES = ['america/vancouver', 'canada/pacific']
const BC_CHANGE = Date.UTC(2026, 10, 1, 9)
const runtimeIsStale = formatter('America/Vancouver').formatToParts(Date.UTC(2027, 0, 15, 20))
    .find(p => p.type === 'hour').value === '12'

function isBcZone(tz) {
    return BC_ZONES.includes(String(tz).toLowerCase())
}

// The zone name to hand to Intl / toLocaleString for the instant `ms`.
function effectiveZone(tz, ms) {
    return runtimeIsStale && ms >= BC_CHANGE && isBcZone(tz) ? 'America/Whitehorse' : tz
}

// For instants worked out by a library using the runtime's own zone data (the
// calendar parser): keep the clock reading it saw, redo the conversion.
function correctLibraryInstant(ms, tz) {
    if (!runtimeIsStale || !isBcZone(tz)) return ms
    return wallToUtc(readClock(ms, tz), tz)
}

// The wall-clock reading in `tz` at instant `ms`, expressed as "milliseconds
// since 1970 if that reading were UTC". Easy to do day/minute arithmetic on.
function wallClock(ms, tz) {
    return readClock(ms, effectiveZone(tz, ms))
}

function readClock(ms, zone) {
    const p = {}
    for (const part of formatter(zone).formatToParts(ms)) p[part.type] = Number(part.value)
    const subSecond = ((ms % 1000) + 1000) % 1000
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) + subSecond
}

function offsetMs(ms, tz) {
    return wallClock(ms, tz) - ms
}

// Inverse of wallClock. A reading that happens twice (clocks fall back)
// resolves to the first occurrence, or the second with {later: true}. A
// reading that never happens (clocks spring forward) moves forward by the gap.
function wallToUtc(wall, tz, { later = false } = {}) {
    const before = offsetMs(wall - DAY_MS, tz)
    const after = offsetMs(wall + DAY_MS, tz)
    const hits = [...new Set([wall - before, wall - after])]
        .filter(c => wallClock(c, tz) === wall)
        .sort((a, b) => a - b)
    if (!hits.length) return wall - before
    return later ? hits[hits.length - 1] : hits[0]
}

// Calendar day number (days since 1970-01-01) that instant `ms` falls on in `tz`.
function dayNumber(ms, tz) {
    return Math.floor(wallClock(ms, tz) / DAY_MS)
}

module.exports = { DAY_MS, isBcZone, isValidTimeZone, effectiveZone, correctLibraryInstant, wallClock, offsetMs, wallToUtc, dayNumber }
