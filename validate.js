// validate.js - small input checks shared by the routes.
const EMAIL_RE = /^[^\s@<>",;\\()[\]]+@[^\s@<>"',;:\\()[\]?&=/]+\.[^\s@<>"',;:\\()[\]?&=/]+$/

// One line of user text: strings (or numbers) only, control characters and
// line breaks flattened to spaces, trimmed and length-capped.
function cleanText(v, max) {
    if (typeof v !== 'string' && typeof v !== 'number') return ''
    return String(v).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, max).trim()
}

function isEmail(v) {
    return typeof v === 'string' && v.length <= 120 && EMAIL_RE.test(v)
}

// An ISO date string with a sane year, or null.
function parseDate(v) {
    if (typeof v !== 'string' || v.length > 40) return null
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) return null
    const year = d.getUTCFullYear()
    return year >= 1970 && year <= 2200 ? d : null
}

module.exports = { cleanText, isEmail, parseDate }
