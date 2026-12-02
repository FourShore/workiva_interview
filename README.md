# ER Status Board (MVP)

A lightweight web dashboard that helps nurses and doctors on the floor see which patients need attention first. It reads one JSON snapshot (`public/data/er_status_board_data.json`), cleans it in the browser, and renders a priority-sorted board.

There are no runtime dependencies, no framework and no build step. It is plain HTML, CSS and JavaScript modules.

> The data in this repo is a synthetic sample. The highlight thresholds are placeholders and are not clinical guidance.

## Run it locally

You need Node 18 or newer.

```sh
npm start          # serves ./public at http://localhost:8000
npm start -- 3000  # or pick a port
npm test           # runs the normalization and ingest tests
npm run simulate   # plays a scripted "system coming back online" feed into the board
```

No `npm install` is needed. If you do not have Node, any static file server works, for example `python3 -m http.server 8000 --directory public`. Opening `index.html` straight from disk will not work because browsers block module and JSON loading over `file://`.

## Deploy on Render

The app is a Render **static site** that publishes the `public/` folder with an empty build command. `render.yaml` describes it, so either:

- In Render choose **New > Blueprint** and point it at this repo, or
- Choose **New > Static Site**, set the publish directory to `public` and leave the build command empty.

Static sites are on Render's free tier.

## What the board shows

- **Banner** with the feed's system status. The sample is an offline fallback snapshot, so the banner stays visible and says how old the data is.
- **Summary tiles** that double as filters: active patients, priority 1, waiting, overdue vitals, records with data errors, open rooms.
- **Patients** sorted by priority, with the recorded triage level, vitals, vitals age, wait time and data flags. Click a row for the reasons and the raw record.
- **Beds** with every patient recorded in each bed, so double-booked beds are obvious.
- **Staff** roster.
- **Data issues** grouped by type, for whoever has to clean the records up.

## Live data

The board no longer loads one file once. It keeps a small store of the last snapshot plus every update received since, and redraws whenever something new arrives. Filters, sort, the open tab and expanded rows are kept across redraws.

### Where data comes from

| Source | How |
|---|---|
| Snapshot file | `data/er_status_board_data.json` is polled every 15 seconds. Replacing it reaches open boards without a reload. |
| Update feed | `data/updates.json` is polled the same way. It holds a list of update messages (format below). `?feed=other.json` points at another file on the same site. For a real feed on another host, change `FEED_URL` in `app.js`. |
| Manual file | "Load a snapshot or update file by hand" at the bottom of the page, for long outages. |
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

- **Anywhere, including the deployed site:** open `/?sim=1`. The page plays `data/sim_updates.json` on top of the snapshot, one message every 3 seconds (`?sim=1.5` sets the pace). It covers a deterioration, a new arrival, a discharge, bed moves, a partial reading, a late reading, an impossible value, a shared ID, an unregistered patient and an unknown message type. Demo mode never touches the saved copy.
- **Locally, through the real polling path:** run `npm start`, open `http://localhost:8000/?poll=2`, then run `npm run simulate` in a second terminal. It writes the same script into `data/updates.json` one message at a time. `npm run simulate -- reset` empties the file.

## Staying up during an outage

The board must keep working when the systems that feed it do not.

- **Last-known-good copy.** After every successful ingest the store is saved in the browser (`localStorage`). On load the board draws from that copy first and then checks the sources, so a reload during an outage still shows patients.
- **The page itself works offline.** `public/sw.js` caches the HTML, CSS and scripts (network first, cache as fallback). Data requests are deliberately not cached there, because a cached answer would look like a healthy source.
- **Fetching is separate from display.** Each source is polled on its own, and a failure only changes that source's health. Failed checks back off (2x up to 2 minutes) and recover on their own.
- **Source health is always shown** under the title: up, retrying or down per source, with the last successful check.
- **Outages are loud.** After 3 failed checks an alert banner says which source is unreachable, for how long, how old the data on screen is and whether it came from the saved copy.
- **Manual fallback.** Staff can load a snapshot or update file by hand. It goes through the same merge rules.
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
  index.html
  styles.css
  sw.js               service worker that keeps the page available offline
  src/normalize.js    data cleaning and flagging (pure, unit tested)
  src/ingest.js       snapshot and update store, merge rules (pure, unit tested)
  src/feed.js         polling with backoff, source health, demo player
  src/app.js          rendering, filters, wiring of sources
  data/               the snapshot, the update feed file and the demo script
scripts/serve.js      zero-dependency local static server
scripts/simulate.js   releases the demo script into the update feed file
test/                 node:test suite, run against the real snapshot
render.yaml           Render static site blueprint
```

## Known limits and next steps

- There is no server. Updates are pulled by polling, the last-known-good copy lives in each browser rather than centrally, and two screens can differ for up to one polling interval. A small backend (or a Render web service) would add push updates, one shared cache and an audit trail.
- The saved copy is patient data stored in the browser of whichever device opened the board. That needs a policy decision before real data is used (shared workstations, clearing on logout).
- A reading with no ID match, a shared ID or a missing timestamp is flagged rather than resolved. The real fix is a stable patient identifier from the source system.
- The feed format here is a proposal. The real source system will dictate its own, and an adapter would map it onto these messages.
- Alert thresholds are adult values. Children only skip the heart-rate "watch" band. Age-banded ranges need clinical input.
- Whether a hallway location can hold several patients, and what "waiting for bed" means for a patient who has a bed, are open questions for clinical staff. Both are flagged at a lower severity for now.
- Doctors are not linked to patients in the feed, so no assignments are shown.
