import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createStore, ingest, materialize, buildModel, serializeStore, restoreStore } from '../public/src/ingest.js';
import { normalize } from '../public/src/normalize.js';
import { pollSource, healthOf } from '../public/src/feed.js';

const read = (name) => JSON.parse(readFileSync(new URL(`../public/data/${name}`, import.meta.url), 'utf8'));
const snapshot = read('er_status_board_data.json');
const sim = read('sim_updates.json');

const fresh = () => {
  const store = createStore();
  ingest(store, snapshot);
  return store;
};
const byId = (model, id) => model.patients.filter((p) => p.id === id);
const codes = (p) => p.flags.map((f) => f.code);
const vitals = (id, values, at, extra = {}) => ({ type: 'vitals', sent_at: at, patient_id: id, vitals: { ...values, last_updated: at }, ...extra });

test('a snapshot alone gives the same board as normalize()', () => {
  const model = buildModel(fresh());
  const plain = normalize(snapshot);
  assert.equal(model.patients.length, plain.patients.length);
  assert.deepEqual(model.summary, plain.summary);
  assert.deepEqual(model.patients.map((p) => p.key), plain.patients.map((p) => p.key));
});

test('ingest does not mutate what it is given', () => {
  const copy = JSON.parse(JSON.stringify(snapshot));
  const store = createStore();
  ingest(store, copy);
  ingest(store, vitals('P-1044', { hr: 100 }, '2026-07-10T10:00:00Z'));
  materialize(store);
  assert.deepEqual(copy, snapshot);
});

test('a vitals update is merged and re-sorts the patient', () => {
  const store = fresh();
  assert.equal(byId(buildModel(store), 'P-1047')[0].acuity, 3);
  ingest(store, vitals('P-1047', { hr: 134, bp_systolic: 88, bp_diastolic: 54, spo2: 87, temp_f: 98.9 }, '2026-07-10T09:59:00Z'));
  const p = byId(buildModel(store), 'P-1047')[0];
  assert.equal(p.vitals.spo2.value, 87);
  assert.equal(p.acuity, 2);
  assert.ok(codes(p).includes('VITALS_TRIAGE_CONFLICT'));
});

test('the data clock moves forward with the feed', () => {
  const store = fresh();
  const before = buildModel(store).referenceAt;
  ingest(store, { type: 'system', sent_at: '2026-07-10T10:30:00Z', system_status: 'ONLINE - live feed' });
  const model = buildModel(store);
  assert.ok(model.referenceAt > before);
  assert.equal(model.referenceAt.toISOString(), '2026-07-10T10:30:00.000Z');
  assert.equal(model.isLive, true);
});

test('an older vitals reading never overwrites a newer one', () => {
  const store = fresh();
  ingest(store, vitals('P-1044', { hr: 60, spo2: 99 }, '2026-07-10T08:00:00Z'));
  const model = buildModel(store);
  assert.equal(byId(model, 'P-1044')[0].vitals.hr.value, 118);
  assert.ok(model.issues.some((i) => i.code === 'UPDATE_STALE'));
});

test('a partial vitals update keeps older readings but flags them', () => {
  const store = fresh();
  ingest(store, vitals('P-1088', { hr: 96, spo2: 95 }, '2026-07-10T10:06:00Z'));
  let p = byId(buildModel(store), 'P-1088')[0];
  assert.equal(p.vitals.hr.value, 96);
  assert.equal(p.vitals.bp_systolic.value, 139);
  const flag = p.flags.find((f) => f.code === 'VITALS_CARRIED_OVER');
  assert.match(flag.message, /Systolic BP, Diastolic BP, Temp from 08:58 UTC/);
  // A later full reading clears the flag.
  ingest(store, vitals('P-1088', { hr: 90, bp_systolic: 130, bp_diastolic: 80, spo2: 96, temp_f: 98.6 }, '2026-07-10T10:20:00Z'));
  p = byId(buildModel(store), 'P-1088')[0];
  assert.ok(!codes(p).includes('VITALS_CARRIED_OVER'));
});

