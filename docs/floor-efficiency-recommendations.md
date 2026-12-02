# ER floor efficiency: reducing nurse and doctor workload

Source: `public/data/er_status_board_data.json`, the Whitaker Memorial ER offline fallback snapshot (60 patients, 10 doctors, 28 rooms).
Companion to `docs/data-cleanup-strategy.md`. That document asks "which records are wrong and how should the board treat them". This one asks "why are they wrong, what is the floor waiting on, and what would make the work easier".

Read this first:

- Every count below was computed from the file with a script. Times are measured from the newest timestamp in the data (09:57), the same clock the board uses.
- This is one frozen, synthetic snapshot. It has no event history, so it shows how long a patient has been in the department but not how long they have been in their current step. Findings about bottlenecks are signals to confirm, not measurements.
- The feed has no nurse data at all. Anything about nursing load is inferred from patient counts.
- Anything marked **[clinician input]** is a threshold or a clinical or operational judgment that staff must decide. Nothing here is clinical guidance.

## 1. The short version

Most of the data problems in the cleanup strategy are not random typos. They are what happens when busy people must type the same fact into several places and nothing checks it. Three patterns explain most of them:

1. **One free-text status field is doing the job of five fields.** It mixes location, care step, acuity, pending work and disposition, so it goes stale and contradicts the triage level and the bed.
2. **Bed occupancy is recorded twice and released by nobody.** The patient record and the rooms table disagree for 32 patients, which is how 13 beds end up with 2 to 8 people in them on paper.
3. **Nothing is timestamped except arrival and vitals.** Nobody can see how long a patient has waited for labs, imaging, a consult or a bed, so staff have to remember and chase.

Meanwhile the floor is mostly waiting, not treating. Of 59 active patients, 37 are waiting on something (a bed, labs, imaging, a consult, a discharge or triage), 17 are being actively treated and 5 are being monitored.

The five changes with the best payoff for the effort:

| # | Change | Workload it removes |
|---|---|---|
| 1 | One "move patient" action that assigns the new bed and frees the old one, and frees the bed on discharge | Double entry of beds, and walking the floor to find out who is really where |
| 2 | Replace free-text status with a few picklists, each change auto-timestamped | Retyping status, and mentally tracking who has waited how long for what |
| 3 | "Waiting on" queues with a timer for labs, imaging, consults, beds and discharges | Phone calls and memory. The oldest wait surfaces by itself |
| 4 | Range-checked vitals entry with an automatic timestamp, plus a "vitals due" worklist | Rechecks caused by typos, and deciding who to round on next |
| 5 | Owner on every patient (doctor and nurse), with load per person | "Who has this patient?" questions, and uneven load that nobody can see |

## 2. Where the manual entry burden shows up

Each row is a fact that staff appear to type by hand, the errors that result in this snapshot, and the workflow change that would make the error impossible or at least visible at entry time.

| Fact entered by hand | What went wrong in the snapshot | Prevent it at the source |
|---|---|---|
| Bed, on the patient record | 13 beds claimed by more than one patient (45 patients). A12 and HALLWAY1 have 8 each | A single move action. Picking an occupied bed asks "replace, share or cancel" and never silently double-books |
| Bed, again in the rooms table | The rooms table names one occupant per room and misses the other 32 claimants | Derive the rooms view from patient records. Nobody maintains a second list |
| Bed release | Discharged or moved patients probably keep their old bed on paper. This is the most likely cause of the pile-ups | Discharge and transfer free the bed automatically |
| Status (free text) | 12 different strings. All 4 "not yet triaged" patients have a triage level, all 12 "waiting for bed" patients have a bed, 5 of 9 "critical" patients are triage 3, 4 or 5 | Separate picklists for care step, pending items and disposition. "Critical" becomes a flag, not a status |
| Triage level | `0`, `"3"`, and levels that contradict vitals (7 patients with SpO2 under 90 at triage 3 to 5) | Picklist 1 to 5 only. Prompt for re-triage when vitals cross a threshold **[clinician input]** |
| Vitals values | Temp `998.6`, SpO2 `104` and `"N/A"`, BP `70/118` | Numeric inputs with plausible ranges. An out-of-range value asks "confirm or correct" before saving. A "not measured" checkbox replaces typing N/A |
| Vitals time | 15 patients have vitals timestamped before they arrived | The system stamps the time on save. Nobody types a time |
| Arrival time | One missing, one in a different date format | Stamped automatically at registration |
| Patient ID | P-1055 belongs to two people, and P-1077 was never used | Generated by the system, never typed |
| Age | `-9` | Enter date of birth and calculate age |
| Doctor status | 8 patients say "MD at bedside" but only 6 doctors are on the floor | Derive it from assignment plus the doctor's own status, or drop the phrase |

