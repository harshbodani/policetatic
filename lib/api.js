const crypto = require('node:crypto');
const { Client } = require('pg');
const { pool, run, q, one, tx, URL: DB_URL } = require('./db');
const C = require('./crypto');
const { parseLoc, zoneFlag } = require('./geo');
const push = require('./push');
const { csvLine, pdf } = require('./export');

const TZ = process.env.APP_TZ || 'Asia/Kolkata'; // day boundaries for date filters and charts
const TYPES = ['Patrol', 'Incident', 'Investigation', 'Public interaction', 'Other'];
const ROLES = ['officer', 'supervisor', 'admin'];
const PRIORITIES = ['low', 'normal', 'high'];
const RECUR = ['none', 'daily', 'weekly'];
const MAX_FILE = 5 * 1024 * 1024, MAX_FILES = 5;
const IMAGE_SIGS = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/gif': [0x47, 0x49, 0x46],
  'image/webp': [0x52, 0x49, 0x46, 0x46] };
const AUDIO = ['audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/wav', 'audio/x-wav', 'video/webm'];
const LOCK = { sos: u => u * 2, duty: u => u * 2 + 1 };

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const need = (ok, msg, status = 400) => { if (!ok) throw new Fail(status, msg); };

// ---------- input helpers ----------
const str = (v, max, name = 'Text') => { const s = String(v ?? '').trim(); need(s.length <= max, `${name} is too long`); return s; };
const int = (v, name = 'id') => { const n = Number(v); need(Number.isSafeInteger(n) && n > 0 && n < 2147483647, `Invalid ${name}`); return n; };
const num = (v, min, max, name) => { const n = Number(v); need(v !== '' && v != null && Number.isFinite(n) && n >= min && n <= max, `Invalid ${name}`); return n; };
const locOf = v => { const s = String(v ?? '').trim().slice(0, 60); need(!s || parseLoc(s), 'Invalid location'); return s; };
const when = (v, name) => { const d = new Date(v); need(!isNaN(d), `Invalid ${name}`); return d; };
const D = v => { try { return C.dec(v); } catch { return '[unreadable: wrong encryption key]'; } };

async function body(req, max = 20000) {
  need((req.headers['content-type'] || '').startsWith('application/json'), 'JSON required', 415);
  const parts = [];
  let n = 0;
  for await (const chunk of req) { n += chunk.length; need(n <= max, 'Too large', 413); parts.push(chunk); }
  try {
    const v = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { throw new Fail(400, 'Bad JSON'); }
}

// ---------- realtime ----------
const streams = new Set();
const notify = (station, type = 'change', extra = {}) =>
  pool.query("SELECT pg_notify('ebeat', $1)", [JSON.stringify({ s: station, t: type, ...extra })]).catch(() => {});
function broadcast(m) {
  const data = `data: ${JSON.stringify({ type: m.t, id: m.id })}\n\n`;
  for (const s of streams) if (s.user.role === 'admin' || s.user.station_id === m.s) s.res.write(data);
}
let listener, stopping = false;
async function listen() {
  if (stopping) return;
  const c = new Client({ connectionString: DB_URL });
  const retry = () => { c.removeAllListeners(); c.end().catch(() => {}); if (!stopping) setTimeout(listen, 2000).unref(); };
  c.on('notification', m => { try { broadcast(JSON.parse(m.payload)); } catch { /* ignore */ } });
  c.on('error', retry);
  c.on('end', retry);
  try { await c.connect(); await c.query('LISTEN ebeat'); listener = c; } catch { retry(); }
}

const audit = (user, action, target, detail) =>
  run('INSERT INTO audit(actor_id,actor,action,target,detail) VALUES(?,?,?,?,?)', user?.id ?? null, user?.badge ?? null, action, target ?? null, detail ?? null)
    .catch(e => console.error('audit failed:', e.message));

// ---------- queries shared by several routes ----------
async function range(p) {
  const conv = async (v, end) => {
    if (!v) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) // a plain date means that whole day in APP_TZ
      return (await one('SELECT ((?::date + ?::int)::timestamp AT TIME ZONE ?) AS t', v, end ? 1 : 0, TZ)).t;
    const d = when(v, 'date');
    return end ? new Date(+d + 1) : d;
  };
  return { from: await conv(p.get('from'), false), to: await conv(p.get('to'), true) };
}
// st = 0 means every station (admins)
const stationOf = (user, p) => (user.role === 'admin' ? Number(p?.get('station')) || 0 : user.station_id);
const filters = async (p, st) => ({ ...(await range(p)), officer: p.get('officer') || '', type: p.get('type') || '', st });

const A_WHERE = `(?::timestamptz IS NULL OR a.check_in>=?) AND (?::timestamptz IS NULL OR a.check_in<?)
  AND (?::text='' OR u.badge=?) AND (?::int=0 OR u.station_id=?)`;
const R_WHERE = A_WHERE.replaceAll('a.check_in', 'r.created') + " AND (?::text='' OR r.type=?)";
const aArgs = f => [f.from, f.from, f.to, f.to, f.officer, f.officer, f.st, f.st];
const rArgs = f => [...aArgs(f), f.type, f.type];

