// icsImport.js - turns an uploaded .ics file into a flat list of busy events.
// Handles repeating events (weekly classes, standups...), moved/deleted single
// occurrences, all-day and "floating" times, and skips entries the calendar
// itself marks as cancelled or free.
const ical = require('node-ical')
const { wallToUtc, correctLibraryInstant, isBcZone } = require('./tz')

const DAY_MS = 86400000
const PAST_DAYS = 60       // repeating events are expanded this far back...
const FUTURE_DAYS = 400    // ...and this far ahead
const MAX_EVENTS = 5000

// Titles such as "SUMMARY;LANGUAGE=en-US:Standup" (Outlook) arrive as
// {val, params} instead of a plain string.
function textOf(v) {
    const raw = v && typeof v === 'object' ? v.val : v
    return String(raw == null ? '' : raw).trim().slice(0, 200)
}

// Times written without a time zone ("floating") mean the owner's local time.
// Naming the zone in the text lets the parser get daylight saving right,
// including inside repeating events.
function pinFloatingTimes(text, userTz) {
    const floating = /^(DTSTART|DTEND|EXDATE|RECURRENCE-ID)((?:;(?!TZID=)[^;:\r\n]+)*):(\d{8}T\d{6}(?:,\d{8}T\d{6})*)[ \t]*(?=\r?$)/i
    // Only inside events: time-zone definitions use floating DTSTARTs too.
    // One line at a time, so a made-up file full of unclosed events cannot
    // tie up the server.
    let inEvent = false
    return text
        .replace(/\r?\n[ \t]/g, '') // unfold long lines first
        // Windows/Outlook name the calendar library doesn't know yet.
        .replace(/(TZID[=:]"?)British Columbia Standard Time/gi, '$1America/Vancouver')
        .split('\n')
        .map((line) => {
            if (/^BEGIN:VEVENT/i.test(line)) inEvent = true
            else if (/^END:VEVENT/i.test(line)) inEvent = false
            else if (inEvent) return line.replace(floating, (_, prop, params, value) => `${prop};TZID=${userTz}${params}:${value}`)
            return line
        })
        .join('\n')
}

// All-day entries are calendar dates, parsed as midnight in the server's zone;
// turn them into midnight-to-midnight in the owner's zone.
function allDaySpan(start, end, userTz) {
    const dayOf = (d) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
    const first = dayOf(start)
    const length = end ? Math.max(1, Math.round((end - start) / DAY_MS)) : 1
    return [wallToUtc(first, userTz), wallToUtc(first + length * DAY_MS, userTz)]
}

function isBlocking(ev) {
    return String(ev.status || '').toUpperCase() !== 'CANCELLED'
        && String(ev.transparency || '').toUpperCase() !== 'TRANSPARENT'
}

// Returns {events: [{summary, startISO, endISO}], truncated} or null when the
// text is not a calendar at all.
function parseCalendar(text, userTz, now = Date.now()) {
    if (!/BEGIN:VCALENDAR/i.test(text)) return null
    const parsed = ical.parseICS(pinFloatingTimes(text, userTz))
    const events = []
    let truncated = false
    const from = new Date(now - PAST_DAYS * DAY_MS)
    const to = new Date(now + FUTURE_DAYS * DAY_MS)

    for (const key in parsed) {
        const ev = parsed[key]
        if (!ev || ev.type !== 'VEVENT' || !ev.start) continue
        const allDay = ev.datetype === 'date' || Boolean(ev.start.dateOnly)

        let instances
        if (ev.rrule) {
            // A rule repeating every second/minute is never a real calendar
            // entry and would lock the server up while expanding.
            if (/FREQ=(SECONDLY|MINUTELY)/i.test(String(ev.rrule))) { truncated = true; continue }
            try {
                instances = ical.expandRecurringEvent(ev, { from, to, expandOngoing: true })
            } catch (err) {
                console.error('Could not expand a repeating event:', err.message)
                truncated = true
                instances = [{ start: ev.start, end: ev.end, event: ev, summary: ev.summary }]
            }
        } else {
            // One-off event.
            instances = [{ start: ev.start, end: ev.end, event: ev, summary: ev.summary }]
        }

        for (const i of instances) {
            const source = i.event || ev
            if (!isBlocking(source) || !i.start) continue
            // A date the parser couldn't read costs that entry, not the file.
            if (!(i.start instanceof Date) || (i.end && !(i.end instanceof Date))) { truncated = true; continue }
            const wholeDay = source.datetype === 'date' || Boolean(i.start.dateOnly) || (allDay && !i.isOverride)
            const zone = (source.start && source.start.tz) || ev.start.tz
            const timed = (d) => (d ? correctLibraryInstant(d.getTime(), zone) : NaN)
            const [start, end] = wholeDay ? allDaySpan(i.start, i.end, userTz) : [timed(i.start), timed(i.end)]
            if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
            if (events.length >= MAX_EVENTS) { truncated = true; break }
            events.push({
                summary: textOf(i.summary) || textOf(ev.summary) || 'Busy Slot',
                startISO: new Date(start).toISOString(),
                endISO: new Date(end).toISOString()
            })
        }
    }
    // Nothing readable at all: report failure so an earlier import survives.
    if (truncated && !events.length) return null
    // Outlook names US and BC Pacific time alike. A file that carries its own old clock-change rule for that name
    // puts BC winter times an hour late, and we cannot tell a BC class from a Seattle meeting: say so, don't guess.
    const pacificNamed = isBcZone(userTz) && /TZID[=:]"?Pacific (Standard|Daylight) Time/i.test(text)
    return { events, truncated, pacificNamed }
}

module.exports = { parseCalendar }