The principle: enter each fact once, in a structured control, and let the system derive everything else (timestamps, room occupancy, wait times, the "critical" marker).

## 3. Where the floor is waiting

Active patients by what they are doing, with time since arrival in minutes. Remember that this is total time in the department, not time in the current step.

| Step | Patients | Median since arrival | Longest |
|---|---|---|---|
| Waiting for bed | 12 | 141 | 231 |
| In treatment | 8 | 91 | 213 |
| Critical | 9 | 70 | 168 |
| Awaiting labs | 7 | 77 | 114 |
| Awaiting imaging | 6 | 109 | 235 |
| Awaiting specialist consult | 5 | 161 | 232 |
| Monitoring or observation | 5 | 64 | 160 |
| Not yet triaged | 4 | 57 | 130 |
| Discharge pending | 3 | 219 | 230 |

What stands out:

- **18 patients are waiting on another service** (labs, imaging, consult). Seven of them are triage 1 or 2. The consult group is the oldest, with every patient there over 110 minutes.
- **Discharge-pending patients are the longest-staying group and they hold beds.** All three have been in the department over 3 hours, and two of them (P-1061 in B3, P-1066 in A2) are the rooms table's official occupant of an exam room. At the same time 12 patients are "waiting for bed". Two of the three (P-1061, P-1082) also have SpO2 of 89, which may be exactly why the discharge has stalled, but the board gives no reason.
- **14 patients have been in the department over 3 hours** and 22 over 2 hours.
- **A triage 1 chest-pain patient (P-1096) has been "waiting for bed" for 198 minutes** with a blood pressure recorded as 70/118.
- **4 patients are "not yet triaged"**, one a 2 year old with shortness of breath at 130 minutes (the second P-1055). They all carry triage level 3, so either triage happened and the status was never updated, or the 3 is a default. Either way someone has to go and check.
- **Two critical patients are in hallway spots** (P-1078, triage 1, and P-1059) while TRAUMA1 is recorded as available.

Recommendations:

1. **Give each pending item its own start time and show the age.** "Awaiting CT, 95 min" lets a charge nurse escalate the right one without asking around. Escalation limits per service are **[clinician input]**.
2. **Clear the pending flag automatically when the result arrives**, if the lab and imaging systems can send that event. Until then, a one-tap "result back" is still cheaper than editing free text.
3. **Show what is blocking each discharge**: abnormal vitals needing review, paperwork, transport, prescriptions. A discharge-pending patient with a known blocker is a task. One with no blocker is a free bed.
4. **Show a bed-demand line**: beds about to free up (discharge pending) next to patients waiting for one, so the charge nurse can pair them.
5. **Confirm what "waiting for bed" means.** If it means boarding for an inpatient bed, these 12 patients are the largest load on the ER and the fix is upstream with the inpatient units. This is open question 1 in the cleanup strategy and it matters more for efficiency than for data quality.

## 4. Staffing against the load

Doctors on the floor: 6 (2 emergency attendings, 1 pediatric emergency attending, 3 residents). One more resident is on break, a trauma surgeon is paged and the stroke neurologist is en route.

- 59 active patients for 6 doctors is about 10 patients each. Whether that is acceptable is **[clinician input]**, but nobody can currently see how it is distributed.
- 9 patients are critical. 8 of them say "MD at bedside", which is more bedsides than there are doctors on the floor. Either the statuses are stale or the doctors have no time for the other 50 patients.
- 19 patients are triage 1 or 2. Only 7 of them are in treatment or critical care. The other 12 are waiting on a bed, a result, a consult, a discharge or are being monitored.
- 10 children are in the department with one pediatric attending. Only 1 child is in a pediatric room. PEDS1 holds two adults and PEDS3 holds an 85 year old, while three children (ages 2, 8 and 11) are in HALLWAY1.
- There is no doctor-to-patient link and no nurse roster, so the board cannot answer "who has this patient?" or "who is overloaded?".

Recommendations:

1. **Record an owning doctor and nurse on each patient**, chosen from the roster. This one field enables per-person worklists, fair distribution and safe handover.
2. **Show load per clinician**: patient count weighted by acuity. The weights are **[clinician input]**.
3. **Add nurses to the roster feed.** Most of the entry burden in section 2 falls on them and they are invisible in the data.
4. **Make break and on-call status useful**: when a doctor goes on break, list their patients for cover. Show how long a paged or en-route specialist has been outstanding, next to the patient waiting for them.
5. **Suggest a bed by type at assignment**, so a child is offered a pediatric room first and an adult is offered one only as a deliberate overflow choice. Overflow policy is **[clinician input]**.

## 5. Vitals rounding

