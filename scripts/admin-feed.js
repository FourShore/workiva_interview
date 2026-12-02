// Admin edits for the ER status board.
//
// An edit made on the admin page is stored as an ordinary update message, the same
// format the live feed uses (see "Message format" in the README). The server appends it
// to the update feed, so every open board picks it up through the path it already polls.
// Nothing here rewrites the snapshot: the original data stays intact and each change is
// kept as its own entry, which doubles as the audit trail.
//
// This file is pure (no HTTP, no globals) so it can be unit tested.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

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
export const MAX_EDITS = 2000;
export const MAX_MESSAGES_PER_REQUEST = 10;
/** How far ahead of the server clock an edit's sent_at may be. Allows for a device clock that runs a little fast. */
export const MAX_FUTURE_MS = 5 * 60 * 1000;
const SENT_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;
const idOk = (v) => typeof v === 'string' && ID_RE.test(v);
const onlyKeys = (obj, allowed) => Object.keys(obj).every((k) => allowed.includes(k));

/**
 * Checks one admin message and returns a clean copy with only the allowed fields.
 * Admin edits may change a patient's status, bed and triage level, and a room's occupancy.
 * Clinical readings and identity fields are deliberately not editable here.
 * Returns { ok: true, message } or { ok: false, error }.
 */
export function validateMessage(msg, now = new Date()) {
  if (!isObj(msg)) return { ok: false, error: 'Each change must be an object.' };
  const sentAt = msg.sent_at;
  // Only the exact format the boards read. Anything looser would be stored but then applied with no ordering.
  if (typeof sentAt !== 'string' || !SENT_AT_RE.test(sentAt) || Number.isNaN(Date.parse(sentAt))) {
    return { ok: false, error: 'sent_at must be a full ISO time with a zone, for example 2026-07-10T09:57:00Z.' };
  }
  // sent_at moves every board's data clock, so one edit stamped far ahead would break wait times
  // and vitals age on every screen and block later updates to the same record.
  if (Date.parse(sentAt) > now.getTime() + MAX_FUTURE_MS) return { ok: false, error: 'sent_at is in the future.' };

  if (msg.type === 'patient') {
    const p = msg.patient;
    if (!isObj(p) || !idOk(p.patient_id)) return { ok: false, error: 'A patient change needs a valid patient_id.' };
    if (!onlyKeys(p, ['patient_id', 'name', 'status', 'bed', 'triage_level'])) return { ok: false, error: 'Only status, bed and triage_level can be changed.' };
    const clean = { patient_id: p.patient_id };
    // The name is never changed. It is only sent so the board can tell apart two patients who share an ID.
    if (p.name !== undefined) {
      if (typeof p.name !== 'string' || p.name.length > 120) return { ok: false, error: 'name must be text.' };
      clean.name = p.name;
    }
    let changes = 0;
    if (p.status !== undefined) {
      if (!STATUSES.includes(p.status)) return { ok: false, error: `Status "${String(p.status).slice(0, 60)}" is not one of the allowed values.` };
      clean.status = p.status;
      changes += 1;
    }
    if (p.bed !== undefined) {
      if (p.bed !== null && !idOk(p.bed)) return { ok: false, error: 'bed must be a room code or null.' };
      clean.bed = p.bed;
      changes += 1;
    }
    if (p.triage_level !== undefined) {
      if (!Number.isInteger(p.triage_level) || p.triage_level < 1 || p.triage_level > 5) return { ok: false, error: 'triage_level must be a whole number from 1 to 5.' };
      clean.triage_level = p.triage_level;
      changes += 1;
    }
    if (!changes) return { ok: false, error: 'The change did not change anything.' };
    return { ok: true, message: { type: 'patient', sent_at: sentAt, patient: clean } };
  }

  if (msg.type === 'room') {
    const r = msg.room;
    if (!isObj(r) || !idOk(r.room_id)) return { ok: false, error: 'A room change needs a valid room_id.' };
    if (!onlyKeys(r, ['room_id', 'status', 'occupied_by'])) return { ok: false, error: 'Only a room\'s status and occupant can be changed.' };
    if (!['available', 'occupied'].includes(r.status)) return { ok: false, error: 'Room status must be "available" or "occupied".' };
    if (r.occupied_by !== null && !idOk(r.occupied_by)) return { ok: false, error: 'occupied_by must be a patient ID or null.' };
    if ((r.status === 'available') !== (r.occupied_by === null)) return { ok: false, error: 'An available room has no occupant, and an occupied room needs one.' };
    return { ok: true, message: { type: 'room', sent_at: sentAt, room: { room_id: r.room_id, status: r.status, occupied_by: r.occupied_by } } };
  }

  return { ok: false, error: 'Only patient and room changes are accepted.' };
}

/**
 * Keeps the list of admin edits, optionally mirrored to a JSON file.
 * `now` and `newId` are injectable for tests.
 */
export function createAdminFeed({ file = null, now = () => new Date(), newId = null } = {}) {
  let edits = [];
  let counter = 0;
  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (Array.isArray(saved.updates)) edits = saved.updates.filter(isObj);
    } catch { /* no file yet, or unreadable: start empty */ }
  }
  const makeId = newId ?? (() => `admin-${now().getTime().toString(36)}-${(counter += 1).toString(36)}`);

  const save = () => {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    // Write to a temp file first so a crash mid-write cannot leave a half-written feed.
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ updates: edits }, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  };

  return {
    list: () => edits,
    /** Validates every message first. Either all are stored or none are. */
    add(payload) {
      const incoming = Array.isArray(payload) ? payload : isObj(payload) && Array.isArray(payload.updates) ? payload.updates : [payload];
      if (!incoming.length) return { ok: false, error: 'No changes were sent.' };
      if (incoming.length > MAX_MESSAGES_PER_REQUEST) return { ok: false, error: 'Too many changes in one request.' };
      const cleaned = [];
      for (const msg of incoming) {
        const v = validateMessage(msg, now());
        if (!v.ok) return v;
        cleaned.push(v.message);
      }
      if (edits.length + cleaned.length > MAX_EDITS) return { ok: false, error: 'The edit log is full. Reset it or load a fresh snapshot.' };
      const enteredAt = now().toISOString();
      const stored = cleaned.map((m) => ({ id: makeId(), ...m, source: 'admin', entered_at: enteredAt }));
      edits = [...edits, ...stored];
      save();
      return { ok: true, updates: stored };
    },
    reset() {
      edits = [];
      save();
    },
  };
}

/** The feed the boards poll: whatever the feed file holds, followed by the admin edits. */
export function mergeFeeds(fileFeed, adminEdits) {
  const base = isObj(fileFeed) && Array.isArray(fileFeed.updates) ? fileFeed.updates : Array.isArray(fileFeed) ? fileFeed : [];
  return { updates: [...base, ...adminEdits] };
}
