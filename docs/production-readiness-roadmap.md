# ER status board: production readiness roadmap

What it would take to move the ER status board from an MVP to something a hospital could run on a real floor with real patient data, with an effort estimate for each step.

This document covers the engineering and compliance work around the board. It does not repeat the data rules or the floor workflow ideas, which live in:

- [data-cleanup-strategy.md](data-cleanup-strategy.md) for how bad data is detected and shown.
- [floor-efficiency-recommendations.md](floor-efficiency-recommendations.md) for workflow improvements and what to measure.

## 1. The short version

- **Total effort is roughly 50 to 79 person-weeks.** With the team assumed below, that is about 9 to 12 months on the calendar, because the longest items are waits on other people (hospital IT, the EHR vendor, clinicians, a security assessor) and not engineering time.
- **Three things block real patient data entirely:** a backend with a database (B1), hosting under a signed BAA (C2), and hospital sign-in with roles (C3). Nothing with real data should run before all three are done.
- **The biggest single item and the biggest unknown is EHR integration (B5),** at 8 to 16 person-weeks and 3 to 6 months of calendar time. Start the conversation with hospital IT in week one, because the wait starts when you ask.
- **A good share of the MVP carries over.** There is already a small zero-dependency Node server (`scripts/serve.js`) with a validated write path for admin edits, which B1 and B6 build on. The cleaning and merge logic (`public/src/normalize.js`, `public/src/ingest.js`) is pure JavaScript with no DOM access and already runs under Node in the test suite, so the server can reuse it instead of rewriting it. All data already enters through one `ingest()` function, so swapping polling for push is a small change on the client.
- **Two decisions change the estimate more than anything else** and should be made first: whether staff edits are written back to the EHR, and whether the board counts as a medical device. Both are in section 9.

## 2. Where the MVP is today

| Area | Today | Why it is not production grade |
|---|---|---|
| Hosting | One Render web service on the free plan running `node scripts/serve.js`, which serves `public/` and a small admin API (`render.yaml`) | Public URL, no sign-in, no BAA, single instance, sleeps when idle, disk is wiped on every restart or deploy |
| Data source | A snapshot file and an update feed polled every 15 seconds (`public/src/live.js`, `public/src/feed.js`). The server appends admin edits to the feed | The snapshot is a file edited by hand. There is no connection to a hospital system |
| Source of truth | Each browser builds its own store from the snapshot plus the feed. The server keeps only an edit log in `var/admin-edits.json` | Two screens can disagree for a polling interval. There is no database, and on the free plan the edit log is lost on restart |
| Outage cache | Last-known-good copy in `localStorage`, page shell cached by `public/sw.js` | Patient data sits unencrypted on whichever device opened the board |
| Validation | Cleaning and flagging run in the browser in `normalize.js`. The server checks admin edits against an allow-list (`scripts/admin-feed.js`) | The server checks the shape of an edit, not the state of the board, so it cannot stop a double-booked bed or a duplicate ID |
| Editing | The iPad admin view (`/admin.html`) changes status, bed and triage level. Edits reach every board through the feed. An optional shared PIN (`ADMIN_PIN`) guards saving | No user accounts, so the log records what changed but not who. With `ADMIN_PIN` unset anyone with the URL can save edits, and PIN attempts are not limited. Two people editing one patient overwrite each other, and there is no undo |
| Tests and CI | `node --test` unit tests for normalize, ingest, admin edits and wall text helpers, run by `.github/workflows/test.yml` | No browser tests, no accessibility tests, no staging, deploys are not gated |
| Monitoring | None. The board reports source health to whoever is looking at it | Nobody is told when a wall screen is stale or down |
| Clinical content | Thresholds in `normalize.js` are adult placeholder values | Not reviewed by clinicians. The README says so |
| Sample data | Synthetic and committed to the repo | Fine as test fixtures. The risk is the same public site ever being pointed at real data |

## 3. How to read the estimates

**Sizes**

| Size | Engineering effort |
|---|---|
| S | 1 person-week or less |
| M | 2 to 3 person-weeks |
| L | 4 to 6 person-weeks |
| XL | 8 person-weeks or more |

