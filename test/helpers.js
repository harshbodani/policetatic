// Starts a real server against TEST_DATABASE_URL (which is wiped) and gives tests a cookie-keeping client.
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

async function boot(port, env = {}, prepare) {
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url, 'Set TEST_DATABASE_URL to an empty test database (it gets wiped)');
  const db = new Client(url);
  await db.connect();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  if (prepare) await prepare(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebeat-'));
  const base = 'http://localhost:' + port;
  const baseEnv = { ...process.env, DATA_DIR: dir, DATABASE_URL: url, PORT: String(port), PUSH: 'off', JOB_INTERVAL_MS: '300', ...env };
  let server;
  const launch = () => new Promise((done, fail) => {
    server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: baseEnv });
    server.stderr.pipe(process.stderr);
    let out = '';
    server.stdout.on('data', d => { out += d; if (out.includes('running')) done(/SUP001 \/ (\S+)/.exec(out)?.[1]); });
    server.on('exit', () => fail(new Error('server stopped:\n' + out)));
  });
  const password = await launch();

  const client = () => {
    let cookie = '';
    const f = async (u, data, status = 200) => {
      const r = await f.raw(u, data);
      assert.strictEqual(r.status, status, `${u} -> ${r.status} ${r.text.slice(0, 200)}`);
      return r.json ?? r.text;
    };
    f.raw = async (u, data, headers = {}) => {
      const res = await fetch(base + u, { method: data == null ? 'GET' : 'POST', body: data == null ? undefined : JSON.stringify(data),
        headers: { cookie, 'content-type': 'application/json', ...headers } });
      cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie;
      const buf = Buffer.from(await res.arrayBuffer());
      const text = buf.toString('utf8');
      let json; try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, json, text, buf, headers: res.headers };
    };
    f.cookie = () => cookie;
    return f;
  };
  const login = async (badge, pw) => { const c = client(); await c('/api/login', { badge, password: pw }); return c; };
  const stop = async () => { server.removeAllListeners('exit'); server.kill(); await db.end().catch(() => {}); };
  const restart = async () => { server.removeAllListeners('exit'); server.kill(); await new Promise(r => server.once('exit', r)); await launch(); };
  const boss = password ? await login('SUP001', password) : null; // no first-run password when upgrading an existing database
  const officer = async (badge, name = badge, station_id) => {
    await boss('/api/officers', { badge, name, password: 'password1', station_id });
    return login(badge, 'password1');
  };
  return { db, base, password, client, login, boss, officer, stop, restart, dir, env: baseEnv };
}
const day = (offset = 0) => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
module.exports = { boot, day, sleep, PNG };
