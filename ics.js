// ics.js - minimal iCalendar writer for exporting BusyBee plans.
function icsEscape(t) {
    return String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
}

function icsDate(iso) {
    return new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

// events: [{uid, summary, startISO, endISO, location?, description?}]
function buildIcs(events) {
    const stamp = icsDate(new Date().toISOString());
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//BusyBee//Plans//EN', 'CALSCALE:GREGORIAN'];
    for (const e of events) {
        lines.push(
            'BEGIN:VEVENT',
            `UID:${e.uid}@busybee`,
            `DTSTAMP:${stamp}`,
            `DTSTART:${icsDate(e.startISO)}`,
            `DTEND:${icsDate(e.endISO)}`,
            `SUMMARY:${icsEscape(e.summary)}`,
            ...(e.location ? [`LOCATION:${icsEscape(e.location)}`] : []),
            ...(e.description ? [`DESCRIPTION:${icsEscape(e.description)}`] : []),
            'END:VEVENT'
        );
    }
    lines.push('END:VCALENDAR');
    return lines.join('\r\n') + '\r\n';
}

module.exports = { buildIcs, icsEscape, icsDate };