**Team assumed**

- 2 full-stack engineers, full time, comfortable with Node and a relational database.
- 1 security and compliance lead, about a quarter of their time.
- 1 clinical lead (a charge nurse or ED physician), a few hours a week for reviews and sign-off.
- 1 contact in hospital IT who owns the interface engine and the identity provider.
- External help for the penetration test and, if needed, regulatory counsel.

**What the numbers mean**

- Person-weeks count engineering time only. Time from the compliance lead, clinicians, hospital IT and outside firms is on top and is called out as calendar time where it dominates.
- These are planning estimates made from the repo and from typical projects of this kind, not from a discovery phase with a specific hospital. Expect them to move by half in either direction until the two decisions in section 9 are made and hospital IT has described its interface.
- No contingency is added. Adding 20 percent is reasonable.

## 4. Roadmap

"Blocking" means real patient data must not flow until the step is done. "Depends on" lists steps that must be finished or well under way first.

### C. Compliance and security

| ID | Step | Size | Person-weeks | Blocking | Depends on |
|---|---|---|---|---|---|
| C1 | Lock down the current deployment and keep real data off it | S | 0.5 | Yes | None |
| C2 | HIPAA-eligible hosting under a BAA | M | 2 to 3 | Yes | B1 |
| C3 | Hospital sign-in (SSO) and role-based access | L | 4 to 6 | Yes | B1 |
| C4 | Audit log of views and changes | M | 2 to 3 | Yes | B1, C3 |
| C5 | Policy and fix for patient data stored on devices | S to M | 1 to 2 | Yes | B4 |
| C6 | Security risk assessment, penetration test, written policies | L | 3 to 4 | Yes, before go-live | C2, C3, C4 |

Subtotal: 12.5 to 18.5 person-weeks.

- **C1.** The most immediate exposure is the admin API on the deployed site. If `ADMIN_PIN` is not set, anyone who has the URL can save edits that every board then shows, and when it is set there is no limit on PIN attempts. Set the PIN on the Render service today, make the server refuse to accept edits when no PIN is configured outside local development, and rate-limit failed attempts. This is a stopgap until C3 replaces the shared PIN with real sign-in. Separately, the sample data is synthetic, so it can stay in the repo as test fixtures. What needs doing is making sure the public demo site can never be given real data: label it as a demo, keep `FEED_URL` in `live.js` pointed at the sample files, and make the repo private if hospital configuration will ever live in it.
- **C2.** Move to hosting that will sign a Business Associate Agreement, with encryption in transit and at rest, private networking for the database, and managed secrets. Render advertises a HIPAA-enabled workspace option on paid plans, which would keep `render.yaml` and the deploy flow. Confirm that with Render, or use a HIPAA-eligible setup on AWS, Azure or Google Cloud if the hospital already has one. Most of the effort is infrastructure-as-code and network setup. The BAA itself is paperwork that can take 2 to 4 weeks.
- **C3.** SAML or OIDC against the hospital identity provider, with at least three roles: wall display (view only, shortened names as today), clinical staff (detail view), and admin (iPad edit view). The wall screens need a device identity and not a person's login, with a session that does not expire mid-shift. Hospital IT has to register the application, which usually takes a few weeks.
- **C4.** Record who viewed which patient record and who changed what, with before and after values, in append-only storage with a defined retention period. The detail view and the iPad view are per-person access and need full logging. The wall view is a shared display, so log the device and location.
- **C5.** Today the last-known-good copy is patient data in `localStorage`, readable by anyone with access to that browser profile. Once B4 exists, the browser copy can shrink to a short-lived, encrypted cache that is cleared on sign-out, or be dropped on shared workstations. The wall screens may keep a local copy because they are managed kiosks that must survive a network outage. That needs a written decision from the compliance lead. The README already lists this as an open policy question.
- **C6.** A HIPAA security risk assessment, a third-party penetration test, and the written policies an auditor will ask for (access review, incident response, breach notification, data retention). Calendar time is 4 to 8 weeks, mostly waiting on the test firm and fixing what they find.