const attendanceRows = async (f, limit, offset) => (await q(
  `SELECT u.name,u.badge,a.id,a.check_in,a.check_out,a.in_loc,a.out_loc,a.flag FROM attendance a JOIN users u ON u.id=a.user_id
   WHERE ${A_WHERE} ORDER BY a.check_in DESC, a.id DESC LIMIT ? OFFSET ?`, ...aArgs(f), limit, offset))
  .map(a => ({ ...a, in_loc: D(a.in_loc), out_loc: D(a.out_loc) }));

async function reportRows(f, limit, offset, files = true) {
  const rows = (await q(
    `SELECT u.name,u.badge,r.id,r.type,r.created,r.details,r.loc FROM reports r JOIN users u ON u.id=r.user_id
     WHERE ${R_WHERE} ORDER BY r.created DESC, r.id DESC LIMIT ? OFFSET ?`, ...rArgs(f), limit, offset))
    .map(r => ({ ...r, details: D(r.details), loc: D(r.loc), attachments: [] }));
  if (files && rows.length) {
    const byId = new Map(rows.map(r => [r.id, r]));
    for (const a of await q('SELECT id,report_id,name,mime,size FROM attachments WHERE report_id = ANY(?::int[]) ORDER BY id', rows.map(r => r.id)))
      byId.get(a.report_id).attachments.push({ id: a.id, name: a.name, mime: a.mime, size: a.size });
  }
  return rows;
}
async function records(f, { limit = 200, offset = 0, counts = true } = {}) {
  const out = { attendance: await attendanceRows(f, limit, offset), reports: await reportRows(f, limit, offset) };
  if (counts) out.total = {
    attendance: (await one(`SELECT COUNT(*)::int AS n FROM attendance a JOIN users u ON u.id=a.user_id WHERE ${A_WHERE}`, ...aArgs(f))).n,
    reports: (await one(`SELECT COUNT(*)::int AS n FROM reports r JOIN users u ON u.id=r.user_id WHERE ${R_WHERE}`, ...rArgs(f))).n };
  return out;
}

const tasks = async (st, userId) => (await q(
  `SELECT t.id,t.user_id,t.created,t.note,t.done,t.due,t.priority,t.recur,t.zone_id,z.name AS zone,u.name,u.badge,
     (t.done IS NULL AND t.due IS NOT NULL AND t.due<now()) AS overdue
   FROM tasks t JOIN users u ON u.id=t.user_id LEFT JOIN zones z ON z.id=t.zone_id
   WHERE (?::int IS NULL OR t.user_id=?) AND (?::int=0 OR u.station_id=?)
   ORDER BY t.done IS NOT NULL, CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, t.due NULLS LAST, t.id DESC LIMIT 100`,
  userId, userId, st, st)).map(t => ({ ...t, note: D(t.note) }));

const openZones = (db, userId) => db.q(
  'SELECT DISTINCT z.id,z.name,z.lat,z.lng,z.radius_m FROM tasks t JOIN zones z ON z.id=t.zone_id WHERE t.user_id=? AND t.done IS NULL', userId);

async function person(user, badge) {
  const t = await one('SELECT id,badge,name,role,station_id FROM users WHERE badge=?', String(badge || '').trim().toUpperCase());
  need(t, 'User not found', 404);
  if (user.role !== 'admin') need(t.role === 'officer' && t.station_id === user.station_id, 'User not found', 404);
  return t;
}

