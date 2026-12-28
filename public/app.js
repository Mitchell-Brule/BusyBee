const IS_EXTENSION = typeof chrome !== 'undefined' && !!chrome.storage;
// The web app talks to whatever address served it (so it also works from a
// phone on the same network); the extension always uses the local server.
const API_BASE = !IS_EXTENSION && location.protocol.startsWith('http') ? location.origin : 'http://localhost:3000';

const STATUS_COLORS = {
    'Available': 'var(--available-dot)',
    'Available Soon': 'var(--soon-dot)',
    'Busy': 'var(--busy-dot)',
    'DND': 'var(--dnd-dot)'
};

const CATEGORY_PRESETS = {
    work: { before: 10, after: 10 },
    meal: { before: 0, after: 15 },
    sleep: { before: 30, after: 0 },
    activity: { before: 0, after: 20 },
    commute: { before: 5, after: 5 },
    custom: { before: null, after: null }
};

const AVATAR_PALETTE = ['#0891b2', '#7c3aed', '#c026d3', '#b45309', '#15803d', '#1d4ed8', '#be185d'];
const DAY_CODES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

let currentUser = null;
let pollTimer = null;
let reminderTimer = null;
let currentNavDate = new Date();
let importedEventsCache = [];
let armedReminders = new Set();
let selectedDays = new Set();
const nextFreeAnswers = new Map(); // friend id -> text, survives the 20s refresh
let confirmRemoveId = null;
let buffersEdited = false;

// ---------------------------------------------------------------- storage
// The extension persists the session token via chrome.storage.local; the
// plain web app (same page, served from Express) uses localStorage. Same
// app.js runs unmodified in both.
const Storage = {
    async get(key) {
        if (IS_EXTENSION) return (await chrome.storage.local.get(key))[key] || null;
        return localStorage.getItem(key);
    },
    async set(key, value) {
        if (IS_EXTENSION) return chrome.storage.local.set({ [key]: value });
        localStorage.setItem(key, value);
    },
    async remove(key) {
        if (IS_EXTENSION) return chrome.storage.local.remove(key);
        localStorage.removeItem(key);
    }
};

async function getToken() { return Storage.get('bb_token'); }
async function setToken(t) { return Storage.set('bb_token', t); }
async function clearToken() { return Storage.remove('bb_token'); }

