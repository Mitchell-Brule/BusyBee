// Linked calendars, "copy my free times" and password change.
// Shares globals from app.js.
(function () {
    const $ = (id) => document.getElementById(id);
    function say(id, text, kind) {
        const el = $(id);
        el.hidden = !text;
        el.className = 'inline-msg ' + (kind || '');
        el.innerText = text || '';
    }

    function ago(iso) {
        const min = Math.round((Date.now() - new Date(iso)) / 60000);
        if (min < 2) return 'just now';
        if (min < 90) return min + ' min ago';
        if (min < 36 * 60) return Math.round(min / 60) + ' h ago';
        return Math.round(min / 1440) + ' days ago';
    }

    function calendarChanged() {
        fetchImportedEvents();
        renderCalendarSources();
        refreshMyStatus();
    }

    async function renderLinks() {
        const box = $('linkList');
        let links;
        try { links = (await apiFetch('/api/calendar-links')).links; }
        catch (err) { return say('linkMsg', err.message, 'error'); }
        box.textContent = '';
        for (const link of links) {
            const row = document.createElement('div');
            row.className = 'link-row';
            const text = document.createElement('div');
            text.className = 'link-text';
            const name = document.createElement('strong');
            name.textContent = link.name;
            const info = document.createElement('span');
            info.textContent = `${link.eventCount} busy times · updated ${link.lastSync ? ago(link.lastSync) : 'never'} · ${link.host}`;
            text.append(name, info);
            if (link.lastError) {
                const warn = document.createElement('span');
                warn.className = 'link-warn';
                warn.textContent = 'Last refresh failed: ' + link.lastError + ' Using the older copy.';
                text.append(warn);
            }
            const refresh = document.createElement('button');
            refresh.className = 'btn-sm ghost';
            refresh.textContent = 'Refresh';
            refresh.onclick = async () => {
                refresh.disabled = true;
                try { say('linkMsg', (await apiFetch(`/api/calendar-links/${link.id}/refresh`, { method: 'POST' })).message, 'success'); }
                catch (err) { say('linkMsg', err.message, 'error'); }
                await renderLinks();
                calendarChanged();
            };
            const remove = document.createElement('button');
            remove.className = 'btn-sm ghost';
            remove.textContent = 'Remove';
            remove.onclick = async () => {
                if (!tapAgain(remove, 'Remove?')) return;
                try { await apiFetch(`/api/calendar-links/${link.id}`, { method: 'DELETE' }); say('linkMsg', ''); }
                catch (err) { say('linkMsg', err.message, 'error'); }
                await renderLinks();
                calendarChanged();
            };
            row.append(text, refresh, remove);
            box.append(row);
        }
    }

    async function addLink() {
        const url = $('linkUrl').value.trim();
        if (!url) return say('linkMsg', 'Paste the calendar address first.', 'error');
        $('addLinkBtn').disabled = true;
        say('linkMsg', 'Fetching the calendar…');
        try {
            const r = await apiFetch('/api/calendar-links', { method: 'POST', body: JSON.stringify({ url, name: $('linkName').value.trim() }) });
            $('linkUrl').value = '';
            $('linkName').value = '';
            say('linkMsg', r.message, 'success');
            await renderLinks();
            calendarChanged();
        } catch (err) { say('linkMsg', err.message, 'error'); }
        $('addLinkBtn').disabled = false;
    }

    const minutesOf = (value) => { const [h, m] = value.split(':').map(Number); return h * 60 + m; };

    async function copyFreeTimes() {
        const box = $('ftText');
        box.hidden = true;
        if (!$('ftFrom').value || !$('ftTo').value) return say('ftMsg', 'Set both times.', 'error');
        const end = minutesOf($('ftTo').value) || 1440; // 00:00 as an end means midnight
        const query = new URLSearchParams({
            days: $('ftDays').value, minutes: $('ftMinutes').value,
            from: minutesOf($('ftFrom').value), to: end, weekends: $('ftWeekends').checked ? '1' : '0'
        });
        let r;
        try { r = await apiFetch('/api/schedule/free-text?' + query); }
        catch (err) { return say('ftMsg', err.message, 'error'); }
        if (!r.text) return say('ftMsg', 'No free time that long in that window. Try a shorter minimum or a longer look ahead.', 'error');
        box.value = r.text;
        box.hidden = false;
        box.rows = Math.min(16, r.text.split('\n').length + 1);
        const warning = r.nothingOnFile ? ' Your calendar and routine are empty, so everything shows as free.' : '';
        try {
            await navigator.clipboard.writeText(r.text);
            say('ftMsg', 'Copied. Check it over before you send it.' + warning, r.nothingOnFile ? 'error' : 'success');
        } catch (_) { // plain http from a phone has no clipboard access
            box.focus();
            box.select();
            say('ftMsg', 'Selected below: copy it from there.' + warning, r.nothingOnFile ? 'error' : '');
        }
    }

    async function changePassword() {
        const current = $('pwCurrent').value, next = $('pwNext').value;
        if (!current || !next) return say('pwMsg', 'Fill in both boxes.', 'error');
        $('changePwBtn').disabled = true;
        try {
            const r = await apiFetch('/api/account/password', { method: 'POST', body: JSON.stringify({ current, next }) });
            await setToken(r.token);
            $('pwCurrent').value = $('pwNext').value = '';
            say('pwMsg', r.message, 'success');
        } catch (err) { say('pwMsg', err.message, 'error'); }
        $('changePwBtn').disabled = false;
    }

    $('addLinkBtn').addEventListener('click', addLink);
    $('ftBtn').addEventListener('click', copyFreeTimes);
    $('changePwBtn').addEventListener('click', changePassword);
    document.querySelector('.tab-btn[data-view="calendar"]').addEventListener('click', () => { if (currentUser) renderLinks(); });
})();
