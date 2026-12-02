// Admin page: pick a patient, see the full record, and change status, bed or triage level.
// Changes are staged first and saved with one tap, then sent to the server as update
// messages. The same messages are fed into this page's store straight away, and every
// other board picks them up from the update feed on its next check.
import { startLive } from './live.js';
import { comparePriority, STALE_VITALS_MIN } from './normalize.js';
import { bedLabel, dur, hhmm } from './wall-format.js';
import { STATUSES, buildMessages, describeDraft, draftWarnings, editBlocker, effectiveDraft } from './admin-edits.js';

const $ = (id) => document.getElementById(id);
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

const SEV = { error: '⛔', warn: '⚠', info: 'ℹ' };
const GROUPS = { 1: 'Immediate', 2: 'Very urgent', 3: 'Urgent', 4: 'Standard', 5: 'Non-urgent' };
const PIN_KEY = 'er-board:admin-pin';
const cap = (s) => s[0].toUpperCase() + s.slice(1);

let model = null;
let live = null;
const state = {
  selected: null,   // patient key
  q: '',
  draft: {},        // staged changes for the selected patient: { status, bed, triage }
  saving: false,
  error: null,
  needPin: false,
  server: null,     // { writable, pinRequired } once known
  log: [],          // admin edits already saved, for the history list
};

const selected = () => (model && state.selected ? model.patients.find((p) => p.key === state.selected) ?? null : null);
const badge = (p) => h('span', { class: `badge t${p.triage ?? 'x'}` }, p.triage !== null ? `T${p.triage}` : 'T?');

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 4000);
}

// ---------- list

function renderList() {
  const q = state.q.trim().toLowerCase();
  const patients = [...model.patients].sort(comparePriority)
    .filter((p) => !q || [p.name, p.id, p.bed, p.complaint].some((v) => v && v.toLowerCase().includes(q)));
  const rows = [];
  let group = null;
  for (const p of patients) {
    const g = p.active ? p.acuity : 'out';
    if (g !== group) {
      group = g;
      rows.push(h('div', { class: 'pgroup' }, g === 'out' ? 'Discharged' : GROUPS[g]));
    }
    rows.push(h('button', {
      type: 'button', class: `pitem${p.active ? '' : ' inactive'}`, role: 'option', 'aria-selected': String(p.key === state.selected),
      onclick: () => select(p.key),
    },
      badge(p),
      h('span', { class: 'nm' }, p.name ?? 'Name unknown'),
      h('span', { class: 'bd' }, p.bed ? bedLabel(p.bed) : '—'),
      h('span', { class: 'st' }, `${p.status ?? 'no status'}${p.flagCounts.error ? ` · ⛔ ${p.flagCounts.error} to check` : ''}`)));
  }
  if (!rows.length) rows.push(h('p', { class: 'placeholder' }, 'No patients match.'));
  $('list').replaceChildren(...rows);
}

function select(key) {
  if (key !== state.selected) Object.assign(state, { selected: key, draft: {}, error: null });
  document.body.classList.toggle('has-selection', Boolean(key));
  draw();
  $('detail').scrollTop = 0;
}

// ---------- detail

function vitalBox(p, label, keys, unit) {
  const parts = keys.map((k) => p.vitals[k]);
  let value;
  if (parts.every((v) => v.state === 'missing')) value = h('span', { class: 'nr' }, 'not recorded');
  else if (parts.some((v) => v.state === 'invalid')) value = h('span', { class: 'bad' }, '⚠ ', h('s', {}, parts.map((v) => v.raw ?? '?').join('/')));
  else {
    const alert = p.alerts.find((a) => keys.includes(a.key) || (a.key === 'bp' && keys[0] === 'bp_systolic'));
    const text = parts.map((v) => v.value ?? '?').join('/');
    value = alert ? h('span', { class: `vital ${alert.level}` }, alert.level === 'critical' ? '! ' : '', text) : text;
  }
  return h('div', { class: 'vbox' }, h('div', { class: 'k' }, `${label}${unit ? ` (${unit})` : ''}`), h('div', { class: 'v' }, value));
}

function stage(patch) {
  state.draft = { ...state.draft, ...patch };
  state.error = null;
  renderDetail();
}

function option(label, { current, staged, cls = '', sub = null, onclick, disabled }) {
  return h('button', { type: 'button', class: `opt ${cls}${current ? ' current' : ''}${staged ? ' staged' : ''}`, 'aria-pressed': String(Boolean(staged)), onclick, disabled },
    label, sub ? h('small', {}, sub) : null);
}