async function apiFetch(path, options = {}) {
    const token = await getToken();
    const headers = Object.assign({}, options.headers);
    if (options.body && !(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = `Bearer ${token}`;

    let res;
    try {
        res = await fetch(API_BASE + path, Object.assign({}, options, { headers }));
    } catch (err) {
        throw new Error('Can\'t reach the BusyBee server. Is it still running?');
    }

    if (res.status === 401 && path !== '/api/auth/login' && path !== '/api/auth/signup') {
        await clearToken();
        // Reload so nothing from the old session stays on screen.
        if (currentUser) { currentUser = null; location.reload(); }
        else showAuth();
        throw new Error('Session expired. Please log in again.');
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { data });
    return data;
}

function avatarColor(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
    return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}
function initials(name) {
    return (name || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('').toUpperCase();
}
function formatTime(iso, timezone) {
    if (!iso) return '';
    return new Date(iso).toLocaleTimeString('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
}
// For buttons that undo something: the first tap changes the label, a second
// tap within a few seconds goes ahead.
function tapAgain(button, label) {
    if (button.dataset.armed) return true;
    const before = button.innerHTML;
    button.dataset.armed = '1';
    button.textContent = label;
    button.classList.add('armed');
    setTimeout(() => { delete button.dataset.armed; button.innerHTML = before; button.classList.remove('armed'); }, 4000);
    return false;
}
function isFreeStatus(status) { return status === 'Available' || status === 'Available Soon'; }
// "5:00 PM", or "Tue 9:00 AM" when it isn't today.
function formatUntil(iso, timezone) {
    const d = new Date(iso);
    const day = (x) => x.toLocaleDateString('en-US', { timeZone: timezone });
    const time = d.toLocaleTimeString('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' });
    return day(d) === day(new Date()) ? time : d.toLocaleDateString('en-US', { timeZone: timezone, weekday: 'short' }) + ' ' + time;
}
function viewerTz() { return (currentUser && currentUser.timezone) || Intl.DateTimeFormat().resolvedOptions().timeZone; }
// Adds the zone to a <select> if the browser's list lacks it (e.g. "UTC").
function ensureZoneOption(select, zone) {
    if (!zone || [...select.options].some(o => o.value === zone)) return;
    const opt = document.createElement('option');
    opt.value = zone; opt.innerText = zone.replace(/_/g, ' ');
    select.appendChild(opt);
}

// ---------------------------------------------------------------- boot
document.addEventListener('DOMContentLoaded', init);

async function init() {
    if (!IS_EXTENSION) document.body.classList.add('is-webapp');

    populateTimezones();
    wireAuthForm();

    const token = await getToken();
    if (!token) return showAuth();

    try {
        const { user } = await apiFetch('/api/auth/me');
        currentUser = user;
        showApp();
    } catch (err) {
        showAuth();
    }
}

function showAuth() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (reminderTimer) { clearInterval(reminderTimer); reminderTimer = null; }
    document.getElementById('app-screen').hidden = true;
    document.getElementById('auth-screen').hidden = false;
}

async function showApp() {
    document.getElementById('auth-screen').hidden = true;
    document.getElementById('app-screen').hidden = false;

    document.getElementById('myAvatar').innerText = initials(currentUser.name);

    wireAppChrome();
    renderDayPicker();
    fillAccountForm();
    refreshMyStatus();
    await refreshReminderState();
    refreshFriends();
    fetchImportedEvents();
    renderCalendarSources();
    renderBlocks();
    if (typeof initPlan === 'function') initPlan();

    if (!IS_EXTENSION && 'Notification' in window && Notification.permission === 'default') {
        Notification.requestPermission();
    }

    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => { refreshMyStatus(); refreshFriends(); }, 20000);

    if (reminderTimer) clearInterval(reminderTimer);
    reminderTimer = setInterval(checkReminders, 30000);
    checkReminders();
}

function populateTimezones() {
    let zones;
    try { zones = Intl.supportedValuesOf('timeZone'); }
    catch (e) { zones = ['America/Vancouver', 'America/New_York', 'Europe/London', 'Europe/Berlin', 'Asia/Tokyo', 'Australia/Sydney']; }

    ['authTimezone', 'acctTimezone'].forEach(id => {
        const select = document.getElementById(id);
        const guess = Intl.DateTimeFormat().resolvedOptions().timeZone;
        zones.forEach(z => {
            const opt = document.createElement('option');
            opt.value = z; opt.innerText = z.replace(/_/g, ' ');
            if (z === guess) opt.selected = true;
            select.appendChild(opt);
        });
        ensureZoneOption(select, guess);
        select.value = guess;
    });
}

// ---------------------------------------------------------------- auth
function wireAuthForm() {
    let mode = 'login';

    document.getElementById('tab-login').onclick = () => setMode('login');
    document.getElementById('tab-signup').onclick = () => setMode('signup');

    function setMode(next) {
        mode = next;
        document.getElementById('tab-login').classList.toggle('active', mode === 'login');
        document.getElementById('tab-signup').classList.toggle('active', mode === 'signup');
        document.getElementById('signup-fields').hidden = mode !== 'signup';
        document.getElementById('authSubmit').innerText = mode === 'login' ? 'Log in' : 'Create account';
        document.getElementById('authPassword').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
        hideAuthError();
    }

    document.getElementById('auth-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        hideAuthError();

        const email = document.getElementById('authEmail').value.trim();
        const password = document.getElementById('authPassword').value;
        const submitBtn = document.getElementById('authSubmit');
        submitBtn.disabled = true;

        try {
            let data;
            if (mode === 'login') {
                data = await apiFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });
            } else {
                const name = document.getElementById('authName').value.trim();
                const timezone = document.getElementById('authTimezone').value;
                if (!name) throw new Error('Enter your name.');
                data = await apiFetch('/api/auth/signup', { method: 'POST', body: JSON.stringify({ email, password, name, timezone }) });
            }
            await setToken(data.token);
            currentUser = data.user;
            showApp();
        } catch (err) {
            showAuthError(err.message);
        } finally {
            submitBtn.disabled = false;
        }
    });
}

function showAuthError(msg) { const el = document.getElementById('auth-error'); el.innerText = msg; el.hidden = false; }
function hideAuthError() { document.getElementById('auth-error').hidden = true; }

