import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from '../public/src/normalize.js';
import { hhmm, dur, shortName, statusText, tags, bedLabel } from '../public/src/wall-format.js';

const patient = (over = {}) => normalize({
  snapshot_generated_at: '2026-07-10T09:00:00Z',
  patients: [{
    patient_id: 'P-1', name: 'Test Person', age: 40, bed: 'A1', chief_complaint: 'x', triage_level: 2,
    arrival_time: '2026-07-10T08:00:00Z', status: 'in treatment',
    vitals: { hr: 80, bp_systolic: 120, bp_diastolic: 80, spo2: 98, temp_f: 98.6, last_updated: '2026-07-10T08:30:00Z' },
    ...over,
  }],
}).patients[0];

test('statusText never throws on odd statuses', () => {
  assert.equal(statusText({ status: 'Critical -' }), 'Critical');
  assert.equal(statusText(patient({ status: 'critical - ' })), 'Critical');
  assert.equal(statusText({ status: 'critical - MD at bedside' }), 'MD at bedside');
  assert.equal(statusText({ status: 'Awaiting Specialist Consult' }), 'Awaiting consult');
  assert.equal(statusText({ status: 'in treatment' }), 'In treatment');
  assert.equal(statusText({ status: null }), 'Status unknown');
});

test('shortName handles full, one-word and missing names', () => {
  assert.equal(shortName('Petra Fischer'), 'Fischer, P.');
  assert.equal(shortName('Mary Jane Watson'), 'Watson, M.');
  assert.equal(shortName('Cher'), 'Cher');
  assert.equal(shortName(null), 'Name unknown');
});

test('bedLabel spaces out long room codes only', () => {
  assert.equal(bedLabel('HALLWAY1'), 'HALL 1');
  assert.equal(bedLabel('TRAUMA2'), 'TRAUMA 2');
  assert.equal(bedLabel('PEDS3'), 'PEDS 3');
  assert.equal(bedLabel('A12'), 'A12');
});

test('dur and hhmm handle missing and impossible values', () => {
  assert.equal(dur(18), '18m');
  assert.equal(dur(198), '3h 18m');
  assert.equal(dur(60), '1h 00m');
  assert.equal(dur(-5), '?');
  assert.equal(dur(null), '?');
  assert.equal(hhmm(new Date('2026-07-10T09:57:00Z')), '09:57 UTC');
  assert.equal(hhmm(null), '--:--');
});

test('tags: nothing to shout about on a clean record', () => {
  assert.deepEqual(tags(patient()), []);
});

test('tags: both BP values invalid give one Recheck BP tag', () => {
  const p = patient({ vitals: { hr: 80, bp_systolic: 70, bp_diastolic: 118, spo2: 98, temp_f: 98.6, last_updated: '2026-07-10T08:30:00Z' } });
  assert.deepEqual(tags(p), [{ kind: 'data', text: '⚠ Recheck BP' }]);
});

test('tags: critical vital comes first, then data problems', () => {
  const p = patient({ vitals: { hr: 80, bp_systolic: 120, bp_diastolic: 80, spo2: 85, temp_f: 998.6, last_updated: '2026-07-10T08:30:00Z' } });
  assert.deepEqual(tags(p), [{ kind: 'vital', text: '! SpO2 85%' }, { kind: 'data', text: '⚠ Recheck Temp' }]);
});

test('tags: unusable triage level gives Re-triage', () => {
  assert.deepEqual(tags(patient({ triage_level: 0 })), [{ kind: 'data', text: '⚠ Re-triage' }]);
  assert.deepEqual(tags(patient({ triage_level: null })), [{ kind: 'data', text: '⚠ Re-triage' }]);
});