function renderDetail() {
  const pane = $('detail');
  const p = selected();
  document.querySelector('.savebar')?.remove();
  if (!p) {
    pane.replaceChildren(h('p', { class: 'placeholder' }, 'Select a patient to see the record and make changes.'));
    return;
  }
  const blocker = editBlocker(model, p);
  const canEdit = !blocker && state.server?.writable;
  const d = effectiveDraft(p, state.draft);
  const stagedStatus = d.status;
  const stagedBed = 'bed' in d ? d.bed : undefined;
  const stagedTriage = d.triage;

  const occupancy = (roomId) => model.patients.filter((o) => o.active && o.bed === roomId && o.key !== p.key).length;
  const flags = [...p.flags].sort((a, b) => 'error warn info'.indexOf(a.severity) - 'error warn info'.indexOf(b.severity));
  const history = state.log.filter((m) => m.type === 'patient' && m.patient.patient_id === p.id && (!m.patient.name || m.patient.name === p.name)).reverse().slice(0, 8);

  // replaceChildren would print a skipped section as the text "null", so build the list and drop the gaps.
  const sections = [
    h('button', { type: 'button', class: 'btn back', onclick: () => select(null) }, '← All patients'),
    h('div', { class: 'phead' },
      badge(p),
      h('div', {},
        h('h2', {}, p.name ?? 'Name unknown'),
        h('div', { class: 'meta' }, `${p.age !== null ? `${p.age} y` : 'age unknown'} · ${p.id ?? 'no ID'} · ${p.complaint ?? 'no complaint recorded'}`),
        h('div', { class: 'meta' }, `Bed ${p.bed ?? 'none'} · ${p.status ?? 'no status'} · waiting ${dur(p.waitMin)}`))),
    p.active ? h('p', { class: 'why' }, `Sorted as priority ${p.acuity}: ${p.acuityReasons.join('; ')}.`) : null,

    h('div', { class: 'card' },
      h('h3', {}, 'Vitals'),
      h('div', { class: 'vgrid' },
        vitalBox(p, 'HR', ['hr'], 'bpm'), vitalBox(p, 'BP', ['bp_systolic', 'bp_diastolic'], 'mmHg'),
        vitalBox(p, 'SpO2', ['spo2'], '%'), vitalBox(p, 'Temp', ['temp_f'], '°F')),
      h('p', { class: 'hint' }, p.vitalsUpdated
        ? `Taken ${hhmm(p.vitalsUpdated)}, ${dur(p.vitalsAgeMin)} before the latest data${p.vitalsStale ? `. Older than ${STALE_VITALS_MIN} minutes` : ''}. Vitals are read-only here.`
        : 'No vitals time on record. Vitals are read-only here.')),

    blocker ? h('div', { class: 'card' }, h('h3', {}, 'Editing is off for this record'), h('p', {}, blocker)) : null,
    !blocker && state.server && !state.server.writable
      ? h('div', { class: 'card' }, h('h3', {}, 'Read-only'), h('p', {}, 'This site is running without the board server, so changes cannot be saved. Start it with `npm start`, or open the admin page on the server deployment.'))
      : null,

    h('div', { class: 'card' },
      h('h3', {}, 'Status'),
      h('div', { class: 'opts' }, STATUSES.filter((s) => s !== 'discharged').map((s) => option(cap(s), {
        current: p.status === s, staged: stagedStatus === s, disabled: !canEdit, onclick: () => stage({ status: s }),
      })))),

    h('div', { class: 'card' },
      h('h3', {}, 'Bed'),
      h('div', { class: 'opts rooms' },
        option('No bed', { current: !p.bed, staged: stagedBed === null, disabled: !canEdit, sub: 'waiting area', onclick: () => stage({ bed: null }) }),
        model.rooms.map((r) => {
          const n = occupancy(r.id);
          return option(bedLabel(r.id), {
            current: p.bed === r.id, staged: stagedBed === r.id, cls: n ? '' : 'open', disabled: !canEdit,
            sub: n ? `${n} recorded` : 'open', onclick: () => stage({ bed: r.id }),
          });
        })),
      h('p', { class: 'hint' }, 'Counts are other active patients recorded in that bed.')),

    h('div', { class: 'card' },
      h('h3', {}, 'Triage level'),
      h('div', { class: 'opts triage' }, [1, 2, 3, 4, 5].map((n) => option(String(n), {
        current: p.triage === n, staged: stagedTriage === n, disabled: !canEdit, sub: GROUPS[n], onclick: () => stage({ triage: n }),
      }))),
      p.triage === null ? h('p', { class: 'hint' }, `The recorded level (${JSON.stringify(p.triageRaw) ?? 'missing'}) is not usable. Pick one to re-triage.`) : null),

    p.active ? h('div', { class: 'card' },
      h('h3', {}, 'Discharge'),
      h('div', { class: 'opts' }, option('Discharge patient', {
        cls: 'danger', staged: stagedStatus === 'discharged', disabled: !canEdit, sub: 'frees the bed', onclick: () => stage({ status: 'discharged' }),
      }))) : null,

    h('div', { class: 'card' },
      h('h3', {}, `Data flags (${flags.length})`),
      flags.length ? h('ul', { class: 'flags' }, flags.map((f) => h('li', {}, `${SEV[f.severity]} ${f.message}`))) : h('p', { class: 'meta' }, 'No data problems found on this record.')),

    history.length ? h('div', { class: 'card' },
      h('h3', {}, 'Changes made here'),
      h('ul', { class: 'history' }, history.map((m) => {
        const c = m.patient;
        const parts = [c.status !== undefined && `status → ${c.status}`, c.bed !== undefined && `bed → ${c.bed ?? 'none'}`, c.triage_level !== undefined && `triage → ${c.triage_level}`].filter(Boolean);
        return h('li', {}, `${new Date(m.entered_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}: ${parts.join(', ')}`);
      }))) : null,
  ];
  pane.replaceChildren(...sections.filter(Boolean));

  const lines = describeDraft(p, state.draft);
  if (!lines.length) return;
  const warns = draftWarnings(model, p, state.draft);
  document.body.append(h('div', { class: 'savebar', role: 'region', 'aria-label': 'Unsaved changes' },
    h('div', { class: 'what' },
      h('b', {}, `Change for ${p.name ?? p.id}`),
      lines.join(' · '),
      warns.map((w) => h('div', { class: 'warns' }, `⚠ ${w}`)),
      state.error ? h('div', { class: 'err' }, state.error) : null),
    state.needPin ? h('input', { id: 'pin', type: 'password', inputmode: 'numeric', autocomplete: 'off', placeholder: 'Admin PIN', 'aria-label': 'Admin PIN' }) : null,
    h('button', { type: 'button', class: 'btn', disabled: state.saving, onclick: () => { state.draft = {}; state.error = null; renderDetail(); } }, 'Cancel'),
    h('button', { type: 'button', class: 'btn primary', disabled: state.saving, onclick: save }, state.saving ? 'Saving…' : 'Save change')));
}

