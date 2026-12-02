import { comparePriority, STALE_VITALS_MIN } from './normalize.js';
import { createStore, ingest, buildModel, serializeStore, restoreStore } from './ingest.js';
import { pollSource, playScript, healthOf } from './feed.js';

// Where data comes from. Both files are polled, so replacing either one reaches open boards without a reload.
// To read a real feed on another host, change FEED_URL here (that host must allow cross-origin requests).
const DATA_URL = 'data/er_status_board_data.json';
const FEED_URL = 'data/updates.json';
const SIM_URL = 'data/sim_updates.json';
const POLL_MS = 15000;
const CACHE_KEY = 'er-board:last-known-good:v1';
const $ = (id) => document.getElementById(id);

/** Tiny DOM helper. Text always goes through textContent, so feed data cannot inject markup. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const FLAG_LABELS = {
  DUPLICATE_ID: 'Duplicate ID', BED_CONFLICT: 'Bed conflict', BED_REGISTRY_MISMATCH: 'Bed mismatch', BED_MISSING: 'No bed',
  BED_UNKNOWN: 'Unknown bed', WAITING_HAS_BED: 'Waiting but has bed', ADULT_IN_PEDS: 'Adult in peds room',
  VITAL_IMPLAUSIBLE: 'Impossible vital', VITAL_INVALID: 'Unreadable vital', VITAL_MISSING: 'Vital not recorded',
  VITALS_MISSING: 'No vitals', VITALS_INVALID: 'Unreadable vitals', BP_INVERTED: 'BP inverted',
  VITALS_TIME_MISSING: 'Vitals time missing', VITALS_TIME_INVALID: 'Vitals time unreadable', VITALS_BEFORE_ARRIVAL: 'Vitals before arrival',
  TRIAGE_INVALID: 'Invalid triage', TRIAGE_MISSING: 'No triage', TRIAGE_STATUS_CONFLICT: 'Triage vs status',
  VITALS_TRIAGE_CONFLICT: 'Vitals vs triage', DISCHARGE_REVIEW: 'Review before discharge', NOT_TRIAGED_HAS_LEVEL: 'Status may be stale',
  AGE_IMPLAUSIBLE: 'Impossible age', AGE_INVALID: 'Unreadable age', AGE_MISSING: 'No age',
  ARRIVAL_MISSING: 'No arrival time', ARRIVAL_INVALID: 'Unreadable arrival', ID_MISSING: 'No ID', NAME_MISSING: 'No name',
  STATUS_MISSING: 'No status', STATUS_UNKNOWN: 'Unknown status', TYPE_COERCED: 'Text read as number', TIME_FORMAT: 'Date format repaired',
  SNAPSHOT_TIME: 'Snapshot time', SNAPSHOT_INVALID: 'Snapshot unreadable', SECTION_MISSING: 'Section missing', RECORD_INVALID: 'Unreadable record',
  DUPLICATE_ROOM: 'Duplicate room', ROOM_STATUS_CONFLICT: 'Room status conflict', ROOM_OCCUPANT_UNKNOWN: 'Unknown occupant',
  ROOM_OCCUPANT_DISCHARGED: 'Occupant discharged',
  UPDATE_REJECTED: 'Update rejected', SNAPSHOT_REJECTED: 'Snapshot rejected', UPDATE_STALE: 'Out-of-order update ignored',
  UPDATE_AMBIGUOUS: 'Update not applied', PATIENT_UNREGISTERED: 'Not registered', VITALS_CARRIED_OVER: 'Older readings shown',
  SECTION_CARRIED_OVER: 'Section carried over',
};
const SEV = { error: { icon: '⛔', word: 'Error', rank: 0 }, warn: { icon: '⚠', word: 'Warning', rank: 1 }, info: { icon: 'ℹ', word: 'Note', rank: 2 } };
const ACUITY_NAMES = { 1: 'Priority 1: immediate', 2: 'Priority 2: very urgent', 3: 'Priority 3: urgent', 4: 'Priority 4: standard', 5: 'Priority 5: non-urgent' };

const fmtTime = (d) => (d ? `${d.toISOString().slice(11, 16)} UTC` : 'unknown');
const fmtDur = (min) => {
  if (min === null || min === undefined) return null;
  const m = Math.abs(min);
  return `${min < 0 ? '-' : ''}${m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`}`;
};
const rawText = (v) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v));

let model = null;
const state = { tab: 'patients', q: '', acuity: 'all', errorsOnly: false, sort: 'priority', open: new Set() };

// ---------- cells

function vitalCell(p, key) {
  const v = p.vitals[key];
  if (v.state === 'invalid') return h('span', { class: 'bad', title: 'Flagged as a data error. See details.' }, '⚠ ', h('s', {}, rawText(v.raw)));
  if (v.state === 'missing') return h('span', { class: 'nr', title: 'Not recorded' }, 'n/r');
  const alert = p.alerts.find((a) => a.key === key);
  if (!alert) return String(v.value);
  return h('span', { class: `vital ${alert.level}`, title: alert.level === 'critical' ? 'Outside critical threshold' : 'Outside watch threshold' },
    alert.level === 'critical' ? '! ' : '', v.value);
}

function bpCell(p) {
  const s = p.vitals.bp_systolic;
  const d = p.vitals.bp_diastolic;
  if (s.state === 'missing' && d.state === 'missing') return h('span', { class: 'nr', title: 'Not recorded' }, 'n/r');
  if (s.state === 'invalid' || d.state === 'invalid') {
    return h('span', { class: 'bad', title: 'Flagged as a data error. See details.' }, '⚠ ', h('s', {}, `${rawText(s.raw) || '?'}/${rawText(d.raw) || '?'}`));
  }
  const alert = p.alerts.find((a) => a.key === 'bp');
  const text = `${s.value ?? '?'}/${d.value ?? '?'}`;
  return alert ? h('span', { class: `vital ${alert.level}` }, alert.level === 'critical' ? '! ' : '', text) : text;
}

function triageCell(p) {
  const badge = p.triage !== null
    ? h('span', { class: `badge t${p.triage}`, title: `Recorded triage level ${p.triage}` }, `T${p.triage}`)
    : h('span', { class: 'badge tx', title: `Recorded triage level is unusable: ${rawText(p.triageRaw) || 'missing'}` }, `T? ${rawText(p.triageRaw)}`.trim());
  const review = p.active && p.escalated
    ? h('span', { class: 'review', title: p.acuityReasons.join('. ') }, `▲ Sorted as P${p.acuity}`)
    : null;
  return [badge, review];
}

function flagChips(p) {
  const seen = new Map();
  for (const f of p.flags) {
    if (f.severity === 'info') continue;
    const cur = seen.get(f.code);
    if (!cur || SEV[f.severity].rank < SEV[cur.severity].rank) seen.set(f.code, f);
  }
  const list = [...seen.values()].sort((a, b) => SEV[a.severity].rank - SEV[b.severity].rank);
  if (!list.length) return h('span', { class: 'nr' }, 'none');
  const shown = list.slice(0, 3).map((f) => h('span', { class: `chip flag-${f.severity}`, title: f.message }, `${SEV[f.severity].icon} ${FLAG_LABELS[f.code] ?? f.code}`));
  if (list.length > 3) shown.push(h('span', { class: 'chip more' }, `+${list.length - 3} more`));
  return h('div', { class: 'chips' }, shown);
}

function detailRow(p) {
  const flags = [...p.flags].sort((a, b) => SEV[a.severity].rank - SEV[b.severity].rank);
  return h('tr', { class: 'detail' }, h('td', { colspan: 11 }, h('div', { class: 'detail-grid' },
    h('div', {},
      h('h3', {}, 'Why this position'),
      h('ul', {}, p.acuityReasons.map((r) => h('li', {}, r)), p.alerts.map((a) => h('li', {}, `${a.level === 'critical' ? 'Critical' : 'Watch'}: ${a.label}`))),
      h('p', { class: 'meta' }, `Arrived ${fmtTime(p.arrival)}. Vitals taken ${fmtTime(p.vitalsUpdated)}.`)),
    h('div', {},
      h('h3', {}, `Data flags (${flags.length})`),
      flags.length
        ? h('ul', {}, flags.map((f) => h('li', {}, h('span', { class: 'sev' }, `${SEV[f.severity].icon} ${SEV[f.severity].word}: `), f.message)))
        : h('p', { class: 'meta' }, 'No data problems found on this record.')),
    h('div', {},
      h('h3', {}, 'Source record'),
      h('details', {}, h('summary', {}, 'Show raw data as received'), h('pre', { class: 'raw' }, JSON.stringify(p.raw, null, 2)))),
  )));
}

function patientRow(p) {
  const open = state.open.has(p.key);
  const toggle = () => { if (open) state.open.delete(p.key); else state.open.add(p.key); renderPatients(); };
  const age = p.age !== null ? `${p.age} y` : h('span', { class: 'bad' }, '⚠ age ', h('s', {}, rawText(p.ageRaw) || '?'));
  const dupe = p.flags.some((f) => f.code === 'DUPLICATE_ID');
  const bedBad = p.flags.some((f) => f.code === 'BED_CONFLICT' && f.severity === 'error');
  const vAge = fmtDur(p.vitalsAgeMin);
  const wait = fmtDur(p.waitMin);

  return h('tr', {
    class: `patient a${p.acuity}${p.active ? '' : ' inactive'}`, tabindex: 0, 'aria-expanded': String(open),
    onclick: toggle, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
  },
    h('td', {}, triageCell(p)),
    h('td', {},
      h('div', { class: 'name' }, p.name ?? h('span', { class: 'bad' }, '⚠ no name')),
      h('div', { class: 'meta' }, age, ' · ', dupe ? h('span', { class: 'bad', title: 'This ID is shared by more than one patient' }, `⚠ ${p.id}`) : (p.id ?? h('span', { class: 'bad' }, '⚠ no ID')))),
    h('td', {}, p.bed ? (bedBad ? h('span', { class: 'bad', title: 'More than one active patient is recorded in this bed' }, `⚠ ${p.bed}`) : p.bed) : h('span', { class: 'nr' }, 'none')),
    h('td', {},
      h('div', {}, p.complaint ?? h('span', { class: 'nr' }, 'no complaint recorded')),
      h('div', { class: `meta${p.statusCategory === 'critical' ? ' status-critical' : ''}` }, p.status ?? 'status not recorded')),
    h('td', { class: 'num', 'data-label': 'HR' }, vitalCell(p, 'hr')),
    h('td', { class: 'num', 'data-label': 'BP' }, bpCell(p)),
    h('td', { class: 'num', 'data-label': 'SpO2' }, vitalCell(p, 'spo2')),
    h('td', { class: 'num', 'data-label': 'Temp' }, vitalCell(p, 'temp_f')),
    h('td', { class: 'num', 'data-label': 'Vitals age' },
      vAge === null ? h('span', { class: 'nr' }, 'n/r')
        : h('span', { class: p.vitalsStale ? 'overdue' : '', title: p.vitalsAgeUnverified ? 'Vitals time is before arrival time, so this age is unverified' : (p.vitalsStale ? `Older than ${STALE_VITALS_MIN} minutes` : '') },
          p.vitalsStale ? '⏱ ' : '', vAge, p.vitalsAgeUnverified ? ' ?' : '')),
    h('td', { class: 'num', 'data-label': 'Wait' }, wait === null ? h('span', { class: 'bad' }, '⚠ unknown') : wait),
    h('td', {}, flagChips(p)),
  );
}

// ---------- views

function filteredPatients() {
  const q = state.q.trim().toLowerCase();
  let list = model.patients.filter((p) => {
    if (state.acuity !== 'all' && (p.acuity !== Number(state.acuity) || !p.active)) return false;
    if (state.errorsOnly && p.flagCounts.error === 0) return false;
    if (!q) return true;
    return [p.name, p.id, p.bed, p.complaint, p.status].some((v) => v && v.toLowerCase().includes(q));
  });
  const inf = (v, d) => (v === null || v === undefined ? d : v);
  const sorters = {
    priority: comparePriority,
    wait: (a, b) => Number(b.active) - Number(a.active) || inf(b.waitMin, Infinity) - inf(a.waitMin, Infinity),
    vitals: (a, b) => Number(b.active) - Number(a.active) || inf(b.vitalsAgeMin, Infinity) - inf(a.vitalsAgeMin, Infinity),
    bed: (a, b) => (a.bed ?? '~').localeCompare(b.bed ?? '~', undefined, { numeric: true }) || comparePriority(a, b),
  };
  list = [...list].sort(sorters[state.sort]);
  return list;
}

function renderPatients() {
  const list = filteredPatients();
  const rows = [];
  let group = null;
  for (const p of list) {
    if (state.sort === 'priority') {
      const g = p.active ? p.acuity : 'out';
      if (g !== group) {
        group = g;
        const n = list.filter((x) => (x.active ? x.acuity : 'out') === g).length;
        rows.push(h('tr', { class: 'group' }, h('td', { colspan: 11 }, `${g === 'out' ? 'Discharged' : ACUITY_NAMES[g]} (${n})`)));
      }
    }
    rows.push(patientRow(p));
    if (state.open.has(p.key)) rows.push(detailRow(p));
  }
  if (!list.length) rows.push(h('tr', {}, h('td', { colspan: 11, class: 'empty' }, 'No patients match these filters.')));
  $('rows').replaceChildren(...rows);
  $('count').textContent = `Showing ${list.length} of ${model.patients.length} patients`;
  for (const b of $('acuity-filter').children) b.setAttribute('aria-pressed', String(b.dataset.v === state.acuity));
}

function renderBeds() {
  const byKey = new Map(model.patients.map((p) => [p.key, p]));
  const unplaced = model.patients.filter((p) => p.active && !p.bed);
  const cards = model.rooms.map((r) => {
    const conflict = r.flags.some((f) => f.severity === 'error');
    const free = r.status === 'available' && !r.claimants.length;
    return h('div', { class: `card${conflict ? ' conflict' : ''}` },
      h('div', { class: 'head' }, h('span', { class: 'id' }, r.id), h('span', { class: `pill ${free ? 'on' : 'off'}` }, free ? 'Open' : `${r.claimants.length} recorded`)),
      h('div', { class: 'meta' }, r.type),
      r.claimants.length ? h('ul', {}, r.claimants.map((c) => {
        const p = byKey.get(c.key);
        return h('li', {}, h('span', { class: `badge t${p.triage ?? 'x'}` }, p.triage !== null ? `T${p.triage}` : 'T?'), h('span', {}, `${p.name ?? 'unnamed'} `, h('span', { class: 'meta' }, p.id ?? '')));
      })) : null,
      r.claimants.length > 1 && r.occupiedBy ? h('div', { class: 'meta' }, `Room list says ${r.occupiedBy}`) : null,
      r.flags.map((f) => h('p', { class: 'note', title: f.message }, `${SEV[f.severity].icon} ${FLAG_LABELS[f.code] ?? f.code}`)));
  });
  $('view-beds').replaceChildren(
    h('p', { class: 'meta' }, 'Occupancy is built from the patient records. The room list in the feed names only one patient per room, so it is shown as a second opinion on conflicted beds.'),
    h('div', { class: 'cards' }, cards),
    h('h2', { style: 'margin-top:16px' }, `Active patients with no bed recorded (${unplaced.length})`),
    h('div', { class: 'cards' }, unplaced.map((p) => h('div', { class: 'card' }, h('div', { class: 'name' }, p.name ?? 'unnamed'), h('div', { class: 'meta' }, `${p.id ?? 'no ID'} · ${p.status ?? 'no status'}`)))),
  );
}

function renderStaff() {
  const cls = (s) => (s === 'on floor' ? 'on' : s === 'off shift' ? 'off' : 'mid');
  $('view-staff').replaceChildren(
    h('p', { class: 'meta' }, 'The feed does not link doctors to patients, so no assignments are shown.'),
    h('div', { class: 'cards' }, model.doctors.map((d) => h('div', { class: 'card' },
      h('div', { class: 'head' }, h('span', { class: 'name' }, d.name), h('span', { class: `pill ${cls(d.status)}` }, d.status)),
      h('div', { class: 'meta' }, [d.role, d.specialty].filter(Boolean).join(' · ')),
      h('div', { class: 'meta' }, d.shift ? `${d.shift} shift` : '')))),
  );
}

function renderIssues() {
  const groups = new Map();
  for (const i of model.issues) {
    const k = `${i.severity}|${i.code}`;
    if (!groups.has(k)) groups.set(k, { severity: i.severity, code: i.code, items: [] });
    groups.get(k).items.push(i);
  }
  const sorted = [...groups.values()].sort((a, b) => SEV[a.severity].rank - SEV[b.severity].rank || b.items.length - a.items.length);
  const c = model.summary.issueCounts;
  $('view-issues').replaceChildren(
    h('p', { class: 'meta' }, `${c.error} errors, ${c.warn} warnings and ${c.info} notes found in this snapshot. Nothing was dropped or corrected. Unusable values are shown struck through on the board.`),
    ...sorted.map((g) => h('details', { class: 'issue-group' },
      h('summary', {}, h('span', { class: `chip flag-${g.severity}` }, `${SEV[g.severity].icon} ${SEV[g.severity].word}`), h('strong', {}, FLAG_LABELS[g.code] ?? g.code), h('span', { class: 'n' }, `${g.items.length}`)),
      h('ul', {}, g.items.map((i) => h('li', {}, h('strong', {}, `${i.ref}: `), i.message))))),
  );
}

function setTab(tab) {
  state.tab = tab;
  for (const b of $('tabs').children) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const v of document.querySelectorAll('.view')) v.hidden = v.id !== `view-${tab}`;
}

function renderChrome() {
  const s = model.summary;
  $('facility').textContent = `${model.facility} · Status Board`;
  $('clock').textContent = `Data as of ${fmtTime(model.referenceAt)} on ${model.referenceAt ? model.referenceAt.toISOString().slice(0, 10) : 'unknown date'}. Wait times and vitals age are measured from that time, not from the current clock.`;

  const banner = $('banner');
  banner.hidden = false;
  banner.className = `banner${model.isLive ? ' live' : ''}`;
  banner.replaceChildren(
    `${model.isLive ? '' : '⚠ '}System status: ${model.systemStatus}`,
    h('small', {}, `Snapshot header says ${fmtTime(model.snapshotAt)}, newest record is ${fmtTime(model.referenceAt)}. ${s.issueCounts.error} data errors and ${s.issueCounts.warn} warnings in this snapshot. Verify at the bedside before acting.`));

  const tile = (n, label, cls, onclick) => h(onclick ? 'button' : 'div', { class: `tile ${cls}`, onclick, type: onclick ? 'button' : null }, h('div', { class: 'n' }, n), h('div', { class: 'l' }, label));
  const toPatients = (patch) => () => { Object.assign(state, { q: '', acuity: 'all', errorsOnly: false, sort: 'priority' }, patch); syncControls(); setTab('patients'); renderPatients(); };
  $('tiles').replaceChildren(
    tile(s.active, 'Active patients', '', toPatients({})),
    tile(s.critical, 'Priority 1 now', 'critical', toPatients({ acuity: '1' })),
    tile(s.waiting, 'Waiting for bed or triage', 'warn', toPatients({ q: 'waiting' })),
    tile(s.vitalsOverdue, `Vitals older than ${STALE_VITALS_MIN} min`, 'warn', toPatients({ sort: 'vitals' })),
    tile(s.recordsWithErrors, 'Patients with data errors', 'data', toPatients({ errorsOnly: true })),
    tile(`${s.roomsOpen}/${s.roomsTotal}`, 'Rooms open', 'good', () => setTab('beds')),
  );

  const tabs = [['patients', `Patients (${model.patients.length})`], ['beds', `Beds (${model.rooms.length})`], ['staff', `Staff (${model.doctors.length})`], ['issues', `Data issues (${model.issues.length})`]];
  $('tabs').replaceChildren(...tabs.map(([id, label]) => h('button', { role: 'tab', type: 'button', 'data-tab': id, onclick: () => setTab(id) }, label)));

  $('acuity-filter').replaceChildren(...['all', '1', '2', '3', '4', '5'].map((v) =>
    h('button', { type: 'button', 'data-v': v, onclick: () => { state.acuity = v; renderPatients(); } }, v === 'all' ? 'All' : `P${v}`)));
}

function syncControls() {
  $('search').value = state.q;
  $('flagged-only').checked = state.errorsOnly;
  $('sort').value = state.sort;
}

function fatal(title, detail) {
  $('app').hidden = true;
  $('fatal').hidden = false;
  $('fatal').replaceChildren(title, h('small', {}, detail));
  $('clock').textContent = 'No data loaded.';
}

// ---------- data in: ingest, saved copy, sources

const params = new URLSearchParams(location.search);
const SIM = params.has('sim');
const clockTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const ago = (t) => fmtDur(Math.max(0, Math.round((Date.now() - t) / 60000)));

let store = createStore();
let restored = null; // { savedAt } when the board was started from the copy saved in this browser
let simNote = null;
const sources = [];

/** Rebuilds the model from the store and redraws. Filters, sort, tab and open rows are kept. */
function refresh() {
  model = buildModel(store);
  if (!model.patients.length) return;
  $('fatal').hidden = true;
  $('app').hidden = false;
  renderChrome();
  renderPatients();
  renderBeds();
  renderStaff();
  renderIssues();
  setTab(state.tab);
}