// ---------------------------------------------------------------- chrome (app shell)
function wireAppChrome() {
    document.getElementById('signOutBtn').onclick = async () => {
        await clearToken();
        // A full reload is the one sure way to leave none of this account's
        // contacts, plans or calendar on screen for the next person.
        currentUser = null;
        location.reload();
    };

    document.querySelectorAll('.tab-btn').forEach(btn => {
        btn.onclick = () => {
            document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
            btn.classList.add('active');
            document.getElementById('view-' + btn.dataset.view).classList.add('active');
            // Accepted plans and bookings add events behind the calendar's back.
            if (btn.dataset.view === 'calendar') { fetchImportedEvents(); renderCalendarSources(); }
        };
    });

    document.getElementById('dndSwitch').onclick = toggleDnd;

    document.getElementById('addFriendBtn').onclick = addFriend;
    document.getElementById('addFriendEmail').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFriend(); });

    document.getElementById('importContactsBtn').onclick = importContacts;
    document.getElementById('contactsFile').addEventListener('change', (e) => {
        const label = document.querySelector('label[for="contactsFile"]');
        if (e.target.files.length) label.innerText = e.target.files[0].name;
    });

    document.getElementById('calendarFile').addEventListener('change', (e) => {
        const label = document.querySelector('label[for="calendarFile"]');
        if (!e.target.files.length) return;
        label.innerText = e.target.files[0].name;
        uploadCalendar(); // picking the file is the whole action
    });
    // Move from the 1st: "31 January plus a month" would land in March.
    const showMonth = (step) => { currentNavDate.setMonth(currentNavDate.getMonth() + step, 1); renderCalendarGrid(); };
    document.getElementById('prevMonth').onclick = () => showMonth(-1);
    document.getElementById('nextMonth').onclick = () => showMonth(1);
    document.getElementById('addEventBtn').onclick = addManualEvent;
    // Picking a start fills in an end one hour later (still editable).
    document.getElementById('eventStart').onchange = (e) => {
        const end = document.getElementById('eventEnd');
        if (e.target.value && (!end.value || end.value <= e.target.value)) end.value = oneHourAfter(e.target.value);
    };

    document.getElementById('bufferBefore').oninput = (e) => { buffersEdited = true; document.getElementById('beforeVal').innerText = e.target.value; };
    document.getElementById('bufferAfter').oninput = (e) => { buffersEdited = true; document.getElementById('afterVal').innerText = e.target.value; };
    document.getElementById('saveBuffersBtn').onclick = saveBuffers;
    document.getElementById('saveAccountBtn').onclick = saveAccount;

    document.getElementById('addBlockBtn').onclick = addBlock;
}

// ---------------------------------------------------------------- status
async function refreshMyStatus() {
    try {
        const data = await apiFetch('/api/me/status');
        const color = STATUS_COLORS[data.availability.status] || 'var(--gray-300)';

        document.getElementById('myName').innerText = data.name;
        document.getElementById('myDot').style.background = color;
        document.getElementById('myStatusLabel').innerText = data.availability.status;

        let detail = `${data.localTime} · ${data.timezone}`;
        if (data.availability.validUntil) {
            detail = `${data.availability.reason} · free at ${formatUntil(data.availability.validUntil, data.timezone)} · ${detail}`;
        }
        document.getElementById('myStatusDetail').innerText = detail;
        document.getElementById('dndSwitch').classList.toggle('on', data.dnd);

        // Don't yank the sliders back while an unsaved change is on them.
        if (!buffersEdited) {
            document.getElementById('bufferBefore').value = data.bufferBefore;
            document.getElementById('beforeVal').innerText = data.bufferBefore;
            document.getElementById('bufferAfter').value = data.bufferAfter;
            document.getElementById('afterVal').innerText = data.bufferAfter;
        }
    } catch (err) { /* transient - next poll retries */ }
}

async function toggleDnd() {
    const sw = document.getElementById('dndSwitch');
    const next = !sw.classList.contains('on');
    sw.classList.toggle('on', next);
    try { await apiFetch('/api/dnd', { method: 'POST', body: JSON.stringify({ dnd: next }) }); } catch (err) { /* ignore */ }
    refreshMyStatus();
}

// ---------------------------------------------------------------- reminders
async function refreshReminderState() {
    try {
        const data = await apiFetch('/api/reminders');
        armedReminders = new Set(data.targetIds);
    } catch (err) { /* ignore */ }
}

async function toggleReminder(targetId) {
    try {
        if (armedReminders.has(targetId)) {
            await apiFetch('/api/reminders/' + encodeURIComponent(targetId), { method: 'DELETE' });
            armedReminders.delete(targetId);
        } else {
            await apiFetch('/api/reminders', { method: 'POST', body: JSON.stringify({ targetId }) });
            armedReminders.add(targetId);
        }
        refreshFriends();
    } catch (err) { /* ignore */ }
}

async function checkReminders() {
    let data;
    try { data = await apiFetch('/api/reminders/check'); } catch (err) { return; }
    if (!data.ready || !data.ready.length) return;

    data.ready.forEach(r => armedReminders.delete(r.targetId));
    const lines = data.ready.map(r => r.status === 'Available Soon' ? `${r.name} is free in a few minutes` : `${r.name} is free now`);
    // Shown on the page too: browser notifications may be switched off, and a
    // reminder is only reported once.
    const msg = document.getElementById('addFriendMsg');
    msg.hidden = false; msg.className = 'inline-msg success'; msg.innerText = lines.join(' · ');
    lines.forEach(line => notify(line, 'You asked BusyBee to remind you.'));
    refreshFriends();
}

