// Wall view: a single, non-interactive screen meant to be read from across the room.
// It shows only what changes a decision at a glance. Everything else lives in detail.html.
import { normalize, STALE_VITALS_MIN } from './normalize.js';
import { hhmm, dur, shortName, statusText, tags, bedLabel } from './wall-format.js';

const DATA_URL = 'data/er_status_board_data.json';
const REFRESH_MS = 60_000; // re-read the feed
const FETCH_TIMEOUT_MS = 15_000; // a stalled request counts as a lost connection
const PAGE_MS = 12_000;    // rotate pages when a list does not fit
const P1_PAGE = 10;
const P2_PAGE = 24;

const $ = (id) => document.getElementById(id);
function h(tag, cls, ...children) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

function bedEl(p) {
  if (!p.bed) return h('div', 'bed none', 'No bed');
  const shared = p.flags.some((f) => f.code === 'BED_CONFLICT');
  const el = h('div', 'bed', bedLabel(p.bed), shared ? h('span', 'flagmark', '⚠') : null);
  if (shared) el.title = 'More than one patient is recorded in this bed';
  return el;
}

function p1Row(p) {
  const t = tags(p).slice(0, 2);
  return h('div', 'row',
    bedEl(p),
    h('div', 'who', shortName(p.name), h('small', '', p.age !== null ? `${p.age} y` : 'age ?')),
    h('div', 'what', p.complaint ?? 'No complaint recorded',
      h('small', '', h('span', 'txt', statusText(p)), t.map((x) => h('span', `tag ${x.kind}`, x.text)))),
    h('div', 'wait', dur(p.waitMin)));
}

function p2Tile(p) {
  const t = tags(p)[0];
  return h('div', 'tile',
    bedEl(p),
    h('div', 'who', shortName(p.name)),
    h('div', `sub${t ? ` ${t.kind}` : ''}`, t ? t.text : statusText(p)));
}

/** Shows one page of a list and rotates when there is more than one page. */
function pager(listEl, dotsEl, pageSize, render) {
  let items = [];
  let page = 0;
  const draw = () => {
    const pages = Math.max(1, Math.ceil(items.length / pageSize));
    page %= pages;
    const slice = items.slice(page * pageSize, (page + 1) * pageSize);
    listEl.replaceChildren(...(slice.length ? slice.map(render) : [h('div', 'empty', 'None right now')]));
    // When a list is paged, say so in words: some patients are off screen right now.
    dotsEl.replaceChildren(...(pages > 1
      ? [h('span', 'pagetext', `Page ${page + 1} of ${pages}`), ...Array.from({ length: pages }, (_, i) => h('i', i === page ? 'on' : ''))]
      : []));
  };
  setInterval(() => { page += 1; draw(); }, PAGE_MS);
  return (next) => { items = next; draw(); };
}

const setP1 = pager($('p1-rows'), $('p1-pager'), P1_PAGE, p1Row);
const setP2 = pager($('p2-tiles'), $('p2-pager'), P2_PAGE, p2Tile);

function kpi(cls, n, label, sub) {
  return h('div', `kpi ${cls}`, h('div', 'n', n), h('div', 'l', label), sub ? h('div', 's', sub) : null);
}

function render(model) {
  const s = model.summary;
  const active = model.patients.filter((p) => p.active);
  const at = (n) => active.filter((p) => p.acuity === n);

  $('facility').textContent = model.facility;
  $('asof').textContent = hhmm(model.referenceAt);
  const sys = $('system');
  sys.hidden = false;
  sys.className = `system${model.isLive ? ' live' : ''}`;
  sys.textContent = model.isLive ? model.systemStatus : `⚠ ${model.systemStatus.split(' - ')[0]} · snapshot, verify at bedside`;

  const open = model.rooms.filter((r) => r.status === 'available' && !r.claimants.length && !r.occupiedBy).map((r) => bedLabel(r.id));
  $('kpis').replaceChildren(
    kpi('k1', at(1).length, 'Immediate'),
    kpi('k2', at(2).length, 'Very urgent'),
    kpi('', s.active, 'In department'),
    kpi('kw', s.waiting, 'Waiting', 'for bed or triage'),
    kpi('kw', s.vitalsOverdue, 'Vitals overdue', `older than ${STALE_VITALS_MIN} min`),
    kpi('kg', s.roomsOpen, 'Rooms open', open.join(' · ') || 'None'),
  );
  $('check').textContent = `⚠ ${s.recordsWithErrors} records to check`;

  $('p1-count').textContent = at(1).length;
  $('p2-count').textContent = at(2).length;
  setP1(at(1));
  setP2(at(2));
  $('lower').replaceChildren(
    h('div', 'l3', 'Urgent', h('b', '', at(3).length)),
    h('div', 'l4', 'Standard', h('b', '', at(4).length)),
    h('div', 'l5', 'Non-urgent', h('b', '', at(5).length)),
  );
}

function fatal(title, detail) {
  $('app').hidden = true;
  $('fatal').hidden = false;
  $('fatal').replaceChildren(title, h('small', '', detail));
}

function showSystem(cls, text) {
  const sys = $('system');
  sys.hidden = false;
  sys.className = `system ${cls}`;
  sys.textContent = text;
}

let loadedOnce = false;
async function load() {
  // 1. Fetch and parse. A failure here is a connection or feed problem.
  let raw;
  // AbortController rather than AbortSignal.timeout, which older kiosk and smart-TV browsers lack.
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(DATA_URL, { cache: 'no-store', signal: abort.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    raw = await res.json();
    clearTimeout(timer);
  } catch (err) {
    clearTimeout(timer);
    if (abort.signal.aborted) err = new Error(`no response after ${FETCH_TIMEOUT_MS / 1000} s`);
    if (!loadedOnce) fatal('The status board cannot load patient data. Use the downtime procedure.', `Technical detail: ${err.message}`);
    // Keep the last good picture on screen, but say loudly that it is no longer updating.
    else showSystem('lost', '⚠ CONNECTION LOST · board is not updating');
    return;
  }

  // 2. Normalize and draw. A failure here is a bug in the board, not the network, so it gets its own message.
  try {
    const model = normalize(raw);
    if (!model.patients.length) {
      fatal('The data feed contains no readable patients. Do not treat this as an empty department.', model.datasetFlags.map((f) => f.message).join(' '));
      return;
    }
    $('fatal').hidden = true;
    $('app').hidden = false;
    render(model);
    loadedOnce = true;
  } catch (err) {
    console.error(err);
    fatal('The status board hit a display error and may be incomplete. Use the detail view or the downtime procedure.', `Technical detail: ${err.message}`);
  }
}

// Each load is scheduled only after the previous one settles, so requests never overlap or land out of order.
// The finally keeps the board refreshing even if a load fails in a way nobody expected.
async function loop() {
  try {
    await load();
  } finally {
    setTimeout(loop, REFRESH_MS);
  }
}
loop().catch((err) => console.error(err));
