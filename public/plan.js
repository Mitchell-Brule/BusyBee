// plan.js - Plan tab (find a time, groups, overlap heatmap, proposals) and
// Week tab (your own day-by-day timeline). Shares globals from app.js
// (apiFetch, avatarColor, initials). No inline handlers: the extension's CSP
// forbids them, so everything is wired with addEventListener / delegation.

const Plan = {
    friends: [],
    groups: [],
    selected: new Set(),
    lastResult: null,
    weekOffset: 0,
    wired: false
};

function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function $(id) { return document.getElementById(id); }
function planMsg(text, kind) {
    const el = $('planMsg');
    if (!text) { el.hidden = true; return; }
    el.className = 'inline-msg' + (kind ? ' ' + kind : '');
    el.innerText = text;
    el.hidden = false;
}
function fmtDay(iso, tz) {
    return new Date(iso).toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
}
function fmtClock(iso, tz) {
    return new Date(iso).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
}
function updateBadge() {
    const n = (Plan.pendingPlans || 0) + (Plan.pendingBookings || 0);
    const b = $('planBadge');
    if (b) { b.innerText = n; b.hidden = n === 0; }
}
function minutesFromTime(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }

// ------------------------------------------------------------------ boot
async function initPlan() {
    if (!Plan.wired) {
        Plan.wired = true;
        $('findTimeBtn').addEventListener('click', findTimes);
        $('heatmapBtn').addEventListener('click', showHeatmap);
        $('saveGroupBtn').addEventListener('click', saveGroup);
        $('selectAllBtn').addEventListener('click', () => {
            const all = Plan.selected.size === Plan.friends.length;
            Plan.selected = new Set(all ? [] : Plan.friends.map(f => f.id));
            renderChips();
        });
        $('weekDays').addEventListener('click', (e) => {
            const bar = e.target.closest('.week-bar');
            if (bar) $('weekDetail').innerText = bar.closest('.week-row').querySelector('.week-label').innerText + ' · ' + bar.title;
        });
        $('prevWeek').addEventListener('click', () => { Plan.weekOffset--; renderWeek(); });
        $('nextWeek').addEventListener('click', () => { Plan.weekOffset++; renderWeek(); });
        $('thisWeek').addEventListener('click', () => { Plan.weekOffset = 0; renderWeek(); });

        document.querySelectorAll('.tab-btn').forEach(btn => btn.addEventListener('click', () => {
            if (btn.dataset.view === 'plan') { loadPeople(); loadPlans(); loadBooking(); }
            if (btn.dataset.view === 'week') renderWeek();
        }));

        // Delegated clicks inside dynamic lists
        $('view-plan').addEventListener('click', onPlanClick);
        $('bookingBox').addEventListener('click', onBookingClick);
        $('bookingRequests').addEventListener('click', onBookingClick);
        const exportBtn = $('exportDataBtn');
        if (exportBtn) exportBtn.addEventListener('click', downloadBackup);
    }
    await loadPeople();
    loadPlans();
    loadBooking();
    if (!Plan.timer) Plan.timer = setInterval(() => { loadPlans(); loadBooking(); }, 30000);
    wireTemplates();
}

async function loadPeople() {
    try {
        const [f, g] = await Promise.all([apiFetch('/api/friends'), apiFetch('/api/groups')]);
        Plan.friends = f.friends;
        Plan.groups = g.groups;
        // drop selections for people who are gone
        Plan.selected = new Set([...Plan.selected].filter(id => Plan.friends.some(x => x.id === id)));
        renderChips();
    } catch (err) { planMsg(err.message, 'error'); }
}

function renderChips() {
    const gc = $('groupChips'), fc = $('friendChips');
    gc.innerHTML = Plan.groups.map(g => `<span class="chip group" data-group="${g.id}">${esc(g.name)}<button class="chip-x" data-delgroup="${g.id}" title="Delete group">×</button></span>`).join('');
    if (!Plan.friends.length) { fc.innerHTML = '<div class="empty-state">Add some contacts first — then pick who to schedule with.</div>'; return; }
    fc.innerHTML = Plan.friends.map(f => `
        <span class="chip ${Plan.selected.has(f.id) ? 'on' : ''}" data-friend="${f.id}">
            <span class="chip-av" style="background:${avatarColor(f.name)}">${esc(initials(f.name))}</span>${esc(f.name)}
        </span>`).join('');
    $('selectAllBtn').innerText = Plan.selected.size === Plan.friends.length ? 'Clear' : 'All';
}