- 30 of the 58 active patients with vitals have readings more than 60 minutes old.
- 8 of the 9 critical patients have vitals older than 45 minutes. Patients this sick are almost certainly on a monitor, so the likely story is that readings exist but nobody had time to transcribe them.
- Using the placeholder limits from the cleanup strategy (15, 30, 60 and 120 minutes by triage level), 25 patients are overdue, and all of them are triage 1 to 3. The sickest patients have the most overdue data.

Recommendations:

1. **Pull vitals from bedside monitors for monitored patients** if the devices support it. This removes the largest single block of typing and the timestamp errors with it.
2. **A "vitals due" worklist per nurse**, sorted by how overdue each patient is against the limit for their triage level. Limits are **[clinician input]**.
3. **Entry from a phone or tablet at the bedside**, so readings are not written on paper and typed later, which is how times end up before arrival or after the snapshot.

## 6. Patient flow ideas that need clinical judgment

These are common ER practices that the snapshot hints at. All are **[clinician input]**.

- **Fast track for low acuity.** 24 patients are triage 4 or 5 and 19 of them occupy exam, pediatric or trauma rooms, with a median of 107 minutes in the department. A separate fast-track stream could free rooms. Caution: triage levels in this data are unreliable (4 of these 24 are marked critical), so fix triage entry first.
- **Discharge lounge.** Patients who are medically cleared but waiting on paperwork or a ride could wait outside an exam room.
- **Results-pending area.** Stable patients awaiting labs or imaging do not all need a room while they wait.
- **Hallway capacity.** HALLWAY1 holds 8 patients on paper and HALLWAY2 holds 3. Give hallway zones a stated capacity and numbered spots (H1-a, H1-b) so a patient there can actually be found.

## 7. Prioritized roadmap

Ordered by workload removed per unit of effort. "Board" items can be done in the status board alone. "Source" items need a change to the system that staff enter data into.

### Now: no new data needed

| Item | Where | Why first |
|---|---|---|
| "Waiting on" groups with counts and time since arrival | Board | 37 of 59 patients are waiting. The data already supports this view |
| Discharge-pending and bed-waiting shown side by side | Board | Turns three stuck discharges into visible bed supply |
| Vitals-due list sorted by how overdue | Board | 25 overdue patients, all triage 1 to 3 |
| Flag adults in pediatric rooms next to children in hallways | Board | An obvious swap the board can point out |

### Next: small changes at the source

| Item | Where | Why |
|---|---|---|
| Move-patient action with conflict prompt and automatic release | Source | Removes the largest data problem (45 of 60 patients) and a whole duplicate list |
| Status picklists with automatic timestamps | Source | Makes real wait-per-step timers possible and ends contradictory statuses |
| Range-checked vitals with automatic timestamp | Source | Stops impossible values and the 15 vitals-before-arrival records |
| System-generated IDs, auto arrival time, date of birth | Source | Stops duplicate IDs, missing arrivals and negative ages |
| Owning doctor and nurse on each patient | Source | Enables worklists, load balancing and handover |

### Later: integrations and process changes

| Item | Where | Why |
|---|---|---|
| Lab, imaging and consult events clear pending items automatically | Integration | Removes manual status updates for 18 patients at a time |
| Bedside monitor feed for vitals | Integration | Removes most vitals typing |
| Nurse roster and acuity-weighted load view | Source and board | Staffing decisions on evidence |
| Fast track, discharge lounge, results-pending area | Process **[clinician input]** | Frees rooms, but needs staff and space decisions |

A wall-screen redesign and a live-ingest feature are being built separately. The "Now" items above are suggestions for those efforts, not changes made here.

## 8. What to measure once events are timestamped

The snapshot cannot produce these, which is itself a finding. With status-change timestamps the department could track:

- Arrival to triage, and arrival to first doctor contact
- Order to result for labs and imaging, and request to arrival for consults
- Decision to discharge until the bed is actually free
- Time boarding for an inpatient bed
- Share of vitals taken on time by triage level
- Patients per doctor and per nurse, weighted by acuity

Targets for each are **[clinician input]**.

## 9. Questions for clinical staff

1. Does "waiting for bed" mean an ER bed or an inpatient bed? (Also question 1 in the cleanup strategy.)
2. What actually blocks a discharge most often here: paperwork, transport, prescriptions, a final vitals check?
3. Are monitored patients' vitals typed into this system by hand?
4. Is there a second system staff must update with the same information, such as a paper board or the hospital record? Double documentation would explain a lot of the staleness.
5. How are patients assigned to doctors and nurses today, and where is that written down?
6. What does the floor use when the system is offline, as it is in this snapshot? The fallback procedure may be where much of the bad data is created.
