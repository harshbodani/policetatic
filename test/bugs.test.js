// One test per bug found in the first review. Each failed against the original server.
const test = require('node:test'), assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { boot, day } = require('./helpers');

test('regressions', async t => {
  const s = await boot(3461, { TRUST_PROXY: '1' });
  t.after(() => s.stop());
  const { boss, db } = s;
  let cop = await s.officer('P1', 'Asha');
  const n = async sql => Number((await db.query(sql)).rows[0].n);

  await t.test('1. same report key sent at once is stored once', async () => {
    await cop('/api/attendance', { action: 'in', loc: '' });
    const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => cop.raw('/api/reports', { type: 'Patrol', details: 'dup', key: 'k1' })));
    assert.deepStrictEqual(rs.map(r => r.status), Array(6).fill(200));
    assert.strictEqual(await n('SELECT count(*) AS n FROM reports'), 1);
    assert.strictEqual(new Set(rs.map(r => r.json.id)).size, 1);
  });

  await t.test('2. simultaneous check-ins open one shift only', async () => {
    await db.query('DELETE FROM attendance');
    await Promise.all([1, 2, 3, 4, 5].map(() => cop('/api/attendance', { action: 'in', loc: '' })));
    assert.strictEqual(await n('SELECT count(*) AS n FROM attendance'), 1);
    await Promise.all([1, 2, 3].map(() => cop('/api/attendance', { action: 'out', loc: '' })));
    assert.strictEqual(await n('SELECT count(*) AS n FROM attendance WHERE check_out IS NULL'), 0);
    assert.strictEqual(await n('SELECT count(*) AS n FROM attendance'), 1);
    await cop('/api/attendance', { action: 'in' }); // back on duty for later tests
    assert.strictEqual(await n('SELECT count(*) AS n FROM attendance WHERE check_out IS NULL'), 1);
  });

  await t.test('3. a stranger cannot lock the supervisor out', async () => {
    const attacker = s.client(), other = { 'x-forwarded-for': '9.9.9.9' }, mine = { 'x-forwarded-for': '1.1.1.1' };
    for (let i = 0; i < 5; i++) assert.strictEqual((await attacker.raw('/api/login', { badge: 'SUP001', password: 'bad' }, other)).status, 401);
    assert.strictEqual((await attacker.raw('/api/login', { badge: 'SUP001', password: 'bad' }, other)).status, 429);
    assert.strictEqual((await s.client().raw('/api/login', { badge: 'SUP001', password: s.password }, mine)).status, 200); // owner unaffected
    // ...while the owner's own repeated failures are still limited
    const c = s.client();
    for (let i = 0; i < 5; i++) await c.raw('/api/login', { badge: 'P1', password: 'bad' }, mine);
    assert.strictEqual((await c.raw('/api/login', { badge: 'P1', password: 'password1' }, mine)).status, 429);
    await boss('/api/officers/reset', { badge: 'P1', password: 'password1' }); // reset clears the lock
    assert.strictEqual((await c.raw('/api/login', { badge: 'P1', password: 'password1' }, mine)).status, 200);
    cop = await s.login('P1', 'password1'); // the reset ended the old session
  });

  await t.test('4. bad input gives 4xx, not 500', async () => {
    assert.strictEqual((await cop.raw('/api/tasks/done', { id: 'abc' })).status, 400);
    assert.strictEqual((await boss.raw('/api/alerts/resolve', { id: '99999999999999' })).status, 400);
    assert.strictEqual((await boss.raw('/api/alerts/resolve', { id: -1 })).status, 400);
    assert.strictEqual((await cop.raw('/api/sos', { loc: 'not a place' })).status, 400);
    assert.strictEqual((await boss.raw('/api/dashboard?from=2026-13-45')).status, 400);
    assert.strictEqual((await boss.raw('/api/dashboard?from=zzz')).status, 400);
    assert.strictEqual((await s.client().raw('/api/login', {})).status, 401);
    const rs = await Promise.all([1, 2, 3].map(() => boss.raw('/api/officers', { badge: 'DUP', name: 'D', password: 'password1' })));
    assert.deepStrictEqual(rs.map(r => r.status).sort(), [200, 409, 409]);
  });

  await t.test('5. repeated SOS presses make one alert', async () => {
    for (let i = 0; i < 30; i++) await cop('/api/sos', { loc: '23.0, 72.5' });
    const d = await boss('/api/dashboard');
    assert.strictEqual(d.alerts.length, 1);
    assert.strictEqual(d.alerts[0].count, 30);
    await boss('/api/alerts/resolve', { id: d.alerts[0].id });
    await cop('/api/sos', { loc: '' });
    assert.strictEqual((await boss('/api/dashboard')).alerts.length, 1); // a new emergency after resolving is new
  });

  await t.test('6. plain dates filter whole days (also in the API and CSV)', async () => {
    const today = day(), tomorrow = day(1);
    assert.strictEqual((await boss(`/api/dashboard?from=${today}&to=${today}`)).reports.length, 1);
    assert.strictEqual((await boss(`/api/dashboard?from=${tomorrow}`)).reports.length, 0);
    assert.strictEqual((await boss(`/api/dashboard?to=${day(-1)}`)).reports.length, 0);
    assert.match(await boss(`/api/export.csv?from=${today}&to=${today}`), /dup/);
  });

  await t.test('7. a forgotten supervisor password can be reset', async () => {
    await boss('/api/officers', { badge: 'SUP2', name: 'Second', password: 'password1', role: 'supervisor' });
    const sup = await s.login('SUP2', 'password1');
    await sup('/api/officers', { badge: 'SUP3', name: 'X', password: 'password1', role: 'supervisor' }, 403);
    await sup('/api/officers/reset', { badge: 'SUP001', password: 'hackedhack' }, 404); // supervisors cannot touch admins
    await boss('/api/officers/reset', { badge: 'SUP2', password: 'password9' });
    await sup('/api/me', null, 401);
    await s.login('SUP2', 'password9');
    // Last resort when even the admin is locked out: the command-line tool
    const r = spawnSync(process.execPath, ['scripts/reset-password.js', 'SUP001', 'brandnewpass'], { cwd: path.join(__dirname, '..'), env: s.env, encoding: 'utf8' });
    assert.match(r.stdout, /brandnewpass/, r.stderr);
    await s.login('SUP001', 'brandnewpass');
  });

  await t.test('8. security headers and cookie flags', async () => {
    const page = await fetch(s.base + '/');
    for (const [h, v] of [['x-frame-options', 'DENY'], ['x-content-type-options', 'nosniff']]) assert.strictEqual(page.headers.get(h), v);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const api = await fetch(s.base + '/api/me');
    assert.strictEqual(api.headers.get('x-frame-options'), 'DENY');
    assert.match(api.headers.get('content-security-policy'), /default-src 'none'/);
    const https = await s.client().raw('/api/login', { badge: 'P1', password: 'password1' }, { 'x-forwarded-proto': 'https', 'x-forwarded-for': '5.5.5.5' });
    assert.match(https.headers.get('set-cookie'), /; Secure/);
    assert.match(https.headers.get('set-cookie'), /HttpOnly/);
    assert.ok(https.headers.get('strict-transport-security'));
    assert.strictEqual((await fetch(s.base + '/..%2fserver.js')).status, 404); // no path traversal
    assert.strictEqual((await fetch(s.base + '/server.js')).status, 404);
  });

  await t.test('sessions survive a restart (stored in the database)', async () => {
    const before = await cop('/api/me');
    await s.restart();
    assert.strictEqual((await cop('/api/me')).user.badge, before.user.badge);
  });
});