function onPlanClick(e) {
    if (e.target.closest('[data-ics]')) return downloadIcs();
    const t = e.target.closest('[data-friend],[data-group],[data-delgroup],[data-drop],[data-propose],[data-sendplan],[data-respond],[data-cancelplan],[data-cell]');
    if (!t) return;
    if (t.dataset.delgroup) { e.stopPropagation(); return tapAgain(t.closest('[data-delgroup]'), 'Delete?') && deleteGroup(t.dataset.delgroup); }
    if (t.dataset.group) {
        const g = Plan.groups.find(x => String(x.id) === t.dataset.group);
        if (g) { Plan.selected = new Set(g.memberIds.filter(id => Plan.friends.some(f => f.id === id))); renderChips(); }
        return;
    }
    if (t.dataset.friend) {
        const id = t.dataset.friend;
        if (Plan.selected.has(id)) Plan.selected.delete(id); else Plan.selected.add(id);
        return renderChips();
    }
    if (t.dataset.drop) { Plan.selected.delete(t.dataset.drop); renderChips(); return findTimes(); }
    if (t.dataset.propose !== undefined) return openProposeForm(Number(t.dataset.propose));
    if (t.dataset.sendplan !== undefined) return sendPlan(Number(t.dataset.sendplan));
    if (t.dataset.respond) return respondPlan(t.dataset.plan, t.dataset.respond);
    if (t.dataset.cancelplan) return tapAgain(t, 'Tap again to cancel') && cancelPlan(t.dataset.cancelplan);
    if (t.dataset.cell !== undefined) return proposeFromCell(t.dataset.cell);
}

function currentOpts() {
    return {
        duration: $('planDuration').value,
        days: $('planDays').value,
        winStart: minutesFromTime($('planWinStart').value),
        winEnd: minutesFromTime($('planWinEnd').value) || 1440
    };
}
function queryString() {
    const o = currentOpts();
    return `with=${[...Plan.selected].join(',')}&duration=${o.duration}&days=${o.days}&winStart=${o.winStart}&winEnd=${o.winEnd}`;
}
function requireSelection() {
    if (!Plan.selected.size) { planMsg('Pick at least one person first.', 'error'); return false; }
    return true;
}

// ------------------------------------------------------------------ find a time
async function findTimes() {
    planMsg('');
    if (!requireSelection()) return;
    $('planHeatmap').innerHTML = '';
    $('planResults').innerHTML = '<div class="empty-state">Looking…</div>';
    try {
        const r = await apiFetch('/api/schedule/find-time?' + queryString());
        Plan.lastResult = r;
        if (!r.suggestions.length) {
            const hint = (r.blockers && r.blockers.length)
                ? `<div class="blockers">Without ${r.blockers.slice(0, 3).map(b => `<button class="link-btn" data-drop="${b.id}">${esc(b.name)}</button> (${b.timesWithout} times)`).join(' or ')} there are options — tap a name to drop them.</div>` : '';
            $('planResults').innerHTML = '<div class="empty-state">No time works for everyone in that window. Try a shorter meeting, more days, or a wider daily window.</div>' + hint;
            return;
        }
        const me = currentUser ? currentUser.id : null;
        const names = Object.fromEntries(r.participants.map(p => [p.id, p.name]));
        $('planResults').innerHTML = `<div class="result-head">Best times for ${r.participants.length} people · ${r.durationMin} min</div>` + r.suggestions.map((s, i) => {
            const local = r.participants.map(p => `<div class="sg-local"><span>${esc(p.id === me ? 'You' : p.name)}</span><span>${esc(s.local[p.id])}</span></div>`).join('');
            return `<div class="suggestion" id="sg-${i}">
                <div class="sg-top"><strong>${esc(fmtDay(s.startISO, myTz()))}</strong> · ${esc(fmtClock(s.startISO, myTz()))} – ${esc(fmtClock(s.endISO, myTz()))}
                <button class="btn-sm" data-propose="${i}">Propose</button></div>
                ${r.participants.length > 2 || r.participants.some(p => p.timezone !== myTz()) ? `<div class="sg-locals">${local}</div>` : ''}
                <div class="sg-form" id="sg-form-${i}" hidden></div>
            </div>`;
        }).join('');
    } catch (err) {
        $('planResults').innerHTML = '';
        planMsg(err.message, 'error');
    }
}
function myTz() { return (currentUser && currentUser.timezone) || Intl.DateTimeFormat().resolvedOptions().timeZone; }

function openProposeForm(i, presetStart, presetEnd) {
    const holder = presetStart ? $('heatForm') : $('sg-form-' + i);
    if (!holder) return;
    // The people these times were worked out for, even if the chips have been
    // changed since.
    const source = presetStart ? Plan.heat : Plan.lastResult;
    const people = source.participants.filter(p => !currentUser || p.id !== currentUser.id);
    const sg = presetStart ? { startISO: presetStart, endISO: presetEnd } : source.suggestions[i];
    holder.hidden = false;
    holder.dataset.start = sg.startISO;
    holder.dataset.end = sg.endISO;
    holder.dataset.invite = people.map(p => p.id).join(',');
    holder.innerHTML = `
        <input type="text" class="plan-title" placeholder="What's the plan? e.g. Climbing" maxlength="80">
        <input type="text" class="plan-note" placeholder="Note (optional)" maxlength="300">
        <select class="plan-repeat" aria-label="Repeat">
            <option value="1">Just once</option><option value="4">Weekly for 4 weeks</option>
            <option value="8">Weekly for 8 weeks</option><option value="12">Weekly for 12 weeks</option>
        </select>
        <div class="sg-who">${presetStart ? esc(fmtDay(sg.startISO, myTz()) + ' · ' + fmtClock(sg.startISO, myTz()) + ' – ' + fmtClock(sg.endISO, myTz())) + '<br>' : ''}Inviting ${esc(people.map(p => p.name).join(', '))}</div>
        <button class="btn-primary" data-sendplan="${presetStart ? -1 : i}">Send invite</button>`;
    holder.querySelector('.plan-title').focus();
}

