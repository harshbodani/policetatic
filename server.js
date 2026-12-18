const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('./lib/db');
const C = require('./lib/crypto');
const { api, statusOf, start, stop } = require('./lib/api');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

// Merge i18n/*.json (common.json, web.json, mobile.json) into { en: {...}, hi: {...}, gu: {...} }
function loadStrings() {
  const out = { en: {}, hi: {}, gu: {} };
  const dir = path.join(__dirname, 'i18n');
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort() : [])
    for (const [lang, map] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))) Object.assign(out[lang] ||= {}, map);
  return JSON.stringify(out);
}
const STRINGS = loadStrings();

const PAGE_CSP = [
  "default-src 'self'", "img-src 'self' data: blob: https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "media-src 'self' blob:", "style-src 'self' 'unsafe-inline'", "connect-src 'self'", "worker-src 'self'",
  "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

function secure(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin'); // OpenStreetMap tiles need a referrer
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(self), microphone=(self)');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  const https = process.env.COOKIE_SECURE === '1' || req.socket.encrypted || (process.env.TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

async function serveStatic(url, res) {
  if (url.pathname === '/i18n.json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(STRINGS);
  }
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC, rel);
  const type = TYPES[path.extname(file)];
  if (!type || !file.startsWith(PUBLIC + path.sep)) { res.writeHead(404); return res.end('Not found'); }
  let data;
  try { data = await fs.promises.readFile(file); } catch { res.writeHead(404); return res.end('Not found'); }
  res.writeHead(200, {
    'Content-Type': type + (type.startsWith('image/') ? '' : '; charset=utf-8'), 'Content-Security-Policy': PAGE_CSP,
    'Cache-Control': rel.startsWith('vendor/') ? 'public, max-age=86400' : 'no-cache',
    ETag: '"' + crypto.createHash('sha1').update(data).digest('hex') + '"',
  });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  try {
    secure(req, res);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/healthz') {
      await db.one('SELECT 1');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end('ok');
    }
    if (url.pathname.startsWith('/api/')) {
      res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      return await api(req, res, url);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('Method not allowed'); }
    await serveStatic(url, res);
  } catch (e) {
    const [status, message] = statusOf(e);
    if (status === 500) console.error(e);
    if (res.headersSent) return res.end();
    // After a 413 the rest of the upload is unread, so end the connection once the answer is sent.
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...(status === 413 ? { Connection: 'close' } : {}) });
    res.end(JSON.stringify({ error: message }));
  }
});

async function init() {
  await db.migrate();
  if (!await db.one('SELECT id FROM users')) {
    const pw = crypto.randomBytes(6).toString('base64url');
    await db.run('INSERT INTO users(badge,name,role,pass) VALUES(?,?,?,?)', 'SUP001', 'Administrator', 'admin', await C.hash(pw));
    console.log(`\nFirst run. Admin login: SUP001 / ${pw}  (shown only once)\n`);
  }
  await start();
}

const PORT = process.env.PORT || 3000;
init()
  .then(() => server.listen(PORT, () => console.log('Policetatic running at http://localhost:' + PORT)))
  .catch(e => { console.error('Startup error:', e.message); process.exit(1); });

async function shutdown() {
  server.close();
  server.closeAllConnections?.();
  await stop();
  await db.pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
