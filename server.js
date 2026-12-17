const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');

const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DIR, { recursive: true });
const keyFile = path.join(DIR, 'secret.key');
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
const KEY = fs.readFileSync(keyFile);

const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgres://ebeat:ebeat@localhost:5432/ebeat' });
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, badge TEXT UNIQUE, name TEXT, role TEXT, pass TEXT);
CREATE TABLE IF NOT EXISTS attendance(id SERIAL PRIMARY KEY, user_id INTEGER, check_in TEXT, check_out TEXT, in_loc TEXT, out_loc TEXT);
CREATE TABLE IF NOT EXISTS reports(id SERIAL PRIMARY KEY, user_id INTEGER, type TEXT, created TEXT, details TEXT, loc TEXT);
CREATE TABLE IF NOT EXISTS alerts(id SERIAL PRIMARY KEY, user_id INTEGER, created TEXT, loc TEXT, resolved TEXT);
CREATE TABLE IF NOT EXISTS tasks(id SERIAL PRIMARY KEY, user_id INTEGER, created TEXT, note TEXT, done TEXT);
CREATE TABLE IF NOT EXISTS disabled(user_id INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS sent(key TEXT PRIMARY KEY);
`;
const run = (sql, ...a) => { let i = 0; return pool.query(sql.replace(/\?/g, () => '$' + ++i), a); };
const q = async (sql, ...a) => (await run(sql, ...a)).rows;
const one = async (sql, ...a) => (await q(sql, ...a))[0];

// AES-256-GCM for report text and locations
function enc(text) {
  if (!text) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function dec(data) {
  if (!data) return '';
  const b = Buffer.from(data, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}
function hash(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
const verify = (pw, stored) =>
  crypto.timingSafeEqual(Buffer.from(hash(pw, stored.split(':')[0])), Buffer.from(stored));
const addUser = async (badge, name, role, pw) =>
  await run('INSERT INTO users(badge,name,role,pass) VALUES(?,?,?,?)', badge, name, role, hash(pw));

const sessions = new Map();
const fails = new Map();
const streams = new Set();
const notify = () => streams.forEach(s => s.write('data: change\n\n'));
const TYPES = ['Patrol', 'Incident', 'Investigation', 'Public interaction', 'Other'];
const now = () => new Date().toISOString();

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (ok, msg, status = 400) => { if (!ok) throw new Fail(status, msg); };

async function body(req) {
  need((req.headers['content-type'] || '').startsWith('application/json'), 'JSON required', 415);
  let s = '';
  for await (const chunk of req) { s += chunk; need(s.length < 10000, 'Too large', 413); }
  try { return JSON.parse(s || '{}') || {}; } catch { throw new Fail(400, 'Bad JSON'); }
}

async function records(p) {
  const from = p.get('from') || '0000', to = p.get('to') || '9999';
  const officer = p.get('officer') || '', type = p.get('type') || '';
  const attendance = (await q(`SELECT u.name,u.badge,a.* FROM attendance a JOIN users u ON u.id=a.user_id
    WHERE check_in BETWEEN ? AND ? AND (?::text='' OR u.badge=?) ORDER BY check_in DESC`, from, to, officer, officer))
    .map(a => ({ ...a, in_loc: dec(a.in_loc), out_loc: dec(a.out_loc) }));
  const reports = (await q(`SELECT u.name,u.badge,r.* FROM reports r JOIN users u ON u.id=r.user_id
    WHERE created BETWEEN ? AND ? AND (?::text='' OR u.badge=?) AND (?::text='' OR type=?) ORDER BY created DESC`,
    from, to, officer, officer, type, type))
    .map(r => ({ ...r, details: dec(r.details), loc: dec(r.loc) }));
  return { attendance, reports };
}

const tasks = async id => (await q(`SELECT t.*,u.name FROM tasks t JOIN users u ON u.id=t.user_id
  WHERE (?::int IS NULL OR t.user_id=?) ORDER BY done IS NOT NULL, t.id DESC LIMIT 50`, id, id)).map(t => ({ ...t, note: dec(t.note) }));
const officerBy = async badge => {
  const u = await one("SELECT id FROM users WHERE badge=? AND role='officer'", String(badge || ''));
  need(u, 'Officer not found', 404);
  return u;
};

const cell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // block spreadsheet formulas
  return '"' + s.replaceAll('"', '""') + '"';
};

async function api(req, res, url) {
  const send = (data, status = 200, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(data));
  };
  const route = req.method + ' ' + url.pathname;
  const sid = /(?:^|; )sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  const session = sessions.get(sid);
  const user = session && session.expires > Date.now() ? session.user : null;

  if (route === 'POST /api/login') {
    const { badge, password } = await body(req);
    const k = String(badge).toUpperCase();
    let f = fails.get(k);
    if (!f || f.until < Date.now()) f = { n: 0, until: Date.now() + 15 * 60000 };
    need(f.n < 5, 'Too many attempts. Try again in 15 minutes.', 429);
    const u = await one('SELECT * FROM users WHERE badge=?', k);
    if (!u || !verify(String(password), u.pass) || await one('SELECT 1 FROM disabled WHERE user_id=?', u.id)) {
      f.n++; fails.set(k, f);
      throw new Fail(401, 'Wrong badge number or password');
    }
    fails.delete(k);
    const id = crypto.randomBytes(32).toString('base64url');
    sessions.set(id, { user: { id: u.id, badge: u.badge, name: u.name, role: u.role }, expires: Date.now() + 12 * 3600000 });
    return send({ ok: true }, 200, { 'Set-Cookie': `sid=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200` });
  }

  need(user, 'Please log in', 401);
  const boss = () => need(user.role === 'supervisor', 'Supervisors only', 403);
  const open = async () => await one('SELECT * FROM attendance WHERE user_id=? AND check_out IS NULL', user.id);

  if (route === 'GET /api/me') {
    const mine = await records(new URLSearchParams({ officer: user.badge }));
    return send({ user, types: TYPES, onDuty: !!await open(), reports: mine.reports.slice(0, 10), tasks: await tasks(user.id) });
  }
  if (route === 'POST /api/logout') { await body(req); sessions.delete(sid); return send({ ok: true }); }
  if (route === 'POST /api/attendance') {
    const { loc } = await body(req);
    const a = await open(), where = enc(String(loc || '').slice(0, 60));
    if (a) await run('UPDATE attendance SET check_out=?, out_loc=? WHERE id=?', now(), where, a.id);
    else await run('INSERT INTO attendance(user_id,check_in,in_loc) VALUES(?,?,?)', user.id, now(), where);
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/reports') {
    const { type, details, loc, at, key } = await body(req);
    const text = String(details || '').trim(), id = user.id + ':' + String(key || crypto.randomUUID());
    if (await one('SELECT 1 FROM sent WHERE key=?', id)) return send({ ok: true });
    const t = at ? new Date(at) : new Date();
    need(t <= Date.now() + 300000 && t > Date.now() - 7 * 86400000, 'Invalid report time');
    const time = t.toISOString();
    need(await one('SELECT 1 FROM attendance WHERE user_id=? AND check_in<=? AND (check_out IS NULL OR check_out>=?)',
      user.id, time, time), 'Check in before filing a report');
    need(TYPES.includes(type) && text && text.length <= 4000, 'Choose a type and enter details');
    await run('INSERT INTO reports(user_id,type,created,details,loc) VALUES(?,?,?,?,?)',
      user.id, type, time, enc(text), enc(String(loc || '').slice(0, 60)));
    await run('INSERT INTO sent(key) VALUES(?)', id);
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/sos') {
    const { loc } = await body(req);
    await run('INSERT INTO alerts(user_id,created,loc) VALUES(?,?,?)', user.id, now(), enc(String(loc || '').slice(0, 60)));
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/tasks/done') {
    const { id } = await body(req);
    await run('UPDATE tasks SET done=? WHERE id=? AND user_id=?', now(), Number(id), user.id);
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/password') {
    const { current, next } = await body(req);
    need(verify(String(current), (await one('SELECT pass FROM users WHERE id=?', user.id)).pass), 'Current password is wrong');
    need(String(next || '').length >= 8, 'New password needs 8+ characters');
    await run('UPDATE users SET pass=? WHERE id=?', hash(String(next)), user.id);
    for (const [k, v] of sessions) if (k !== sid && v.user.id === user.id) sessions.delete(k);
    return send({ ok: true });
  }

  boss();
  if (route === 'GET /api/dashboard') {
    return send({
      ...await records(url.searchParams),
      officers: await q("SELECT badge,name,EXISTS(SELECT 1 FROM disabled WHERE user_id=users.id) AS off FROM users WHERE role='officer' ORDER BY name"),
      alerts: (await q('SELECT a.*,u.name,u.badge FROM alerts a JOIN users u ON u.id=a.user_id WHERE resolved IS NULL ORDER BY a.id DESC'))
        .map(a => ({ ...a, loc: dec(a.loc) })),
      tasks: await tasks(null),
      onDuty: (await one('SELECT COUNT(*)::int AS n FROM attendance WHERE check_out IS NULL')).n,
    });
  }
  if (route === 'POST /api/officers') {
    const { badge, name, password } = await body(req);
    const k = String(badge || '').trim().toUpperCase(), n = String(name || '').trim();
    need(k && n && String(password || '').length >= 8, 'Badge, name and 8+ character password required');
    need(!await one('SELECT id FROM users WHERE badge=?', k), 'Badge already exists');
    await addUser(k, n, 'officer', String(password));
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/tasks') {
    const { badge, note } = await body(req);
    const text = String(note || '').trim();
    need(text && text.length <= 500, 'Enter the beat or task');
    await run('INSERT INTO tasks(user_id,created,note) VALUES(?,?,?)', (await officerBy(badge)).id, now(), enc(text));
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/alerts/resolve') {
    const { id } = await body(req);
    await run('UPDATE alerts SET resolved=? WHERE id=?', now(), Number(id));
    notify();
    return send({ ok: true });
  }
  if (route === 'POST /api/officers/toggle' || route === 'POST /api/officers/reset') {
    const { badge, password } = await body(req);
    const { id } = await officerBy(badge);
    if (url.pathname.endsWith('reset')) {
      need(String(password || '').length >= 8, 'Password needs 8+ characters');
      await run('UPDATE users SET pass=? WHERE id=?', hash(String(password)), id);
      fails.delete(String(badge));
    } else if (!(await run('DELETE FROM disabled WHERE user_id=?', id)).rowCount) await run('INSERT INTO disabled VALUES(?)', id);
    for (const [k, v] of sessions) if (v.user.id === id) sessions.delete(k);
    notify();
    return send({ ok: true });
  }
  if (route === 'GET /api/export.csv') {
    const { attendance, reports } = await records(url.searchParams);
    const rows = [['Kind', 'Badge', 'Name', 'Start (UTC)', 'End (UTC)', 'Type', 'Details', 'Location'],
      ...attendance.map(a => ['Attendance', a.badge, a.name, a.check_in, a.check_out, '', '', a.in_loc]),
      ...reports.map(r => ['Report', r.badge, r.name, r.created, '', r.type, r.details, r.loc])];
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="ebeat-report.csv"' });
    return res.end('\ufeff' + rows.map(r => r.map(cell).join(',')).join('\r\n'));
  }
  if (route === 'GET /api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write(': connected\n\n');
    streams.add(res);
    return req.on('close', () => streams.delete(res));
  }
  throw new Fail(404, 'Not found');
}

const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'],
  '/sw.js': ['sw.js', 'text/javascript'], '/manifest.json': ['manifest.json', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'] };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const file = FILES[url.pathname];
    if (!file) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': file[1] + '; charset=utf-8', 'Content-Security-Policy': "default-src 'self'" });
    res.end(fs.readFileSync(path.join(__dirname, 'public', file[0])));
  } catch (e) {
    if (!e.status) console.error(e);
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.status ? e.message : 'Server error' }));
  }
});

async function init() {
  await pool.query(SCHEMA);
  if (!await one('SELECT id FROM users')) {
  const pw = crypto.randomBytes(6).toString('base64url');
  await addUser('SUP001', 'Supervisor', 'supervisor', pw);
  console.log(`\nFirst run. Supervisor login: SUP001 / ${pw}  (shown only once)\n`);
}
}
init().then(() => server.listen(process.env.PORT || 3000, () => console.log('Policetatic running at http://localhost:' + (process.env.PORT || 3000))))
  .catch(e => { console.error('Database error:', e.message); process.exit(1); });