// ---------- saving

function storedPin() {
  try { return sessionStorage.getItem(PIN_KEY) ?? ''; } catch { return ''; }
}

async function save() {
  const p = selected();
  if (!p || state.saving) return;
  const typed = $('pin')?.value;
  const messages = buildMessages(model, p, state.draft);
  if (!messages.length) return;
  state.saving = true;
  state.error = null;
  renderDetail();
  try {
    const res = await fetch('api/updates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Pin': typed || storedPin() },
      body: JSON.stringify({ updates: messages }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      state.needPin = true;
      try { sessionStorage.removeItem(PIN_KEY); } catch { /* nothing stored */ }
      throw new Error(typed ? 'That PIN was not accepted.' : 'Enter the admin PIN to save.');
    }
    if (!res.ok) throw new Error(body.error ?? `The server answered ${res.status}.`);
    state.needPin = false;
    if (typed) { try { sessionStorage.setItem(PIN_KEY, typed); } catch { /* asked again next time */ } }
    state.draft = {};
    state.log = [...state.log, ...body.updates];
    state.saving = false;
    live.ingest(body.updates); // redraws this page now. Other boards get it from the feed.
    toast('Saved. Other screens update on their next check.');
  } catch (err) {
    state.saving = false;
    state.error = err.name === 'TypeError' ? 'Could not reach the server. Nothing was saved.' : err.message;
    renderDetail();
  }
}

// ---------- wiring

function draw() {
  if (!model) return;
  $('fatal').hidden = true;
  $('app').hidden = false;
  $('facility').textContent = `${model.facility} · Admin`;
  $('clock').textContent = `Data as of ${hhmm(model.referenceAt)}. ${model.summary.active} active patients.`;
  renderList();
  renderDetail();
}

function onStatus(status) {
  const notice = $('notice');
  if (status.fatal && !status.hasData) {
    $('app').hidden = true;
    $('fatal').hidden = false;
    $('fatal').replaceChildren(status.fatal.title, h('small', {}, status.fatal.detail));
    return;
  }
  notice.hidden = !status.outage;
  if (status.outage) notice.textContent = `⚠ Not updating: ${status.failing.join(' and ')} unreachable. The record shown may be out of date.`;
}

async function checkServer() {
  try {
    const res = await fetch('api/admin', { cache: 'no-store' });
    const info = res.ok ? await res.json() : null;
    state.server = info && info.writable ? info : { writable: false };
    // Ask for the PIN up front rather than after a failed save.
    state.needPin = Boolean(state.server.pinRequired) && !storedPin();
    if (state.server.writable) {
      const log = await fetch('api/updates', { cache: 'no-store' }).then((r) => r.json());
      state.log = Array.isArray(log.updates) ? log.updates : [];
    }
  } catch {
    state.server = { writable: false };
  }
  if (model) renderDetail();
}

$('search').addEventListener('input', (e) => { state.q = e.target.value; renderList(); });
live = startLive({ onModel: (m) => { model = m; draw(); }, onStatus });
checkServer();