### B. A real backend

| ID | Step | Size | Person-weeks | Blocking | Depends on |
|---|---|---|---|---|---|
| B1 | Server and database as the source of truth | L | 4 to 6 | Yes | None |
| B2 | Data rules enforced on the server | M | 2 to 3 | Yes, before edits | B1 |
| B3 | Push updates instead of polling | M | 2 | No | B1 |
| B4 | Server-side last-known-good cache | S | 1 | No | B1 |
| B5 | EHR integration (HL7 v2 or FHIR) | XL | 8 to 16 | Yes, for live data | B1, B2, C2 |
| B6 | Production edit API for the iPad admin view | M to L | 3 to 5 | Yes, before edits | B1, B2, C3, C4 |

Subtotal: 20 to 33 person-weeks.

- **B1.** Grow the existing server (`scripts/serve.js`) into a Node service with a Postgres database holding patients, rooms, staff and an event log of every update received. Staying on Node lets the server import `ingest.js` and `normalize.js` as they are, since both are pure modules already exercised by `node --test`. The server runs ingest and normalization once and sends every screen the same view model, which removes the "two screens can differ" limit in the README. Everything else in this roadmap sits on this step.
- **B2.** Turn the flags in [data-cleanup-strategy.md](data-cleanup-strategy.md) into rules the server enforces where it owns the data: unique patient IDs, one active patient per bed, vitals inside possible ranges, valid triage levels. Incoming EHR data that breaks a rule is still accepted and flagged, as that document requires, because the board must never drop a patient. Edits made through the board are rejected if they break a rule.
- **B3.** Server-sent events or WebSockets in place of the 15 second poll. The client change is small because every source already calls `ingest()`. Keep polling as the automatic fallback when the push connection drops, and keep the existing source health display and outage banner.
- **B4.** The server keeps the last good state and its timestamp, and serves it marked as stale when the EHR feed is down. This replaces most of what `localStorage` does today and is what makes C5 possible.
- **B5.** Replace the JSON files with a real feed. The usual route is HL7 v2 ADT and observation messages through the hospital's interface engine. FHIR subscriptions or polling are the alternative if the EHR supports them for this data. An adapter maps those onto the message format in the README. The engineering is 8 to 16 person-weeks depending on how many message types are needed and how clean the hospital's data is. The calendar time is 3 to 6 months, driven by hospital IT's queue, a test environment, and vendor review if this goes through Epic's or Oracle Health's app programs. A stable patient identifier from the source also resolves the shared-ID and unmatched-reading cases the board can only flag today.
- **B6.** The iPad admin view already saves through `POST /api/updates`, with an allow-list of editable fields in `scripts/admin-feed.js` and an append-only edit log. What is missing for production: storing edits in the database instead of a JSON file capped at 2,000 entries, tying each edit to a signed-in user and role (C3) with an audit entry (C4), checking edits against the current state of the board (B2), protection against two people editing the same record (version checks, with the loser shown the newer value), a way to undo an edit, and real timestamps in place of the frozen data clock the sample uses. This estimate assumes edits stay in the board's own database as local annotations or corrections. Writing changes back to the EHR is a separate XL item, covered in section 9.

### R. Reliability

| ID | Step | Size | Person-weeks | Blocking | Depends on |
|---|---|---|---|---|---|
| R1 | Redundant hosting with health checks | M | 2 | Before full rollout | B1, C2 |
| R2 | Monitoring, alerting and on-call | M | 2 to 3 | Before pilot | B1 |
| R3 | Downtime procedure and printable census | S | 1 | Before pilot | B4 |
| R4 | Load testing and a data freshness target | S to M | 1 to 2 | Before full rollout | B3, B5 |
| R5 | Backups and disaster recovery | S to M | 1 to 2 | Before pilot | B1, C2 |

Subtotal: 7 to 10 person-weeks.

