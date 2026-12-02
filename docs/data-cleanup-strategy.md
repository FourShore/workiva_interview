# ER status board: data cleanup strategy

Source: `er_status_board_data.json`, the Whitaker Memorial ER offline fallback snapshot (60 patients, 10 doctors, 28 rooms).
Audience: whoever builds the dashboard's data layer, and anyone reviewing how the board treats bad data.

Every count and patient ID below was checked against the file with a script. Clinical thresholds are placeholders and need sign-off from a clinician before real use.

## 1. The short version

The snapshot is not safe to render as is. 13 of 27 beds in use have more than one patient, 43 of 60 patients carry a timestamp later than the snapshot's own header, one patient ID belongs to two different people, and the triage level frequently contradicts the status and the vitals.

The strategy is a single normalization and validation step between the raw JSON and the UI:

1. **Normalize format, never content.** Convert `"3"` to `3` and parse a non-ISO date. Do not change, clamp, or guess a clinical value.
2. **Keep the raw value.** Every normalized field keeps what the source said, so a clinician can see it.
3. **Flag, do not hide.** Each problem becomes a structured issue attached to the patient, bed, or dataset. Nothing is dropped from the board.
4. **Fail toward attention.** Missing or implausible data never renders as normal, and uncertainty moves a patient up the list, never down.
5. **Never override the nurse.** The recorded triage level is displayed as recorded. Contradictions add a "needs review" flag and affect sort order, they do not rewrite the level.

## 2. Pipeline

```
raw JSON -> parse -> normalize (types, dates, status) -> validate (field, record, cross-record)
         -> derive (as-of time, vitals age, attention rank) -> view model for the UI
```

Make it one pure function with no dependencies, for example `normalize(raw) -> { meta, patients, beds, doctors, issues }`, so it can be unit tested with the snapshot as a fixture and reused if a live feed replaces the file. The UI should read only the view model and never touch the raw JSON.

### Output contract

```jsonc
{
  "meta": {
    "facility": "Whitaker Memorial ER",
    "systemStatus": "OFFLINE - fallback data snapshot",
    "snapshotAt": "2026-07-10T08:45:00Z",   // as stated by the file
    "effectiveAsOf": "2026-07-10T09:57:00Z", // latest timestamp found in the data
    "issueCounts": { "critical": 0, "warning": 0, "info": 0 }
  },
  "patients": [{
    "key": "P-1055#1",                 // unique render key, see rule ID-01
    "patientId": "P-1055",
    "name": "Rosa Delgado",
    "age": { "value": 2, "raw": 2, "valid": true },
    "bed": "HALLWAY1",
    "triage": { "value": 3, "raw": 3, "valid": true },
    "arrival": { "value": "2026-07-10T07:47:00Z", "raw": "2026-07-10T07:47:00Z", "valid": true },
    "status": { "raw": "waiting room - not yet triaged", "phase": "waiting_untriaged", "critical": false },
    "vitals": {
      "spo2": { "value": 94, "raw": 94, "valid": true },
      "lastUpdated": { "value": "2026-07-10T08:04:00Z", "valid": true },
      "ageMinutes": 113                 // relative to effectiveAsOf
    },
    "attention": { "rank": 1, "reasons": ["ID-01", "ST-03"] },
    "issues": [{ "rule": "ID-01", "severity": "critical", "field": "patient_id",
                 "message": "ID P-1055 is shared with Dana Jimenez. Confirm identity at bedside." }]
  }],
  "beds": [{ "roomId": "A12", "type": "Standard Exam", "occupants": ["P-1056", "..."],
             "roomsTableSays": "P-1056", "issues": [] }],
  "doctors": [],
  "issues": []                          // dataset-level issues, e.g. TM-01
}
```

An invalid field has `value: null`, `valid: false`, and the original in `raw`. The UI shows the raw value struck through or with a warning marker, never a blank that could be read as "fine".

### Severity

| Severity | Meaning | Examples |
|---|---|---|
| critical | Could cause a wrong-patient or missed-deterioration error | duplicate ID, bed conflict, impossible vital on a sick patient, acuity mismatch |
| warning | Data is unreliable but the risk is lower | timestamp ordering, adult in a pediatric room |
| info | Format was repaired without loss | triage `"3"`, non-ISO date |

## 3. Rule catalog and what the snapshot contains

### Time

