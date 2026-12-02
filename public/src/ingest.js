// Ingest layer for the ER status board.
//
// Accepts full snapshots and incremental updates, keeps them in a small store,
// and rebuilds the raw snapshot shape that normalize() already understands.
// normalize() stays the only place where values are cleaned and flagged.
//
// Rules of the road (they extend the ones in normalize.js):
//   1. Never throw on a bad message. Reject it, say why, keep the board up.
//   2. Never guess which patient an update belongs to. If the ID is shared by
//      several patients the update is held back and both records are flagged.
//   3. Never let old data overwrite newer data. Out-of-order updates are ignored
//      and noted.
//   4. Never present an old reading as a fresh one. Vitals carried over from an
//      earlier reading are flagged on the patient.
//
// This file has no DOM or browser dependencies so it can be unit tested in Node.

import { normalize, parseTime, VITAL_SPECS } from './normalize.js';

export const MESSAGE_TYPES = ['snapshot', 'patient', 'vitals', 'room', 'doctor', 'system'];
const MAX_REJECTED = 100;
const VITAL_KEYS = Object.keys(VITAL_SPECS);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const clone = (v) => JSON.parse(JSON.stringify(v));
const ms = (raw) => parseTime(raw).date?.getTime() ?? null;
const hhmm = (t) => (t === null || t === undefined ? 'an unknown time' : `${new Date(t).toISOString().slice(11, 16)} UTC`);
const brief = (v) => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 140 ? `${s.slice(0, 140)}…` : s;
};
const issue = (severity, code, message) => ({ severity, code, field: null, message, scope: 'feed', ref: 'Live feed' });

