// Turns a staged change on the admin page into update messages for the feed.
// Pure: it reads the current model and returns plain objects, so it can be unit tested in Node.

export const STATUSES = [
  'critical - MD at bedside',
  'critical - stroke protocol activated',
  'in treatment',
  'observation',
  'stable - monitoring',
  'awaiting labs',
  'awaiting imaging',
  'awaiting specialist consult',
  'waiting for bed',
  'waiting room - not yet triaged',
  'discharge pending',
  'discharged',
];

const has = (draft, key) => Object.prototype.hasOwnProperty.call(draft, key);

/** Drops staged values that equal what the record already says. */
export function effectiveDraft(patient, draft) {
  const out = {};
  if (has(draft, 'status') && draft.status !== patient.status) out.status = draft.status;
  if (has(draft, 'bed') && draft.bed !== patient.bed) out.bed = draft.bed;
  if (has(draft, 'triage') && draft.triage !== patient.triage) out.triage = draft.triage;
  // A discharged patient no longer holds a bed.
  if (out.status === 'discharged' && !has(out, 'bed') && patient.bed) out.bed = null;
  return out;
}

/** Why this record cannot be edited from the admin page, or null if it can. */
export function editBlocker(model, patient) {
  if (!patient.id) return 'This record has no patient ID, so a change cannot be matched to it. Fix the ID in the source system first.';
  const twins = model.patients.filter((o) => o.id === patient.id);
  if (twins.length > 1 && (!patient.name || twins.filter((o) => o.name === patient.name).length > 1)) {
    return 'Another record has the same ID and name, so a change could land on the wrong patient. Fix it in the source system first.';
  }
  return null;
}

/** Things worth a second look before saving. They never block the save. */
export function draftWarnings(model, patient, draft) {
  const d = effectiveDraft(patient, draft);
  const out = [];
  if (d.bed) {
    const others = model.patients.filter((o) => o.active && o.key !== patient.key && o.bed === d.bed);
    if (others.length) out.push(`${d.bed} already has ${others.length === 1 ? 'a patient' : `${others.length} patients`} recorded: ${others.map((o) => o.name ?? o.id ?? 'unnamed').join(', ')}.`);
    const room = model.rooms.find((r) => r.id === d.bed);
    if (room && /pediatric/i.test(room.type) && patient.age !== null && patient.age >= 18) out.push(`${d.bed} is a pediatric room and this patient is ${patient.age}.`);
  }
  if (d.triage !== undefined && patient.triage !== null && d.triage > patient.triage) out.push(`This lowers the urgency from triage ${patient.triage} to ${d.triage}.`);
  if (d.status === 'discharged' && patient.alerts.some((a) => a.level === 'critical')) out.push(`Critical vitals are on record: ${patient.alerts.filter((a) => a.level === 'critical').map((a) => a.label).join(', ')}.`);
  return out;
}

/** One line per change, for the confirmation bar. */
export function describeDraft(patient, draft) {
  const d = effectiveDraft(patient, draft);
  const out = [];
  if (has(d, 'status')) out.push(`Status: ${patient.status ?? 'none'} → ${d.status}`);
  if (has(d, 'bed')) out.push(`Bed: ${patient.bed ?? 'none'} → ${d.bed ?? 'none'}`);
  if (has(d, 'triage')) out.push(`Triage: ${patient.triage ?? 'unknown'} → ${d.triage}`);
  return out;
}

/**
 * Builds the update messages for a staged change: one patient message, plus room
 * messages that keep the room list in step when the bed changes.
 * Messages are stamped with the board's data clock, not the wall clock, so wait times
 * measured against a frozen snapshot do not jump. Returns [] when nothing changes.
 */
export function buildMessages(model, patient, draft, now = new Date()) {
  const d = effectiveDraft(patient, draft);
  if (!Object.keys(d).length) return [];
  const sentAt = (model.referenceAt ?? now).toISOString();

  const rec = { patient_id: patient.id };
  if (patient.name) rec.name = patient.name; // lets the board tell apart two patients who share an ID
  if (has(d, 'status')) rec.status = d.status;
  if (has(d, 'bed')) rec.bed = d.bed;
  if (has(d, 'triage')) rec.triage_level = d.triage;
  const messages = [{ type: 'patient', sent_at: sentAt, patient: rec }];

  if (has(d, 'bed')) {
    const othersIn = (bed) => model.patients.filter((o) => o.active && o.key !== patient.key && o.bed === bed);
    const from = model.rooms.find((r) => r.id === patient.bed);
    if (from && from.occupiedBy === patient.id) {
      // The room list named this patient. Hand the room to whoever is still recorded there, or free it.
      const next = othersIn(from.id).find((o) => o.id);
      messages.push({ type: 'room', sent_at: sentAt, room: next ? { room_id: from.id, status: 'occupied', occupied_by: next.id } : { room_id: from.id, status: 'available', occupied_by: null } });
    }
    const to = model.rooms.find((r) => r.id === d.bed);
    // If the room list already names someone who is still there, leave it. The board flags the double booking.
    if (to && !othersIn(to.id).some((o) => o.id === to.occupiedBy)) {
      messages.push({ type: 'room', sent_at: sentAt, room: { room_id: to.id, status: 'occupied', occupied_by: patient.id } });
    }
  }
  return messages;
}