async function sendPlan(i) {
    const holder = i === -1 ? $('heatForm') : $('sg-form-' + i);
    const title = holder.querySelector('.plan-title').value.trim();
    holder.querySelector('.need-title')?.remove();
    if (!title) {
        holder.insertAdjacentHTML('beforeend', '<div class="inline-msg error need-title">Give the plan a name first.</div>');
        holder.querySelector('.plan-title').focus();
        return;
    }
    const button = holder.querySelector('[data-sendplan]');
    if (button.disabled) return; // a double tap must not send two invites
    button.disabled = true;
    const old = holder.querySelector('.inline-msg');
    if (old) old.remove();
    try {
        const r = await apiFetch('/api/plans', {
            method: 'POST',
            body: JSON.stringify({
                title, note: holder.querySelector('.plan-note').value,
                startISO: holder.dataset.start, endISO: holder.dataset.end,
                repeatWeeks: Number(holder.querySelector('.plan-repeat').value),
                inviteIds: holder.dataset.invite.split(',').filter(Boolean)
            })
        });
        holder.innerHTML = `<div class="inline-msg success">${esc(r.message)}</div>`;
        loadPlans();
        if (typeof refreshMyStatus === 'function') refreshMyStatus();
    } catch (err) {
        button.disabled = false;
        holder.insertAdjacentHTML('beforeend', `<div class="inline-msg error">${esc(err.message)}</div>`);
    }
}

// ------------------------------------------------------------------ groups
async function saveGroup() {
    planMsg('');
    if (!requireSelection()) return;
    const input = $('groupName');
    const val = input.value.trim();
    if (!val) { input.hidden = false; input.focus(); planMsg('Type a name for the group, then press Save group again.', ''); return; }
    try {
        await apiFetch('/api/groups', { method: 'POST', body: JSON.stringify({ name: val, memberIds: [...Plan.selected] }) });
        input.value = ''; input.hidden = true;
        planMsg('Group saved.', 'success');
        await loadPeople();
    } catch (err) { planMsg(err.message, 'error'); }
}
async function deleteGroup(id) {
    try { await apiFetch('/api/groups/' + id, { method: 'DELETE' }); await loadPeople(); }
    catch (err) { planMsg(err.message, 'error'); }
}

// ------------------------------------------------------------------ heatmap
async function showHeatmap() {
    planMsg('');
    if (!requireSelection()) return;
    $('planResults').innerHTML = '';
    $('planHeatmap').innerHTML = '<div class="empty-state">Building…</div>';
    try {
        const days = Math.min(7, Number($('planDays').value));
        const r = await apiFetch(`/api/schedule/heatmap?with=${[...Plan.selected].join(',')}&days=${days}&bucket=60`);
        Plan.heat = r;
        const tz = r.timezone;
        // Group cells by local day; hours 7..23 only
        const byDay = new Map();
        r.cells.forEach((c, idx) => {
            const key = fmtDay(c.startISO, tz);
            const hour = Number(new Date(c.startISO).toLocaleString('en-US', { timeZone: tz, hour: 'numeric', hour12: false })) % 24;
            if (!byDay.has(key)) byDay.set(key, []);
            byDay.get(key).push({ ...c, hour, idx });
        });
        const hours = []; for (let h = 7; h <= 22; h++) hours.push(h);
        const capped = Number($('planDays').value) > 7 ? ', next 7 days' : '';
        let html = `<div class="result-head">Who's free when (${r.participants.length} people, your time${capped})</div>
            <div class="heat"><div class="heat-row heat-hours"><span></span>${hours.map(h => `<span>${h % 12 || 12}</span>`).join('')}</div>`;
        for (const [day, cells] of byDay) {
            html += `<div class="heat-row"><span class="heat-day">${esc(day.replace(',', ''))}</span>` + hours.map(h => {
                const c = cells.find(x => x.hour === h);
                if (!c) return '<span class="heat-cell empty"></span>';
                const frac = c.free / c.total;
                const cls = frac === 1 ? 'all' : frac >= 0.66 ? 'most' : frac > 0 ? 'some' : 'none';
                return `<span class="heat-cell ${cls}" data-cell="${c.idx}" title="${c.free}/${c.total} free · ${esc(fmtClock(c.startISO, tz))}"></span>`;
            }).join('') + '</div>';
        }
        html += `</div><div class="heat-legend"><span class="heat-cell all"></span> everyone <span class="heat-cell most"></span> most <span class="heat-cell some"></span> some <span class="heat-cell none"></span> nobody</div>
            <div class="panel-hint" style="margin-top:6px">Tap a green cell to propose a plan at that hour.</div><div id="heatForm" class="sg-form" hidden></div>`;
        $('planHeatmap').innerHTML = html;
    } catch (err) {
        $('planHeatmap').innerHTML = '';
        planMsg(err.message, 'error');
    }
}