/** Keeps the last good data in this browser so a reload during an outage still shows the board. */
function save() {
  if (SIM || !store.base) return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), store: serializeStore(store) }));
  } catch { /* storage full or blocked: the board still works, it just cannot survive a reload offline */ }
}

function restore() {
  if (SIM) return;
  try {
    const saved = JSON.parse(localStorage.getItem(CACHE_KEY));
    const s = saved && restoreStore(saved.store);
    if (!s) return;
    store = s;
    restored = { savedAt: saved.savedAt };
    refresh();
  } catch { /* nothing usable saved */ }
}

/** Single entry point for new data, whatever the source. Never throws. */
function accept(payload) {
  let result;
  try {
    result = ingest(store, payload);
  } catch (err) {
    console.error('Ingest failed', err);
    return { received: 0, accepted: 0, duplicates: 0, rejected: 1, snapshot: false };
  }
  if (result.accepted || result.rejected) {
    refresh();
    save();
  }
  return result;
}

function renderSourceStatus() {
  const marks = { up: '● up', degraded: '◐ retrying', down: '✕ down', pending: '… checking' };
  const feed = model?.feed;
  const parts = [];
  if (SIM) parts.push(`Demo feed with simulated updates. ${simNote ?? 'Starting…'}`);
  else parts.push(sources.map((s) => `${s.name}: ${marks[healthOf(s)]}`).join(' · '));
  if (feed) parts.push(`${feed.applied} update${feed.applied === 1 ? '' : 's'} applied since the ${fmtTime(feed.snapshotAt)} snapshot${feed.needReview ? `, ${feed.needReview} need review` : ''}${feed.ignored ? `, ${feed.ignored} out of order ignored` : ''}`);
  const okTimes = sources.map((s) => s.lastOkAt).filter(Boolean);
  if (okTimes.length) parts.push(`Last checked ${clockTime(Math.max(...okTimes))}`);
  $('feed').textContent = parts.join('. ') + '.';

  const down = sources.filter((s) => healthOf(s) === 'down');
  const neverReached = sources.length > 0 && !okTimes.length && sources.every((s) => s.failures > 0);
  const outage = $('outage');
  const hasData = Boolean(model?.patients.length);
  outage.hidden = !hasData || !(down.length || neverReached);
  if (!outage.hidden) {
    const failing = down.length ? down : sources;
    const since = Math.min(...failing.map((s) => s.downSince ?? Date.now()));
    const lastOk = okTimes.length ? `Last successful contact ${clockTime(Math.max(...okTimes))}.` : 'No source has answered since this page was opened.';
    const origin = restored && !okTimes.length ? ` This is the copy saved in this browser at ${clockTime(restored.savedAt)} on ${new Date(restored.savedAt).toLocaleDateString()}.` : '';
    outage.replaceChildren(
      `⚠ Source offline: ${failing.map((s) => s.name).join(', ')} unreachable for ${ago(since)} (since ${clockTime(since)}).`,
      h('small', {}, `The board is showing the last data it received, as of ${fmtTime(model.referenceAt)}.${origin} Patients may have changed since then. Verify at the bedside. ${lastOk} Retrying automatically.`));
  }

  // With nothing saved and nothing reachable there is no board to show. Keep retrying in the background.
  const snapshot = sources[0];
  if (!hasData && snapshot && snapshot.failures > 0) {
    fatal('The status board could not load patient data. Use the paper downtime procedure.', `Technical detail: ${snapshot.error}. Retrying automatically. A data file can also be loaded by hand below.`);
  } else if (!hasData && snapshot?.lastOkAt) {
    fatal('The data feed contained no readable patients. Do not treat this as an empty department.', (model?.issues ?? []).filter((i) => i.scope !== 'patient').map((i) => i.message).join(' '));
  }
}

