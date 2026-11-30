// scheduling.js - group scheduling tools built on the same block/event data
// the availability engine uses. Everything here works in UTC milliseconds;
// only recurring blocks and the "daily window" filter look at wall-clock time
// in a given zone (see tz.js).
const { DAY_MS, wallClock, offsetMs, wallToUtc, dayNumber } = require('./tz')

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MIN = 60000

function mergeIntervals(list) {
    const sorted = list.filter(i => i.end > i.start).sort((a, b) => a.start - b.start)
    const out = []
    for (const i of sorted) {
        const last = out[out.length - 1]
        if (last && i.start <= last.end) {
            if (i.end > last.end) { last.end = i.end; if (i.label) last.label = i.label }
        } else out.push({ ...i })
    }
    return out
}

// Every busy block (buffers included) for a user touching [fromMs, toMs),
// one entry per block, unmerged. Manual DND is ignored on purpose: it is a
// "right now" switch, not a schedule.
function rawBusyIntervals(user, fromMs, toMs) {
    const { timezone, bufferBefore = 0, bufferAfter = 0, customBlocks = [], outlookBlocks = [] } = user
    const out = []

    // Recurring blocks: walk each calendar day (user's zone) from two days
    // before the window (midnight-wrapping blocks plus long buffers) to the
    // day after it ends (a buffer before an early-morning block).
    const firstDay = dayNumber(fromMs, timezone) - 2
    const lastDay = dayNumber(toMs, timezone) + 1
    for (let day = firstDay; day <= lastDay; day++) {
        const midnight = day * DAY_MS
        const dayName = DAYS[new Date(midnight).getUTCDay()]
        for (const b of customBlocks) {
            if (!b.enabled || !b.days.includes(dayName)) continue
            const before = b.bufferBeforeMinutes ?? bufferBefore
            const after = b.bufferAfterMinutes ?? bufferAfter
            const wraps = b.endMinutes <= b.startMinutes
            const endMinutes = wraps ? b.endMinutes + 1440 : b.endMinutes
            const start = wallToUtc(midnight + b.startMinutes * MIN, timezone) - before * MIN
            const end = wallToUtc(midnight + endMinutes * MIN, timezone, { later: true }) + after * MIN
            if (end > fromMs && start < toMs) out.push({ start, end, label: b.label })
        }
    }

    for (const ev of outlookBlocks) {
        const start = new Date(ev.startISO).getTime() - bufferBefore * MIN
        const end = new Date(ev.endISO).getTime() + bufferAfter * MIN
        if (end > fromMs && start < toMs) out.push({ start, end, label: ev.summary || 'Busy' })
    }
    return out
}

// Same, merged and sorted. Returns [{start, end, label}].
function busyIntervals(user, fromMs, toMs) {
    return mergeIntervals(rawBusyIntervals(user, fromMs, toMs))
}

function invert(busy, fromMs, toMs) {
    const free = []
    let cursor = fromMs
    for (const b of busy) {
        if (b.start >= toMs) break
        if (b.start > cursor) free.push({ start: cursor, end: b.start })
        cursor = Math.max(cursor, b.end)
        if (cursor >= toMs) break
    }
    if (cursor < toMs) free.push({ start: cursor, end: toMs })
    return free
}

// "Outside the daily window" intervals (e.g. before 09:00 and after 22:00)
// in a given timezone, to be treated as busy.
function dailyWindowBusy(tz, fromMs, toMs, startMin, endMin) {
    const out = []
    const firstDay = dayNumber(fromMs, tz) - 1
    const lastDay = dayNumber(toMs, tz) + 1
    for (let day = firstDay; day <= lastDay; day++) {
        const midnight = day * DAY_MS
        const at = (minutes, opts) => wallToUtc(midnight + minutes * MIN, tz, opts)
        out.push({ start: at(0), end: at(startMin) })
        out.push({ start: at(endMin, { later: true }), end: at(1440) })
    }
    return out
}

// Mutual free slots for a group.
// opts: {fromMs, toMs, durationMin, windowStartMin, windowEndMin}
// The daily window is applied in EVERY participant's own timezone.
function findCommonSlots(users, opts) {
    const { fromMs, toMs, durationMin = 60, windowStartMin = 540, windowEndMin = 1320 } = opts
    const dur = durationMin * MIN
    let all = []
    for (const u of users) {
        all = all.concat(busyIntervals(u, fromMs, toMs))
        if (windowStartMin > 0 || windowEndMin < 1440) {
            all = all.concat(dailyWindowBusy(u.timezone, fromMs, toMs, windowStartMin, windowEndMin))
        }
    }
    return invert(mergeIntervals(all), fromMs, toMs).filter(f => f.end - f.start >= dur)
}

function minutesOfDay(ms, tz) {
    return Math.floor((((wallClock(ms, tz) % DAY_MS) + DAY_MS) % DAY_MS) / MIN)
}

// Prefer times near the middle of everyone's window, away from its edges.
function scoreStart(users, startMs, durMs, windowStartMin, windowEndMin) {
    let score = 0
    for (const u of users) {
        const mins = minutesOfDay(startMs, u.timezone)
        const endMins = mins + durMs / MIN
        const center = (windowStartMin + windowEndMin) / 2
        score -= Math.abs(mins + (durMs / MIN) / 2 - center) / 60
        if (mins - windowStartMin < 30 || windowEndMin - endMins < 30) score -= 1
    }
    return score / users.length
}

// First instant >= ms that reads as a round multiple of `stepMs` on the
// clock in `tz` (so zones like India or Nepal get :00/:30, not :30/:15).
function alignUp(ms, stepMs, tz) {
    const offset = offsetMs(ms, tz)
    return Math.ceil((ms + offset) / stepMs) * stepMs - offset
}

// Concrete meeting suggestions: candidates on a step grid inside the free
// slots, ranked, with at most `perDay` per local day of the first user.
function suggestTimes(users, opts) {
    const { durationMin = 60, stepMin = 30, windowStartMin = 540, windowEndMin = 1320, limit = 8, perDay = 2, fromMs } = opts
    const dur = durationMin * MIN, step = stepMin * MIN
    const cands = []
    for (const f of findCommonSlots(users, opts)) {
        for (let s = alignUp(f.start, step, users[0].timezone); s + dur <= f.end; s += step) {
            if (s < fromMs) continue
            cands.push({ start: s, end: s + dur, score: scoreStart(users, s, dur, windowStartMin, windowEndMin) })
        }
    }
    cands.sort((a, b) => b.score - a.score || a.start - b.start)
    const perDayCount = {}
    const picked = []
    for (const c of cands) {
        const key = dayNumber(c.start, users[0].timezone)
        if ((perDayCount[key] || 0) >= perDay) continue
        perDayCount[key] = (perDayCount[key] || 0) + 1
        picked.push(c)
        if (picked.length >= limit) break
    }
    return picked.sort((a, b) => a.start - b.start)
}

// How many people are free in each time bucket, for a heatmap.
function overlapGrid(users, fromMs, toMs, bucketMin) {
    const bucket = bucketMin * MIN
    const busy = users.map(u => busyIntervals(u, fromMs, toMs))
    const cells = []
    for (let t = fromMs; t < toMs; t += bucket) {
        let freeCount = 0
        for (const b of busy) {
            if (!b.some(i => i.start < t + bucket && i.end > t)) freeCount++
        }
        cells.push({ start: t, free: freeCount, total: users.length })
    }
    return cells
}

module.exports = { busyIntervals, rawBusyIntervals, findCommonSlots, suggestTimes, overlapGrid, mergeIntervals, invert, DAYS }