function proposeFromCell(idx) {
    const c = Plan.heat.cells[Number(idx)];
    const fail = (text) => { const f = $('heatForm'); if (f) f.hidden = true; planMsg(text, 'error'); };
    if (!c || c.free !== c.total) return fail('Not everyone is free then — pick a green cell.');
    const dur = Number($('planDuration').value);
    const start = Date.parse(c.startISO), end = start + dur * 60000;
    if (start < Date.now()) return fail('That hour has already started — pick a later one.');
    const bucket = Plan.heat.bucketMin * 60000;
    const covered = Plan.heat.cells.filter(x => Date.parse(x.startISO) < end && Date.parse(x.startISO) + bucket > start);
    const last = covered[covered.length - 1];
    if (Date.parse(last.startISO) + bucket < end || covered.some(x => x.free !== x.total)) {
        return fail(`Not everyone is free for the whole ${$('planDuration').selectedOptions[0].text} from then — try another cell or a shorter length.`);
    }
    planMsg('');
    openProposeForm(0, new Date(start).toISOString(), new Date(end).toISOString());
    $('heatForm').scrollIntoView({ block: 'nearest' });
}

// ------------------------------------------------------------------ plans / invites
async function loadPlans() {
    const box = $('planInvites');
    try {
        const { plans } = await apiFetch('/api/plans');
        const pending = plans.filter(p => p.myResponse === 'pending');
        Plan.pendingPlans = pending.length; updateBadge();
        const ids = new Set(pending.map(p => 'p' + p.id));
        if (Plan.seen) pending.filter(p => !Plan.seen.has('p' + p.id)).forEach(p => notify('New plan from ' + p.creatorName, p.title));
        Plan.seen = new Set([...(Plan.seen || []), ...ids]);
        if (!plans.length) { box.innerHTML = ''; return; }
        const tz = myTz();
        const card = (p) => {
            const answers = p.invites.map(i => `<span class="resp ${i.response}">${esc(i.id === (currentUser && currentUser.id) ? 'You' : i.name)} · ${i.response}</span>`).join('');
            const many = p.repeat && p.repeat.count > 1;
            let actions = '';
            if (p.isCreator) actions = `<button class="btn-sm ghost" data-cancelplan="${p.id}">${many ? 'Cancel all dates' : 'Cancel plan'}</button>`;
            else if (p.myResponse === 'pending') actions = `<button class="btn-sm" data-plan="${p.id}" data-respond="accepted">${many ? 'Accept all' : 'Accept'}</button> <button class="btn-sm ghost" data-plan="${p.id}" data-respond="declined">Decline</button>`;
            else if (p.myResponse === 'accepted') actions = `<button class="btn-sm ghost" data-plan="${p.id}" data-respond="declined">${many ? 'Leave all dates' : "Can't make it"}</button>`;
            else actions = `<button class="btn-sm ghost" data-plan="${p.id}" data-respond="accepted">${many ? 'Join all dates' : 'Join after all'}</button>`;
            return `<div class="plan-card ${p.myResponse === 'pending' ? 'pending' : ''}">
                <div class="plan-title-row"><strong>${esc(p.title)}</strong><span class="plan-by">${p.isCreator ? 'You proposed' : esc(p.creatorName) + ' proposed'}</span></div>
                <div class="plan-when">${esc(fmtDay(p.startISO, tz))} · ${esc(fmtClock(p.startISO, tz))} – ${esc(fmtClock(p.endISO, tz))}</div>
                ${many ? `<div class="plan-note-text">Weekly · ${p.repeat.count} dates left, last one ${esc(fmtDay(p.repeat.lastISO, tz))}</div>` : ''}
                ${p.note ? `<div class="plan-note-text">${esc(p.note)}</div>` : ''}
                ${p.conflict ? `<div class="plan-conflict">⚠ Overlaps something on your calendar${many ? ` (${p.repeat.conflicts} of ${p.repeat.count} dates)` : ''}</div>` : ''}
                <div class="resp-row">${answers}</div>
                <div class="plan-actions">${actions}</div>
            </div>`;
        };
        box.innerHTML = `<div class="panel"><h3>Plans${pending.length ? ` · ${pending.length} waiting on you` : ''}</h3>${plans.map(card).join('')}
            <div style="margin-top:10px;"><button class="link-btn" data-ics="1">Download as calendar file (.ics)</button></div></div>`;
    } catch (err) { box.innerHTML = ''; }
}