// ---------- login protection (stored in the database, so it survives restarts) ----------
const ipOf = req => (process.env.TRUST_PROXY
  ? (req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';
const blocked = async (key, max) => ((await one('SELECT n FROM attempts WHERE key=? AND until>now()', key))?.n ?? 0) >= max;
const failed = key => run(`INSERT INTO attempts(key,n,until) VALUES(?,1,now()+interval '15 minutes')
  ON CONFLICT(key) DO UPDATE SET n=CASE WHEN attempts.until<now() THEN 1 ELSE attempts.n+1 END,
  until=CASE WHEN attempts.until<now() THEN now()+interval '15 minutes' ELSE attempts.until END`, key);
const isSecure = req => process.env.COOKIE_SECURE === '1' || !!req.socket.encrypted
  || (!!process.env.TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');

// ---------- routes ----------
const routes = new Map();
const def = (route, level, fn) => routes.set(route, { level, fn });

def('POST /api/login', 'public', async c => {
  const { badge, password } = await c.body();
  const k = String(badge ?? '').trim().toUpperCase(), ip = ipOf(c.req);
  // Per badge AND address, so a stranger cannot lock the real owner out; plus a cap per address.
  const pair = `u:${k}|${ip}`, wide = `ip:${ip}`;
  need(!(await blocked(pair, 5)) && !(await blocked(wide, 30)), 'Too many attempts. Try again in 15 minutes.', 429);
  const u = k ? await one('SELECT * FROM users WHERE badge=?', k) : null;
  const ok = await C.verify(String(password ?? ''), u?.pass);
  if (!u || !ok || await one('SELECT 1 FROM disabled WHERE user_id=?', u.id)) {
    await failed(pair); await failed(wide);
    throw new Fail(401, 'Wrong badge number or password');
  }
  await run('DELETE FROM attempts WHERE key=?', pair);
  const sid = C.token();
  await run("INSERT INTO sessions(id,user_id,expires) VALUES(?,?,now()+interval '12 hours')", C.sha(sid), u.id);
  c.send({ ok: true }, 200, { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${isSecure(c.req) ? '; Secure' : ''}` });
});

def('GET /api/vapid', 'public', c => c.send({ publicKey: push.publicKey() }));

def('GET /api/me', 'user', async c => {
  const { user } = c;
  const mine = await reportRows({ from: null, to: null, officer: user.badge, type: '', st: 0 }, 10, 0);
  c.send({
    user, types: TYPES, tz: TZ, vapid: push.publicKey(),
    onDuty: !!await one('SELECT 1 FROM attendance WHERE user_id=? AND check_out IS NULL', user.id),
    reports: mine, tasks: await tasks(0, user.id), zones: await openZones({ q }, user.id),
  });
});

def('POST /api/logout', 'user', async c => {
  const { endpoint } = await c.body();
  if (endpoint) await run('DELETE FROM push_subs WHERE user_id=? AND endpoint=?', c.user.id, String(endpoint));
  await run('DELETE FROM sessions WHERE id=?', C.sha(c.sid));
  c.send({ ok: true });
});

def('POST /api/password', 'user', async c => {
  const { current, next } = await c.body();
  need(await C.verify(String(current ?? ''), (await one('SELECT pass FROM users WHERE id=?', c.user.id)).pass), 'Current password is wrong');
  need(String(next || '').length >= 8, 'New password needs 8+ characters');
  await run('UPDATE users SET pass=? WHERE id=?', await C.hash(String(next)), c.user.id);
  await run('DELETE FROM sessions WHERE user_id=? AND id<>?', c.user.id, C.sha(c.sid));
  await audit(c.user, 'password.change', c.user.badge);
  c.send({ ok: true });
});

def('POST /api/attendance', 'user', async c => {
  const { user } = c;
  const { loc, action } = await c.body();
  const where = locOf(loc);
  need(action === undefined || action === 'in' || action === 'out', 'Invalid action');
  // One transaction per officer at a time: taps in quick succession cannot open two shifts.
  const out = await tx(async t => {
    await t.run('SELECT pg_advisory_xact_lock(?::bigint)', LOCK.duty(user.id));
    const open = await t.one('SELECT id FROM attendance WHERE user_id=? AND check_out IS NULL', user.id);
    const wantIn = action ? action === 'in' : !open;
    if (wantIn === !!open) return { onDuty: !!open, unchanged: true }; // already in the requested state
    if (open) {
      await t.run('UPDATE attendance SET check_out=now(), out_loc=? WHERE id=?', C.enc(where), open.id);
      return { onDuty: false };
    }
    const flag = zoneFlag(where, await openZones(t, user.id));
    await t.run('INSERT INTO attendance(user_id,check_in,in_loc,flag) VALUES(?,now(),?,?)', user.id, C.enc(where), flag);
    return { onDuty: true, flag };
  });
  if (!out.unchanged) {
    notify(user.station_id);
    if (out.flag) push.toBosses(user.station_id, { title: 'Check-in outside assigned zone', body: `${user.name} (${user.badge})`, url: '/' });
  }
  c.send({ ok: true, ...out });
});

def('POST /api/ping', 'user', async c => {
  const { user } = c;
  const where = locOf((await c.body()).loc);
  need(where, 'Location required');
  need(await one('SELECT 1 FROM attendance WHERE user_id=? AND check_out IS NULL', user.id), 'Not on duty', 409);
  const last = await one('SELECT at,flag FROM pings WHERE user_id=? ORDER BY at DESC LIMIT 1', user.id);
  if (last && Date.now() - new Date(last.at) < 15000) return c.send({ ok: true, skipped: true });
  const flag = zoneFlag(where, await openZones({ q }, user.id));
  await run('INSERT INTO pings(user_id,loc,flag) VALUES(?,?,?)', user.id, C.enc(where), flag);
  notify(user.station_id, 'ping');
  if (flag === 'outside-zone' && last?.flag !== 'outside-zone')
    push.toBosses(user.station_id, { title: 'Officer left assigned zone', body: `${user.name} (${user.badge})`, url: '/' });
  c.send({ ok: true, flag });
});

def('POST /api/reports', 'user', async c => {
  const { user } = c;
  const { type, details, loc, at, key } = await c.body();
  const k = key ? str(key, 100, 'Key') : crypto.randomUUID();
  const dup = await one('SELECT id FROM reports WHERE user_id=? AND key=?', user.id, k);
  if (dup) return c.send({ ok: true, id: dup.id, duplicate: true });
  const text = str(details, 4000, 'Details'), t = at ? when(at, 'report time') : new Date();
  need(t <= Date.now() + 300000 && t > Date.now() - 7 * 86400000, 'Invalid report time');
  need(TYPES.includes(type) && text, 'Choose a type and enter details');
  need(await one('SELECT 1 FROM attendance WHERE user_id=? AND check_in<=? AND (check_out IS NULL OR check_out>=?)', user.id, t, t),
    'Check in before filing a report');
  // ON CONFLICT closes the race where the same key arrives twice at the same instant.
  const r = await one('INSERT INTO reports(user_id,type,created,details,loc,key) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id,key) DO NOTHING RETURNING id',
    user.id, type, t, C.enc(text), C.enc(locOf(loc)), k);
  if (!r) return c.send({ ok: true, id: (await one('SELECT id FROM reports WHERE user_id=? AND key=?', user.id, k)).id, duplicate: true });
  notify(user.station_id);
  c.send({ ok: true, id: r.id });
});

// Photos and voice notes, sent after the report so they can be retried on their own.
def('POST /api/attachments', 'user', async c => {
  const { user } = c;
  const b = await c.body(Math.ceil(MAX_FILE * 1.4) + 2000);
  const report = b.key ? await one('SELECT id FROM reports WHERE user_id=? AND key=?', user.id, String(b.key))
    : await one('SELECT id FROM reports WHERE user_id=? AND id=?', user.id, int(b.report_id, 'report'));
  need(report, 'Report not found. Send the report first.', 404);
  const mime = String(b.mime || '').split(';')[0].trim().toLowerCase();
  need(IMAGE_SIGS[mime] || AUDIO.includes(mime), 'Only photos and audio are allowed');
  need(typeof b.data === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(b.data), 'Bad file data');
  const file = Buffer.from(b.data, 'base64');
  need(file.length > 0 && file.length <= MAX_FILE, 'File must be under 5 MB');
  if (IMAGE_SIGS[mime]) need(IMAGE_SIGS[mime].every((x, i) => file[i] === x), 'File is not a valid image');
  const sha = crypto.createHash('sha256').update(file).digest('hex');
  const r = await tx(async t => {
    await t.run('SELECT pg_advisory_xact_lock(?::bigint)', 4e9 + report.id);
    if ((await t.one('SELECT COUNT(*)::int AS n FROM attachments WHERE report_id=?', report.id)).n >= MAX_FILES) return { full: true };
    return await t.one('INSERT INTO attachments(report_id,user_id,name,mime,size,sha,data) VALUES(?,?,?,?,?,?,?) ON CONFLICT(report_id,sha) DO NOTHING RETURNING id',
      report.id, user.id, str(b.name, 120, 'Name').replace(/[^\w .()-]/g, '_') || 'file', mime, file.length, sha, C.encBytes(file)) || { dup: true };
  });
  need(!r.full, `At most ${MAX_FILES} files per report`);
  notify(user.station_id);
  c.send({ ok: true, ...r });
});

def('POST /api/sos', 'user', async c => {
  const { user } = c;
  const where = locOf((await c.body()).loc);
  // One open alert per officer: repeat presses update it instead of flooding the dashboard.
  const r = await tx(async t => {
    await t.run('SELECT pg_advisory_xact_lock(?::bigint)', LOCK.sos(user.id));
    const ex = await t.one('SELECT id,updated FROM alerts WHERE user_id=? AND resolved IS NULL', user.id);
    if (ex) {
      await t.run('UPDATE alerts SET updated=now(), count=count+1, loc=COALESCE(?,loc) WHERE id=?', C.enc(where), ex.id);
      return { id: ex.id, repeated: true, fresh: Date.now() - new Date(ex.updated) > 60000 };
    }
    const n = await t.one('INSERT INTO alerts(user_id,created,updated,loc) VALUES(?,now(),now(),?) RETURNING id', user.id, C.enc(where));
    return { id: n.id, repeated: false, fresh: true };
  });
  notify(user.station_id, r.fresh ? 'sos' : 'change', { id: r.id });
  if (r.fresh) push.toBosses(user.station_id, { title: 'SOS', body: `${user.name} (${user.badge}) needs help`, url: '/' });
  c.send({ ok: true, id: r.id, repeated: r.repeated });
});

def('POST /api/tasks/done', 'user', async c => {
  const { user } = c;
  const id = int((await c.body()).id);
  const t = await one('UPDATE tasks SET done=now() WHERE id=? AND user_id=? AND done IS NULL RETURNING *', id, user.id);
  if (t && t.recur !== 'none') { // recurring patrols come back on their own
    const step = (t.recur === 'daily' ? 1 : 7) * 86400000;
    let next = t.due ? new Date(t.due) : new Date();
    do next = new Date(+next + step); while (next <= Date.now()); // next occurrence that is still in the future
    await run('INSERT INTO tasks(user_id,created,note,due,priority,recur,zone_id) VALUES(?,now(),?,?,?,?,?)',
      t.user_id, t.note, next, t.priority, t.recur, t.zone_id);
  }
  notify(user.station_id);
  c.send({ ok: true });
});

def('POST /api/push/subscribe', 'user', async c => {
  const { kind, endpoint, keys } = await c.body();
  if (kind === 'web') need(/^https:\/\//.test(endpoint) && keys?.p256dh && keys?.auth, 'Invalid subscription');
  else need(kind === 'expo' && /^Expo(nent)?PushToken\[.+\]$/.test(String(endpoint)), 'Invalid push token');
  await run(`INSERT INTO push_subs(user_id,kind,endpoint,keys) VALUES(?,?,?,?)
    ON CONFLICT(kind,endpoint) DO UPDATE SET user_id=EXCLUDED.user_id, keys=EXCLUDED.keys`,
    c.user.id, kind, String(endpoint), kind === 'web' ? JSON.stringify({ p256dh: keys.p256dh, auth: keys.auth }) : null);
  c.send({ ok: true });
});
def('POST /api/push/unsubscribe', 'user', async c => {
  await run('DELETE FROM push_subs WHERE user_id=? AND endpoint=?', c.user.id, String((await c.body()).endpoint || ''));
  c.send({ ok: true });
});

// ----- supervisors and admins -----
def('GET /api/dashboard', 'boss', async c => {
  const { user, url } = c;
  const st = stationOf(user, url.searchParams), f = await filters(url.searchParams, st);
  const limit = Math.min(Number(url.searchParams.get('limit')) || 200, 1000), offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
  const officers = await q(`SELECT u.badge,u.name,u.station_id,EXISTS(SELECT 1 FROM disabled d WHERE d.user_id=u.id) AS off,
      EXISTS(SELECT 1 FROM attendance a WHERE a.user_id=u.id AND a.check_out IS NULL) AS on_duty,
      (SELECT p.flag FROM pings p WHERE p.user_id=u.id ORDER BY p.at DESC LIMIT 1) AS last_flag
    FROM users u WHERE u.role='officer' AND (?::int=0 OR u.station_id=?) ORDER BY u.name`, st, st);
  // Last known position: newest ping, else the check-in location of the open shift
  const lastPings = await q(`SELECT DISTINCT ON (u.badge) u.badge,p.at,p.loc FROM pings p JOIN users u ON u.id=p.user_id
    WHERE p.at>now()-interval '24 hours' AND (?::int=0 OR u.station_id=?) ORDER BY u.badge,p.at DESC`, st, st);
  const lastIn = await q(`SELECT u.badge,a.check_in AS at,a.in_loc AS loc FROM attendance a JOIN users u ON u.id=a.user_id
    WHERE a.check_out IS NULL AND (?::int=0 OR u.station_id=?)`, st, st);
  const last = new Map([...lastIn, ...lastPings].filter(l => l.loc).map(l => [l.badge, { at: l.at, loc: D(l.loc) }]));
  const out = {
    ...await records(f, { limit, offset }),
    officers: officers.map(o => ({ ...o, last: o.on_duty ? last.get(o.badge) || null : null })),
    alerts: (await q(`SELECT a.id,a.created,a.updated,a.count,a.loc,u.name,u.badge FROM alerts a JOIN users u ON u.id=a.user_id
      WHERE a.resolved IS NULL AND (?::int=0 OR u.station_id=?) ORDER BY a.id DESC`, st, st)).map(a => ({ ...a, loc: D(a.loc) })),
    tasks: await tasks(st, null),
    zones: await q('SELECT id,station_id,name,lat,lng,radius_m FROM zones WHERE (?::int=0 OR station_id=?) ORDER BY name', st, st),
    stations: await q('SELECT id,name FROM stations ORDER BY id'),
    onDuty: (await one('SELECT COUNT(*)::int AS n FROM attendance a JOIN users u ON u.id=a.user_id WHERE a.check_out IS NULL AND (?::int=0 OR u.station_id=?)', st, st)).n,
    me: user, tz: TZ, types: TYPES,
  };
  if (user.role === 'admin') out.staff = await q(`SELECT u.badge,u.name,u.role,u.station_id,
    EXISTS(SELECT 1 FROM disabled d WHERE d.user_id=u.id) AS off FROM users u WHERE u.role<>'officer' ORDER BY u.role,u.name`);
  c.send(out);
});

def('GET /api/routes', 'boss', async c => {
  const { user, url } = c, p = url.searchParams;
  const st = stationOf(user, p), r = await range(p), officer = p.get('officer') || '';
  const from = r.from || new Date(Date.now() - 86400000);
  const rows = await q(`SELECT u.badge,u.name,p.at,p.loc,p.flag FROM pings p JOIN users u ON u.id=p.user_id
    WHERE p.at>=? AND (?::timestamptz IS NULL OR p.at<?) AND (?::text='' OR u.badge=?) AND (?::int=0 OR u.station_id=?)
    ORDER BY u.badge,p.at LIMIT 5000`, from, r.to, r.to, officer, officer, st, st);
  const by = new Map();
  for (const x of rows) {
    if (!by.has(x.badge)) by.set(x.badge, { badge: x.badge, name: x.name, points: [] });
    by.get(x.badge).points.push({ at: x.at, loc: D(x.loc), flag: x.flag });
  }
  c.send({ routes: [...by.values()] });
});

def('GET /api/stats', 'boss', async c => {
  const { user, url } = c, p = url.searchParams;
  const st = stationOf(user, p), f = await filters(p, st);
  if (!f.from && !f.to) f.from = new Date(Date.now() - 30 * 86400000);
  const [perDay, byType, hours] = await Promise.all([
    q(`SELECT to_char(r.created AT TIME ZONE ?, 'YYYY-MM-DD') AS day, COUNT(*)::int AS n FROM reports r JOIN users u ON u.id=r.user_id
       WHERE ${R_WHERE} GROUP BY 1 ORDER BY 1`, TZ, ...rArgs(f)),
    q(`SELECT r.type, COUNT(*)::int AS n FROM reports r JOIN users u ON u.id=r.user_id WHERE ${R_WHERE} GROUP BY 1 ORDER BY 2 DESC`, ...rArgs(f)),
    q(`SELECT u.badge,u.name, ROUND(SUM(EXTRACT(EPOCH FROM (COALESCE(a.check_out,now())-a.check_in))/3600)::numeric,1)::float AS hours
       FROM attendance a JOIN users u ON u.id=a.user_id WHERE ${A_WHERE} GROUP BY u.badge,u.name ORDER BY 3 DESC`, ...aArgs(f)),
  ]);
  const t = await one(`SELECT COUNT(*) FILTER (WHERE t.done IS NULL)::int AS open, COUNT(*) FILTER (WHERE t.done IS NOT NULL)::int AS done,
    COUNT(*) FILTER (WHERE t.done IS NULL AND t.due<now())::int AS overdue FROM tasks t JOIN users u ON u.id=t.user_id WHERE (?::int=0 OR u.station_id=?)`, st, st);
  c.send({ reportsPerDay: perDay, byType, hoursPerOfficer: hours, tasks: t, from: f.from, to: f.to });
});

def('POST /api/officers', 'boss', async c => {
  const { user } = c;
  const { badge, name, password, role = 'officer', station_id } = await c.body();
  const k = String(badge || '').trim().toUpperCase(), n = str(name, 80, 'Name');
  need(k && n && String(password || '').length >= 8, 'Badge, name and 8+ character password required');
  need(/^[A-Z0-9_-]{2,20}$/.test(k), 'Badge must be 2-20 letters, digits, - or _');
  need(ROLES.includes(role), 'Invalid role');
  if (role !== 'officer') need(user.role === 'admin', 'Only an admin can create supervisors or admins', 403);
  let st = user.station_id;
  if (user.role === 'admin' && station_id) {
    st = int(station_id, 'station');
    need(await one('SELECT 1 FROM stations WHERE id=?', st), 'Station not found', 404);
  }
  need(!await one('SELECT 1 FROM users WHERE badge=?', k), 'Badge already exists', 409);
  await run('INSERT INTO users(badge,name,role,pass,station_id) VALUES(?,?,?,?,?)', k, n, role, await C.hash(String(password)), st);
  await audit(user, 'user.add', k, `${role} at station ${st}`);
  notify(st);
  c.send({ ok: true });
});

def('POST /api/officers/toggle', 'boss', async c => {
  const t = await person(c.user, (await c.body()).badge);
  need(t.id !== c.user.id, 'You cannot disable your own account');
  const wasOff = (await run('DELETE FROM disabled WHERE user_id=?', t.id)).rowCount > 0;
  if (!wasOff) await run('INSERT INTO disabled VALUES(?)', t.id);
  await run('DELETE FROM sessions WHERE user_id=?', t.id);
  await audit(c.user, wasOff ? 'user.enable' : 'user.disable', t.badge);
  notify(t.station_id);
  c.send({ ok: true });
});

def('POST /api/officers/reset', 'boss', async c => {
  const { badge, password } = await c.body();
  const t = await person(c.user, badge);
  need(String(password || '').length >= 8, 'Password needs 8+ characters');
  await run('UPDATE users SET pass=? WHERE id=?', await C.hash(String(password)), t.id);
  await run('DELETE FROM sessions WHERE user_id=?', t.id);
  await run('DELETE FROM attempts WHERE key LIKE ?', `u:${t.badge}|%`);
  await audit(c.user, 'password.reset', t.badge);
  c.send({ ok: true });
});

def('POST /api/officers/station', 'admin', async c => {
  const { badge, station_id } = await c.body();
  const t = await person(c.user, badge), st = int(station_id, 'station');
  need(await one('SELECT 1 FROM stations WHERE id=?', st), 'Station not found', 404);
  await run('UPDATE users SET station_id=? WHERE id=?', st, t.id);
  await audit(c.user, 'user.station', t.badge, `station ${st}`);
  c.send({ ok: true });
});

def('POST /api/officers/role', 'admin', async c => {
  const { badge, role } = await c.body();
  const t = await person(c.user, badge);
  need(ROLES.includes(role), 'Invalid role');
  need(t.id !== c.user.id, 'You cannot change your own role');
  await run('UPDATE users SET role=? WHERE id=?', role, t.id);
  await run('DELETE FROM sessions WHERE user_id=?', t.id);
  await audit(c.user, 'user.role', t.badge, role);
  c.send({ ok: true });
});

def('POST /api/stations', 'admin', async c => {
  const name = str((await c.body()).name, 80, 'Name');
  need(name, 'Station name required');
  need(!await one('SELECT 1 FROM stations WHERE lower(name)=lower(?)', name), 'Station already exists', 409);
  const s = await one('INSERT INTO stations(name) VALUES(?) RETURNING id', name);
  await audit(c.user, 'station.add', name);
  c.send({ ok: true, id: s.id });
});

def('POST /api/tasks', 'boss', async c => {
  const { user } = c;
  const { badge, note, due, priority = 'normal', repeat = 'none', zone_id } = await c.body();
  const text = str(note, 500, 'Task');
  need(text, 'Enter the beat or task');
  const o = await person(user, badge);
  need(o.role === 'officer', 'Tasks go to officers', 400);
  need(PRIORITIES.includes(priority), 'Invalid priority');
  need(RECUR.includes(repeat), 'Invalid repeat');
  const dueAt = due ? when(due, 'due date') : null;
  need(!dueAt || dueAt > Date.now() - 300000, 'Due date is in the past');
  need(repeat === 'none' || dueAt, 'Repeating tasks need a due date');
  let zone = null;
  if (zone_id) {
    zone = int(zone_id, 'zone');
    need(await one('SELECT 1 FROM zones WHERE id=? AND station_id=?', zone, o.station_id), 'Zone not found', 404);
  }
  await run('INSERT INTO tasks(user_id,created,note,due,priority,recur,zone_id) VALUES(?,now(),?,?,?,?,?)', o.id, C.enc(text), dueAt, priority, repeat, zone);
  await audit(user, 'task.assign', o.badge);
  notify(o.station_id);
  push.toUsers([o.id], { title: 'New task assigned', body: priority === 'high' ? 'High priority' : 'Open the app to see it', url: '/' });
  c.send({ ok: true });
});

def('POST /api/alerts/resolve', 'boss', async c => {
  const { user } = c;
  const id = int((await c.body()).id);
  const a = await one(`UPDATE alerts SET resolved=now(), resolved_by=? WHERE id=? AND resolved IS NULL
    AND user_id IN (SELECT id FROM users WHERE ?::int=0 OR station_id=?) RETURNING id`, user.badge, id, user.role === 'admin' ? 0 : user.station_id, user.station_id);
  if (a) await audit(user, 'sos.resolve', String(id));
  notify(user.station_id);
  c.send({ ok: true });
});

def('POST /api/zones', 'boss', async c => {
  const { user } = c;
  const b = await c.body();
  const name = str(b.name, 80, 'Name');
  need(name, 'Zone name required');
  let st = user.station_id;
  if (user.role === 'admin' && b.station_id) {
    st = int(b.station_id, 'station');
    need(await one('SELECT 1 FROM stations WHERE id=?', st), 'Station not found', 404);
  }
  const z = await one('INSERT INTO zones(station_id,name,lat,lng,radius_m) VALUES(?,?,?,?,?) RETURNING id', st, name,
    num(b.lat, -90, 90, 'latitude'), num(b.lng, -180, 180, 'longitude'), Math.round(num(b.radius_m, 20, 50000, 'radius')));
  await audit(user, 'zone.add', name);
  notify(st);
  c.send({ ok: true, id: z.id });
});
def('POST /api/zones/delete', 'boss', async c => {
  const { user } = c;
  const id = int((await c.body()).id);
  const z = await one('DELETE FROM zones WHERE id=? AND (?::int=0 OR station_id=?) RETURNING name', id, user.role === 'admin' ? 0 : user.station_id, user.station_id);
  need(z, 'Zone not found', 404);
  await audit(user, 'zone.delete', z.name);
  notify(user.station_id);
  c.send({ ok: true });
});

def('GET /api/audit', 'admin', async c => {
  const p = c.url.searchParams;
  c.send({ rows: await q('SELECT id,at,actor,action,target,detail FROM audit ORDER BY id DESC LIMIT ? OFFSET ?',
    Math.min(Number(p.get('limit')) || 100, 500), Math.max(Number(p.get('offset')) || 0, 0)) });
});

def('GET /api/export.csv', 'boss', async c => {
  const { user, url, res } = c;
  const f = await filters(url.searchParams, stationOf(user, url.searchParams));
  await audit(user, 'export.csv', null, url.search.slice(0, 200));
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="ebeat-report.csv"', 'Cache-Control': 'no-store' });
  res.write('\ufeff' + csvLine(['Kind', 'Badge', 'Name', 'Start (UTC)', 'End (UTC)', 'Type', 'Details', 'Location', 'Flag']));
  for (let off = 0; ; off += 1000) {
    const rows = await attendanceRows(f, 1000, off);
    for (const a of rows) res.write('\r\n' + csvLine(['Attendance', a.badge, a.name, a.check_in, a.check_out, '', '', a.in_loc, a.flag]));
    if (rows.length < 1000) break;
  }
  for (let off = 0; ; off += 1000) {
    const rows = await reportRows(f, 1000, off, false);
    for (const r of rows) res.write('\r\n' + csvLine(['Report', r.badge, r.name, r.created, '', r.type, r.details, r.loc, '']));
    if (rows.length < 1000) break;
  }
  res.end();
});

def('GET /api/export.pdf', 'boss', async c => {
  const { user, url, res } = c, p = url.searchParams, LIMIT = 1500;
  const f = await filters(p, stationOf(user, p));
  const [attendance, reports] = [await attendanceRows(f, LIMIT, 0), await reportRows(f, LIMIT, 0, false)];
  const tot = await records(f, { limit: 1 });
  await audit(user, 'export.pdf', null, url.search.slice(0, 200));
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="ebeat-report.pdf"', 'Cache-Control': 'no-store' });
  pdf(res, {
    title: 'Policetatic activity report',
    filters: `Period: ${f.from ? f.from.toISOString().slice(0, 10) : 'start'} to ${f.to ? new Date(+f.to - 1).toISOString().slice(0, 10) : 'now'}${f.officer ? '. Officer ' + f.officer : ''}${f.type ? '. Type ' + f.type : ''}`,
    stats: [['Attendance entries', tot.total.attendance], ['Reports', tot.total.reports]],
    attendance, reports, truncated: tot.total.attendance > LIMIT || tot.total.reports > LIMIT,
  });
});

def('GET /api/stream', 'boss', c => {
  const { res, req, user } = c;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  const entry = { res, user };
  streams.add(entry);
  const beat = setInterval(() => res.write(': ping\n\n'), 25000); // keeps proxies from closing an idle stream
  req.on('close', () => { clearInterval(beat); streams.delete(entry); });
});

// ---------- dispatcher ----------
async function attachment(c, id) {
  const a = await one('SELECT a.*,u.station_id FROM attachments a JOIN users u ON u.id=a.user_id WHERE a.id=?', id);
  need(a && (a.user_id === c.user.id || (c.user.role !== 'officer' && (c.user.role === 'admin' || a.station_id === c.user.station_id))), 'Not found', 404);
  const dl = c.url.searchParams.get('download') === '1';
  c.res.writeHead(200, {
    'Content-Type': a.mime, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Content-Disposition': `${dl ? 'attachment' : 'inline'}; filename="${a.name.replace(/"/g, '')}"`,
  });
  c.res.end(C.decBytes(a.data));
}

async function api(req, res, url) {
  const send = (data, status = 200, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(data));
  };
  const origin = req.headers.origin;
  if (req.method !== 'GET' && origin) {
    let host = null;
    try { host = new URL(origin).host; } catch { /* "null" origin */ }
    need(host === req.headers.host, 'Cross-site request blocked', 403);
  }

  const att = /^\/api\/attachments\/(\d+)$/.exec(url.pathname);
  const route = att ? 'GET /api/attachments/:id' : req.method + ' ' + url.pathname;
  const r = att ? { level: 'user' } : routes.get(route);
  need(r, 'Not found', 404);

  const sid = /(?:^|; )sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  const user = sid ? await one(`SELECT u.id,u.badge,u.name,u.role,u.station_id,s.name AS station FROM sessions se
    JOIN users u ON u.id=se.user_id JOIN stations s ON s.id=u.station_id
    WHERE se.id=? AND se.expires>now() AND NOT EXISTS (SELECT 1 FROM disabled d WHERE d.user_id=u.id)`, C.sha(sid)) : null;
  const c = { req, res, url, user, sid, send, body: max => body(req, max) };
  if (r.level !== 'public') {
    need(user, 'Please log in', 401);
    if (r.level === 'boss') need(user.role !== 'officer', 'Supervisors only', 403);
    if (r.level === 'admin') need(user.role === 'admin', 'Admins only', 403);
  }
  return att ? attachment(c, Number(att[1])) : r.fn(c);
}

// Map database errors caused by bad input to 4xx instead of a 500
function statusOf(e) {
  if (e.status) return [e.status, e.message];
  if (e.code === '23505') return [409, 'Already exists'];
  if (['22P02', '22003', '22007', '22008', '22001', '23503', '23514'].includes(e.code)) return [400, 'Invalid value'];
  return [500, 'Server error'];
}

// ---------- background jobs ----------
async function jobs() {
  try {
    const rows = await q(`UPDATE tasks t SET overdue_notified=TRUE FROM users u WHERE u.id=t.user_id AND t.done IS NULL
      AND t.due<now() AND NOT t.overdue_notified RETURNING u.id AS uid,u.name,u.badge,u.station_id`);
    for (const r of rows) {
      notify(r.station_id);
      push.toBosses(r.station_id, { title: 'Task overdue', body: `${r.name} (${r.badge})`, url: '/' });
      push.toUsers([r.uid], { title: 'Task overdue', body: 'You have a task past its due time', url: '/' });
    }
    await run('DELETE FROM sessions WHERE expires<now()');
    await run('DELETE FROM attempts WHERE until<now()');
    await run("DELETE FROM pings WHERE at<now()-(?::int * interval '1 day')", Number(process.env.PING_RETENTION_DAYS || 90));
  } catch (e) { console.error('Background job failed:', e.message); }
}
let timer;
async function start() {
  push.init();
  await listen();
  timer = setInterval(jobs, Number(process.env.JOB_INTERVAL_MS || 60000));
  timer.unref();
  jobs();
}
async function stop() {
  stopping = true;
  clearInterval(timer);
  for (const s of streams) s.res.end();
  await listener?.end().catch(() => {});
}

module.exports = { api, statusOf, start, stop, Fail, TZ };