- **R1.** At least two instances behind a load balancer, a database with automatic failover, and zero-downtime deploys.
- **R2.** Server metrics, error tracking and feed lag alerts, plus a heartbeat from each wall screen so someone is paged when a display stops updating. Today a stale wall is only noticed by whoever looks up at it. Includes an on-call rota and runbooks. Logs and error reports must not contain patient data.
- **R3.** A one-page downtime procedure and a print-friendly census generated from the last-known-good state. The board already tells staff to "use the downtime procedure" when it has nothing to show, and this step writes that procedure. The manual file load on the detail view stays as a fallback.
- **R4.** Agree a target with clinical staff, for example "a change in the EHR is on every screen within 10 seconds, 99.9 percent of the time", then test against it with a full department, a surge, and a feed that reconnects after an outage and replays its backlog.
- **R5.** Automated encrypted backups, a tested restore, and stated recovery time and recovery point targets.

### Q. Quality

| ID | Step | Size | Person-weeks | Blocking | Depends on |
|---|---|---|---|---|---|
| Q1 | End-to-end and accessibility tests in CI | M | 2 to 3 | No | None |
| Q2 | Staging environment and gated deploys | M | 1 to 2 | Before pilot | B1, C2 |
| Q3 | Clinician sign-off on thresholds and triage rules | S | 1 to 2 | Yes, before pilot | None |
| Q4 | Regulatory determination (clinical decision support) | S | 0.5 | Yes, before pilot | Q3 |
| Q5 | Device and browser hardening for wall screens and iPads | S | 1 | Before pilot | None |

Subtotal: 5.5 to 8.5 person-weeks.

- **Q1.** Browser tests (Playwright or similar) for both views and the iPad view, covering the outage banner, demo mode, paging on the wall, and the offline shell. Automated accessibility checks, plus a manual pass for contrast and for the "do not rely on colour alone" rule. Extend `.github/workflows/test.yml` to run them. This can start today because it needs nothing else.
- **Q2.** A staging environment with synthetic data that mirrors production, deploys that require passing CI and an approval, and a one-step rollback. Add a dependency and vulnerability scan once the backend brings in packages.
- **Q3.** Every value in `VITAL_SPECS`, `ALERT_THRESHOLDS` and `STALE_VITALS_MIN` reviewed and signed by a named clinician, with age-banded ranges for children, and the open questions in both existing docs answered (hallway capacity, what "waiting for bed" means, the sort rule for unusable triage levels). Engineering is small. The calendar time is 4 to 8 weeks of clinician availability, so start early. Move the thresholds into versioned configuration so a change is reviewed and recorded like code.
- **Q4.** A written determination, with regulatory counsel, of whether the board is clinical decision support software regulated by the FDA. A display of data from the record is generally treated differently from software that sorts and highlights patients by its own rules, and this board does the second. The engineering input is a clear description of what the board computes. If the answer is that it is a regulated device, that adds a quality system and a submission, which is outside this estimate.
- **Q5.** A supported device list, kiosk mode and auto-recovery for wall screens, mobile device management for the iPads, screen lock rules, and a check of the service worker update path so a deploy reaches a screen that is never reloaded.

### P. Rollout

| ID | Step | Size | Person-weeks | Blocking | Depends on |
|---|---|---|---|---|---|
| P1 | Pilot with one ER shift | M | 2 to 3 | n/a | All blocking steps |
| P2 | Training, support path and runbooks | S to M | 1 to 2 | Before pilot | R3 |
| P3 | Expand to all shifts, then more sites | M | 2 to 4 | n/a | P1, R1, R4 |

Subtotal: 5 to 9 person-weeks.

- **P1.** Run alongside the existing board for about 4 weeks on one shift, with an engineer on call and a simple way for staff to report problems. Define success before starting. [floor-efficiency-recommendations.md](floor-efficiency-recommendations.md) section 8 lists what to measure.
- **P2.** A short guide for nurses and doctors, a named support contact, and what to do when the board and the EHR disagree (the EHR wins).
- **P3.** Fix what the pilot found, then extend shift by shift. A second site means per-site configuration for rooms, staff and thresholds, and usually a second round of B5 if it runs a different EHR instance.

## 5. Effort summary