async function downloadIcs() {
    try {
        const token = await getToken();
        const res = await fetch(API_BASE + '/api/schedule/export.ics', { headers: { Authorization: 'Bearer ' + token } });
        if (!res.ok) throw new Error('Could not export.');
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url; a.download = 'busybee-plans.ics';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) { planMsg(err.message, 'error'); }
}

async function respondPlan(id, response) {
    try {
        await apiFetch(`/api/plans/${id}/respond`, { method: 'POST', body: JSON.stringify({ response }) });
        await loadPlans();
        if (typeof refreshMyStatus === 'function') refreshMyStatus();
    } catch (err) { planMsg(err.message, 'error'); }
}
async function cancelPlan(id) {
    try {
        await apiFetch('/api/plans/' + id, { method: 'DELETE' });
        await loadPlans();
        if (typeof refreshMyStatus === 'function') refreshMyStatus();
    } catch (err) { planMsg(err.message, 'error'); }
}

// ------------------------------------------------------------------ my week
async function renderWeek() {
    const box = $('weekDays');
    box.innerHTML = '<div class="empty-state">Loading…</div>';
    $('weekDetail').innerText = '';
    try {
        const r = await apiFetch('/api/schedule/week?offset=' + Plan.weekOffset);
        const first = r.days[0], last = r.days[6];
        $('weekRange').innerText = first.label + ' – ' + last.label;
        const hourTicks = [0, 6, 12, 18, 24].map(h => `<span style="left:${h / 24 * 100}%">${h === 0 || h === 24 ? '12a' : h === 12 ? '12p' : (h % 12) + (h < 12 ? 'a' : 'p')}</span>`).join('');
        box.innerHTML = `<div class="week-ticks"><span class="week-label"></span><div class="week-track">${hourTicks}</div><span class="week-free"></span></div>` +
            r.days.map(d => {
                const bars = d.blocks.map(b => {
                    const s = b.startMin / 1440 * 100;
                    const w = Math.max(b.endMin - b.startMin, 0) / 1440 * 100;
                    return `<div class="week-bar" style="left:${s}%;width:${Math.max(w, 0.6)}%" title="${esc(b.label)} · ${esc(fmtClock(b.startISO, r.timezone))}–${esc(fmtClock(b.endISO, r.timezone))}"><span>${esc(b.label)}</span></div>`;
                }).join('');
                const hrs = (d.freeMinutes / 60).toFixed(1).replace(/\.0$/, '');
                return `<div class="week-row"><span class="week-label">${esc(d.label)}</span><div class="week-track">${bars}</div><span class="week-free">${hrs}h free</span></div>`;
            }).join('');
    } catch (err) { box.innerHTML = `<div class="empty-state">${esc(err.message)}</div>`; }
}

// Called from the Contacts list: jump to Plan with one person pre-selected.
function planWith(friendId) {
    Plan.selected = new Set([friendId]);
    $('planResults').innerHTML = ''; // old results were for other people
    $('planHeatmap').innerHTML = '';
    document.querySelector('.tab-btn[data-view="plan"]').click();
    renderChips();
}

