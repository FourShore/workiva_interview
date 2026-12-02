// Live data wiring shared by the wall view and the detail view.
//
// Owns the store, the copy saved in this browser, the polled sources and the demo player.
// A view passes two callbacks: onModel(model) when there is a board to draw, and
// onStatus(status) whenever source health changes. Fetching never blocks or breaks drawing.
import { createStore, ingest, buildModel, serializeStore, restoreStore } from './ingest.js';
import { pollSource, playScript, healthOf } from './feed.js';

// Both files are polled, so replacing either one reaches open boards without a reload.
// To read a real feed on another host, change FEED_URL here (that host must allow cross-origin requests).
export const DATA_URL = 'data/er_status_board_data.json';
export const FEED_URL = 'data/updates.json';
export const SIM_URL = 'data/sim_updates.json';
export const POLL_MS = 15000;
const CACHE_KEY = 'er-board:last-known-good:v1';
const STATUS_TICK_MS = 30000; // keeps "unreachable for" counting between checks

export function startLive({ onModel, onStatus }) {
  const params = new URLSearchParams(location.search);
  const sim = params.has('sim');
  const sources = [];
  let store = createStore();
  let model = null;
  let restoredAt = null; // set when the board was started from the copy saved in this browser
  let simNote = null;
  let simError = null;

  const hasData = () => Boolean(model && model.patients.length);

  function status() {
    const okTimes = sources.map((s) => s.lastOkAt).filter(Boolean);
    const down = sources.filter((s) => healthOf(s) === 'down');
    const neverReached = sources.length > 0 && !okTimes.length && sources.every((s) => s.failures > 0);
    const failing = down.length ? down : neverReached ? sources : [];
    const snapshot = sources[0];
    let fatal = null;
    if (simError) {
      fatal = { title: 'The demo feed could not be loaded.', detail: `Technical detail: ${simError}` };
    } else if (!hasData() && snapshot && snapshot.failures > 0) {
      // With nothing saved and nothing reachable there is no board to show. Retries continue in the background.
      fatal = { title: 'The status board cannot load patient data. Use the downtime procedure.', detail: `Technical detail: ${snapshot.error}. Retrying automatically.` };
    } else if (!hasData() && snapshot && snapshot.lastOkAt) {
      fatal = {
        title: 'The data feed contains no readable patients. Do not treat this as an empty department.',
        detail: (model ? model.issues : []).filter((i) => i.scope !== 'patient').map((i) => i.message).join(' '),
      };
    }
    return {
      sim,
      simNote,
      sources: sources.map((s) => ({ name: s.name, health: healthOf(s), lastOkAt: s.lastOkAt, error: s.error })),
      outage: hasData() && failing.length > 0,
      failing: failing.map((s) => s.name),
      since: failing.length ? Math.min(...failing.map((s) => s.downSince || Date.now())) : null,
      lastOkAt: okTimes.length ? Math.max(...okTimes) : null,
      // Only relevant until a source answers. After that the screen shows checked data again.
      restoredAt: okTimes.length ? null : restoredAt,
      hasData: hasData(),
      feed: model ? model.feed : null,
      dataAt: model ? model.referenceAt : null,
      fatal,
    };
  }
  const emitStatus = () => onStatus(status());

  function refresh() {
    model = buildModel(store);
    if (hasData()) onModel(model);
  }

  /** Keeps the last good data in this browser so a reload during an outage still shows the board. */
  function save() {
    if (sim || !store.base) return;
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ savedAt: Date.now(), store: serializeStore(store) }));
    } catch (err) { /* storage full or blocked: the board still works, it just cannot survive a reload offline */ }
  }

  function restore() {
    if (sim) return;
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_KEY));
      const s = saved && restoreStore(saved.store);
      if (!s) return;
      store = s;
      restoredAt = saved.savedAt;
      refresh();
    } catch (err) { /* nothing usable saved */ }
  }

  /** Single entry point for new data, whatever the source. Never throws. */
  function accept(payload) {
    let result;
    try {
      result = ingest(store, payload);
      if (result.accepted || result.rejected) {
        refresh();
        save();
      }
    } catch (err) {
      console.error('Ingest failed', err);
      result = { received: 0, accepted: 0, duplicates: 0, rejected: 1, snapshot: false, error: err.message };
    }
    return result;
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
      } catch (err) { /* keep the default */ }
    }
    for (const [name, url] of [['Snapshot file', DATA_URL], ['Update feed', feedUrl]]) {
      const poller = pollSource({ name, url, intervalMs, onPayload: accept, onStatus: emitStatus });
      sources.push(poller.source);
      poller.start();
    }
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
          simNote = `Step ${n} of ${total}: ${msg.note || msg.type}`;
          emitStatus();
        },
        onDone: () => { simNote = 'Script finished. Reload to play it again'; emitStatus(); },
      });
    } catch (err) {
      simError = err.message;
    }
    emitStatus();
  }

  restore();
  if (sim) startSimulation();
  else startSources();
  emitStatus();
  setInterval(emitStatus, STATUS_TICK_MS);

  // Caches the page itself so the board still opens after a reload with no network.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  const api = { ingest: (payload) => { const r = accept(payload); emitStatus(); return r; } };
  window.erBoard = api; // lets another script or the console push data in: erBoard.ingest({ type: 'vitals', ... })
  return api;
}
