// Pure text helpers for the wall view. No DOM access, so they can be unit tested in Node.
import { VITAL_SPECS } from './normalize.js';

export const hhmm = (d) => (d ? `${d.toISOString().slice(11, 16)} UTC` : '--:--');
export const dur = (min) => (min === null || min === undefined || min < 0 ? '?' : min >= 60 ? `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m` : `${min}m`);

/** "Petra Fischer" -> "Fischer, P." A wall screen is visible to the whole room, so first names are reduced to an initial. */
export function shortName(name) {
  if (!name) return 'Name unknown';
  const parts = name.split(/\s+/);
  return parts.length < 2 ? name : `${parts.at(-1)}, ${parts[0][0]}.`;
}

const STATUS_SHORT = {
  'awaiting specialist consult': 'Awaiting consult',
  'stable - monitoring': 'Monitoring',
  'waiting room - not yet triaged': 'Waiting room',
};
export function statusText(p) {
  if (!p.status) return 'Status unknown';
  const s = (STATUS_SHORT[p.status.toLowerCase()] ?? p.status.replace(/^critical\s*-\s*/i, '')).trim();
  // A status of just "Critical -" leaves nothing after the prefix is removed.
  return s ? s[0].toUpperCase() + s.slice(1) : 'Critical';
}

const SHORT = { hr: 'HR', bp_systolic: 'BP', bp_diastolic: 'BP', spo2: 'SpO2', temp_f: 'Temp' };
/** The one or two things worth shouting about for this patient. */
export function tags(p) {
  const out = p.alerts.filter((a) => a.level === 'critical').map((a) => ({ kind: 'vital', text: `! ${a.label}` }));
  const bad = [...new Set(Object.keys(VITAL_SPECS).filter((k) => p.vitals[k].state === 'invalid').map((k) => SHORT[k]))];
  if (bad.length) out.push({ kind: 'data', text: `⚠ Recheck ${bad.join(', ')}` });
  if (p.triage === null) out.push({ kind: 'data', text: '⚠ Re-triage' });
  return out;
}

/** "HALLWAY1" -> "HALL 1", "TRAUMA2" -> "TRAUMA 2". Short room codes like "A12" are left alone. */
export const bedLabel = (bed) => bed.replace(/^HALLWAY/i, 'HALL').replace(/^([A-Za-z]{3,})(\d+)$/, '$1 $2');