// ------------------------------------------------------------------ booking link
async function loadBooking() {
    const box = $('bookingBox');
    try {
        const [{ token, prefs, calendarGap }, { requests, upcoming }] = await Promise.all([apiFetch('/api/booking-link'), apiFetch('/api/booking-requests')]);
        Plan.upcoming = upcoming || [];
        const url = token ? `${API_BASE}/book/${token}` : '';
        const reqHtml = requests.map(r => `
            <div class="plan-card pending">
                <div class="plan-title-row"><strong>${esc(r.name)}</strong><span class="plan-by">${esc(r.email)}</span></div>
                <div class="plan-when">${esc(fmtDay(r.startISO, myTz()))} · ${esc(fmtClock(r.startISO, myTz()))} – ${esc(fmtClock(r.endISO, myTz()))}</div>
                ${r.note ? `<div class="plan-note-text">${esc(r.note)}</div>` : ''}
                ${r.conflict ? '<div class="plan-conflict">⚠ Overlaps something on your calendar</div>' : ''}
                <div class="plan-actions"><button class="btn-sm" data-bk="${r.id}" data-bkresp="accepted"${r.conflict ? ' data-bkclash="1"' : ''}>Accept</button> <button class="btn-sm ghost" data-bk="${r.id}" data-bkresp="declined">Decline</button></div>
            </div>`).join('');
        Plan.pendingBookings = requests.length; updateBadge();
        if (Plan.seenBk) requests.filter(r => !Plan.seenBk.has(r.id)).forEach(r => notify('Booking request', r.name + ' wants a time with you'));
        Plan.seenBk = new Set(requests.map(r => r.id));
        const host = new URL(API_BASE).hostname;
        const reach = /^(localhost|127\.|\[::1\])/.test(host)
            ? 'This link only opens on this computer. To share it, see "Share your booking link" in the README.'
            : /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) ? 'This link only works for people on your Wi-Fi network.' : '';
        const note = Plan.bookNotice;
        const noteHtml = note ? `<div class="inline-msg success">${esc(note.message)} <a href="${esc(replyLink(note))}" target="_blank" rel="noopener">Email ${esc(note.name)}</a></div>` : '';
        const upHtml = Plan.upcoming.map(u => `
            <div class="plan-card">
                <div class="plan-title-row"><strong>${esc(u.name)}</strong><span class="plan-by">${esc(u.email)}</span></div>
                <div class="plan-when">${esc(fmtDay(u.startISO, myTz()))} · ${esc(fmtClock(u.startISO, myTz()))} – ${esc(fmtClock(u.endISO, myTz()))}</div>
                <div class="plan-actions">
                    <a class="btn-sm" href="${esc(replyLink({ ...u, status: 'accepted' }))}" target="_blank" rel="noopener">Email confirmation</a>
                    <button class="btn-sm ghost" data-bkics="${u.id}">Invite file</button>
                    <button class="btn-sm ghost" data-bkcancel="${u.id}">Cancel</button>
                </div>
            </div>`).join('');
        // Requests sit at the top of the tab, where the badge sends you.
        const shown = requests.length || note || Plan.upcoming.length;
        $('bookingRequests').innerHTML = shown ? `<div class="panel">
            ${requests.length || note ? `<h3>Booking requests</h3>${reqHtml}` : ''}${noteHtml}
            ${upHtml ? `<h3>Upcoming bookings</h3>${upHtml}` : ''}<div id="bookReqMsg" class="inline-msg" hidden></div></div>` : '';
        box.innerHTML = `<div class="panel">
            <h3>Booking link</h3>
            <p class="panel-hint">Let anyone request a time from your free slots (${esc(offerSummary(prefs))}) — without an account and without seeing your calendar. You approve every request.</p>
            ${token ? `<input type="text" id="bookUrl" readonly value="${esc(url)}">
                <div class="panel-row" style="margin-top:8px;"><button class="btn-sm" data-bkcopy="1">Copy link</button>
                <button class="btn-sm ghost" data-bknew="1">New link</button><button class="btn-sm ghost" data-bkoff="1">Turn off</button></div>`
              : `<button class="btn-sm" data-bknew="1">Create my booking link</button>`}
            ${calendarGap ? `<div class="plan-conflict">⚠ ${esc(gapText(calendarGap))}</div>` : ''}
            ${token && reach ? `<p class="panel-hint" style="margin:8px 0 0;">${esc(reach)}</p>` : ''}
            <div id="bookMsg" class="inline-msg" hidden></div>
        </div>`;
        renderBookingSettings(token ? prefs : null);
    } catch (err) { box.innerHTML = ''; }
}

function gapText(gap) {
    const until = gap.lastEventISO && new Date(gap.lastEventISO).toLocaleDateString('en-US', { timeZone: myTz(), month: 'short', day: 'numeric', year: 'numeric' });
    return (until ? `Your calendar has nothing after ${until}` : 'Your calendar and routine are empty') +
        ', so visitors see all your booking hours as free. Import a fresh .ics on the Calendar tab.';
}