| Rule | Check | Found | Handling |
|---|---|---|---|
| TM-01 | Any timestamp later than `snapshot_generated_at` | Header says 08:45. 18 arrivals and 38 vitals updates are later, 43 patients in total, latest 09:57 | Dataset-level warning. Set `effectiveAsOf` to the latest timestamp in the data (09:57) and state both times in the banner. Do not flag each patient, it would bury real problems |
| TM-02 | Vitals `last_updated` earlier than arrival | 15 patients: P-1053, P-1055 (Dana Jimenez), P-1056, P-1059, P-1060, P-1073, P-1075, P-1079, P-1086, P-1088, P-1090, P-1095, P-1099, P-1100, P-1101 | Warning. One of the two times is wrong, so show vitals age as "unverified" instead of a number |
| TM-03 | Arrival not ISO 8601 | P-1047 `"07/10/2026 8:10 AM"` | Info. Parse it, assume UTC like the rest of the file, and mark the time zone as assumed |
| TM-04 | Arrival missing | P-1057 (`null`) | Warning. Wait time shows "unknown" and the patient sorts as longest waiting within their group |
| TM-05 | Vitals older than a threshold relative to `effectiveAsOf` | 12 patients have vitals more than 90 minutes old | Show vitals age on every row and highlight stale ones. Suggested limits by triage level: 15 min for 1, 30 for 2, 60 for 3, 120 for 4 and 5 |
| TM-06 | Vitals updated after discharge | P-1064 is `discharged` with vitals at 09:42 and no bed | Warning. Either the discharge or the vitals belong to someone else. Keep visible in a "discharged, needs review" group |

Never compute ages from the browser clock. The data is a frozen snapshot, so every "minutes ago" is relative to `effectiveAsOf`, and the banner says how old the snapshot itself is.

### Identity

| Rule | Check | Found | Handling |
|---|---|---|---|
| ID-01 | Duplicate `patient_id` | P-1055 is both Dana Jimenez (17, bed A4, triage 5, critical) and Rosa Delgado (2, HALLWAY1, not yet triaged) | Critical on both. Never merge and never pick one. Give each a unique render key and show name and age next to the ID |
| ID-02 | Gap in the ID sequence | P-1077 is the only missing ID, and Rosa Delgado sits exactly where P-1077 would be | Mention as a hint in the ID-01 message ("may be P-1077"). Do not reassign |

Because IDs cannot be trusted as unique, the UI must key rows by `key`, not `patientId`.

### Beds and rooms

| Rule | Check | Found | Handling |
|---|---|---|---|
| BD-01 | More than one patient claims a bed | 13 beds, 45 patients. A12 ×8, HALLWAY1 ×8, B6 ×5, A6 ×3, A11 ×3, B3 ×3, HALLWAY2 ×3, and A1, A2, A3, A4, PEDS1, TRAUMA2 ×2 | Critical for exam, peds and trauma rooms. Show every claimant on the bed, not just one. See open question on hallway capacity |
| BD-02 | `rooms[].occupied_by` disagrees with patient bed fields | The rooms table lists one occupant per room. It is always one of the claimants, but it omits the other 32 | Derive occupancy from the patient records and treat the rooms table as a second opinion. Show "rooms table says P-1056" on conflicted beds |
| BD-03 | Adult in a pediatric room | P-1067 (62), P-1080 (24), P-1086 (85) | Warning. Could be legitimate overflow |
| BD-04 | Child outside pediatrics | 9 patients under 18 are in standard or hallway beds while PEDS rooms hold adults | Info only, common in practice. Worth a pediatric marker on the row |
| BD-05 | Bed not in the rooms table | None | Keep the rule for future data |
| BD-06 | Room marked available but claimed | None. TRAUMA1 and HALLWAY3 are genuinely free | Keep the rule |

### Field values

| Rule | Check | Found | Handling |
|---|---|---|---|
| VL-01 | Temperature outside 85 to 110 °F | P-1045 `998.6` (age 8, fever and vomiting) | Critical. Show the raw value flagged as invalid. Do not "fix" it to 98.6, the complaint is fever so the real number matters |
| VL-02 | SpO2 outside 50 to 100 or not a number | P-1070 `104`, P-1050 `"N/A"` | Critical for 104, warning for N/A. Treat as "not measured" and ask for a recheck |
| VL-03 | Diastolic at or above systolic | P-1096 `70/118` (age 85, chest pain, triage 1) | Critical. Likely swapped, but 70 systolic would be shock and 118 would be fine, so do not guess. Show as recorded with a flag |
| VL-04 | Pulse pressure under 20 | P-1052, P-1062, P-1063, P-1093, P-1094, P-1095 | Warning, recheck suggested |
| VL-05 | Age outside 0 to 120 | P-1083 `-9` | Warning. Age unknown, so age-based checks are skipped and the row says so |
| VL-06 | Triage level not an integer 1 to 5 | P-1092 `0`, P-1047 `"3"` | `0` is critical: triage unknown, sort with the highest acuity until someone confirms. `"3"` is info, coerce to 3 |
| VL-07 | Vitals missing entirely | P-1046 (waiting room, not yet triaged) | Expected for an untriaged patient. Show "no vitals yet" and the wait time, which is itself a triage signal |
| VL-08 | Vitals implausible for age | P-1058 (9) 140/75, Rosa Delgado (2) 140/82 and HR 89, P-1098 (11) 149/93 | Warning. Adult ranges do not apply to children. Needs an age-banded range table from a clinician |