function hash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${text.length}:${h >>> 0}`;
}

export function createStore() {
  return {
    base: null, // last accepted full snapshot, exactly as received
    baseTime: null, // its snapshot_generated_at in ms, or null if unreadable
    baseNotes: [], // issues about the snapshot itself
    deltas: [], // incremental updates received since the snapshot, in arrival order
    seen: new Set(), // message keys already processed, so re-delivery is harmless
    rejected: [], // issues for messages that could not be used
  };
}

/** Turns anything a source hands us into a flat list of messages. */
function expand(payload) {
  if (Array.isArray(payload)) return payload.flatMap(expand);
  if (isObj(payload)) {
    if (Array.isArray(payload.updates)) return payload.updates.flatMap(expand);
    if (typeof payload.type === 'string') return [payload];
    if ('patients' in payload) return [{ type: 'snapshot', data: payload }];
  }
  return [{ type: null, invalid: payload }];
}

/**
 * Feeds a payload into the store. A payload can be a full snapshot, one update
 * message, an array of messages, or { "updates": [...] }.
 * Returns counts so callers can tell whether anything changed.
 */
export function ingest(store, payload) {
  const result = { received: 0, accepted: 0, duplicates: 0, rejected: 0, snapshot: false };
  const reject = (severity, code, message) => {
    result.rejected += 1;
    store.rejected.push(issue(severity, code, message));
    if (store.rejected.length > MAX_REJECTED) store.rejected.shift();
  };

  for (const msg of expand(payload)) {
    result.received += 1;
    if (msg.type === null) {
      reject('error', 'UPDATE_REJECTED', `A feed message was not a readable update and was ignored (${brief(msg.invalid)}).`);
      continue;
    }
    const key = msg.id !== undefined && msg.id !== null ? `id:${msg.id}` : `h:${hash(JSON.stringify(msg))}`;
    if (store.seen.has(key)) {
      result.duplicates += 1;
      continue;
    }
    store.seen.add(key);

    if (!MESSAGE_TYPES.includes(msg.type)) {
      reject('error', 'UPDATE_REJECTED', `Feed message type "${msg.type}" is not recognised and was ignored (${brief(msg)}).`);
      continue;
    }
    if (msg.type !== 'snapshot') {
      store.deltas.push({ msg: clone(msg), time: ms(msg.sent_at) });
      result.accepted += 1;
      continue;
    }

    // ---- Full snapshot
    const data = msg.data;
    if (!isObj(data) || !Array.isArray(data.patients)) {
      reject('error', 'SNAPSHOT_REJECTED', 'A new snapshot had no patient list and was ignored. The board still shows the previous data.');
      continue;
    }
    const time = ms(data.snapshot_generated_at);
    if (store.base && time !== null && store.baseTime !== null && time < store.baseTime) {
      reject('warn', 'UPDATE_STALE', `A snapshot from ${hhmm(time)} arrived after the one from ${hhmm(store.baseTime)} and was ignored.`);
      continue;
    }
    if (store.base && data.patients.length === 0 && store.base.patients.length > 0) {
      reject('error', 'SNAPSHOT_REJECTED', 'A new snapshot listed no patients and was ignored. Do not treat this as an empty department.');
      continue;
    }
    const next = clone(data);
    const notes = [];
    for (const section of ['rooms', 'doctors']) {
      if (!Array.isArray(next[section]) && Array.isArray(store.base?.[section])) {
        next[section] = store.base[section];
        notes.push(issue('warn', 'SECTION_CARRIED_OVER', `The latest snapshot had no "${section}" list, so the previous one is still shown.`));
      }
    }
    store.base = next;
    store.baseTime = time;
    store.baseNotes = notes;
    store.rejected = []; // a fresh snapshot supersedes earlier feed problems
    // Updates the snapshot already includes are dropped. Later ones are replayed on top of it.
    store.deltas = store.deltas.filter((d) => d.time !== null && time !== null && d.time > time);
    result.accepted += 1;
    result.snapshot = true;
  }
  return result;
}

/** Rebuilds the raw snapshot by replaying the stored updates over the last snapshot. */
export function materialize(store) {
  const raw = store.base ? clone(store.base) : { patients: [], rooms: [], doctors: [] };
  const issues = [...store.baseNotes, ...store.rejected];
  const patientFlags = new Map(); // patient index -> flags
  const carried = new Map(); // patient index -> { vitalKey: time text of the reading it came from }
  const lastPatientTime = new Map(); // patient index -> ms of the newest patient update applied
  const stats = { applied: 0, ignored: 0, held: 0 };
  let clock = store.baseTime;

  const note = (severity, code, message) => issues.push(issue(severity, code, message));
  const pflag = (index, severity, code, field, message) => {
    patientFlags.set(index, [...(patientFlags.get(index) ?? []), { severity, code, field, message }]);
  };
  const who = (p) => `${str(p.name) ?? 'unnamed'} (${str(p.patient_id) ?? 'no ID'})`;

  /** Finds the one patient a message is about, or reports that it cannot tell. */
  const match = (id, name) => {
    const hits = [];
    raw.patients.forEach((p, i) => { if (isObj(p) && str(p.patient_id) === id) hits.push(i); });
    if (hits.length < 2) return { index: hits[0] ?? null };
    const wanted = str(name)?.toLowerCase();
    const named = wanted ? hits.filter((i) => str(raw.patients[i].name)?.toLowerCase() === wanted) : [];
    return named.length === 1 ? { index: named[0] } : { ambiguous: hits };
  };

  const holdAmbiguous = (hits, id, what, payload, time) => {
    stats.held += 1;
    for (const i of hits) {
      pflag(i, 'error', 'UPDATE_AMBIGUOUS', 'patient_id',
        `${what} for ID ${id} arrived at ${hhmm(time)} but ${hits.length} patients share that ID, so it was not applied to either. Received: ${brief(payload)}. Check both at the bedside.`);
    }
  };

  /** Merges a vitals reading into a patient record. Returns false if it was older than what is on the board. */
  const mergeVitals = (index, incomingRaw, time) => {
    const patient = raw.patients[index];
    const incoming = { ...incomingRaw };
    if (incoming.last_updated === undefined || incoming.last_updated === null) {
      // A reading with no time of its own takes the message time. With neither, normalize flags it.
      incoming.last_updated = time !== null ? new Date(time).toISOString() : null;
    }
    const current = patient.vitals;
    if (!isObj(current)) {
      patient.vitals = incoming;
      carried.delete(index);
      return true;
    }
    const tNew = ms(incoming.last_updated);
    const tOld = ms(current.last_updated);
    if (tNew !== null && tOld !== null && tNew < tOld) {
      stats.ignored += 1;
      note('info', 'UPDATE_STALE', `Vitals for ${who(patient)} taken at ${hhmm(tNew)} arrived after a newer reading from ${hhmm(tOld)} and were not applied.`);
      return false;
    }
    const origins = { ...(carried.get(index) ?? {}) };
    for (const key of VITAL_KEYS) {
      if (key in incoming) delete origins[key];
      else if (current[key] !== undefined && current[key] !== null && !(key in origins)) origins[key] = hhmm(tOld);
    }
    patient.vitals = { ...current, ...incoming };
    if (Object.keys(origins).length) carried.set(index, origins);
    else carried.delete(index);
    return true;
  };

  const upsertById = (section, idField, rec, label) => {
    const id = isObj(rec) ? str(rec[idField]) : null;
    if (!id) {
      note('error', 'UPDATE_REJECTED', `A ${label} update had no ${idField} and was ignored (${brief(rec)}).`);
      return false;
    }
    if (!Array.isArray(raw[section])) raw[section] = [];
    const at = raw[section].findIndex((r) => isObj(r) && str(r[idField]) === id);
    if (at === -1) raw[section].push({ ...rec });
    else raw[section][at] = { ...raw[section][at], ...rec };
    return true;
  };

  // Rooms, doctors and the system line follow the same rule as patients: an update that is
  // older than one already applied to the same record is ignored, whatever order they arrive in.
  const lastOtherTime = new Map(); // "room:A7" | "doctor:D-06" | "system" -> ms of the newest update applied
  const outOfOrder = (key, time, label) => {
    const last = lastOtherTime.get(key);
    if (time !== null && last !== undefined && time < last) {
      stats.ignored += 1;
      note('info', 'UPDATE_STALE', `A ${label} update sent at ${hhmm(time)} arrived after a newer one from ${hhmm(last)} and was not applied.`);
      return true;
    }
    if (time !== null) lastOtherTime.set(key, time);
    return false;
  };

  for (const { msg, time } of store.deltas) {
    if (time !== null && (clock === null || time > clock)) clock = time;
    const isStale = time !== null && store.baseTime !== null && time < store.baseTime;

    if (msg.type === 'vitals') {
      const id = str(msg.patient_id);
      if (!id || !isObj(msg.vitals)) {
        note('error', 'UPDATE_REJECTED', `A vitals update had no patient ID or no readings and was ignored (${brief(msg)}).`);
        continue;
      }
      const m = match(id, msg.name);
      if (m.ambiguous) {
        holdAmbiguous(m.ambiguous, id, 'A vitals update', msg.vitals, time);
        continue;
      }
      let index = m.index;
      if (index === null) {
        // Keep the reading visible rather than lose it. normalize flags everything else that is missing.
        index = raw.patients.push({ patient_id: id, name: str(msg.name) ?? undefined, vitals: null }) - 1;
        pflag(index, 'warn', 'PATIENT_UNREGISTERED', 'patient_id',
          `Vitals arrived for ID ${id} at ${hhmm(time)} but no registration record has been received. Shown so the reading is not lost.`);
      }
      if (mergeVitals(index, msg.vitals, time)) stats.applied += 1;
      continue;
    }

    if (msg.type === 'patient') {
      const rec = msg.patient;
      if (!isObj(rec)) {
        note('error', 'UPDATE_REJECTED', `A patient update carried no patient record and was ignored (${brief(msg)}).`);
        continue;
      }
      const id = str(rec.patient_id);
      const m = id ? match(id, rec.name) : { index: null };
      if (m.ambiguous) {
        holdAmbiguous(m.ambiguous, id, 'A patient update', rec, time);
        continue;
      }
      if (m.index === null && isStale) {
        stats.ignored += 1;
        note('info', 'UPDATE_STALE', `A patient update for ID ${id ?? 'unknown'} sent at ${hhmm(time)} is older than the current snapshot (${hhmm(store.baseTime)}) and was not applied.`);
        continue;
      }
      if (m.index === null) {
        // New arrival. A record with no ID is still added so the patient is on the board.
        const index = raw.patients.push({ ...rec }) - 1;
        lastPatientTime.set(index, time);
        stats.applied += 1;
        continue;
      }
      const last = lastPatientTime.get(m.index) ?? store.baseTime;
      if (time !== null && last !== null && last !== undefined && time < last) {
        stats.ignored += 1;
        note('info', 'UPDATE_STALE', `A patient update for ${who(raw.patients[m.index])} sent at ${hhmm(time)} arrived after newer data from ${hhmm(last)} and was not applied.`);
        continue;
      }
      const patient = { ...raw.patients[m.index] };
      raw.patients[m.index] = patient;
      for (const [key, value] of Object.entries(rec)) {
        if (key === 'patient_id' || key === 'vitals') continue;
        patient[key] = value;
      }
      // A patient update can carry readings too. It never wipes vitals already on the board.
      if (isObj(rec.vitals)) mergeVitals(m.index, rec.vitals, time);
      if (time !== null) lastPatientTime.set(m.index, time);
      stats.applied += 1;
      continue;
    }

    if (isStale) {
      stats.ignored += 1;
      note('info', 'UPDATE_STALE', `A ${msg.type} update sent at ${hhmm(time)} is older than the current snapshot (${hhmm(store.baseTime)}) and was not applied.`);
      continue;
    }
    if (msg.type === 'room') {
      if (outOfOrder(`room:${isObj(msg.room) ? str(msg.room.room_id) : null}`, time, 'room')) continue;
      if (upsertById('rooms', 'room_id', msg.room, 'room')) stats.applied += 1;
    } else if (msg.type === 'doctor') {
      if (outOfOrder(`doctor:${isObj(msg.doctor) ? str(msg.doctor.doctor_id) : null}`, time, 'doctor')) continue;
      if (upsertById('doctors', 'doctor_id', msg.doctor, 'doctor')) stats.applied += 1;
    } else if (msg.type === 'system') {
      if (outOfOrder('system', time, 'system')) continue;
      if (str(msg.system_status)) raw.system_status = str(msg.system_status);
      if (str(msg.facility)) raw.facility = str(msg.facility);
      stats.applied += 1;
    }
  }

  for (const [index, origins] of carried) {
    const byTime = new Map();
    for (const [key, at] of Object.entries(origins)) byTime.set(at, [...(byTime.get(at) ?? []), VITAL_SPECS[key].label]);
    const parts = [...byTime].map(([at, labels]) => `${labels.join(', ')} from ${at}`);
    pflag(index, 'warn', 'VITALS_CARRIED_OVER', 'vitals',
      `The latest vitals update did not include every reading. Still showing ${parts.join('; ')}. Those values are older than the vitals age suggests.`);
  }

  // The data clock moves forward with the feed, so wait times keep counting while updates arrive.
  if (clock !== null && (!store.base || (store.baseTime !== null && clock > store.baseTime))) {
    raw.snapshot_generated_at = new Date(clock).toISOString();
  }

  return { raw, issues, patientFlags, stats, clock };
}

/** normalize() over the merged data, plus the feed's own flags. This is what the UI renders. */
export function buildModel(store) {
  const m = materialize(store);
  const model = normalize(m.raw);

  const byIndex = new Map(model.patients.map((p) => [p.index, p]));
  for (const [index, flags] of m.patientFlags) {
    const p = byIndex.get(index);
    if (!p) continue;
    for (const f of flags) {
      p.flags.push(f);
      p.flagCounts[f.severity] += 1;
      model.issues.push({ ...f, scope: 'patient', ref: `${p.name ?? 'unnamed'} (${p.id ?? 'no ID'})`, key: p.key });
    }
  }
  model.issues.push(...m.issues);

  const count = (severity) => model.issues.filter((i) => i.severity === severity).length;
  model.summary.issueCounts = { error: count('error'), warn: count('warn'), info: count('info') };
  model.summary.recordsWithErrors = model.patients.filter((p) => p.active && p.flagCounts.error > 0).length;
  model.snapshotAt = store.baseTime !== null ? new Date(store.baseTime) : model.snapshotAt; // the header as received
  model.feed = {
    ...m.stats,
    updates: store.deltas.length,
    rejected: store.rejected.length,
    needReview: m.stats.held + store.rejected.filter((i) => i.severity === 'error').length,
    snapshotAt: store.baseTime !== null ? new Date(store.baseTime) : null,
    dataAt: m.clock !== null ? new Date(m.clock) : null,
  };
  return model;
}

// ---------- persistence, so the board survives a reload while sources are down

export function serializeStore(store) {
  return JSON.stringify({
    v: 1,
    base: store.base,
    baseTime: store.baseTime,
    baseNotes: store.baseNotes,
    deltas: store.deltas,
    seen: [...store.seen],
    rejected: store.rejected,
  });
}

/** Returns a store, or null if the saved text is missing, damaged or from another version. */
export function restoreStore(text) {
  try {
    const s = JSON.parse(text);
    if (!isObj(s) || s.v !== 1 || !isObj(s.base) || !Array.isArray(s.base.patients) || !Array.isArray(s.deltas)) return null;
    return {
      base: s.base,
      baseTime: typeof s.baseTime === 'number' ? s.baseTime : null,
      baseNotes: Array.isArray(s.baseNotes) ? s.baseNotes : [],
      deltas: s.deltas.filter((d) => isObj(d) && isObj(d.msg)).map((d) => ({ msg: d.msg, time: typeof d.time === 'number' ? d.time : null })),
      seen: new Set(Array.isArray(s.seen) ? s.seen : []),
      rejected: Array.isArray(s.rejected) ? s.rejected : [],
    };
  } catch {
    return null;
  }
}
