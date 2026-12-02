// The board's server. No dependencies.
//
// It serves the pages in ./public and adds the one thing a static host cannot do:
// accept edits from the admin page. Edits are appended to the update feed that every
// board already polls (data/updates.json), so the wall and the desk pick them up on
// their next check.
//
// Usage: npm start   (or: node scripts/serve.js [port])
// Environment:
//   PORT        port to listen on (default 8000)
//   ADMIN_PIN   if set, saving a change requires this PIN
//   DATA_DIR    where the edit log is kept (default ./var)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdminFeed, mergeFeeds, STATUSES } from './admin-feed.js';

const root = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const dataDir = resolve(process.env.DATA_DIR ?? fileURLToPath(new URL('../var', import.meta.url)));
const port = Number(process.argv[2] ?? process.env.PORT ?? 8000);
const pin = process.env.ADMIN_PIN ?? '';
const MAX_BODY_BYTES = 64 * 1024;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const admin = createAdminFeed({ file: join(dataDir, 'admin-edits.json') });

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': types['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function pinOk(req) {
  if (!pin) return true;
  const given = Buffer.from(String(req.headers['x-admin-pin'] ?? ''));
  const want = Buffer.from(pin);
  return given.length === want.length && timingSafeEqual(given, want);
}

function readBody(req) {
  return new Promise((done, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { fail(new Error('too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

async function api(req, res, path) {
  if (path === '/api/admin' && req.method === 'GET') {
    // Tells the admin page that saving is available here, and what it may send.
    return json(res, 200, { writable: true, pinRequired: Boolean(pin), statuses: STATUSES, edits: admin.list().length });
  }
  if (path === '/api/updates' && req.method === 'GET') return json(res, 200, { updates: admin.list() });

  if (req.method !== 'POST' || path !== '/api/updates') return json(res, 404, { error: 'Not found' });
  // A browser on another site cannot set this header on a cross-site form post, so it blocks drive-by requests.
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { error: 'Send JSON.' });
  if (!pinOk(req)) return json(res, 401, { error: 'A valid admin PIN is required.', pinRequired: true });

  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return json(res, 400, { error: 'The request was not readable JSON.' });
  }
  const result = admin.add(payload);
  return json(res, result.ok ? 200 : 422, result.ok ? result : { error: result.error });
}

createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (path.startsWith('/api/')) return await api(req, res, path);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      return res.end('Method not allowed');
    }
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(root, path));
    if (file !== root && !file.startsWith(root + sep)) throw new Error('outside root');
    let body = await readFile(file);
    if (path === '/data/updates.json' && admin.list().length) {
      // The feed file plus the admin edits, so boards need no second source.
      let fileFeed = null;
      try { fileFeed = JSON.parse(body.toString('utf8')); } catch { /* unreadable feed file: serve the edits alone */ }
      body = Buffer.from(JSON.stringify(mergeFeeds(fileFeed, admin.list())));
    }
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }
}).listen(port, () => console.log(`ER status board running at http://localhost:${port}${pin ? ' (admin PIN required to save)' : ''}`));
