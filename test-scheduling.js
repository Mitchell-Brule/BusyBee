// Run: node test-scheduling.js
const assert = require('assert');
const { busyIntervals, findCommonSlots, suggestTimes, overlapGrid } = require('./scheduling');
const { fromZonedTime } = require('date-fns-tz');

let passed = 0;
function t(name, fn) {
    try { fn(); passed++; console.log('ok  -', name); }
    catch (e) { console.error('FAIL -', name, '\n   ', e.message); process.exitCode = 1; }
}
const at = (iso, tz) => fromZonedTime(iso, tz).getTime();
const block = (label, start, end, days, extra = {}) => ({ label, startMinutes: start, endMinutes: end, days, enabled: true, ...extra });

// A west-coast zone that still changes its clocks (Vancouver stopped in 2026;
// see test-refine.js for that).
const TZ = 'America/Los_Angeles';
// Mon 2027-01-04 is a Monday.
const day0 = at('2027-01-04T00:00:00', TZ);
const day1 = at('2027-01-05T00:00:00', TZ);

t('recurring block yields one busy interval with buffers', () => {
    const u = { timezone: TZ, bufferBefore: 10, bufferAfter: 20, customBlocks: [block('Class', 600, 660, ['Mon'])], outlookBlocks: [] };
    const b = busyIntervals(u, day0, day1);
    assert.strictEqual(b.length, 1);
    assert.strictEqual(b[0].start, at('2027-01-04T09:50:00', TZ));
    assert.strictEqual(b[0].end, at('2027-01-04T11:20:00', TZ));
});

t('midnight-wrapping block (sleep) covers both sides of midnight', () => {
    const u = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('Sleep', 23 * 60, 7 * 60, ['Mon'])], outlookBlocks: [] };
    const b = busyIntervals(u, day0, day1 + 86400000);
    assert.strictEqual(b[0].start, at('2027-01-04T23:00:00', TZ));
    assert.strictEqual(b[0].end, at('2027-01-05T07:00:00', TZ));
});

t('disabled blocks are ignored', () => {
    const u = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('X', 600, 660, ['Mon'], { enabled: false })], outlookBlocks: [] };
    assert.strictEqual(busyIntervals(u, day0, day1).length, 0);
});

t('imported events get default buffers and merge with overlapping blocks', () => {
    const u = {
        timezone: TZ, bufferBefore: 0, bufferAfter: 30,
        customBlocks: [block('Lunch', 12 * 60, 13 * 60, ['Mon'])],
        outlookBlocks: [{ summary: 'Meeting', startISO: '2027-01-04T21:30:00Z', endISO: '2027-01-04T22:00:00Z' }] // 13:30-14:00 PST
    };
    const b = busyIntervals(u, day0, day1);
    // lunch 12:00-13:30 (with 30 after) touches meeting starting 13:30 -> merged to 14:30
    assert.strictEqual(b.length, 1);
    assert.strictEqual(b[0].end, at('2027-01-04T14:30:00', TZ));
});

t('common slots: two people, window applied', () => {
    const a = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('A', 9 * 60, 12 * 60, ['Mon'])], outlookBlocks: [] };
    const b = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('B', 13 * 60, 17 * 60, ['Mon'])], outlookBlocks: [] };
    const slots = findCommonSlots([a, b], { fromMs: day0, toMs: day1, durationMin: 30, windowStartMin: 540, windowEndMin: 1260 });
    // free for both: 12:00-13:00 and 17:00-21:00
    assert.strictEqual(slots.length, 2);
    assert.strictEqual(slots[0].start, at('2027-01-04T12:00:00', TZ));
    assert.strictEqual(slots[0].end, at('2027-01-04T13:00:00', TZ));
    assert.strictEqual(slots[1].end, at('2027-01-04T21:00:00', TZ));
});

t('duration filters out too-short gaps', () => {
    const a = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('A', 9 * 60, 12 * 60, ['Mon'])], outlookBlocks: [] };
    const b = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('B', 13 * 60, 17 * 60, ['Mon'])], outlookBlocks: [] };
    const slots = findCommonSlots([a, b], { fromMs: day0, toMs: day1, durationMin: 90, windowStartMin: 540, windowEndMin: 1260 });
    assert.strictEqual(slots.length, 1);
});

t('window is applied in each participant timezone (west coast + Berlin)', () => {
    const van = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [], outlookBlocks: [] };
    const ber = { timezone: 'Europe/Berlin', bufferBefore: 0, bufferAfter: 0, customBlocks: [], outlookBlocks: [] };
    // 9:00-22:00 local for both. Berlin is 9h ahead, so overlap is Van 09:00-13:00 == Ber 18:00-22:00.
    const slots = findCommonSlots([van, ber], { fromMs: day0, toMs: day1, durationMin: 60, windowStartMin: 540, windowEndMin: 1320 });
    const target = slots.find(s => s.start === at('2027-01-04T09:00:00', TZ));
    assert.ok(target, 'expected slot starting 09:00 west coast');
    assert.strictEqual(target.end, at('2027-01-04T13:00:00', TZ));
});

t('suggestions respect perDay and fit inside free slots', () => {
    const u1 = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [], outlookBlocks: [] };
    const u2 = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [], outlookBlocks: [] };
    const s = suggestTimes([u1, u2], { fromMs: day0, toMs: day0 + 3 * 86400000, durationMin: 60, windowStartMin: 540, windowEndMin: 1260, limit: 10, perDay: 2 });
    assert.strictEqual(s.length, 6);
    for (const x of s) assert.strictEqual(x.end - x.start, 3600000);
});

t('suggestions are mid-window rather than at the very edge', () => {
    const u1 = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [], outlookBlocks: [] };
    const u2 = { ...u1 };
    const s = suggestTimes([u1, u2], { fromMs: day0, toMs: day1, durationMin: 60, windowStartMin: 540, windowEndMin: 1260, limit: 1, perDay: 1 });
    const hr = new Date(s[0].start).toLocaleString('en-US', { timeZone: TZ, hour: 'numeric', hour12: false });
    assert.ok(Number(hr) >= 12 && Number(hr) <= 16, 'got hour ' + hr);
});

t('overlap grid counts free people per bucket', () => {
    const a = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [block('A', 600, 660, ['Mon'])], outlookBlocks: [] };
    const b = { timezone: TZ, bufferBefore: 0, bufferAfter: 0, customBlocks: [], outlookBlocks: [] };
    const cells = overlapGrid([a, b], day0, day0 + 12 * 3600000, 60);
    assert.strictEqual(cells.length, 12);
    assert.strictEqual(cells[10].free, 1); // 10:00 local = hour index 8 in UTC-8 (day0 is local midnight)
    assert.strictEqual(cells[0].free, 2);
});

console.log(`\n${passed} passed`);
