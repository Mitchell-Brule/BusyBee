# BusyBee

See when your friends are actually free — without showing what anyone is doing — and turn that into plans.

## Run
```
cp .env.example .env     # set JWT_SECRET
npm install
node index.js            # http://localhost:3000  (web app) ; extension/ = Chrome side panel
npm test                 # engine, scheduling, API, regression, booking and stranger tests (throwaway databases)
```
`DB_PATH=/some/file.db node index.js` runs against a different database (use this for experiments:
the first signup on the main DB adopts the legacy `user-1` profile).

## Tabs
- **Contacts** – friend requests (both sides must agree before anyone sees anyone's status), live status of friends, "Plan something", "When are they free?".
- **Calendar** – import .ics calendars or link them by address (below), add one-off events.
- **Plan** – *Find a time* for any group (daily window applied in everyone's own time zone, tells you who is the bottleneck when nothing fits), *Heatmap* of who's free when (tap a green cell to propose), saved groups, one-off or weekly plans with accept/decline + conflict warnings, `.ics` download, and a public **booking link**.
- **Week** – your own week as day bars (busy incl. grace periods, free hours per day), and **Copy my free times**: a text list to send someone who isn't on BusyBee.
- **Settings** – account, default grace period, routine (with starter templates).

## Linked calendars
Calendar tab, **Link a calendar**: paste the private .ics address (Google "Secret address in iCal format", Outlook "Publish a calendar", or any `webcal://` link). It refreshes every 3 hours while the server runs, or on **Refresh**. If a refresh fails the last good copy stays. The address works like a password: it is stored in `busybee.db`, never sent back to the browser and left out of the data export. Only public https addresses are fetched.

## Forgotten password
Change it in Settings. Locked out: on the computer running BusyBee, `node reset-password.js you@example.com` prints a temporary one. Either way, other sessions are signed out.

## Booking page
Plan tab, **Booking page settings**: days, hours, meeting lengths, notice, how far ahead, a welcome message and where you meet (sent only in confirmations). Until you save, it offers what it always did: any day, 9-6, next 10 days.
Accepted requests show under **Upcoming bookings** with a ready-to-send confirmation email (with an add-to-calendar link), an invite file and Cancel.
**Settings, Download my data** saves your routine, events, groups, plans and bookings as one JSON file. There is no import yet.

## Privacy
Only free/busy leaves your account: the contacts list, find-a-time, heatmap, next-free and the public booking page never include event titles. Booking requests need your approval before anything lands on your calendar, and BusyBee sends no email itself (it offers a pre-written one).

The server listens on your whole network. Only this computer can claim the old local profile, log in to the demo accounts or match a contacts file. Adding someone by email or phone never says whether they have an account until they accept.

## Share your booking link
This puts only the booking page on the internet. The app, sign-in and signup stay on your PC and Wi-Fi.
1. Import a fresh .ics on the Calendar tab, then run `node index.js` and leave it running.
2. Once: `winget install --id Tailscale.Tailscale`, then sign in from the Tailscale tray icon.
3. In a new terminal: `tailscale funnel --bg 3000`. The first time it gives a link to switch Funnel on; do that and run it again. It prints an `https://....ts.net` address.
4. Plan tab, Copy link, and replace `http://localhost:3000` with that address.
5. Check on your phone with Wi-Fi off: the link shows times, and the bare address says "Only booking links work from here". If you see a sign-in screen instead, stop sharing.

Stop sharing with `tailscale funnel reset`. Your PC must be on and awake, with BusyBee running. BusyBee sends no email, so look at the Plan tab for requests.
Use an HTTP tunnel like this one, never raw TCP forwarding (`ssh -R`, `--tcp`): that hides that visitors are outside.
`REMOTE_APP=1` in `.env` also opens sign-in to the internet (signup stays shut). Leave it off unless you need it and your password is long.

### Network access (so your phone can use it)
Open `http://<this PC's Wi-Fi address>:3000` on a phone on the same Wi-Fi. The same is true for everyone else on that Wi-Fi:
- the connection is plain HTTP, so someone on the network could read passwords and calendar traffic;
- anyone on it can create an account, a few per device and 20 a day in all (they see no one's free/busy without an accepted friend request).

Use it that way only on a network you trust. On shared Wi-Fi (campus, café), either stop the server when you are done, or block it in Windows: *Windows Security, Firewall & network protection, Allow an app through firewall*, then untick **Public** for *Node.js JavaScript Runtime* (this blocks every Node server from the network, not only BusyBee; the extension and `http://localhost:3000` on this PC keep working).

## Put it online for free (anyone can sign up)
`render.yaml` runs BusyBee on Render's free plan with the data in a free Turso database, so nothing runs on your PC. Render needs `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`; it makes `JWT_SECRET` itself. `PUBLIC_SITE=1` opens sign-up to everyone and leaves out the local profile and demo accounts. The free server sleeps after about 15 idle minutes, so the first visit is slow and linked calendars only refresh while it is awake. Email addresses are not verified.

## Calendars and time zones
Imports expand repeating events from 60 days back to 400 days ahead, so re-import now and then. British Columbia stopped changing clocks in November 2026; `tz.js` corrects older Node.js releases until you update Node.

## Code map
`availability.js` live status · `scheduling.js` busy intervals / common slots / suggestions / overlap grid ·
`scheduleRoutes.js` find-time, heatmap, week, next-free, groups, plans, .ics · `bookingRoutes.js` booking link · `bookingPrefs.js` booking page settings ·
`access.js` what this PC, the Wi-Fi and the internet may each reach ·
`public/plan.js` Plan + Week UI (copied to `extension/`) · `ics.js` calendar writer ·
`icsImport.js` calendar reader · `calendarLinks.js` linked calendars · `public/extras.js` their UI · `tz.js` time zones · `validate.js` input checks.
