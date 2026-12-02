import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore, ingest, buildModel } from '../public/src/ingest.js';
import { STATUSES as CLIENT_STATUSES, buildMessages, describeDraft, draftWarnings, editBlocker, effectiveDraft } from '../public/src/admin-edits.js';
import { STATUSES, validateMessage, createAdminFeed, mergeFeeds } from '../scripts/admin-feed.js';

const raw = JSON.parse(readFileSync(new URL('../public/data/er_status_board_data.json', import.meta.url), 'utf8'));
function board() {
  const store = createStore();
  ingest(store, raw);
  return { store, model: () => buildModel(store) };
}
const byName = (model, name) => model.patients.find((p) => p.name === name);
/** Runs a staged change through the server's validation and back into the board, like the real round trip. */
function apply(b, name, draft) {
  const model = b.model();
  const feed = createAdminFeed();
  const result = feed.add({ updates: buildMessages(model, byName(model, name), draft) });
  assert.equal(result.ok, true, result.error);
  ingest(b.store, result.updates);
  return b.model();
}

test('client and server agree on the allowed statuses', () => {
  assert.deepEqual(CLIENT_STATUSES, STATUSES);
});

test('status change reaches the board and keeps the data clock where it was', () => {
  const b = board();
  const before = b.model();
  const after = apply(b, 'Priya Natarajan', { status: 'discharge pending' });
  assert.equal(byName(after, 'Priya Natarajan').status, 'discharge pending');
  assert.equal(after.referenceAt.toISOString(), before.referenceAt.toISOString());
  assert.equal(byName(after, 'Priya Natarajan').waitMin, byName(before, 'Priya Natarajan').waitMin);
});

test('moving to an open room updates the patient and both rooms', () => {
  const b = board();
  const after = apply(b, 'Priya Natarajan', { bed: 'TRAUMA1' });
  assert.equal(byName(after, 'Priya Natarajan').bed, 'TRAUMA1');
  const room = (id) => after.rooms.find((r) => r.id === id);
  assert.deepEqual([room('TRAUMA1').status, room('TRAUMA1').occupiedBy], ['occupied', 'P-1043']);
  assert.deepEqual([room('A7').status, room('A7').occupiedBy], ['available', null]);
  assert.deepEqual(byName(after, 'Priya Natarajan').flags.filter((f) => f.code.startsWith('BED')), []);
});

test('moving out of a shared bed hands the room list to who is left and clears the conflict', () => {
  const b = board();
  const after = apply(b, 'Jordan Alvarez', { bed: 'HALLWAY3' });
  const a3 = after.rooms.find((r) => r.id === 'A3');
  assert.equal(a3.occupiedBy, 'P-1049');
  assert.deepEqual(a3.flags, []);
  assert.ok(!byName(after, 'Kevin Lindqvist').flags.some((f) => f.code === 'BED_CONFLICT'));
});

test('moving into an occupied room warns and leaves the room list alone', () => {
  const model = board().model();
  const p = byName(model, 'Priya Natarajan');
  assert.match(draftWarnings(model, p, { bed: 'B1' })[0], /B1 already has a patient recorded: Marcus Webb/);
  const msgs = buildMessages(model, p, { bed: 'B1' });
  assert.ok(!msgs.some((m) => m.type === 'room' && m.room.room_id === 'B1'));
});

test('discharge frees the bed and takes the patient off the active board', () => {
  const b = board();
  const after = apply(b, 'Priya Natarajan', { status: 'discharged' });
  const p = byName(after, 'Priya Natarajan');
  assert.deepEqual([p.active, p.bed], [false, null]);
  assert.equal(after.rooms.find((r) => r.id === 'A7').status, 'available');
});

test('re-triage fixes an unusable level', () => {
  const b = board();
  const after = apply(b, 'Derek Ortega', { triage: 3 });
  const p = byName(after, 'Derek Ortega');
  assert.equal(p.triage, 3);
  assert.ok(!p.flags.some((f) => f.code === 'TRIAGE_INVALID'));
});

test('a change for a shared ID lands on the right patient only', () => {
  const b = board();
  const after = apply(b, 'Rosa Delgado', { status: 'in treatment' });
  assert.equal(byName(after, 'Rosa Delgado').status, 'in treatment');
  assert.equal(byName(after, 'Dana Jimenez').status, 'critical - MD at bedside');
  assert.ok(!after.issues.some((i) => i.code === 'UPDATE_AMBIGUOUS'));
});

test('two saves in a row both apply', () => {
  const b = board();
  apply(b, 'Priya Natarajan', { status: 'observation' });
  const after = apply(b, 'Priya Natarajan', { status: 'discharge pending', triage: 5 });
  assert.deepEqual([byName(after, 'Priya Natarajan').status, byName(after, 'Priya Natarajan').triage], ['discharge pending', 5]);
});

test('nothing staged, or staged back to the current value, sends nothing', () => {
  const model = board().model();
  const p = byName(model, 'Priya Natarajan');
  assert.deepEqual(buildMessages(model, p, {}), []);
  assert.deepEqual(buildMessages(model, p, { status: p.status, bed: p.bed, triage: p.triage }), []);
  assert.deepEqual(effectiveDraft(p, { bed: p.bed }), {});
  assert.deepEqual(describeDraft(p, { bed: null, triage: 2 }), ['Bed: A7 → none', 'Triage: 4 → 2']);
});

