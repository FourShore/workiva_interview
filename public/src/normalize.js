// Normalization layer for the ER status board.
//
// Takes the raw snapshot JSON and returns a cleaned model the UI can trust.
// Rules of the road:
//   1. Never throw on a bad record. Keep the patient on the board.
//   2. Never silently "fix" a clinical value. If a value is unusable it becomes
//      null, the raw value is kept, and a flag explains why.
//   3. When signals contradict each other, sort by the worst case.
//
// This file has no DOM or browser dependencies so it can be unit tested in Node.

/** Physically plausible ranges. Outside these the value is treated as a data error. */
export const VITAL_SPECS = {
  hr: { label: 'HR', unit: 'bpm', min: 20, max: 250 },
  bp_systolic: { label: 'Systolic BP', unit: 'mmHg', min: 40, max: 300 },
  bp_diastolic: { label: 'Diastolic BP', unit: 'mmHg', min: 20, max: 200 },
  spo2: { label: 'SpO2', unit: '%', min: 50, max: 100 },
  temp_f: { label: 'Temp', unit: '°F', min: 85, max: 110 },
};

/**
 * Simple adult screening thresholds used only to highlight and sort.
 * They are placeholders for the MVP and are not clinical guidance.
 */
export const ALERT_THRESHOLDS = {
  spo2: { criticalBelow: 90, watchBelow: 92 },
  hr: { criticalAbove: 130, criticalBelow: 40, watchAbove: 110, watchBelow: 50 },
  bp_systolic: { criticalBelow: 90, watchAbove: 180 },
  temp_f: { criticalAtOrAbove: 103, watchAtOrAbove: 100.4, watchBelow: 95 },
};

/** Vitals older than this (relative to the newest timestamp in the snapshot) are marked overdue. */
export const STALE_VITALS_MIN = 60;

const MISSING_TOKENS = new Set(['', 'n/a', 'na', 'null', 'none', '-', '--', 'unknown']);

export function toNumber(raw) {
  if (raw === null || raw === undefined) return { value: null, state: 'missing' };
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? { value: raw, state: 'ok' } : { value: null, state: 'invalid' };
  }
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (MISSING_TOKENS.has(t.toLowerCase())) return { value: null, state: 'missing' };
    if (/^-?\d+(\.\d+)?$/.test(t)) return { value: Number(t), state: 'ok', coerced: true };
  }
  return { value: null, state: 'invalid' };
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const US_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i;

/** Parses the timestamp formats seen in the feed. Returns { date, state, repaired }. */
export function parseTime(raw) {
  if (raw === null || raw === undefined || raw === '') return { date: null, state: 'missing' };
  if (typeof raw !== 'string') return { date: null, state: 'invalid' };
  const t = raw.trim();
  if (ISO_RE.test(t)) {
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? { date: null, state: 'invalid' } : { date: d, state: 'ok' };
  }
  const m = US_RE.exec(t);
  if (m) {
    const [, mo, da, yr, hh, mi, ap] = m;
    let hour = Number(hh) % 12;
    if (ap.toUpperCase() === 'PM') hour += 12;
    const month = Number(mo);
    const day = Number(da);
    if (month < 1 || month > 12 || day < 1 || day > 31 || Number(hh) < 1 || Number(hh) > 12 || Number(mi) > 59) {
      return { date: null, state: 'invalid' };
    }
    // The feed carries no zone for this format. Every other timestamp is UTC, so assume UTC.
    return { date: new Date(Date.UTC(Number(yr), month - 1, day, hour, Number(mi))), state: 'ok', repaired: true };
  }
  return { date: null, state: 'invalid' };
}

