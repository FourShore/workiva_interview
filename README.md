# ER Status Board (MVP)

A lightweight web dashboard that helps nurses and doctors on the floor see which patients need attention first. It reads one JSON snapshot (`public/data/er_status_board_data.json`), cleans it in the browser, and renders a priority-sorted board.

There are no runtime dependencies, no framework and no build step. It is plain HTML, CSS and JavaScript modules.

> The data in this repo is a synthetic sample. The highlight thresholds are placeholders and are not clinical guidance.

## Run it locally

You need Node 18 or newer.

```sh
npm start          # runs the board at http://localhost:8000, including the admin page
npm start -- 3000  # or pick a port
npm test           # runs the unit tests
npm run simulate   # plays a scripted "system coming back online" feed into the board
```

No `npm install` is needed. The wall and detail views also work from any static file server, for example `python3 -m http.server 8000 --directory public`. Saving changes on the admin page needs `npm start`, because a static server cannot accept edits.

Set `ADMIN_PIN=1234 npm start` to require a PIN before a change is saved. Saved edits are kept in `var/admin-edits.json` (change the folder with `DATA_DIR`). Delete that file to go back to the original sample. Opening `index.html` straight from disk will not work because browsers block module and JSON loading over `file://`.

## Deploy on Render

`render.yaml` describes a Render **web service** on the free plan that runs `node scripts/serve.js`. In Render choose **New > Blueprint** and point it at this repo, then set `ADMIN_PIN` when asked.

Two things to know about the free plan:

- The service sleeps after a period with no traffic and takes up to a minute to wake.
- Its disk is not kept across restarts or deploys, so saved admin edits are lost then. For real use, attach a persistent disk and point `DATA_DIR` at it, or store the edit log in a database.

The wall and detail views can still be hosted as a static site (publish `public/`, empty build command). The admin page then opens read-only.

## What the board shows

There are three pages.

**Wall view (`/`)** is the default. It is built for a screen on the wall that staff read from across the room, so it fits on one screen with no scrolling or clicking, uses large high-contrast type on a dark background, and scales with the display (1080p or 4K).

- A header with the time the data is from and a loud banner when the feed is offline or the connection drops.
- Six large numbers: immediate, very urgent, in department, waiting, vitals overdue, rooms open.
- **Immediate** patients as large rows: bed, name, complaint, status and wait time.
- **Very urgent** patients as compact tiles, and counts only for the lower priorities.
- Two markers only: a red `!` for a critical vital sign and a purple `⚠` when the record needs checking at the bedside (for example a bed recorded for more than one patient).
- Names are shortened to "Surname, F." because the screen is visible to the whole room.
- The page picks up new data within 15 seconds (see Live data below) and rotates pages automatically if a list does not fit.

**Detail view (`/detail.html`)** is for the desk. It has the full sortable and searchable patient table with vitals, the Beds and Staff views, and the Data issues list with every flag and the raw record.

**Admin view (`/admin.html`)** is for an iPad at the desk or on the floor. Large touch targets, two panes in landscape and one at a time in portrait.

- Pick a patient from the priority-sorted list to see the full record: vitals, why the patient is sorted where they are, every data flag, and the changes already made here.
- Change the **status**, move the patient to another **bed** (each bed shows how many patients are already recorded there, and open ones are marked), set the **triage level**, or **discharge**.
- Changes are staged first and saved with one tap. The bar at the bottom spells out the change and warns about a bed that is already occupied, a lowered triage level, or a discharge with critical vitals on record.
- Vitals and identity fields (name, age, ID) are read-only. A record with no ID, or one that shares both ID and name with another, cannot be edited because the change could land on the wrong patient.

How a change is saved: the page sends it to the server as ordinary update messages (the format under Live data). The server checks them against a short allow-list, stamps them with an ID and the time entered, appends them to an edit log, and serves that log as part of `data/updates.json`. Every open board picks the change up on its next check, and it goes through the same merge and flagging rules as any other update. The original snapshot is never rewritten, so the log is also the audit trail. Moving a patient also updates the room list, so a fixed double booking clears its flags.

Changes are stamped with the board's data clock, not the wall clock. The sample is a frozen snapshot from July, so a real timestamp would make every wait time jump by months. With a live feed this should switch to the real time.

## Live data

Neither page loads one file once. Both keep a small store of the last snapshot plus every update received since, and redraw whenever something new arrives. On the detail view, filters, sort, the open tab and expanded rows are kept across redraws. The wiring is shared (`public/src/live.js`), so the wall and the desk always apply the same rules.

### Where data comes from

| Source | How |
|---|---|
| Snapshot file | `data/er_status_board_data.json` is polled every 15 seconds. Replacing it reaches open boards without a reload. |
| Update feed | `data/updates.json` is polled the same way. It holds a list of update messages (format below). `?feed=other.json` points at another file on the same site. For a real feed on another host, change `FEED_URL` in `live.js`. |
| Manual file | "Load a snapshot or update file by hand" at the bottom of the detail view, for long outages. The wall view on the same device picks it up from the saved copy on its next reload. |
| Script or console | `erBoard.ingest(payload)` |