### Clinical consistency

These do not prove an error. They mean a human should look.

| Rule | Check | Found | Handling |
|---|---|---|---|
| ST-01 | Status says critical but triage is 3, 4 or 5 | 5 of 9 critical patients: P-1053 (4), Dana Jimenez (5), P-1059 (3), P-1062 (5), P-1089 (4) | Critical flag "acuity mismatch". Sort with critical patients regardless of level |
| ST-02 | SpO2 under 90 with triage 3, 4 or 5 | 7 patients: P-1057 (87), P-1061 (89), P-1065 (88), P-1074 (86), P-1075 (88), P-1082 (89), P-1094 (89). 17 patients at triage 4 or 5 have SpO2 of 92 or below | Critical flag. Sort above their recorded level |
| ST-03 | "Not yet triaged" but has a triage level, bed or vitals | All 4 have a triage level. Rosa Delgado, P-1090 and P-1095 also have a bed and vitals | Warning "status may be stale" |
| ST-04 | Discharge pending with abnormal vitals | P-1061 (SpO2 89, temp 101.3), P-1082 (SpO2 89) | Critical flag "review before discharge" |
| ST-05 | Triage 1 or 2 not actively being treated | P-1096 (triage 1, chest pain, BP 70/118, "waiting for bed"), P-1063 and P-1067 (triage 2, "waiting for bed") | Critical flag for triage 1, warning for 2 |
| ST-06 | "Waiting for bed" but already in a bed | All 12 "waiting for bed" patients have a bed | Probably means boarding, waiting for an inpatient bed. Do not flag until the meaning is confirmed, see open questions |

### Structure

| Rule | Check | Found | Handling |
|---|---|---|---|
| SC-01 | No link between doctors and patients | Neither table references the other. "MD at bedside" cannot say which MD | Show the staff roster as its own panel. Do not invent assignments |
| SC-02 | Free-text status | 12 distinct strings mixing phase, acuity and location | Map to a fixed phase (below). An unmapped string keeps its raw text and gets a warning |

Status mapping:

| Raw status | Phase | Critical |
|---|---|---|
| waiting room - not yet triaged | waiting_untriaged | no |
| waiting for bed | waiting_bed | no |
| in treatment | in_treatment | no |
| awaiting labs / imaging / specialist consult | awaiting_results | no |
| stable - monitoring, observation | monitoring | no |
| critical - MD at bedside, critical - stroke protocol activated | in_treatment | yes |
| discharge pending | discharge_pending | no |
| discharged | discharged | no |

## 4. How the dashboard should surface this

- **Banner, always visible.** "OFFLINE fallback snapshot. Header says 08:45, data runs to 09:57. Verify at bedside." Include total issue counts and a link to the full list.
- **Row order.** Sort by attention rank, then wait time. Rank 1 holds anyone critical by status, triage 1, unknown triage, or carrying a critical issue. After that, recorded triage level. Stale or unverified vitals break ties upward.
- **Show the recorded triage level unchanged**, with a "review" marker beside it when ST rules fire. The reason is one tap or hover away in plain language, for example "SpO2 88 recorded with triage 4".
- **Invalid values are visible.** Show `998.6 °F` with a warning marker, not an empty cell and not a corrected number. Missing values read "not recorded".
- **Do not rely on color alone.** Use an icon and text with each flag so it works on a washed-out wall monitor and for colorblind staff.
- **Bed view shows every claimant.** A conflicted bed lists all its patients with a conflict marker. Hallway beds can be rendered as a list.
- **Data quality panel.** A separate view listing all issues by severity and rule, so a charge nurse can work through them. This is also the place for dataset-level problems.
- **Nothing is removed.** The discharged patient with fresh vitals stays visible in its own group until reviewed.

## 5. Implementation notes

- Keep thresholds and the status map in one config object so a clinician can review them in one place.
- Each rule is a small function returning zero or more issues. Rules must not mutate the record.
- Test against the snapshot. Useful assertions: 60 patients in and 60 out, exactly one ID-01 pair, 13 BD-01 beds, 15 TM-02 patients, `effectiveAsOf` equals 09:57.
- Guard the top level too. If `patients` is missing or the JSON does not parse, the board should say so in full screen text and not show an empty, calm-looking list.

## 6. Open questions for clinical staff

1. Does "waiting for bed" mean waiting for an ER bed or boarding for an inpatient bed? This decides whether ST-06 is an error.
2. Can hallway locations legitimately hold several patients? If yes, BD-01 for HALLWAY rooms drops to info and needs a capacity number.
3. Which thresholds should drive ST-02, TM-05 and VL-08? The numbers here are placeholders.
4. Are source times UTC or local? The file marks them `Z`, but one record uses a local-looking format.
5. Should the board show doctor assignments at all, given the source has none?