function startSources() {
  const seconds = Number(params.get('poll'));
  const intervalMs = seconds >= 2 && seconds <= 600 ? seconds * 1000 : POLL_MS;
  // ?feed= may point at another file on this site only, so a crafted link cannot show outside data on the board.
  let feedUrl = FEED_URL;
  const wanted = params.get('feed');
  if (wanted) {
    try {
      const u = new URL(wanted, location.href);
      if (u.origin === location.origin) feedUrl = u.href;
    } catch { /* keep the default */ }
  }
  for (const [name, url] of [['Snapshot file', DATA_URL], ['Update feed', feedUrl]]) {
    const poller = pollSource({ name, url, intervalMs, onPayload: accept, onStatus: renderSourceStatus });
    sources.push(poller.source);
    poller.start();
  }
  window.addEventListener('online', () => renderSourceStatus());
}

async function startSimulation() {
  try {
    const load = async (url) => {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return res.json();
    };
    accept(await load(DATA_URL));
    const script = await load(SIM_URL);
    const seconds = Number(params.get('sim'));
    playScript(script.updates, {
      intervalMs: seconds >= 0.2 && seconds <= 60 ? seconds * 1000 : 3000,
      onPayload: (msg, n, total) => {
        accept(msg);
        simNote = `Step ${n} of ${total}: ${msg.note ?? msg.type}`;
        renderSourceStatus();
      },
      onDone: () => { simNote = 'Script finished. Reload to play it again'; renderSourceStatus(); },
    });
  } catch (err) {
    fatal('The demo feed could not be loaded.', `Technical detail: ${err.message}`);
  }
  renderSourceStatus();
}

