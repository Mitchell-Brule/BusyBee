// availability.js
const { rawBusyIntervals, mergeIntervals } = require('./scheduling')

// If a person is currently busy but free again within this many minutes,
// report "Available Soon" instead of flat "Busy" - the Teams-style nuance
// the whole point of this engine is to surface.
const SOON_THRESHOLD_MINUTES = 15

const DAY_MS = 86400000

// Returns { status, validUntil, reason }
// status is one of: 'DND', 'Busy', 'Available Soon', 'Available'
// validUntil is when they are actually free again: back-to-back and
// overlapping blocks count as one stretch.
function computeStatus(user, nowUTC = new Date()) {
    const { manualOverride } = user

    if (manualOverride) {
        return { status: manualOverride, validUntil: null, reason: 'Manually set' }
    }

    const now = nowUTC.getTime()
    const raw = rawBusyIntervals(user, now - DAY_MS, now + 8 * DAY_MS)
    const stretch = mergeIntervals(raw).find(i => i.start <= now && now < i.end)

    if (!stretch) {
        return { status: 'Available', validUntil: null, reason: null }
    }

    // The reason shown is whatever is on right now (the longest of them),
    // not something later in the same stretch.
    const active = raw.filter(i => i.start <= now && now < i.end).sort((a, b) => b.end - a.end)[0]

    const minutesUntilFree = Math.floor((stretch.end - now) / 60000)
    const status = minutesUntilFree <= SOON_THRESHOLD_MINUTES ? 'Available Soon' : 'Busy'

    return { status, validUntil: new Date(stretch.end), reason: active.label }
}

module.exports = { computeStatus, SOON_THRESHOLD_MINUTES }