test('a bad value in an update is flagged by normalize, not fixed', () => {
  const store = fresh();
  ingest(store, vitals('P-1042', { hr: 101, bp_systolic: 146, bp_diastolic: 90, spo2: 0, temp_f: 98.7 }, '2026-07-10T10:07:00Z'));
  const p = byId(buildModel(store), 'P-1042')[0];
  assert.equal(p.vitals.spo2.value, null);
  assert.equal(p.vitals.spo2.raw, 0);
  assert.ok(codes(p).includes('VITAL_IMPLAUSIBLE'));
});

test('an update for a shared ID is held back and both patients are flagged', () => {
  const store = fresh();
  const before = byId(buildModel(store), 'P-1055').map((p) => p.vitals.hr.value);
  ingest(store, vitals('P-1055', { hr: 128, spo2: 89 }, '2026-07-10T10:08:00Z'));
  const model = buildModel(store);
  const pair = byId(model, 'P-1055');
  assert.equal(pair.length, 2);
  assert.deepEqual(pair.map((p) => p.vitals.hr.value), before);
  assert.ok(pair.every((p) => codes(p).includes('UPDATE_AMBIGUOUS')));
  assert.equal(model.feed.needReview, 1);
});

test('a name on the update resolves a shared ID', () => {
  const store = fresh();
  ingest(store, vitals('P-1055', { hr: 124 }, '2026-07-10T10:09:00Z', { name: 'rosa delgado' }));
  const pair = byId(buildModel(store), 'P-1055');
  assert.equal(pair.find((p) => p.name === 'Rosa Delgado').vitals.hr.value, 124);
  assert.equal(pair.find((p) => p.name === 'Dana Jimenez').vitals.hr.value, 82);
  assert.ok(pair.every((p) => !codes(p).includes('UPDATE_AMBIGUOUS')));
});

test('vitals for an unknown patient are kept on the board and flagged', () => {
  const store = fresh();
  ingest(store, vitals('P-1107', { hr: 142, spo2: 91 }, '2026-07-10T10:10:00Z'));
  const model = buildModel(store);
  const p = byId(model, 'P-1107')[0];
  assert.equal(model.patients.length, snapshot.patients.length + 1);
  assert.equal(p.vitals.hr.value, 142);
  assert.ok(codes(p).includes('PATIENT_UNREGISTERED'));
  assert.equal(p.acuity, 2); // unusable triage is held at 2 until someone triages
});

test('patient updates add arrivals, merge fields and keep vitals', () => {
  const store = fresh();
  ingest(store, { type: 'patient', sent_at: '2026-07-10T10:01:00Z', patient: { patient_id: 'P-1102', name: 'Noor Haddad', age: 67, triage_level: 2, arrival_time: '2026-07-10T10:01:00Z', status: 'waiting for bed' } });
  ingest(store, { type: 'patient', sent_at: '2026-07-10T10:03:00Z', patient: { patient_id: 'P-1043', status: 'discharged', bed: null } });
  const model = buildModel(store);
  assert.equal(byId(model, 'P-1102')[0].name, 'Noor Haddad');
  const priya = byId(model, 'P-1043')[0];
  assert.equal(priya.active, false);
  assert.equal(priya.name, 'Priya Natarajan');
  assert.equal(priya.vitals.hr.value, 82);
  assert.equal(model.summary.active, normalize(snapshot).summary.active);
});

test('an out-of-order patient update is ignored', () => {
  const store = fresh();
  ingest(store, { type: 'patient', sent_at: '2026-07-10T10:05:00Z', patient: { patient_id: 'P-1043', status: 'discharged' } });
  ingest(store, { type: 'patient', sent_at: '2026-07-10T10:02:00Z', patient: { patient_id: 'P-1043', status: 'awaiting labs' } });
  const model = buildModel(store);
  assert.equal(byId(model, 'P-1043')[0].status, 'discharged');
  assert.equal(model.feed.ignored, 1);
});

