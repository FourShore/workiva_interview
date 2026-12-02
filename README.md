# ER Status Board (MVP)

A lightweight web dashboard that helps nurses and doctors on the floor see which patients need attention first. It reads one JSON snapshot (`public/data/er_status_board_data.json`), cleans it in the browser, and renders a priority-sorted board.

There are no runtime dependencies, no framework and no build step. It is plain HTML, CSS and JavaScript modules.

> The data in this repo is a synthetic sample. The highlight thresholds are placeholders and are not clinical guidance.

## Run it locally

You need Node 18 or newer.

```sh
npm start          # serves ./public at http://localhost:8000
npm start -- 3000  # or pick a port
npm test           # runs the normalization tests
```

No `npm install` is needed. If you do not have Node, any static file server works, for example `python3 -m http.server 8000 --directory public`. Opening `index.html` straight from disk will not work because browsers block module and JSON loading over `file://`.

## Deploy on Render

The app is a Render **static site** that publishes the `public/` folder with an empty build command. `render.yaml` describes it, so either:

- In Render choose **New > Blueprint** and point it at this repo, or
- Choose **New > Static Site**, set the publish directory to `public` and leave the build command empty.

Static sites are on Render's free tier.

## What the board shows

There are two pages.

**Wall view (`/`)** is the default. It is built for a screen on the wall that staff read from across the room, so it fits on one screen with no scrolling or clicking, uses large high-contrast type on a dark background, and scales with the display (1080p or 4K).

- A header with the time the data is from and a loud banner when the feed is offline or the connection drops.
- Six large numbers: immediate, very urgent, in department, waiting, vitals overdue, rooms open.
- **Immediate** patients as large rows: bed, name, complaint, status and wait time.
- **Very urgent** patients as compact tiles, and counts only for the lower priorities.
- Two markers only: a red `!` for a critical vital sign and a purple `⚠` when the record needs checking at the bedside (for example a bed recorded for more than one patient).
- Names are shortened to "Surname, F." because the screen is visible to the whole room.
- The page re-reads the data every 60 seconds and rotates pages automatically if a list does not fit.

**Detail view (`/detail.html`)** is for the desk. It has the full sortable and searchable patient table with vitals, the Beds and Staff views, and the Data issues list with every flag and the raw record.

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
  src/wall.js         wall rendering, refresh and paging
  src/wall-format.js  wall text helpers (pure, unit tested)
  detail.html         detail view
  detail.css
  src/app.js
  src/normalize.js    data cleaning and flagging, shared by both views (pure, unit tested)
  data/               the snapshot the board reads
scripts/serve.js      zero-dependency local static server
test/                 node:test suite, run against the real snapshot
render.yaml           Render static site blueprint
```

## Known limits and next steps

- The board reads a static file. A live feed only needs `DATA_URL` in `wall.js` and `app.js` to change.
- Alert thresholds are adult values. Children only skip the heart-rate "watch" band. Age-banded ranges need clinical input.
- Whether a hallway location can hold several patients, and what "waiting for bed" means for a patient who has a bed, are open questions for clinical staff. Both are flagged at a lower severity for now.
- Doctors are not linked to patients in the feed, so no assignments are shown.