export function categorizeStatus(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 'unknown';
  const s = raw.trim().toLowerCase();
  if (s.startsWith('critical')) return 'critical';
  if (s === 'discharged') return 'discharged';
  if (s.startsWith('discharge pending')) return 'disposition';
  if (s.includes('waiting room')) return 'waiting_room';
  if (s.startsWith('waiting for bed')) return 'waiting_bed';
  if (s.startsWith('awaiting')) return 'awaiting';
  if (s.startsWith('in treatment') || s.startsWith('observation') || s.startsWith('stable')) return 'in_care';
  return 'unknown';
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const show = (v) => (v === undefined ? 'missing' : JSON.stringify(v));
const minutesBetween = (a, b) => Math.round((b.getTime() - a.getTime()) / 60000);

function normalizeVitals(rawVitals, flag) {
  const vitals = {};
  for (const key of Object.keys(VITAL_SPECS)) vitals[key] = { value: null, raw: undefined, state: 'missing' };

  if (rawVitals === null || rawVitals === undefined) {
    flag('warn', 'VITALS_MISSING', 'vitals', 'No vitals recorded.');
    return { vitals, updated: null };
  }
  if (typeof rawVitals !== 'object' || Array.isArray(rawVitals)) {
    flag('error', 'VITALS_INVALID', 'vitals', `Vitals block is not readable (${show(rawVitals)}).`);
    return { vitals, updated: null };
  }

  for (const [key, spec] of Object.entries(VITAL_SPECS)) {
    const raw = rawVitals[key];
    const n = toNumber(raw);
    const entry = { value: n.value, raw, state: n.state };
    if (n.state === 'missing') {
      flag('warn', 'VITAL_MISSING', key, `${spec.label} not recorded (${show(raw)}).`);
    } else if (n.state === 'invalid') {
      flag('error', 'VITAL_INVALID', key, `${spec.label} is not a number (${show(raw)}).`);
    } else {
      if (n.coerced) flag('info', 'TYPE_COERCED', key, `${spec.label} arrived as text ${show(raw)} and was read as ${n.value}.`);
      if (n.value < spec.min || n.value > spec.max) {
        entry.value = null;
        entry.state = 'invalid';
        flag('error', 'VITAL_IMPLAUSIBLE', key,
          `${spec.label} ${n.value} ${spec.unit} is outside the possible range (${spec.min} to ${spec.max}). Re-take before relying on it.`);
      }
    }
    vitals[key] = entry;
  }

  const sys = vitals.bp_systolic;
  const dia = vitals.bp_diastolic;
  if (sys.state === 'ok' && dia.state === 'ok' && dia.value >= sys.value) {
    flag('error', 'BP_INVERTED', 'bp',
      `Blood pressure ${sys.value}/${dia.value} has diastolic at or above systolic. Values may be swapped. Re-take.`);
    sys.state = 'invalid';
    dia.state = 'invalid';
    sys.value = null;
    dia.value = null;
  }

  const t = parseTime(rawVitals.last_updated);
  if (t.state === 'missing') flag('warn', 'VITALS_TIME_MISSING', 'vitals.last_updated', 'Vitals have no timestamp.');
  else if (t.state === 'invalid') flag('error', 'VITALS_TIME_INVALID', 'vitals.last_updated', `Vitals timestamp is unreadable (${show(rawVitals.last_updated)}).`);
  else if (t.repaired) flag('info', 'TIME_FORMAT', 'vitals.last_updated', `Vitals timestamp ${show(rawVitals.last_updated)} was in a non-standard format and was read as UTC.`);
  return { vitals, updated: t.date };
}

function vitalAlerts(vitals, age) {
  const alerts = [];
  const add = (level, key, label) => alerts.push({ level, key, label });
  const T = ALERT_THRESHOLDS;

  const spo2 = vitals.spo2.value;
  if (spo2 !== null) {
    if (spo2 < T.spo2.criticalBelow) add('critical', 'spo2', `SpO2 ${spo2}%`);
    else if (spo2 < T.spo2.watchBelow) add('watch', 'spo2', `SpO2 ${spo2}%`);
  }
  const hr = vitals.hr.value;
  if (hr !== null) {
    // Young children run faster resting heart rates, so the "watch" band only applies from age 12.
    const adultBands = age === null || age >= 12;
    if (hr > T.hr.criticalAbove || hr < T.hr.criticalBelow) add('critical', 'hr', `HR ${hr}`);
    else if (adultBands && (hr > T.hr.watchAbove || hr < T.hr.watchBelow)) add('watch', 'hr', `HR ${hr}`);
  }
  const sys = vitals.bp_systolic.value;
  if (sys !== null) {
    if (sys < T.bp_systolic.criticalBelow) add('critical', 'bp', `Systolic ${sys}`);
    else if (sys > T.bp_systolic.watchAbove) add('watch', 'bp', `Systolic ${sys}`);
  }
  const temp = vitals.temp_f.value;
  if (temp !== null) {
    if (temp >= T.temp_f.criticalAtOrAbove) add('critical', 'temp_f', `Temp ${temp}°F`);
    else if (temp >= T.temp_f.watchAtOrAbove || temp < T.temp_f.watchBelow) add('watch', 'temp_f', `Temp ${temp}°F`);
  }
  return alerts;
}

function normalizePatient(raw, index) {
  const flags = [];
  const flag = (severity, code, field, message) => flags.push({ severity, code, field, message });

  const id = str(raw.patient_id);
  if (!id) flag('error', 'ID_MISSING', 'patient_id', 'Record has no patient ID.');
  const name = str(raw.name);
  if (!name) flag('warn', 'NAME_MISSING', 'name', 'Record has no patient name.');

  // Age
  const ageN = toNumber(raw.age);
  let age = ageN.value;
  if (ageN.state === 'missing') flag('warn', 'AGE_MISSING', 'age', 'Age not recorded.');
  else if (ageN.state === 'invalid') flag('error', 'AGE_INVALID', 'age', `Age is not a number (${show(raw.age)}).`);
  else {
    if (ageN.coerced) flag('info', 'TYPE_COERCED', 'age', `Age arrived as text ${show(raw.age)} and was read as ${age}.`);
    if (age < 0 || age > 120) {
      flag('error', 'AGE_IMPLAUSIBLE', 'age', `Age ${age} is not possible. Confirm date of birth.`);
      age = null;
    }
  }

  // Triage level
  const triN = toNumber(raw.triage_level);
  let triage = triN.value;
  if (triN.state === 'missing') flag('warn', 'TRIAGE_MISSING', 'triage_level', 'Triage level not recorded.');
  else if (triN.state === 'invalid') flag('error', 'TRIAGE_INVALID', 'triage_level', `Triage level is unreadable (${show(raw.triage_level)}).`);
  else {
    if (triN.coerced) flag('info', 'TYPE_COERCED', 'triage_level', `Triage level arrived as text ${show(raw.triage_level)} and was read as ${triage}.`);
    if (!Number.isInteger(triage) || triage < 1 || triage > 5) {
      flag('error', 'TRIAGE_INVALID', 'triage_level', `Triage level ${triage} is outside the 1 to 5 scale. Re-triage.`);
      triage = null;
    }
  }

  // Arrival
  const arr = parseTime(raw.arrival_time);
  if (arr.state === 'missing') flag('error', 'ARRIVAL_MISSING', 'arrival_time', 'Arrival time not recorded, so wait time is unknown.');
  else if (arr.state === 'invalid') flag('error', 'ARRIVAL_INVALID', 'arrival_time', `Arrival time is unreadable (${show(raw.arrival_time)}).`);
  else if (arr.repaired) flag('info', 'TIME_FORMAT', 'arrival_time', `Arrival time ${show(raw.arrival_time)} was in a non-standard format and was read as UTC.`);

  const status = str(raw.status);
  const statusCategory = categorizeStatus(raw.status);
  if (!status) flag('warn', 'STATUS_MISSING', 'status', 'Status not recorded.');
  else if (statusCategory === 'unknown') flag('warn', 'STATUS_UNKNOWN', 'status', `Status "${status}" is not a recognised value.`);

  const { vitals, updated } = normalizeVitals(raw.vitals, flag);
  if (updated && arr.date && updated < arr.date) {
    flag('warn', 'VITALS_BEFORE_ARRIVAL', 'vitals.last_updated',
      `Vitals are timestamped ${minutesBetween(updated, arr.date)} min before the recorded arrival. One of the two times is wrong.`);
  }

  // Status vs triage contradictions
  if (statusCategory === 'critical' && triage !== null && triage >= 3) {
    flag('error', 'TRIAGE_STATUS_CONFLICT', 'triage_level',
      `Status is "${status}" but triage level is ${triage}. Treated as critical until confirmed.`);
  }
  if (triage === 1 && ['waiting_room', 'waiting_bed', 'disposition'].includes(statusCategory)) {
    flag('error', 'TRIAGE_STATUS_CONFLICT', 'status', `Triage level 1 but status is "${status}".`);
  }
  if (statusCategory === 'waiting_room' && triage !== null) {
    flag('warn', 'NOT_TRIAGED_HAS_LEVEL', 'status', `Status says not yet triaged but triage level ${triage} is recorded.`);
  }

  return {
    key: `${id ?? 'no-id'}#${index}`,
    index,
    id,
    name,
    age,
    ageRaw: raw.age,
    bed: str(raw.bed),
    complaint: str(raw.chief_complaint),
    triage,
    triageRaw: raw.triage_level,
    status,
    statusCategory,
    active: statusCategory !== 'discharged',
    arrival: arr.date,
    arrivalRaw: raw.arrival_time,
    vitals,
    vitalsUpdated: updated,
    flags,
    raw,
  };
}

/** Worst-case acuity from every signal we have. 1 is most urgent. */
function computeAcuity(p) {
  const signals = [];
  if (p.triage !== null) signals.push({ level: p.triage, reason: `Triage level ${p.triage}` });
  else signals.push({ level: 2, reason: 'Triage level unusable, held at 2 until re-triaged' });
  if (p.statusCategory === 'critical') signals.push({ level: 1, reason: `Status: ${p.status}` });
  const crit = p.alerts.filter((a) => a.level === 'critical');
  if (crit.length) signals.push({ level: 2, reason: `Vitals: ${crit.map((a) => a.label).join(', ')}` });

  const acuity = Math.min(...signals.map((s) => s.level));
  return {
    acuity,
    acuityReasons: signals.filter((s) => s.level === acuity).map((s) => s.reason),
    escalated: p.triage === null || acuity < p.triage,
  };
}

export function comparePriority(a, b) {
  if (a.active !== b.active) return a.active ? -1 : 1;
  if (a.acuity !== b.acuity) return a.acuity - b.acuity;
  const ta = a.triage ?? 0;
  const tb = b.triage ?? 0;
  if (ta !== tb) return ta - tb;
  // Longest wait first. Unknown arrival sorts ahead so it gets looked at.
  const wa = a.arrival ? a.arrival.getTime() : -Infinity;
  const wb = b.arrival ? b.arrival.getTime() : -Infinity;
  if (wa !== wb) return wa - wb;
  return a.index - b.index;
}

export function normalize(raw) {
  const datasetFlags = [];
  const dflag = (severity, code, message) => datasetFlags.push({ severity, code, field: null, message });
  const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  if (data !== raw) dflag('error', 'SNAPSHOT_INVALID', 'Snapshot is not a JSON object. Nothing could be loaded.');

  const list = (key) => {
    if (Array.isArray(data[key])) return data[key];
    if (data === raw) dflag('error', 'SECTION_MISSING', `Snapshot has no "${key}" list.`);
    return [];
  };

  // ---- Patients, record by record
  const patients = [];
  list('patients').forEach((rp, i) => {
    if (!rp || typeof rp !== 'object' || Array.isArray(rp)) {
      dflag('error', 'RECORD_INVALID', `Patient entry #${i + 1} is not a record and was skipped (${show(rp)}).`);
      return;
    }
    patients.push(normalizePatient(rp, i));
  });
  const pflag = (p, severity, code, field, message) => p.flags.push({ severity, code, field, message });

  // ---- Duplicate IDs
  const byId = new Map();
  for (const p of patients) if (p.id) byId.set(p.id, [...(byId.get(p.id) ?? []), p]);
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    for (const p of group) {
      const others = group.filter((o) => o !== p).map((o) => o.name ?? 'unnamed').join(', ');
      pflag(p, 'error', 'DUPLICATE_ID', 'patient_id', `Patient ID ${id} is also used by ${others}. Verify identity before acting on this record.`);
    }
  }

  // ---- Rooms and bed assignments
  const rooms = [];
  const roomById = new Map();
  list('rooms').forEach((rr, i) => {
    if (!rr || typeof rr !== 'object' || !str(rr.room_id)) {
      dflag('error', 'RECORD_INVALID', `Room entry #${i + 1} is not a usable record and was skipped.`);
      return;
    }
    const room = {
      id: str(rr.room_id),
      type: str(rr.type) ?? 'Unknown',
      status: str(rr.status)?.toLowerCase() ?? 'unknown',
      occupiedBy: str(rr.occupied_by),
      claimants: [],
      flags: [],
    };
    if (roomById.has(room.id)) dflag('error', 'DUPLICATE_ROOM', `Room ${room.id} is listed more than once.`);
    else roomById.set(room.id, room);
    rooms.push(room);
  });

  const claims = new Map();
  for (const p of patients) {
    if (!p.active || !p.bed) continue;
    claims.set(p.bed, [...(claims.get(p.bed) ?? []), p]);
  }
  const label = (p) => `${p.name ?? 'unnamed'} (${p.id ?? 'no ID'})`;

  for (const p of patients) {
    if (!p.active) continue;
    const waiting = p.statusCategory === 'waiting_room' || p.statusCategory === 'waiting_bed';
    if (!p.bed) {
      if (!waiting) pflag(p, 'warn', 'BED_MISSING', 'bed', `No bed recorded but status is "${p.status ?? 'unknown'}". Location unknown.`);
      continue;
    }
    if (p.statusCategory === 'waiting_room') {
      pflag(p, 'warn', 'WAITING_HAS_BED', 'bed', `Status is "${p.status}" but bed ${p.bed} is recorded. Status may be stale.`);
    } else if (waiting) {
      // "Waiting for bed" with a bed may simply mean boarding for an inpatient bed, so this is a note, not a warning.
      pflag(p, 'info', 'WAITING_HAS_BED', 'bed', `Status is "${p.status}" but bed ${p.bed} is recorded. May mean boarding for an inpatient bed.`);
    }

    const room = roomById.get(p.bed);
    if (!room && rooms.length) pflag(p, 'warn', 'BED_UNKNOWN', 'bed', `Bed ${p.bed} is not in the room list.`);

    const group = claims.get(p.bed);
    const registry = room?.occupiedBy ? ` The room list has ${room.occupiedBy} in this bed.` : '';
    if (group.length > 1) {
      const overflow = room?.type.toLowerCase().includes('hallway');
      const others = group.filter((o) => o !== p).map(label).join(', ');
      pflag(p, overflow ? 'warn' : 'error', 'BED_CONFLICT', 'bed',
        `Bed ${p.bed} is recorded for ${group.length} active patients. Also here: ${others}.${registry} Confirm location at bedside.`);
    } else if (room && room.occupiedBy !== p.id) {
      pflag(p, 'warn', 'BED_REGISTRY_MISMATCH', 'bed',
        room.occupiedBy ? `Patient record says bed ${p.bed}.${registry}` : `Patient record says bed ${p.bed} but the room list shows it as ${room.status}.`);
    }
    if (room?.type.toLowerCase().includes('pediatric') && p.age !== null && p.age >= 18) {
      pflag(p, 'warn', 'ADULT_IN_PEDS', 'bed', `Age ${p.age} in pediatric room ${p.bed}.`);
    }
  }

  for (const room of rooms) {
    const group = claims.get(room.id) ?? [];
    room.claimants = group.map((p) => ({ key: p.key, id: p.id, name: p.name }));
    const rflag = (severity, code, message) => room.flags.push({ severity, code, field: null, message });
    const overflow = room.type.toLowerCase().includes('hallway');
    if (group.length > 1) rflag(overflow ? 'warn' : 'error', 'BED_CONFLICT', `${group.length} active patients are recorded in ${room.id}: ${group.map(label).join(', ')}.`);
    if (room.status === 'available' && (group.length || room.occupiedBy)) rflag('error', 'ROOM_STATUS_CONFLICT', `${room.id} is marked available but has a patient recorded.`);
    if (room.status === 'occupied' && !room.occupiedBy) rflag('warn', 'ROOM_STATUS_CONFLICT', `${room.id} is marked occupied but lists no patient.`);
    if (room.occupiedBy) {
      const occ = byId.get(room.occupiedBy) ?? [];
      if (!occ.length) rflag('error', 'ROOM_OCCUPANT_UNKNOWN', `${room.id} lists ${room.occupiedBy}, who is not in the patient list.`);
      else if (occ.length > 1) rflag('error', 'DUPLICATE_ID', `${room.id} lists ${room.occupiedBy}, an ID shared by ${occ.length} patients.`);
      else if (!occ[0].active) rflag('warn', 'ROOM_OCCUPANT_DISCHARGED', `${room.id} lists ${label(occ[0])}, who is discharged.`);
      if (occ.length && !occ.some((p) => p.bed === room.id)) rflag('warn', 'BED_REGISTRY_MISMATCH', `${room.id} lists ${room.occupiedBy}, whose own record says bed ${occ.map((p) => p.bed ?? 'none').join(' / ')}.`);
    }
  }

  // ---- Doctors
  const doctors = list('doctors')
    .filter((d) => d && typeof d === 'object')
    .map((d) => ({
      id: str(d.doctor_id),
      name: str(d.name) ?? 'Unnamed',
      role: str(d.role),
      specialty: str(d.specialty),
      shift: str(d.shift),
      status: str(d.status)?.toLowerCase() ?? 'unknown',
    }));

  // ---- Clock. The board must not use the wall clock for an offline snapshot.
  const snap = parseTime(data.snapshot_generated_at);
  if (snap.state !== 'ok') dflag('error', 'SNAPSHOT_TIME', `Snapshot time is missing or unreadable (${show(data.snapshot_generated_at)}).`);
  const stamps = patients.flatMap((p) => [p.arrival, p.vitalsUpdated]).filter(Boolean);
  const latest = stamps.length ? new Date(Math.max(...stamps.map((d) => d.getTime()))) : null;
  let referenceAt = snap.date ?? latest;
  if (snap.date && latest && latest > snap.date) {
    const late = patients.filter((p) => (p.arrival && p.arrival > snap.date) || (p.vitalsUpdated && p.vitalsUpdated > snap.date)).length;
    dflag('warn', 'SNAPSHOT_TIME',
      `${late} patient records carry times later than the snapshot time. Wait times and vitals age are measured from the newest time in the data instead.`);
    referenceAt = latest;
  }

  // ---- Derived fields
  for (const p of patients) {
    p.waitMin = p.arrival && referenceAt ? minutesBetween(p.arrival, referenceAt) : null;
    p.vitalsAgeMin = p.vitalsUpdated && referenceAt ? minutesBetween(p.vitalsUpdated, referenceAt) : null;
    p.vitalsStale = p.active && p.vitalsAgeMin !== null && p.vitalsAgeMin > STALE_VITALS_MIN;
    p.alerts = vitalAlerts(p.vitals, p.age);
    Object.assign(p, computeAcuity(p));
    const crit = p.alerts.filter((a) => a.level === 'critical').map((a) => a.label).join(', ');
    if (crit && p.triage !== null && p.triage >= 3) {
      pflag(p, 'error', 'VITALS_TRIAGE_CONFLICT', 'triage_level', `${crit} recorded with triage level ${p.triage}. Review acuity.`);
    }
    if (crit && p.statusCategory === 'disposition') {
      pflag(p, 'error', 'DISCHARGE_REVIEW', 'status', `Discharge is pending with ${crit}. Review before discharge.`);
    }
    if (p.triage === 2 && p.statusCategory === 'waiting_bed') {
      pflag(p, 'warn', 'TRIAGE_STATUS_CONFLICT', 'status', `Triage level 2 but status is "${p.status}".`);
    }
    p.vitalsAgeUnverified = p.flags.some((f) => f.code === 'VITALS_BEFORE_ARRIVAL');
    p.flagCounts = { error: 0, warn: 0, info: 0 };
    for (const f of p.flags) p.flagCounts[f.severity] += 1;
  }
  patients.sort(comparePriority);

  // ---- One flat issue list for the data quality view
  const issues = [
    ...datasetFlags.map((f) => ({ ...f, scope: 'dataset', ref: 'Snapshot' })),
    ...patients.flatMap((p) => p.flags.map((f) => ({ ...f, scope: 'patient', ref: label(p), key: p.key }))),
    ...rooms.flatMap((r) => r.flags.map((f) => ({ ...f, scope: 'room', ref: `Room ${r.id}` }))),
  ];

  const active = patients.filter((p) => p.active);
  const systemStatus = str(data.system_status) ?? 'UNKNOWN';
  return {
    facility: str(data.facility) ?? 'Unknown facility',
    systemStatus,
    isLive: /^(online|live|ok)\b/i.test(systemStatus),
    snapshotAt: snap.date,
    referenceAt,
    patients,
    rooms,
    doctors,
    issues,
    datasetFlags,
    summary: {
      active: active.length,
      discharged: patients.length - active.length,
      critical: active.filter((p) => p.acuity === 1).length,
      waiting: active.filter((p) => p.statusCategory === 'waiting_room' || p.statusCategory === 'waiting_bed').length,
      vitalsOverdue: active.filter((p) => p.vitalsStale).length,
      recordsWithErrors: active.filter((p) => p.flagCounts.error > 0).length,
      roomsOpen: rooms.filter((r) => r.status === 'available' && !r.claimants.length && !r.occupiedBy).length,
      roomsTotal: rooms.length,
      issueCounts: {
        error: issues.filter((i) => i.severity === 'error').length,
        warn: issues.filter((i) => i.severity === 'warn').length,
        info: issues.filter((i) => i.severity === 'info').length,
      },
    },
  };
}