function notify(title, body) {
    // Some phone browsers throw on new Notification(); that must never take
    // down the list that was being refreshed.
    try {
        if (IS_EXTENSION && chrome.notifications) {
            chrome.notifications.create({ type: 'basic', iconUrl: 'icons/icon128.png', title, message: body });
        } else if ('Notification' in window && Notification.permission === 'granted') {
            new Notification(title, { body });
        }
    } catch (_) { /* no notifications here */ }
}

// ---------------------------------------------------------------- friends
async function refreshFriends() {
    loadFriendRequests();
    const list = document.getElementById('friendsList');
    try {
        const data = await apiFetch('/api/friends');
        if (!data.friends.length) {
            list.innerHTML = '<div class="empty-state">No contacts yet — add someone by email above.</div>';
            return;
        }
        list.innerHTML = data.friends.map(f => {
            const color = STATUS_COLORS[f.availability.status] || 'var(--gray-300)';
            let statusText = f.availability.status;
            if (f.availability.validUntil) statusText += ` · free at ${formatUntil(f.availability.validUntil, viewerTz())} your time`;
            const nextFree = nextFreeAnswers.get(f.id);

            const armed = armedReminders.has(f.id);
            const free = isFreeStatus(f.availability.status);
            const callBtn = (free && f.phone)
                ? `<a class="call-link" href="tel:${escHtml(f.phone)}" title="Call ${escHtml(f.name)}"><svg class="icon" viewBox="0 0 24 24"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.902.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.908.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg></a>`
                : '';
            const bellBtn = !free
                ? `<button class="bell-btn ${armed ? 'active' : ''}" title="${armed ? 'Cancel reminder' : 'Remind me when free'}" data-remind="${f.id}"><svg class="icon" viewBox="0 0 24 24"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg></button>`
                : '';

            return `
            <div class="row">
                <div class="avatar" style="background:${avatarColor(f.name)}">${escHtml(initials(f.name))}</div>
                <div class="row-info">
                    <div class="row-name"><span class="dot" style="background:${color}"></span>${escHtml(f.name)}</div>
                    <div class="row-meta">${escHtml(statusText)}</div>
                    <div class="row-time">${escHtml(f.localTime)} their time · ${escHtml(f.timezone)}</div>
                    <div class="friend-extra">
                        <button class="link-btn" data-planwith="${f.id}">Plan something</button>
                        ${free ? '' : nextFree ? `<span class="row-meta">${escHtml(nextFree)}</span>` : `<button class="link-btn" data-nextfree="${f.id}">When are they free?</button>`}
                    </div>
                </div>
                <div class="row-actions">
                    ${callBtn}${bellBtn}
                    ${confirmRemoveId === f.id
                        ? `<button class="btn-sm ghost remove-btn-confirm" data-id="${f.id}">Remove?</button>`
                        : `<button class="remove-btn" title="Remove" data-id="${f.id}">
                        <svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                    </button>`}
                </div>
            </div>`;
        }).join('');
        // Two taps to remove a contact: the first only asks.
        list.querySelectorAll('.remove-btn').forEach(btn => btn.onclick = () => {
            confirmRemoveId = btn.dataset.id;
            refreshFriends();
            setTimeout(() => { if (confirmRemoveId === btn.dataset.id) { confirmRemoveId = null; refreshFriends(); } }, 5000);
        });
        list.querySelectorAll('.remove-btn-confirm').forEach(btn => btn.onclick = () => { confirmRemoveId = null; removeFriend(btn.dataset.id); });
        list.querySelectorAll('[data-planwith]').forEach(btn => btn.onclick = () => planWith(btn.dataset.planwith));
        list.querySelectorAll('[data-nextfree]').forEach(btn => btn.onclick = () => showNextFree(btn));
        list.querySelectorAll('[data-remind]').forEach(btn => btn.onclick = () => toggleReminder(btn.dataset.remind));
    } catch (err) {
        list.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
    }
}

async function showNextFree(btn) {
    btn.disabled = true;
    try {
        const id = btn.dataset.nextfree;
        const r = await apiFetch(`/api/schedule/next-free?id=${id}&minutes=30`);
        const text = r.dnd && (!r.found || r.nowFree) ? 'On Do Not Disturb right now'
            : !r.found ? 'No 30 min gap in the next 2 weeks'
            : r.nowFree ? 'Free for 30+ min right now'
            : `Next free for 30+ min: ${formatUntil(r.startISO, viewerTz())} your time`;
        nextFreeAnswers.set(id, text);
        // The answer goes stale, so offer the button again after 5 minutes.
        setTimeout(() => nextFreeAnswers.delete(id), 5 * 60000);
        refreshFriends();
    } catch (err) { btn.innerText = err.message; }
}

