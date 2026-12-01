# BusyBee

See when your friends are actually free — without showing what anyone is doing — and turn that into plans.

## Run
```
cp .env.example .env     # set JWT_SECRET
npm install
node index.js            # http://localhost:3000  (web app) ; extension/ = Chrome side panel
npm test                 # engine, scheduling, API, regression and booking tests (throwaway databases)
```
`DB_PATH=/some/file.db node index.js` runs against a different database (use this for experiments:
the first signup on the main DB adopts the legacy `user-1` profile).

## Tabs
- **Contacts** – friend requests (both sides must agree before anyone sees anyone's status), live status of friends, "Plan something", "When are they free?".
- **Calendar** – import .ics calendars, add one-off events.
- **Plan** – *Find a time* for any group (daily window applied in everyone's own time zone, tells you who is the bottleneck when nothing fits), *Heatmap* of who's free when (tap a green cell to propose), saved groups, one-off or weekly plans with accept/decline + conflict warnings, `.ics` download, and a public **booking link**.
- **Week** – your own week as day bars (busy incl. grace periods, free hours per day).
- **Settings** – account, default grace period, routine (with starter templates).

## Booking page
Plan tab, **Booking page settings**: days, hours, meeting lengths, notice, how far ahead, a welcome message and where you meet (sent only in confirmations). Until you save, it offers what it always did: any day, 9-6, next 10 days.
Accepted requests show under **Upcoming bookings** with a ready-to-send confirmation email (with an add-to-calendar link), an invite file and Cancel.
**Settings, Download my data** saves your routine, events, groups, plans and bookings as one JSON file. There is no import yet.

## Privacy
Only free/busy leaves your account: the contacts list, find-a-time, heatmap, next-free and the public booking page never include event titles. Booking requests need your approval before anything lands on your calendar, and BusyBee sends no email itself (it offers a pre-written one).

The server listens on your whole network. Only this computer can claim the old local profile or log in to the demo accounts.

### Network access (so your phone can use it)
Open `http://<this PC's Wi-Fi address>:3000` on a phone on the same Wi-Fi. The same is true for everyone else on that Wi-Fi:
- the connection is plain HTTP, so someone on the network could read passwords and calendar traffic;
- anyone who can reach the page can create an account (they see no one's free/busy without an accepted friend request).

Use it that way only on a network you trust. On shared Wi-Fi (campus, café), either stop the server when you are done, or block it in Windows: *Windows Security, Firewall & network protection, Allow an app through firewall*, then untick **Public** for *Node.js JavaScript Runtime* (this blocks every Node server from the network, not only BusyBee; the extension and `http://localhost:3000` on this PC keep working).

## Calendars and time zones
Imports expand repeating events from 60 days back to 400 days ahead, so re-import now and then. British Columbia stopped changing clocks in November 2026; `tz.js` corrects older Node.js releases until you update Node.

## Code map
`availability.js` live status · `scheduling.js` busy intervals / common slots / suggestions / overlap grid ·
`scheduleRoutes.js` find-time, heatmap, week, next-free, groups, plans, .ics · `bookingRoutes.js` booking link · `bookingPrefs.js` booking page settings ·
`public/plan.js` Plan + Week UI (copied to `extension/`) · `ics.js` calendar writer ·
`icsImport.js` calendar reader · `tz.js` time zones · `validate.js` input checks.