| Workstream | Person-weeks |
|---|---|
| C. Compliance and security | 12.5 to 18.5 |
| B. Backend | 20 to 33 |
| R. Reliability | 7 to 10 |
| Q. Quality | 5.5 to 8.5 |
| P. Rollout | 5 to 9 |
| **Total** | **50 to 79** |

With two engineers that is 6 to 10 months of engineering. The calendar is closer to 9 to 12 months because B5, C6 and Q3 wait on other people.

## 6. Dependencies

```mermaid
graph LR
  B1[B1 Server and database] --> C2[C2 BAA hosting]
  B1 --> C3[C3 SSO and roles]
  B1 --> B2[B2 Server-side rules]
  B1 --> B3[B3 Push updates]
  B1 --> B4[B4 Server cache]
  C3 --> C4[C4 Audit log]
  B4 --> C5[C5 Device data policy]
  B4 --> R3[R3 Downtime procedure]
  B2 --> B5[B5 EHR integration]
  C2 --> B5
  B2 --> B6[B6 Edit API]
  C3 --> B6
  C4 --> B6
  C2 --> C6[C6 Risk assessment and pen test]
  C4 --> C6
  Q3[Q3 Clinician sign-off] --> Q4[Q4 Regulatory determination]
  B5 --> P1[P1 Pilot]
  B6 --> P1
  C6 --> P1
  Q4 --> P1
  R3 --> P1
  P1 --> P3[P3 Expand]
```

The critical path is B1, then C2 and B2, then B5, then the pilot. B5 is the longest step on it, and its calendar time is mostly outside the team's control.

Steps with no dependencies that can start on day one: C1, B1, Q1, Q3, Q5, and the hospital IT conversations for B5 and C3.

## 7. Suggested phases

| Phase | Calendar | Steps | Outcome |
|---|---|---|---|
| 0. Decide and ask | Weeks 1 to 2 | Section 9 decisions, C1, kick off B5 and C3 requests with hospital IT, start Q3 | Scope is fixed and the long waits have started |
| 1. Foundation | Months 1 to 3 | B1, B2, B3, B4, C2, C3, Q1, Q2 | Same board, served from a backend on compliant hosting, behind sign-in, still on synthetic data |
| 2. Real data and edits | Months 3 to 7 | B5, B6, C4, C5, R2, R5, Q5 | Live EHR feed in staging, iPad edits saved and audited |
| 3. Hardening | Months 6 to 9 | C6, R1, R3, R4, Q4, P2 | Assessed, tested under load, downtime procedure written |
| 4. Pilot and expand | Months 9 to 12 | P1, P3 | One shift live, then the department |

Phases overlap because the two engineers can work on separate streams.

## 8. What can stay as it is

- The wall and detail views, their layout and the accessibility choices already made.
- `normalize.js` and `ingest.js`, moved to run on the server and still shared with the client for rendering.
- The message format and merge rules in the README, as the internal format the EHR adapter maps onto.
- The admin view and its edit rules: edits as ordinary update messages, the allow-list of editable fields, and the append-only log.
- The outage behaviour: source health, the loud banner, backoff, and the offline page shell.
- Demo mode (`?sim=1`) and the simulator script, which become the basis for staging data and end-to-end tests.

## 9. Decisions to make first

1. **Are edits written back to the EHR?** This roadmap assumes no: the EHR stays the system of record and the iPad view records board-only information. If edits must update the EHR, add an XL item of roughly 8 to 12 person-weeks and a longer vendor review, and expect the regulatory answer in Q4 to get harder.
2. **Is the board a medical device?** Q4 answers this. A "yes" adds a quality management system and an FDA submission, which would likely add several months and is not in the total above.
3. **Which hosting?** Staying on Render keeps the current deploy flow if its HIPAA offering and BAA are acceptable to the hospital. Many hospitals will require their own cloud tenant instead, which moves C2 toward the top of its range.
4. **HL7 v2 or FHIR for B5?** Hospital IT will mostly decide this. It sets where B5 lands in its 8 to 16 week range.
5. **Do wall screens keep a local copy of patient data?** This decides the shape of C5 and how the board behaves when the hospital network is down.