test('records that cannot be matched safely are not editable', () => {
  const model = board().model();
  assert.equal(editBlocker(model, byName(model, 'Priya Natarajan')), null);
  assert.equal(editBlocker(model, byName(model, 'Rosa Delgado')), null); // shared ID, but the name tells them apart
  assert.match(editBlocker(model, { id: null, name: 'X' }), /no patient ID/);
  const twins = { patients: [{ id: 'P-1', name: 'Same' }, { id: 'P-1', name: 'Same' }] };
  assert.match(editBlocker(twins, twins.patients[0]), /same ID and name/);
});

test('server validation rejects anything outside the allowed edits', () => {
  const t = '2026-07-10T09:57:00Z';
  const bad = [
    null,
    { type: 'snapshot', sent_at: t, data: { patients: [] } },
    { type: 'vitals', sent_at: t, patient_id: 'P-1', vitals: { hr: 1 } },
    { type: 'system', sent_at: t, system_status: 'ONLINE' },
    { type: 'patient', patient: { patient_id: 'P-1', status: 'in treatment' } },
    { type: 'patient', sent_at: 'soon', patient: { patient_id: 'P-1', status: 'in treatment' } },
    { type: 'patient', sent_at: t, patient: { status: 'in treatment' } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1' } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', status: 'napping' } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', triage_level: 0 } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', triage_level: '2' } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', bed: '<b>' } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', status: 'in treatment', age: 3 } },
    { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', status: 'in treatment', vitals: { hr: 1 } } },
    { type: 'room', sent_at: t, room: { room_id: 'A1', status: 'available', occupied_by: 'P-1' } },
    { type: 'room', sent_at: t, room: { room_id: 'A1', status: 'occupied', occupied_by: null } },
    { type: 'room', sent_at: t, room: { room_id: 'A1', status: 'closed', occupied_by: null } },
  ];
  for (const msg of bad) assert.equal(validateMessage(msg).ok, false, JSON.stringify(msg));
  const good = validateMessage({ type: 'patient', sent_at: t, id: 'mine', source: 'x', patient: { patient_id: 'P-1', name: 'A B', bed: null } });
  assert.deepEqual(good.message, { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', name: 'A B', bed: null } });
});

test('server validation refuses loose or future sent_at values', () => {
  const now = new Date('2026-07-10T10:00:00Z');
  const edit = (sent_at) => validateMessage({ type: 'patient', sent_at, patient: { patient_id: 'P-1', triage_level: 3 } }, now);
  // Readable by Date.parse but not by the boards, so they would be applied with no ordering.
  for (const loose of ['2026-07-10', 'July 10, 2026', '2026-07-10T09:57', '7/10/2026 9:57 AM', '2026-13-40T09:57:00Z']) {
    assert.equal(edit(loose).ok, false, loose);
  }
  assert.equal(edit('2099-01-01T00:00:00Z').ok, false);
  assert.equal(edit('2026-07-10T10:06:00Z').ok, false);
  assert.equal(edit('2026-07-10T10:04:00Z').ok, true); // a device clock that runs slightly fast
  assert.equal(edit('2026-07-10T09:57:00.000Z').ok, true);
  assert.equal(edit('2026-07-10T11:57:00+02:00').ok, true);
});

test('an edit stamped far ahead is refused by the edit log, so it cannot move the data clock', () => {
  const b = board();
  const before = b.model().referenceAt.getTime();
  const feed = createAdminFeed({ now: () => new Date('2026-07-10T10:00:00Z') });
  const result = feed.add({ type: 'patient', sent_at: '2099-01-01T00:00:00Z', patient: { patient_id: 'P-1043', triage_level: 5 } });
  assert.equal(result.ok, false);
  assert.equal(feed.list().length, 0);
  assert.equal(b.model().referenceAt.getTime(), before);
});

test('edit log stores all or nothing, stamps each entry, and survives a restart', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'er-admin-')), 'nested', 'edits.json');
  const t = '2026-07-10T09:57:00Z';
  const now = () => new Date('2026-12-02T05:00:00Z');
  const feed = createAdminFeed({ file, now });
  const ok = { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', status: 'in treatment' } };
  assert.equal(feed.add([ok, { type: 'patient', sent_at: t, patient: { patient_id: 'P-1', status: 'napping' } }]).ok, false);
  assert.equal(feed.list().length, 0);
  assert.equal(feed.add([]).ok, false);
  assert.equal(feed.add(Array(11).fill(ok)).ok, false);

  const saved = feed.add({ updates: [ok, ok] });
  assert.equal(saved.ok, true);
  assert.notEqual(saved.updates[0].id, saved.updates[1].id);
  assert.deepEqual([saved.updates[0].source, saved.updates[0].entered_at], ['admin', '2026-12-02T05:00:00.000Z']);

  const reopened = createAdminFeed({ file, now });
  assert.deepEqual(reopened.list(), saved.updates);
  assert.deepEqual(mergeFeeds({ updates: [{ id: 'f1' }] }, reopened.list()).updates.map((u) => u.id), ['f1', ...saved.updates.map((u) => u.id)]);
  assert.deepEqual(mergeFeeds(null, []).updates, []);
});
