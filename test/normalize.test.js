import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalize, parseTime, toNumber, categorizeStatus } from '../public/src/normalize.js';

const raw = JSON.parse(readFileSync(new URL('../public/data/er_status_board_data.json', import.meta.url), 'utf8'));
const model = normalize(raw);
const byName = (name) => model.patients.find((p) => p.name === name);
const codes = (p) => p.flags.map((f) => f.code);

test('keeps every patient on the board', () => {
  assert.equal(model.patients.length, raw.patients.length);
});

test('does not mutate the raw snapshot', () => {
  const copy = JSON.parse(JSON.stringify(raw));
  normalize(copy);
  assert.deepEqual(copy, raw);
});

test('impossible temperature is nulled and flagged, not shown as real', () => {
  const p = byName('Sana Okoro');
  assert.equal(p.vitals.temp_f.value, null);
  assert.equal(p.vitals.temp_f.raw, 998.6);
  assert.ok(codes(p).includes('VITAL_IMPLAUSIBLE'));
});

test('SpO2 above 100 and "N/A" are handled separately', () => {
  assert.equal(byName('Aaron Grant').vitals.spo2.state, 'invalid');
  const g = byName('Grace Muthoni');
  assert.equal(g.vitals.spo2.state, 'missing');
  assert.ok(codes(g).includes('VITAL_MISSING'));
});

test('inverted blood pressure is flagged', () => {
  const p = byName('Petra Fischer');
  assert.ok(codes(p).includes('BP_INVERTED'));
  assert.equal(p.vitals.bp_systolic.value, null);
});

test('string triage level and US date format are repaired with an info note', () => {
  const p = byName('Tomas Reyes');
  assert.equal(p.triage, 3);
  assert.equal(p.arrival.toISOString(), '2026-07-10T08:10:00.000Z');
  assert.deepEqual(p.flags.filter((f) => f.severity !== 'info' && ['TYPE_COERCED', 'TIME_FORMAT'].includes(f.code)), []);
  assert.ok(codes(p).includes('TYPE_COERCED') && codes(p).includes('TIME_FORMAT'));
});

test('triage 0 is invalid and held at acuity 2', () => {
  const p = byName('Derek Ortega');
  assert.equal(p.triage, null);
  assert.equal(p.acuity, 2);
  assert.ok(codes(p).includes('TRIAGE_INVALID'));
});

test('negative age is flagged', () => {
  const p = byName('Victor Vasquez');
  assert.equal(p.age, null);
  assert.ok(codes(p).includes('AGE_IMPLAUSIBLE'));
});

test('duplicate patient IDs are flagged on both records and keys stay unique', () => {
  const dupes = model.patients.filter((p) => p.id === 'P-1055');
  assert.equal(dupes.length, 2);
  for (const p of dupes) assert.ok(codes(p).includes('DUPLICATE_ID'));
  assert.equal(new Set(model.patients.map((p) => p.key)).size, model.patients.length);
});

test('double-booked beds are flagged on the patients and the room', () => {
  assert.ok(codes(byName('Jordan Alvarez')).includes('BED_CONFLICT'));
  assert.ok(codes(byName('Kevin Lindqvist')).includes('BED_CONFLICT'));
  const a3 = model.rooms.find((r) => r.id === 'A3');
  assert.equal(a3.claimants.length, 2);
  assert.ok(a3.flags.some((f) => f.code === 'BED_CONFLICT'));
});

test('critical status with a low triage level sorts as critical and is flagged', () => {
  const p = byName('Dana Jimenez');
  assert.equal(p.triage, 5);
  assert.equal(p.acuity, 1);
  assert.ok(p.escalated);
  assert.ok(codes(p).includes('TRIAGE_STATUS_CONFLICT'));
});

test('missing vitals and missing arrival do not crash', () => {
  const d = byName('Diane Kowalski');
  assert.ok(codes(d).includes('VITALS_MISSING'));
  const r = byName('Ravi Suarez');
  assert.equal(r.waitMin, null);
  assert.ok(codes(r).includes('ARRIVAL_MISSING'));
});

test('board is sorted by acuity with discharged patients last', () => {
  const active = model.patients.filter((p) => p.active);
  for (let i = 1; i < active.length; i += 1) assert.ok(active[i - 1].acuity <= active[i].acuity);
  assert.equal(model.patients.at(-1).statusCategory, 'discharged');
});

test('reference clock comes from the data, never the wall clock', () => {
  assert.equal(model.referenceAt.toISOString(), '2026-07-10T09:57:00.000Z');
  assert.ok(model.datasetFlags.some((f) => f.code === 'SNAPSHOT_TIME'));
  assert.equal(model.isLive, false);
});

test('garbage input produces flags instead of exceptions', () => {
  for (const bad of [null, undefined, 42, 'x', [], {}, { patients: 'nope' }, { patients: [null, 7, 'a', {}] }]) {
    const m = normalize(bad);
    assert.ok(Array.isArray(m.patients));
    assert.ok(m.issues.length > 0);
  }
  const m = normalize({ patients: [{ vitals: 'bad', triage_level: {}, age: 'old', arrival_time: 12 }] });
  assert.equal(m.patients.length, 1);
  assert.equal(m.patients[0].acuity, 2);
});

test('helpers', () => {
  assert.equal(toNumber(' 98.6 ').value, 98.6);
  assert.equal(toNumber('N/A').state, 'missing');
  assert.equal(toNumber('abc').state, 'invalid');
  assert.equal(parseTime('07/10/2026 12:05 AM').date.toISOString(), '2026-07-10T00:05:00.000Z');
  assert.equal(parseTime('07/10/2026 12:05 PM').date.toISOString(), '2026-07-10T12:05:00.000Z');
  assert.equal(parseTime('yesterday').state, 'invalid');
  assert.equal(categorizeStatus('Critical - MD at bedside'), 'critical');
  assert.equal(categorizeStatus('napping'), 'unknown');
});