function escHtml(t) {
    return String(t == null ? '' : t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function loadFriendRequests() {
    const box = document.getElementById('friendRequests');
    if (!box) return;
    try {
        const { incoming, outgoing } = await apiFetch('/api/friends/requests');
        if (!incoming.length && !outgoing.length) { box.innerHTML = ''; return; }
        box.innerHTML = '<div class="panel">' +
            (incoming.length ? '<h3>Requests</h3>' + incoming.map(r => `
                <div class="row">
                    <div class="avatar" style="background:${avatarColor(r.name)}">${escHtml(initials(r.name))}</div>
                    <div class="row-info"><div class="row-name">${escHtml(r.name)}</div><div class="row-meta">${escHtml(r.email || '')} wants to connect</div></div>
                    <div class="row-actions">
                        <button class="btn-sm" data-freq-accept="${r.id}">Accept</button>
                        <button class="btn-sm ghost" data-freq-ignore="${r.id}">Ignore</button>
                    </div>
                </div>`).join('') : '') +
            (outgoing.length ? `<div class="panel-hint" style="margin:${incoming.length ? 10 : 0}px 0 0;">Waiting on ${outgoing.map(o => `${escHtml(o.name)} <button class="link-btn" data-freq-cancel="${o.id}">cancel</button>`).join(', ')}</div>` : '') +
            '</div>';
        box.querySelectorAll('[data-freq-accept]').forEach(b => b.onclick = async () => {
            await apiFetch(`/api/friends/requests/${b.dataset.freqAccept}/accept`, { method: 'POST' }).catch(() => {});
            refreshFriends();
        });
        box.querySelectorAll('[data-freq-cancel]').forEach(b => b.onclick = () => removeFriend(b.dataset.freqCancel));
        box.querySelectorAll('[data-freq-ignore]').forEach(b => b.onclick = async () => {
            await apiFetch(`/api/friends/requests/${b.dataset.freqIgnore}`, { method: 'DELETE' }).catch(() => {});
            loadFriendRequests();
        });
    } catch (err) { box.innerHTML = ''; }
}

async function addFriend() {
    const input = document.getElementById('addFriendEmail');
    const msg = document.getElementById('addFriendMsg');
    const query = input.value.trim();
    if (!query) {
        msg.hidden = false; msg.className = 'inline-msg error'; msg.innerText = 'Type their email or phone number first.';
        input.focus();
        return;
    }

    msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Adding…';
    try {
        const data = await apiFetch('/api/friends', { method: 'POST', body: JSON.stringify({ query }) });
        msg.className = 'inline-msg success'; msg.innerText = data.message;
        input.value = '';
        refreshFriends();
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
}

async function importContacts() {
    const msg = document.getElementById('importMsg');
    const results = document.getElementById('importResults');
    const fileInput = document.getElementById('contactsFile');
    if (!fileInput.files.length) {
        msg.hidden = false; msg.className = 'inline-msg error'; msg.innerText = 'Choose a .vcf contacts file first.';
        return;
    }

    msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Reading…';
    results.innerHTML = '';

    const formData = new FormData();
    formData.append('contacts', fileInput.files[0]);

    try {
        const data = await apiFetch('/api/contacts/import', { method: 'POST', body: formData });

        if (!data.matched.length) {
            msg.className = 'inline-msg'; msg.innerText = `Read ${data.totalParsed} contact${data.totalParsed === 1 ? '' : 's'} - none are on BusyBee yet.`;
            return;
        }
        msg.className = 'inline-msg success';
        msg.innerText = `${data.matched.length} of your contacts ${data.matched.length === 1 ? 'is' : 'are'} on BusyBee` + (data.unmatchedCount ? ` (${data.unmatchedCount} more aren't yet).` : '.');

        results.innerHTML = data.matched.map(m => `
            <div class="row">
                <div class="avatar" style="background:${avatarColor(m.name)}">${escHtml(initials(m.name))}</div>
                <div class="row-info">
                    <div class="row-name">${escHtml(m.name)}</div>
                    <div class="row-meta">${escHtml(m.contact)}</div>
                </div>
                <button class="btn-sm ${m.alreadyFriend ? 'ghost' : ''}" data-import-add="${m.id}" data-contact="${escHtml(m.contact)}" ${m.alreadyFriend ? 'disabled' : ''}>
                    ${m.alreadyFriend ? 'Added' : 'Add'}
                </button>
            </div>`).join('');

        results.querySelectorAll('[data-import-add]:not([disabled])').forEach(btn => {
            btn.onclick = async () => {
                btn.disabled = true; btn.innerText = 'Adding…';
                try {
                    const added = await apiFetch('/api/friends', { method: 'POST', body: JSON.stringify({ query: btn.dataset.contact }) });
                    btn.innerText = added.pending ? 'Requested' : 'Added'; btn.classList.add('ghost');
                    refreshFriends();
                } catch (err) {
                    btn.disabled = false; btn.innerText = 'Add';
                }
            };
        });
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
}

async function removeFriend(id) {
    try { await apiFetch('/api/friends/' + encodeURIComponent(id), { method: 'DELETE' }); refreshFriends(); }
    catch (err) { /* ignore */ }
}

// ---------------------------------------------------------------- calendar
async function fetchImportedEvents() {
    try {
        const data = await apiFetch('/api/my-events');
        importedEventsCache = data.events || [];
        renderCalendarGrid();
    } catch (err) { /* ignore */ }
}

async function uploadCalendar() {
    const msg = document.getElementById('uploadMsg');
    const fileInput = document.getElementById('calendarFile');
    if (!fileInput.files.length) {
        msg.hidden = false; msg.className = 'inline-msg error'; msg.innerText = 'Choose an .ics file first.';
        return;
    }

    msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Processing…';
    const formData = new FormData();
    formData.append('calendar', fileInput.files[0]);

    try {
        const data = await apiFetch('/api/upload-ics', { method: 'POST', body: formData });
        msg.className = 'inline-msg success'; msg.innerText = data.message;
        await fetchImportedEvents();
        renderCalendarSources();
        refreshMyStatus();
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
    // ready for the next file, including the same one again
    fileInput.value = '';
    document.querySelector('label[for="calendarFile"]').innerText = 'Choose .ics file';
}

async function renderCalendarSources() {
    const box = document.getElementById('sourceList');
    try {
        const data = await apiFetch('/api/calendar-sources');
        if (!data.sources.length) { box.innerHTML = '<div class="empty-state">No calendars uploaded yet.</div>'; return; }
        box.innerHTML = data.sources.map(s => `
            <span class="source-chip">${escHtml(sourceName(s.source))} · ${s.count}
                <button class="remove-btn" style="width:18px;height:18px;" title="Remove this calendar" data-source="${escHtml(s.source)}">
                    <svg class="icon" style="width:11px;height:11px;" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                </button>
            </span>`).join('');
        box.querySelectorAll('[data-source]').forEach(btn => {
            btn.onclick = async () => {
                if (!tapAgain(btn, 'Remove?')) return;
                await apiFetch('/api/calendar-sources/' + encodeURIComponent(btn.dataset.source), { method: 'DELETE' });
                await fetchImportedEvents();
                renderCalendarSources();
                refreshMyStatus();
            };
        });
    } catch (err) { /* ignore */ }
}

// "2026-12-03T23:30" -> "2026-12-04T00:30", in the datetime-local format.
function oneHourAfter(value) {
    const d = new Date(new Date(value).getTime() + 3600000);
    const two = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

async function addManualEvent() {
    const msg = document.getElementById('eventMsg');
    const title = document.getElementById('eventTitle').value.trim();
    const start = document.getElementById('eventStart').value;
    const end = document.getElementById('eventEnd').value;

    msg.hidden = false;
    if (!title || !start || !end) { msg.className = 'inline-msg error'; msg.innerText = 'Fill in title, start, and end.'; return; }

    msg.className = 'inline-msg'; msg.innerText = 'Adding…';
    try {
        const data = await apiFetch('/api/events', {
            method: 'POST',
            body: JSON.stringify({ summary: title, startISO: new Date(start).toISOString(), endISO: new Date(end).toISOString() })
        });
        msg.className = 'inline-msg success'; msg.innerText = data.message;
        document.getElementById('eventTitle').value = '';
        document.getElementById('eventStart').value = '';
        document.getElementById('eventEnd').value = '';
        await fetchImportedEvents();
        renderCalendarSources();
        refreshMyStatus();
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
}

function renderCalendarGrid() {
    const grid = document.getElementById('calDays');
    document.getElementById('calMonthYear').innerText = currentNavDate.toLocaleString('default', { month: 'long', year: 'numeric' });
    grid.innerHTML = '';

    const year = currentNavDate.getFullYear(), month = currentNavDate.getMonth();
    const firstDayIndex = new Date(year, month, 1).getDay();
    const totalDays = new Date(year, month + 1, 0).getDate();

    for (let i = 0; i < firstDayIndex; i++) {
        const spacer = document.createElement('div'); spacer.className = 'day empty'; grid.appendChild(spacer);
    }
    for (let day = 1; day <= totalDays; day++) {
        const cell = document.createElement('div'); cell.className = 'day'; cell.innerText = day;
        const targetDateStr = new Date(year, month, day).toDateString();
        const dayEvents = eventsOn(targetDateStr);
        if (dayEvents.length) cell.classList.add('has-events');
        cell.onclick = () => {
            grid.querySelectorAll('.day').forEach(d => d.classList.remove('selected'));
            cell.classList.add('selected');
            showDayDetail(targetDateStr, dayEvents);
        };
        grid.appendChild(cell);
    }
}

// Every event touching that day, including ones that started earlier
// (a week-long trip shows on all seven days).
function eventsOn(dateString) {
    const dayStart = new Date(dateString);
    const dayEnd = new Date(dayStart.getFullYear(), dayStart.getMonth(), dayStart.getDate() + 1);
    return importedEventsCache.filter(ev => new Date(ev.startISO) < dayEnd && new Date(ev.endISO) > dayStart);
}
function sourceName(source) {
    if (source === 'manual') return 'Added by you';
    if (source.startsWith('plan:')) return 'Plan';
    if (source.startsWith('booking:')) return 'Booking';
    return source;
}

function showDayDetail(dateString, events) {
    const box = document.getElementById('calDetail');
    const label = new Date(dateString).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    if (!events.length) { box.innerHTML = `<strong>${label}</strong><div class="row-meta">No events.</div>`; return; }
    box.innerHTML = `<strong>${label}</strong>` + events.map(ev => {
        // Times on another day carry the date, so "11:00 PM–1:00 AM" is clear.
        const when = (iso) => {
            const d = new Date(iso);
            const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            return d.toDateString() === dateString ? time : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + time;
        };
        const start = when(ev.startISO), end = when(ev.endISO);
        const del = (ev.source === 'manual' || ev.source.startsWith('booking:')) ? `<button class="remove-btn" style="width:18px;height:18px;flex-shrink:0;" data-del-event="${ev.id}"${ev.source.startsWith('booking:') && new Date(ev.endISO) > new Date() ? ' data-booked="1"' : ''}><svg class="icon" style="width:11px;height:11px;" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>` : '';
        return `<div class="cal-event"><span>${escHtml(ev.summary)} <span class="cal-event-source">— ${escHtml(sourceName(ev.source))}</span></span><span class="row-meta">${start}–${end}</span>${del}</div>`;
    }).join('');
    box.querySelectorAll('[data-del-event]').forEach(btn => {
        btn.onclick = async () => {
            if (!tapAgain(btn, btn.dataset.booked ? 'Cancel booking?' : 'Delete?')) return;
            const gone = await apiFetch('/api/events/' + btn.dataset.delEvent, { method: 'DELETE' });
            await fetchImportedEvents();
            renderCalendarSources();
            refreshMyStatus();
            showDayDetail(dateString, eventsOn(dateString));
            if (gone.status === 'cancelled') {
                box.insertAdjacentHTML('beforeend', `<div class="inline-msg success">${escHtml(gone.message)}</div>`);
                Plan.bookNotice = gone;
                loadBooking();
            }
        };
    });
}

// ---------------------------------------------------------------- settings
function fillAccountForm() {
    document.getElementById('acctEmail').innerText = currentUser.email;
    document.getElementById('acctName').value = currentUser.name || '';
    ensureZoneOption(document.getElementById('acctTimezone'), currentUser.timezone);
    document.getElementById('acctTimezone').value = currentUser.timezone || '';
    document.getElementById('acctPhone').value = currentUser.phone || '';
}

async function saveAccount() {
    const msg = document.getElementById('acctMsg');
    msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Saving…';
    try {
        const data = await apiFetch('/api/account', {
            method: 'PATCH',
            body: JSON.stringify({
                name: document.getElementById('acctName').value,
                timezone: document.getElementById('acctTimezone').value,
                phone: document.getElementById('acctPhone').value
            })
        });
        msg.className = 'inline-msg success'; msg.innerText = data.message;
        currentUser.name = document.getElementById('acctName').value;
        currentUser.timezone = document.getElementById('acctTimezone').value;
        currentUser.phone = document.getElementById('acctPhone').value;
        document.getElementById('myAvatar').innerText = initials(currentUser.name);
        refreshMyStatus(); refreshFriends();
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
}

async function saveBuffers() {
    const msg = document.getElementById('bufferMsg');
    msg.hidden = false; msg.className = 'inline-msg'; msg.innerText = 'Saving…';
    try {
        const data = await apiFetch('/api/update-buffers', {
            method: 'POST',
            body: JSON.stringify({
                bufferBefore: parseInt(document.getElementById('bufferBefore').value, 10),
                bufferAfter: parseInt(document.getElementById('bufferAfter').value, 10)
            })
        });
        msg.className = 'inline-msg success'; msg.innerText = data.message;
        buffersEdited = false;
        refreshMyStatus(); refreshFriends();
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
}

function renderDayPicker() {
    const picker = document.getElementById('dayPicker');
    picker.innerHTML = '';
    DAY_CODES.forEach(day => {
        const chip = document.createElement('button');
        chip.type = 'button'; chip.className = 'day-chip'; chip.innerText = day;
        chip.onclick = () => {
            if (selectedDays.has(day)) { selectedDays.delete(day); chip.classList.remove('selected'); }
            else { selectedDays.add(day); chip.classList.add('selected'); }
        };
        picker.appendChild(chip);
    });
}

document.addEventListener('change', (e) => {
    if (e.target.id === 'blockCategory') {
        const preset = CATEGORY_PRESETS[e.target.value];
        document.getElementById('blockBufferBefore').value = preset.before ?? '';
        document.getElementById('blockBufferAfter').value = preset.after ?? '';
    }
});

function timeToMinutes(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }
function minutesToTime(m) { return `${Math.floor(m / 60).toString().padStart(2, '0')}:${(m % 60).toString().padStart(2, '0')}`; }

async function addBlock() {
    const msg = document.getElementById('blockMsg');
    msg.hidden = false;

    const label = document.getElementById('blockLabel').value.trim();
    if (!label) { msg.className = 'inline-msg error'; msg.innerText = 'Give it a label.'; return; }
    if (!selectedDays.size) { msg.className = 'inline-msg error'; msg.innerText = 'Pick at least one day.'; return; }

    const from = document.getElementById('blockStart').value, to = document.getElementById('blockEnd').value;
    if (!from || !to) { msg.className = 'inline-msg error'; msg.innerText = 'Set both a start and an end time.'; return; }

    msg.className = 'inline-msg'; msg.innerText = 'Saving…';
    try {
        const data = await apiFetch('/api/blocks', {
            method: 'POST',
            body: JSON.stringify({
                label,
                type: document.getElementById('blockCategory').value,
                startMinutes: timeToMinutes(document.getElementById('blockStart').value),
                endMinutes: timeToMinutes(document.getElementById('blockEnd').value),
                days: Array.from(selectedDays),
                bufferBeforeMinutes: document.getElementById('blockBufferBefore').value,
                bufferAfterMinutes: document.getElementById('blockBufferAfter').value
            })
        });
        msg.className = 'inline-msg success'; msg.innerText = data.message;
        document.getElementById('blockLabel').value = '';
        selectedDays.clear();
        document.querySelectorAll('.day-chip').forEach(c => c.classList.remove('selected'));
        renderBlocks(); refreshMyStatus(); refreshFriends();
    } catch (err) {
        msg.className = 'inline-msg error'; msg.innerText = err.message;
    }
}

async function toggleBlock(id, enabled) {
    try { await apiFetch('/api/blocks/' + id, { method: 'PATCH', body: JSON.stringify({ enabled }) }); renderBlocks(); refreshMyStatus(); refreshFriends(); }
    catch (err) { /* ignore */ }
}
async function deleteBlock(id) {
    try { await apiFetch('/api/blocks/' + id, { method: 'DELETE' }); renderBlocks(); refreshMyStatus(); refreshFriends(); }
    catch (err) { /* ignore */ }
}

async function renderBlocks() {
    const list = document.getElementById('blockList');
    try {
        const data = await apiFetch('/api/blocks');
        if (!data.blocks.length) { list.innerHTML = '<div class="empty-state">No routine blocks yet.</div>'; return; }
        list.innerHTML = data.blocks.map(b => {
            const before = b.bufferBeforeMinutes != null ? `${b.bufferBeforeMinutes}m` : 'default';
            const after = b.bufferAfterMinutes != null ? `${b.bufferAfterMinutes}m` : 'default';
            return `
            <div class="block-item ${b.enabled ? '' : 'disabled'}">
                <div class="block-item-info">
                    <div class="block-item-label">${escHtml(b.label)}</div>
                    <div class="block-item-meta">${minutesToTime(b.startMinutes)}–${minutesToTime(b.endMinutes)}${b.endMinutes <= b.startMinutes ? ' (next day)' : ''} · ${escHtml(b.days.join(' '))}</div>
                    <div class="block-item-meta">grace ${before} before / ${after} after</div>
                </div>
                <div class="block-item-actions">
                    <span class="switch ${b.enabled ? 'on' : ''}" data-id="${b.id}" data-enabled="${b.enabled}"></span>
                    <button class="remove-btn" data-del="${b.id}"><svg class="icon" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
                </div>
            </div>`;
        }).join('');
        list.querySelectorAll('.switch[data-id]').forEach(sw => sw.onclick = () => toggleBlock(sw.dataset.id, sw.dataset.enabled !== 'true'));
        list.querySelectorAll('[data-del]').forEach(btn => btn.onclick = () => tapAgain(btn, 'Delete?') && deleteBlock(btn.dataset.del));
    } catch (err) {
        list.innerHTML = `<div class="empty-state">${escHtml(err.message)}</div>`;
    }
}