`?poll=5` changes the polling interval in seconds. All four paths go through the same `ingest()` function in `public/src/ingest.js`, so a WebSocket or server-sent-events source later is a few lines that call it.

A Render static site cannot run server code, so there is no push channel and no server-side cache yet. Polling a file or a JSON endpoint is the interface, and whatever exports from the hospital system only has to write JSON to a URL the board can read.

### Message format

A payload is a full snapshot (the existing file format), one message, a list of messages, or `{ "updates": [...] }`.

```json
{ "id": "u-17", "type": "vitals", "sent_at": "2026-07-10T10:00:00Z", "patient_id": "P-1044",
  "vitals": { "hr": 104, "spo2": 93, "last_updated": "2026-07-10T10:00:00Z" } }
{ "id": "u-18", "type": "patient", "sent_at": "...", "patient": { "patient_id": "P-1043", "status": "discharged", "bed": null } }
{ "id": "u-19", "type": "room",    "sent_at": "...", "room": { "room_id": "A7", "status": "available", "occupied_by": null } }
{ "id": "u-20", "type": "doctor",  "sent_at": "...", "doctor": { "doctor_id": "D-06", "status": "on floor" } }
{ "id": "u-21", "type": "system",  "sent_at": "...", "system_status": "ONLINE - live feed" }
{ "id": "u-22", "type": "snapshot", "data": { "snapshot_generated_at": "...", "patients": [], "rooms": [], "doctors": [] } }
```

`patient` creates the record if the ID is new and otherwise merges only the fields it carries. `id` is optional but recommended. Without it, messages are de-duplicated by content.

### Merge rules

Ingest only decides what data the board holds. Cleaning and flagging still happen in `normalize()`, so a bad value in an update is flagged exactly like one in the snapshot.

1. **Re-delivery is harmless.** A message seen before is skipped, so an append-only feed file can be re-read safely.
2. **Old data never overwrites newer data.** A vitals reading older than the one on the board is ignored. So is a patient update sent before the last one applied, and a snapshot older than the current one. Each is listed under Data issues.
3. **A new snapshot replaces the old one.** Updates sent after the snapshot's time are replayed on top. Earlier ones are dropped because the snapshot already covers them. A snapshot that has no patient list, or lists zero patients while the board has some, is refused.
4. **No guessing who an update is for.** If an ID is shared by several patients the update is not applied, unless it carries a `name` that matches exactly one of them. Both records get an error flag that includes the values received.
5. **No reading is lost.** Vitals for an ID with no record create a flagged stub patient so they still show.
6. **Old readings are not passed off as fresh.** If a vitals update carries only some readings, the others stay visible and the patient is flagged with which values are older and from when.
7. **The data clock follows the feed.** Wait times and vitals age are measured from the newest time in the data, which moves forward as updates arrive. The browser clock is only used to say when a source last answered.

### Try it

- **Anywhere, including the deployed site:** open `/?sim=1` (wall) or `/detail.html?sim=1` (detail). The page plays `data/sim_updates.json` on top of the snapshot, one message every 3 seconds (`?sim=1.5` sets the pace). It covers a deterioration, a new arrival, a discharge, bed moves, a partial reading, a late reading, an impossible value, a shared ID, an unregistered patient and an unknown message type. Demo mode never touches the saved copy.
- **Locally, through the real polling path:** run `npm start`, open `http://localhost:8000/?poll=2` or `http://localhost:8000/detail.html?poll=2`, then run `npm run simulate` in a second terminal. It writes the same script into `data/updates.json` one message at a time. `npm run simulate -- reset` empties the file.

## Staying up during an outage

The board must keep working when the systems that feed it do not.

- **Last-known-good copy.** After every successful ingest the store is saved in the browser (`localStorage`). On load the board draws from that copy first and then checks the sources, so a reload during an outage still shows patients.
- **The page itself works offline.** `public/sw.js` caches the HTML, CSS and scripts (network first, cache as fallback). Data requests are deliberately not cached there, because a cached answer would look like a healthy source.
- **Fetching is separate from display.** Each source is polled on its own, and a failure only changes that source's health. Failed checks back off (2x up to 2 minutes) and recover on their own.
- **Source health is always shown** on the detail view under the title: up, retrying or down per source, with the last successful check.
- **Outages are loud.** After 3 failed checks, or when a request gets no answer for 15 seconds three times, the wall header turns red with "SOURCE OFFLINE", how long it has been and the time the data is from. The detail view shows an alert banner that also names the source and says whether the data came from the saved copy.
- **Manual fallback.** Staff can load a snapshot or update file by hand on the detail view. It goes through the same merge rules.
- **Nothing to show is said plainly.** With no saved copy and no reachable source the page shows the downtime message, keeps retrying and recovers by itself.