// ------------------------------------------------------------------ booking page settings
const BK_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const BK_NOTICE = [[0, 'No notice'], [1, '1 hour'], [2, '2 hours'], [4, '4 hours'], [12, '12 hours'], [24, '1 day'], [48, '2 days'], [72, '3 days'], [168, '1 week']];
const BK_LENGTHS = [15, 30, 45, 60, 90];
const hhmm = (min) => `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const clock12 = (min) => new Date(Date.UTC(2000, 0, 1, 0, min)).toLocaleTimeString('en-US', { timeZone: 'UTC', hour: 'numeric', minute: '2-digit' });

function offerSummary(p) {
    const days = p.days.length === 7 ? 'any day' : p.days.map(d => BK_DAYS[d]).join(', ');
    return `${days}, ${clock12(p.startMin)} – ${clock12(p.endMin)} your time, next ${p.daysAhead} day${p.daysAhead === 1 ? '' : 's'}`;
}

// Lives beside the link panel, which is redrawn every 30 s: an open form is left alone.
function renderBookingSettings(prefs) {
    let box = $('bookingSettings');
    if (!box) {
        box = document.createElement('div');
        box.id = 'bookingSettings';
        $('bookingBox').after(box);
        box.addEventListener('submit', saveBookingSettings);
    }
    if (!prefs) { box.innerHTML = ''; return; }
    const open = box.querySelector('details');
    if (open && open.open) return;
    const tick = (name, value, label, on) => `<label class="bk-tick"><input type="checkbox" name="${name}" value="${value}" ${on ? 'checked' : ''}>${label}</label>`;
    box.innerHTML = `<details class="panel bk-settings"><summary>Booking page settings</summary>
        <form id="bkForm" novalidate>
            <div class="bk-label">Days you take bookings</div>
            <div class="bk-ticks">${BK_DAYS.map((d, i) => tick('bkDay', i, d, prefs.days.includes(i))).join('')}</div>
            <div class="bk-two">
                <label class="bk-label">From<input type="time" id="bkStart" step="900" value="${hhmm(prefs.startMin)}"></label>
                <label class="bk-label">To<input type="time" id="bkEnd" step="900" value="${hhmm(prefs.endMin)}"></label>
            </div>
            <div class="bk-label">Meeting lengths (minutes)</div>
            <div class="bk-ticks">${BK_LENGTHS.map(n => tick('bkLen', n, n, prefs.durations.includes(n))).join('')}</div>
            <div class="bk-two">
                <label class="bk-label">Notice needed<select id="bkNotice">${BK_NOTICE.map(([v, t]) => `<option value="${v}" ${v === prefs.noticeHours ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
                <label class="bk-label">Days ahead<input type="number" id="bkAhead" min="1" max="60" value="${prefs.daysAhead}"></label>
            </div>
            <label class="bk-label">Welcome message (visitors see this)<textarea id="bkMessage" rows="2" maxlength="300">${esc(prefs.message)}</textarea></label>
            <label class="bk-label">Where you'll meet (only sent in confirmations)<input type="text" id="bkLocation" maxlength="200" value="${esc(prefs.location)}" placeholder="Video link, phone or address"></label>
            <button type="submit" class="btn-sm">Save booking page</button>
            <div id="bkSetMsg" class="inline-msg" hidden></div>
        </form></details>`;
}

async function saveBookingSettings(e) {
    e.preventDefault();
    const msg = $('bkSetMsg');
    const say = (text, kind) => { msg.hidden = false; msg.className = 'inline-msg ' + kind; msg.innerText = text; };
    const ticked = (name) => [...document.querySelectorAll(`input[name="${name}"]:checked`)].map(i => Number(i.value));
    if (!$('bkStart').value || !$('bkEnd').value) return say('Enter both times.', 'error');
    const end = minutesFromTime($('bkEnd').value);
    try {
        await apiFetch('/api/booking-settings', { method: 'PUT', body: JSON.stringify({
            days: ticked('bkDay'), durations: ticked('bkLen'),
            startMin: minutesFromTime($('bkStart').value), endMin: end === 0 ? 1440 : end, // 00:00 as an end means midnight
            noticeHours: Number($('bkNotice').value), daysAhead: Number($('bkAhead').value),
            message: $('bkMessage').value, location: $('bkLocation').value
        }) });
        say('Booking page saved.', 'success');
        loadBooking();
    } catch (err) { say(err.message, 'error'); }
}

async function downloadFile(path, name, failure) {
    const token = await getToken();
    const res = await fetch(API_BASE + path, { headers: { Authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error(failure);
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function downloadBackup() {
    const msg = $('exportMsg');
    msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Preparing…';
    try {
        await downloadFile('/api/account/export', `busybee-backup-${new Date().toISOString().slice(0, 10)}.json`, 'Could not make the backup.');
        msg.className = 'inline-msg success'; msg.innerText = 'Backup downloaded.';
    } catch (err) { msg.className = 'inline-msg error'; msg.innerText = err.message; }
}

// A ready-to-send email to the visitor; nothing is sent automatically.
function replyLink(n) {
    const when = new Date(n.startISO).toLocaleString('en-US', {
        timeZone: myTz(), weekday: 'long', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
    });
    const ok = n.status === 'accepted';
    const cancelled = n.status === 'cancelled';
    const subject = ok ? 'Confirmed: ' + when : cancelled ? 'Cancelled: ' + when : 'About your time request';
    // A plain link: the visitor's own calendar opens with the time filled in.
    const stamp = (iso) => new Date(iso).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const google = 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
        `&text=${encodeURIComponent('Meeting with ' + currentUser.name)}&dates=${stamp(n.startISO)}/${stamp(n.endISO)}` +
        (n.location ? `&location=${encodeURIComponent(n.location)}` : '');
    const body = ok ? `Hi ${n.name},\n\nConfirmed for ${when}.${n.location ? `\nWhere: ${n.location}` : ''}\n\nAdd it to your calendar: ${google}\n\nSee you then,\n${currentUser.name}`
        : cancelled ? `Hi ${n.name},\n\nI have to cancel our meeting on ${when}. Could you pick another time?\n\n${currentUser.name}`
        : `Hi ${n.name},\n\nSorry, ${when} doesn't work for me. Could you pick another time?\n\n${currentUser.name}`;
    return `mailto:${encodeURIComponent(n.email).replace(/%40/g, '@')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

async function onBookingClick(e) {
    const t = e.target.closest('[data-bkcopy],[data-bknew],[data-bkoff],[data-bkresp],[data-bkics],[data-bkcancel]');
    if (!t) return;
    const inRequests = t.dataset.bkresp || t.dataset.bkics || t.dataset.bkcancel;
    const msg = (text, kind) => { const m = $(inRequests ? 'bookReqMsg' : 'bookMsg'); if (m) { m.hidden = false; m.className = 'inline-msg ' + (kind || ''); m.innerText = text; } };
    try {
        if (t.dataset.bkcopy) {
            const input = $('bookUrl'); input.select();
            try { await navigator.clipboard.writeText(input.value); msg('Link copied.', 'success'); } catch (_) { document.execCommand('copy'); msg('Link copied.', 'success'); }
        } else if (t.dataset.bknew) {
            // Replacing a link breaks the one already shared.
            if ($('bookUrl') && !tapAgain(t, 'Tap again: old link stops working')) return;
            await apiFetch('/api/booking-link', { method: 'POST' }); await loadBooking();
        } else if (t.dataset.bkoff) {
            if (!tapAgain(t, 'Tap again to turn off')) return;
            await apiFetch('/api/booking-link', { method: 'DELETE' }); await loadBooking();
        } else if (t.dataset.bkics) {
            await downloadFile(`/api/booking-requests/${t.dataset.bkics}/invite.ics`, `booking-${t.dataset.bkics}.ics`, 'Could not make the invite file.');
        } else if (t.dataset.bkcancel) {
            if (!tapAgain(t, 'Tap again to cancel')) return;
            Plan.bookNotice = await apiFetch(`/api/booking-requests/${t.dataset.bkcancel}/cancel`, { method: 'POST' });
            await loadBooking();
            if (typeof refreshMyStatus === 'function') refreshMyStatus();
        } else if (t.dataset.bkresp) {
            if (t.dataset.bkclash && !tapAgain(t, 'Tap again to double-book')) return;
            let r;
            try {
                r = await apiFetch(`/api/booking-requests/${t.dataset.bk}/respond`, { method: 'POST', body: JSON.stringify({ response: t.dataset.bkresp, doubleBook: !!t.dataset.bkclash }) });
            } catch (err) {
                if (!(err.data && err.data.conflict)) throw err;
                // Something landed on the calendar since this list was drawn.
                t.dataset.bkclash = '1';
                tapAgain(t, 'Tap again to double-book');
                return msg(err.message, 'error');
            }
            Plan.bookNotice = r; // stays put through the 30s refresh
            await loadBooking();
            if (typeof refreshMyStatus === 'function') refreshMyStatus();
        }
    } catch (err) { msg(err.message, 'error'); }
}

// ------------------------------------------------------------------ routine templates
const ALL_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const ROUTINE_TEMPLATES = {
    student: { label: 'Student week', blocks: [
        ['work', 'Classes', 540, 930, WEEKDAYS],
        ['meal', 'Dinner', 1080, 1140, ALL_DAYS],
        ['sleep', 'Sleep', 1380, 420, ALL_DAYS]] },
    office: { label: '9-to-5 job', blocks: [
        ['commute', 'Commute', 495, 540, WEEKDAYS],
        ['work', 'Work', 540, 1020, WEEKDAYS],
        ['commute', 'Commute', 1020, 1065, WEEKDAYS],
        ['sleep', 'Sleep', 1380, 420, ALL_DAYS]] },
    owl: { label: 'Night owl', blocks: [
        ['sleep', 'Sleep', 120, 600, ALL_DAYS],
        ['meal', 'Dinner', 1200, 1260, ALL_DAYS]] },
    sleep: { label: 'Just sleep', blocks: [['sleep', 'Sleep', 1380, 420, ALL_DAYS]] }
};

function wireTemplates() {
    const btn = $('applyTemplateBtn');
    if (!btn || btn.dataset.wired) return;
    btn.dataset.wired = '1';
    $('templateSelect').innerHTML = Object.entries(ROUTINE_TEMPLATES).map(([k, t]) => `<option value="${k}">${esc(t.label)}</option>`).join('');
    btn.addEventListener('click', async () => {
        const msg = $('templateMsg');
        const tpl = ROUTINE_TEMPLATES[$('templateSelect').value];
        msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Adding…';
        try {
            const existing = (await apiFetch('/api/blocks')).blocks;
            let added = 0;
            for (const [type, label, startMinutes, endMinutes, days] of tpl.blocks) {
                if (existing.some(b => b.label === label && b.startMinutes === startMinutes && b.endMinutes === endMinutes)) continue;
                added++;
                const preset = (typeof CATEGORY_PRESETS !== 'undefined' && CATEGORY_PRESETS[type]) || { before: null, after: null };
                await apiFetch('/api/blocks', { method: 'POST', body: JSON.stringify({
                    type, label, startMinutes, endMinutes, days,
                    bufferBeforeMinutes: preset.before, bufferAfterMinutes: preset.after }) });
            }
            msg.className = 'inline-msg success';
            msg.innerText = added ? `Added ${added} block${added > 1 ? 's' : ''} — tweak or delete them below.` : 'Those blocks are already in your routine.';
            if (typeof renderBlocks === 'function') renderBlocks();
            if (typeof refreshMyStatus === 'function') refreshMyStatus();
        } catch (err) { msg.className = 'inline-msg error'; msg.innerText = err.message; }
    });
}
