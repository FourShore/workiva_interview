// Starts the real server on a spare port and checks the parts that guard it:
// the PIN, the JSON-only rule, the body size limit, and the file root.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PIN = '4821';
const port = 20000 + Math.floor(Math.random() * 20000);
const base = `http://127.0.0.1:${port}`;
let server;

before(async () => {
  server = spawn(process.execPath, [fileURLToPath(new URL('../scripts/serve.js', import.meta.url)), String(port)], {
    env: { ...process.env, ADMIN_PIN: PIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'er-board-')) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((ready, fail) => {
    server.stdout.once('data', ready);
    server.once('exit', (code) => fail(new Error(`server exited early with code ${code}`)));
  });
});
after(() => server?.kill());

const edit = { type: 'patient', sent_at: '2026-07-10T09:57:00Z', patient: { patient_id: 'P-1043', triage_level: 3 } };
const post = (body, headers = {}) => fetch(`${base}/api/updates`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

test('pages and data are served, and nothing outside public/ is', async () => {
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/data/er_status_board_data.json`)).status, 200);
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/data/%2e%2e/%2e%2e/scripts/serve.js', '/%zz', '/nope.html']) {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(await res.text(), /er-status-board|createServer/, path);
  }
});

test('the admin info endpoint says a PIN is needed without revealing it', async () => {
  const info = await (await fetch(`${base}/api/admin`)).json();
  assert.equal(info.pinRequired, true);
  assert.doesNotMatch(JSON.stringify(info), new RegExp(PIN));
});

test('saving needs JSON and the right PIN', async () => {
  assert.equal((await post(edit)).status, 401);
  assert.equal((await post(edit, { 'X-Admin-Pin': '0000' })).status, 401);
  assert.equal((await post(edit, { 'X-Admin-Pin': `${PIN}0` })).status, 401);
  // A cross-site form post cannot send JSON, so anything else is refused before the PIN is even looked at.
  assert.equal((await post(JSON.stringify(edit), { 'Content-Type': 'text/plain', 'X-Admin-Pin': PIN })).status, 415);
  assert.equal((await fetch(`${base}/api/updates`, { method: 'DELETE', headers: { 'X-Admin-Pin': PIN } })).status, 404);
  assert.equal((await fetch(`${base}/data/updates.json`, { method: 'PUT', body: '{}' })).status, 405);
  const none = await (await fetch(`${base}/api/updates`)).json();
  assert.deepEqual(none.updates, []);
});

test('bad, oversized and future-dated edits are refused with the right PIN too', async () => {
  const auth = { 'X-Admin-Pin': PIN };
  assert.equal((await post('{not json', auth)).status, 400);
  assert.equal((await post({ ...edit, patient: { patient_id: 'P-1043', status: 'napping' } }, auth)).status, 422);
  assert.equal((await post({ ...edit, sent_at: '2099-01-01T00:00:00Z' }, auth)).status, 422);
  assert.equal((await post({ type: 'snapshot', sent_at: edit.sent_at, data: { patients: [] } }, auth)).status, 422);
  const big = await post({ ...edit, patient: { ...edit.patient, name: 'x'.repeat(70 * 1024) } }, auth).then((r) => r.status, () => 'dropped');
  assert.ok(big === 400 || big === 'dropped', String(big));
  assert.deepEqual((await (await fetch(`${base}/api/updates`)).json()).updates, []);
});

test('a valid edit is stored and reaches the feed every board polls', async () => {
  const res = await post(edit, { 'X-Admin-Pin': PIN });
  assert.equal(res.status, 200);
  const saved = (await res.json()).updates;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].source, 'admin');
  const feed = await (await fetch(`${base}/data/updates.json`)).json();
  assert.deepEqual(feed.updates.map((u) => u.id), [saved[0].id]);
  assert.equal(feed.updates[0].patient.triage_level, 3);
});
