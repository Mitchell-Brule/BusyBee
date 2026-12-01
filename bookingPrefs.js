// bookingPrefs.js - what an owner offers on their booking link.
const { cleanText } = require('./validate');

const DURATIONS = [15, 30, 45, 60, 90];
const NOTICE_HOURS = [0, 1, 2, 4, 12, 24, 48, 72, 168];
const MAX_DAYS_AHEAD = 60;

// The same offer the link made before there were settings.
const DEFAULTS = Object.freeze({
    days: [0, 1, 2, 3, 4, 5, 6], // 0 = Sunday, in the owner's time zone
    startMin: 540,               // 9:00
    endMin: 1080,                // 18:00
    noticeHours: 2,
    daysAhead: 10,
    durations: DURATIONS,
    message: '',                 // shown to visitors
    location: ''                 // sent only with a confirmation
});

const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const uniqueFrom = (v, allowed) => Array.isArray(v) && v.length > 0 && v.every(x => allowed.includes(x))
    ? allowed.filter(x => v.includes(x)) : null;

// Strict: {prefs} when every value is usable, else {error} in plain words.
function checkPrefs(input) {
    const p = { ...DEFAULTS, ...(input && typeof input === 'object' && !Array.isArray(input) ? input : {}) };
    const days = uniqueFrom(p.days, DEFAULTS.days);
    if (!days) return { error: 'Pick at least one day.' };
    const durations = uniqueFrom(p.durations, DURATIONS);
    if (!durations) return { error: 'Pick at least one meeting length.' };
    if (!whole(p.startMin, 0, 1425) || !whole(p.endMin, 15, 1440) || p.startMin % 15 || p.endMin % 15) {
        return { error: 'Use times on the quarter hour.' };
    }
    if (p.endMin - p.startMin < Math.min(...durations)) return { error: 'The end must leave room for your shortest meeting.' };
    if (!NOTICE_HOURS.includes(p.noticeHours)) return { error: 'Pick a notice period from the list.' };
    if (!whole(p.daysAhead, 1, MAX_DAYS_AHEAD)) return { error: `Days ahead must be between 1 and ${MAX_DAYS_AHEAD}.` };
    return {
        prefs: {
            days, durations, startMin: p.startMin, endMin: p.endMin, noticeHours: p.noticeHours, daysAhead: p.daysAhead,
            message: cleanText(p.message, 300), location: cleanText(p.location, 200)
        }
    };
}

// What is stored in the database. Anything unreadable falls back to the defaults.
function readPrefs(stored) {
    if (!stored) return { ...DEFAULTS };
    try {
        const checked = checkPrefs(JSON.parse(stored));
        return checked.prefs || { ...DEFAULTS };
    } catch (_) {
        return { ...DEFAULTS };
    }
}

module.exports = { DEFAULTS, DURATIONS, NOTICE_HOURS, MAX_DAYS_AHEAD, checkPrefs, readPrefs };