test('room and doctor updates are merged by ID', () => {
  const store = fresh();
  ingest(store, [
    { type: 'room', sent_at: '2026-07-10T10:03:00Z', room: { room_id: 'A7', status: 'available', occupied_by: null } },
    { type: 'doctor', sent_at: '2026-07-10T10:03:00Z', doctor: { doctor_id: 'D-06', status: 'on floor' } },
  ]);
  const model = buildModel(store);
  assert.equal(model.rooms.find((r) => r.id === 'A7').status, 'available');
  assert.equal(model.rooms.find((r) => r.id === 'A7').type, 'Standard Exam');
  assert.equal(model.doctors.find((d) => d.id === 'D-06').status, 'on floor');
  assert.equal(model.rooms.length, snapshot.rooms.length);
});

test('out-of-order room, doctor and system updates are ignored', () => {
  const store = fresh();
  ingest(store, [
    { type: 'room', sent_at: '2026-07-10T10:05:00Z', room: { room_id: 'A7', status: 'occupied', occupied_by: 'P-1043' } },
    { type: 'room', sent_at: '2026-07-10T10:02:00Z', room: { room_id: 'A7', status: 'available', occupied_by: null } },
    { type: 'doctor', sent_at: '2026-07-10T10:05:00Z', doctor: { doctor_id: 'D-06', status: 'in surgery' } },
    { type: 'doctor', sent_at: '2026-07-10T10:02:00Z', doctor: { doctor_id: 'D-06', status: 'on floor' } },
    { type: 'system', sent_at: '2026-07-10T10:05:00Z', system_status: 'ONLINE' },
    { type: 'system', sent_at: '2026-07-10T10:02:00Z', system_status: 'OFFLINE - old news' },
  ]);
  const model = buildModel(store);
  assert.equal(model.rooms.find((r) => r.id === 'A7').status, 'occupied');
  assert.equal(model.doctors.find((d) => d.id === 'D-06').status, 'in surgery');
  assert.equal(model.systemStatus, 'ONLINE');
  assert.equal(model.feed.ignored, 3);
  assert.equal(model.issues.filter((i) => i.code === 'UPDATE_STALE').length, 3);
});

test('an older update to one room does not block a different room', () => {
  const store = fresh();
  ingest(store, [
    { type: 'room', sent_at: '2026-07-10T10:05:00Z', room: { room_id: 'A7', status: 'available', occupied_by: null } },
    { type: 'room', sent_at: '2026-07-10T10:02:00Z', room: { room_id: 'A8', status: 'available', occupied_by: null } },
  ]);
  const model = buildModel(store);
  assert.equal(model.rooms.find((r) => r.id === 'A8').status, 'available');
  assert.equal(model.feed.ignored, 0);
});

