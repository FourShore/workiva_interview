// Sources for the ingest layer. Everything here only fetches and hands payloads on,
// so a failing source can never take the board down. It retries with backoff and
// reports its own health instead.

/** After this many failed checks in a row a source is reported as down. */
export const DOWN_AFTER_FAILURES = 3;
const MAX_BACKOFF_MS = 120000;
/** A request with no answer after this long counts as a failed check. */
export const FETCH_TIMEOUT_MS = 15000;

export function healthOf(source) {
  if (source.failures >= DOWN_AFTER_FAILURES) return 'down';
  if (source.failures > 0) return 'degraded';
  return source.lastOkAt === null ? 'pending' : 'up';
}

/**
 * Polls one URL. Calls onPayload(json) only when the content changed, and
 * onStatus(source) after every check. Returns { source, checkNow, stop }.
 */
export function pollSource({ name, url, intervalMs, onPayload, onStatus, fetchImpl = fetch, setTimer = setTimeout }) {
  const source = { name, url, failures: 0, lastOkAt: null, lastChangeAt: null, downSince: null, error: null, nextCheckMs: intervalMs };
  let lastText = null;
  let timer = null;
  let stopped = false;

  async function check() {
    // AbortController rather than AbortSignal.timeout, which older kiosk and smart-TV browsers lack.
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(url, { cache: 'no-store', signal: abort.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      clearTimeout(timeout);
      const changed = text !== lastText;
      const payload = changed ? JSON.parse(text) : null; // unreadable JSON counts as a failed check
      source.failures = 0;
      source.error = null;
      source.downSince = null;
      source.lastOkAt = Date.now();
      source.nextCheckMs = intervalMs;
      if (changed) {
        lastText = text;
        source.lastChangeAt = source.lastOkAt;
        onPayload(payload, source);
      }
    } catch (err) {
      clearTimeout(timeout);
      source.failures += 1;
      source.error = abort.signal.aborted ? `no response after ${FETCH_TIMEOUT_MS / 1000} s` : err.message;
      if (source.downSince === null) source.downSince = Date.now();
      source.nextCheckMs = Math.min(intervalMs * 2 ** source.failures, MAX_BACKOFF_MS);
    }
    if (onStatus) onStatus(source);
    if (!stopped) timer = setTimer(check, source.nextCheckMs);
  }

  return {
    source,
    start: check,
    checkNow: () => { clearTimeout(timer); return check(); },
    stop: () => { stopped = true; clearTimeout(timer); },
  };
}

/** Plays a list of messages one at a time. Used for the demo feed. */
export function playScript(messages, { intervalMs, onPayload, onDone, setTimer = setTimeout }) {
  let i = 0;
  let stopped = false;
  const step = () => {
    if (stopped) return;
    if (i >= messages.length) { if (onDone) onDone(); return; }
    onPayload(messages[i], i + 1, messages.length);
    i += 1;
    setTimer(step, intervalMs);
  };
  setTimer(step, intervalMs);
  return { stop: () => { stopped = true; } };
}