/** Manual fallback: staff can load a snapshot or update file by hand during a long outage. */
async function loadFile(file) {
  const note = $('upload-note');
  try {
    const r = accept(JSON.parse(await file.text()));
    const bits = [`${r.accepted} of ${r.received} item${r.received === 1 ? '' : 's'} loaded from ${file.name}`];
    if (r.duplicates) bits.push(`${r.duplicates} already on the board`);
    if (r.rejected) bits.push(`${r.rejected} rejected, see the Data issues tab`);
    note.textContent = `${bits.join(', ')}.`;
  } catch (err) {
    note.textContent = `${file.name} could not be read as JSON (${err.message}). Nothing was changed.`;
  }
  renderSourceStatus();
}

function main() {
  $('search').addEventListener('input', (e) => { state.q = e.target.value; renderPatients(); });
  $('flagged-only').addEventListener('change', (e) => { state.errorsOnly = e.target.checked; renderPatients(); });
  $('sort').addEventListener('change', (e) => { state.sort = e.target.value; renderPatients(); });
  $('upload').addEventListener('change', (e) => { const [file] = e.target.files; if (file) loadFile(file); e.target.value = ''; });

  restore();
  if (SIM) startSimulation();
  else startSources();
  renderSourceStatus();
  setInterval(renderSourceStatus, 30000); // keeps "unreachable for" counting

  // Lets another script or the console push data in: erBoard.ingest({ type: 'vitals', ... })
  window.erBoard = { ingest: (payload) => { const r = accept(payload); renderSourceStatus(); return r; } };

  // Caches the page itself so the board still opens after a reload with no network.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

main();