test('re-delivered messages are applied once', () => {
  const store = fresh();
  const msg = { id: 'm-1', ...vitals('P-1044', { hr: 100 }, '2026-07-10T10:00:00Z') };
  assert.equal(ingest(store, { updates: [msg] }).accepted, 1);
  const again = ingest(store, { updates: [msg] });
  assert.equal(again.accepted, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(ingest(store, snapshot).duplicates, 1);
  assert.equal(store.deltas.length, 1);
});

test('unreadable messages are rejected and listed, never thrown', () => {
  const store = fresh();
  const r = ingest(store, [42, null, 'hello', { type: 'lab_result', x: 1 }, { type: 'vitals' }, { type: 'patient', patient: 7 }, { type: 'room', room: {} }, { nope: true }]);
  assert.equal(r.rejected, 5);
  const model = buildModel(store);
  assert.equal(model.patients.length, snapshot.patients.length);
  assert.equal(model.issues.filter((i) => i.code === 'UPDATE_REJECTED').length, 8);
});

test('a new snapshot replaces the old one and replays only newer updates', () => {
  const store = fresh();
  ingest(store, vitals('P-1044', { hr: 100 }, '2026-07-10T10:00:00Z'));
  ingest(store, vitals('P-1042', { hr: 77 }, '2026-07-10T10:30:00Z'));
  const next = JSON.parse(JSON.stringify(snapshot));
  next.snapshot_generated_at = '2026-07-10T10:15:00Z';
  next.system_status = 'ONLINE';
  next.patients = next.patients.filter((p) => p.patient_id !== 'P-1043');
  next.patients.find((p) => p.patient_id === 'P-1044').vitals.hr = 111;
  delete next.rooms;
  assert.equal(ingest(store, next).snapshot, true);
  const model = buildModel(store);
  assert.equal(byId(model, 'P-1043').length, 0);
  assert.equal(byId(model, 'P-1044')[0].vitals.hr.value, 111); // the snapshot already covers 10:00
  assert.equal(byId(model, 'P-1042')[0].vitals.hr.value, 77); // sent after the snapshot, replayed
  assert.equal(model.rooms.length, snapshot.rooms.length); // missing section carried over
  assert.ok(model.issues.some((i) => i.code === 'SECTION_CARRIED_OVER'));
  assert.equal(model.isLive, true);
});

test('stale, empty and broken snapshots never replace good data', () => {
  const store = fresh();
  const older = { ...snapshot, snapshot_generated_at: '2026-07-10T07:00:00Z', patients: snapshot.patients.slice(0, 3) };
  const empty = { ...snapshot, snapshot_generated_at: '2026-07-10T11:00:00Z', patients: [] };
  for (const bad of [older, empty, { patients: 'none' }, { type: 'snapshot', data: null }]) {
    assert.equal(ingest(store, bad).rejected, 1);
  }
  const model = buildModel(store);
  assert.equal(model.patients.length, snapshot.patients.length);
  assert.equal(model.issues.filter((i) => i.code === 'SNAPSHOT_REJECTED').length, 3);
});

test('the saved copy restores the same board, and damaged copies are refused', () => {
  const store = fresh();
  ingest(store, sim);
  const back = restoreStore(serializeStore(store));
  assert.deepEqual(JSON.parse(JSON.stringify(buildModel(back))), JSON.parse(JSON.stringify(buildModel(store))));
  assert.equal(ingest(back, sim).accepted, 0); // already seen
  for (const bad of ['', 'not json', '{}', '{"v":1,"base":null,"deltas":[]}', null]) assert.equal(restoreStore(bad), null);
});

test('the demo script plays through cleanly', () => {
  const store = fresh();
  for (const msg of sim.updates) ingest(store, msg);
  const model = buildModel(store);
  assert.equal(model.isLive, true);
  assert.equal(model.patients.length, snapshot.patients.length + 2);
  assert.equal(byId(model, 'P-1102')[0].bed, 'A7');
  assert.equal(byId(model, 'P-1046')[0].bed, 'TRAUMA1');
  assert.equal(byId(model, 'P-1046')[0].name, 'Diane Kowalski');
  assert.deepEqual({ applied: model.feed.applied, ignored: model.feed.ignored, needReview: model.feed.needReview }, { applied: 16, ignored: 1, needReview: 2 });
});

test('a failing source backs off, reports down, then recovers', async () => {
  let fail = true;
  const delays = [];
  const payloads = [];
  const fetchImpl = async () => {
    if (fail) throw new Error('network down');
    return { ok: true, text: async () => '{"updates":[]}' };
  };
  const poller = pollSource({ name: 'Feed', url: 'x', intervalMs: 1000, fetchImpl, onPayload: (p) => payloads.push(p), setTimer: (fn, ms) => { delays.push(ms); return 0; } });
  await poller.start();
  assert.equal(healthOf(poller.source), 'degraded');
  await poller.checkNow();
  await poller.checkNow();
  assert.equal(healthOf(poller.source), 'down');
  assert.deepEqual(delays, [2000, 4000, 8000]);
  assert.ok(poller.source.downSince);
  fail = false;
  await poller.checkNow();
  await poller.checkNow();
  assert.equal(healthOf(poller.source), 'up');
  assert.equal(poller.source.downSince, null);
  assert.equal(delays.at(-1), 1000);
  assert.equal(payloads.length, 1); // unchanged content is not re-ingested
  poller.stop();
});