## How bad data is handled

All cleaning lives in `public/src/normalize.js`, a pure function with no DOM access: `normalize(raw)` returns the view model the UI renders. It follows `docs/data-cleanup-strategy.md` (written in a separate branch). The rules:

1. **Never crash and never drop a patient.** A broken record still appears on the board.
2. **Repair format, never content.** `"3"` becomes `3` and `07/10/2026 8:10 AM` is parsed (as UTC), each with a note. A temperature of `998.6` is not guessed to be `98.6`. It is shown struck through with a warning and excluded from alerts.
3. **Keep the raw value.** Every row can show the record exactly as received.
4. **Fail toward attention.** Patients are sorted by the worst signal available: the recorded triage level, a "critical" status, or a critical vital sign. An unusable triage level is held at priority 2 until someone re-triages. The recorded triage level is always displayed unchanged, with a "Sorted as" marker when the position differs.
5. **Use the data's clock.** Wait times and vitals age are measured from the newest timestamp in the snapshot, never from the browser clock, because the snapshot is frozen.
6. **Do not rely on colour alone.** Every flag has an icon and a label. Data problems are purple, clinical highlights are red and amber.

Checks currently implemented:

| Area | Checks |
|---|---|
| Identity | Duplicate patient IDs (rows are keyed by a unique render key, not the ID), missing ID or name |
| Beds | Several active patients in one bed, patient record vs room list disagreement, room marked available but in use, adult in a pediatric room, no bed recorded |
| Vitals | Missing or non-numeric values, values outside possible ranges, diastolic at or above systolic, missing or unreadable timestamp, vitals timestamped before arrival |
| Triage and status | Level outside 1 to 5, critical status with triage 3 to 5, triage 1 or 2 still waiting, critical vitals with triage 3 to 5, discharge pending with critical vitals, "not yet triaged" with a level recorded |
| Time | Missing or non-standard arrival time, records newer than the snapshot header |
| Structure | Missing sections, non-object records, unknown status text |

Thresholds live at the top of `normalize.js` (`VITAL_SPECS`, `ALERT_THRESHOLDS`, `STALE_VITALS_MIN`) so they can be reviewed in one place.

## Project layout

```
public/               everything that is deployed
  index.html          wall view
  wall.css
  src/wall.js         wall rendering and paging
  src/wall-format.js  wall text helpers (pure, unit tested)
  detail.html         detail view
  detail.css
  src/app.js          detail rendering and filters
  admin.html          admin view
  admin.css
  src/admin.js        admin rendering and saving
  src/admin-edits.js  turns a staged change into update messages (pure, unit tested)
  sw.js               service worker that keeps the pages available offline
  src/normalize.js    data cleaning and flagging, shared by both views (pure, unit tested)
  src/ingest.js       snapshot and update store, merge rules (pure, unit tested)
  src/feed.js         polling with backoff and timeout, source health, demo player
  src/live.js         wiring shared by both views: sources, saved copy, demo mode
  data/               the snapshot, the update feed file and the demo script
scripts/serve.js      zero-dependency server: static files plus the admin API
scripts/admin-feed.js validation and edit log for admin changes (pure, unit tested)
scripts/simulate.js   releases the demo script into the update feed file
test/                 node:test suite, run against the real snapshot
render.yaml           Render web service blueprint
```

## Known limits and next steps

- The server only stores admin edits. Updates are still pulled by polling, the last-known-good copy lives in each browser rather than centrally, and two screens can differ for up to one polling interval. Push updates and one shared cache are the next step.
- The admin page is protected by one shared PIN at most. There are no user accounts, so the edit log records what changed and when, but not who. Real use needs sign-in and roles.
- Two people editing the same patient at once do not see each other's staged change. The later save wins for the fields it carries.
- An admin edit cannot be undone except by making another edit, and a board that has already applied an edit keeps it until the next full snapshot.
- The saved copy is patient data stored in the browser of whichever device opened the board. That needs a policy decision before real data is used (shared workstations, clearing on logout).
- A reading with no ID match, a shared ID or a missing timestamp is flagged rather than resolved. The real fix is a stable patient identifier from the source system.
- For the full list of steps to production with effort estimates, see `docs/production-readiness-roadmap.md`.
- The feed format here is a proposal. The real source system will dictate its own, and an adapter would map it onto these messages.
- Alert thresholds are adult values. Children only skip the heart-rate "watch" band. Age-banded ranges need clinical input.
- Whether a hallway location can hold several patients, and what "waiting for bed" means for a patient who has a bed, are open questions for clinical staff. Both are flagged at a lower severity for now.
- Doctors are not linked to patients in the feed, so no assignments are shown.
