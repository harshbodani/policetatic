const test = require('node:test'), assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');

test('officer and supervisor workflow', async () => {
  const { Client } = require('pg');
  const url = process.env.TEST_DATABASE_URL;
  assert.ok(url, 'Set TEST_DATABASE_URL to an empty test database (it gets wiped)');
  const db = new Client(url);
  await db.connect();
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await db.end();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebeat-'));
  const server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATA_DIR: dir, DATABASE_URL: url, PORT: '3457', PUSH: 'off' } });
  server.stderr.pipe(process.stderr);
  try {
    const password = await new Promise((done, fail) => {
      let out = '';
      server.stdout.on('data', d => { out += d; if (out.includes('running')) done(/SUP001 \/ (\S+)/.exec(out)[1]); });
      server.on('exit', () => fail(new Error('server stopped')));
    });
    const client = () => {
      let cookie = '';
      return async (url, data, status = 200) => {
        const res = await fetch('http://localhost:3457' + url, {
          method: data ? 'POST' : 'GET', body: data && JSON.stringify(data),
          headers: { cookie, 'content-type': 'application/json' } });
        assert.strictEqual(res.status, status, url);
        cookie = res.headers.get('set-cookie')?.split(';')[0] || cookie;
        return res.headers.get('content-type').includes('json') ? res.json() : res.text();
      };
    };
    const boss = client(), cop = client();
    for (const f of ['/', '/app.js', '/sw.js', '/manifest.json', '/icon-512.png'])
      assert.ok((await fetch('http://localhost:3457' + f)).ok, f);
    await boss('/api/login', { badge: 'SUP001', password });
    await boss('/api/officers', { badge: 'P1', name: 'Asha', password: 'password1' });
    await cop('/api/login', { badge: 'p1', password: 'password1' });
    await cop('/api/dashboard', null, 403);
    await cop('/api/reports', { type: 'Patrol', details: 'x' }, 400);
    await cop('/api/attendance', { loc: '23.0, 72.5' });
    const report = { type: 'Incident', details: '=test', key: 'a' };
    await cop('/api/reports', report);
    await cop('/api/reports', report);
    await cop('/api/sos', { loc: '' });
    await boss('/api/tasks', { badge: 'P1', note: 'Market beat' });
    const me = await cop('/api/me');
    await cop('/api/tasks/done', { id: me.tasks[0].id });
    const d = await boss('/api/dashboard');
    assert.strictEqual(d.reports.length, 1);
    assert.strictEqual(d.tasks[0].note, 'Market beat');
    assert.ok(d.tasks[0].done);
    await boss('/api/alerts/resolve', { id: d.alerts[0].id });
    assert.match(await boss('/api/export.csv'), /'=test/);
    await cop('/api/password', { current: 'password1', next: 'password2' });
    await boss('/api/officers/reset', { badge: 'P1', password: 'password3' });
    await cop('/api/me', null, 401);
    await boss('/api/officers/toggle', { badge: 'P1' });
    await cop('/api/login', { badge: 'P1', password: 'password3' }, 401);
  } finally {
    server.kill();
  }
});
