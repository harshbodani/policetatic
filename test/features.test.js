const test = require('node:test'), assert = require('node:assert');
const { boot, day, sleep, PNG } = require('./helpers');

const AHMEDABAD = '23.0225, 72.5714', FAR = '23.2500, 72.9000'; // about 40 km apart

test('zones, routes, tasks, attachments, stations, audit, exports', async t => {
  const s = await boot(3462);
  t.after(() => s.stop());
  const { boss, db } = s;
  const cop = await s.officer('P1', 'Asha');

  await t.test('geofence flags a check-in outside the assigned zone', async () => {
    const z = await boss('/api/zones', { name: 'Ellis Bridge beat', lat: 23.0225, lng: 72.5714, radius_m: 500 });
    await boss('/api/zones', { name: 'bad', lat: 123, lng: 0, radius_m: 100 }, 400);
    await boss('/api/tasks', { badge: 'P1', note: 'Patrol Ellis Bridge', zone_id: z.id });
    assert.strictEqual((await cop('/api/me')).zones.length, 1);
    const far = await cop('/api/attendance', { action: 'in', loc: FAR });
    assert.strictEqual(far.flag, 'outside-zone');
    assert.strictEqual((await boss('/api/dashboard')).attendance[0].flag, 'outside-zone');
    await cop('/api/attendance', { action: 'out', loc: FAR });
    const near = await cop('/api/attendance', { action: 'in', loc: AHMEDABAD });
    assert.ok(!near.flag);
    assert.strictEqual((await boss('/api/dashboard')).attendance[0].flag, null);
  });

  await t.test('duty pings build a route', async () => {
    await cop('/api/ping', { loc: AHMEDABAD });
    assert.strictEqual((await cop('/api/ping', { loc: AHMEDABAD })).skipped, true); // rate limited
    await db.query("UPDATE pings SET at=at-interval '1 minute'");
    const p = await cop('/api/ping', { loc: FAR });
    assert.strictEqual(p.flag, 'outside-zone');
    const r = await boss('/api/routes');
    assert.strictEqual(r.routes.length, 1);
    assert.deepStrictEqual(r.routes[0].points.map(x => x.loc), [AHMEDABAD, FAR]);
    const d = await boss('/api/dashboard');
    assert.strictEqual(d.officers[0].last.loc, FAR);
    assert.strictEqual(d.officers[0].last_flag, 'outside-zone');
    assert.notStrictEqual((await db.query('SELECT loc FROM pings LIMIT 1')).rows[0].loc, AHMEDABAD); // encrypted at rest
    await cop('/api/ping', { loc: '' }, 400);
  });

  await t.test('pinging while off duty is refused', async () => {
    const other = await s.officer('P9', 'Off duty');
    await other('/api/ping', { loc: AHMEDABAD }, 409);
  });

  await t.test('tasks: priority, due dates, repeating, overdue', async () => {
    await boss('/api/tasks', { badge: 'P1', note: 'x', priority: 'urgent' }, 400);
    await boss('/api/tasks', { badge: 'P1', note: 'x', repeat: 'daily' }, 400); // needs a due date
    await boss('/api/tasks', { badge: 'P1', note: 'x', due: 'garbage' }, 400);
    await boss('/api/tasks', { badge: 'P1', note: 'x', due: new Date(Date.now() - 86400000).toISOString() }, 400);
    const due = new Date(Date.now() + 3600000).toISOString();
    await boss('/api/tasks', { badge: 'P1', note: 'Daily market round', priority: 'high', repeat: 'daily', due });
    await boss('/api/tasks', { badge: 'P1', note: 'Low one', priority: 'low' });
    const mine = (await cop('/api/me')).tasks;
    assert.strictEqual(mine[0].note, 'Daily market round'); // high priority first
    await cop('/api/tasks/done', { id: mine[0].id });
    await cop('/api/tasks/done', { id: mine[0].id }); // twice is harmless
    const after = (await cop('/api/me')).tasks.filter(x => x.note === 'Daily market round');
    assert.strictEqual(after.length, 2);
    const next = after.find(x => !x.done);
    assert.strictEqual(+new Date(next.due) - +new Date(due), 86400000); // same time tomorrow

    await boss('/api/tasks', { badge: 'P1', note: 'Soon due', due: new Date(Date.now() + 1500).toISOString() });
    assert.strictEqual((await boss('/api/dashboard')).tasks.find(x => x.note === 'Soon due').overdue, false);
    await sleep(2600); // the background job runs every 300 ms in tests
    assert.strictEqual((await boss('/api/dashboard')).tasks.find(x => x.note === 'Soon due').overdue, true);
    assert.strictEqual((await db.query("SELECT overdue_notified FROM tasks WHERE id=(SELECT MAX(id) FROM tasks WHERE done IS NULL AND recur='none' AND due IS NOT NULL)")).rows[0].overdue_notified, true);
  });

  await t.test('attachments: stored encrypted, shown to supervisors only', async () => {
    const key = 'photo-report';
    await cop('/api/attachments', { key, name: 'a.png', mime: 'image/png', data: PNG }, 404); // report first
    await cop('/api/reports', { type: 'Incident', details: 'Broken lamp', key, loc: AHMEDABAD });
    const a = await cop('/api/attachments', { key, name: 'a.png', mime: 'image/png', data: PNG });
    assert.ok(a.id);
    assert.strictEqual((await cop('/api/attachments', { key, name: 'a.png', mime: 'image/png', data: PNG })).dup, true); // retry is harmless
    await cop('/api/attachments', { key, name: 'x.exe', mime: 'application/x-msdownload', data: PNG }, 400);
    await cop('/api/attachments', { key, name: 'fake.png', mime: 'image/png', data: Buffer.from('<script>alert(1)</script>').toString('base64') }, 400);
    const png = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(n)]).toString('base64');
    await cop('/api/attachments', { key, name: 'big.png', mime: 'image/png', data: png(5.2 * 1024 * 1024) }, 400); // over the 5 MB file limit
    await cop('/api/attachments', { key, name: 'huge.png', mime: 'image/png', data: png(9 * 1024 * 1024) }, 413); // over the request limit
    assert.ok((await cop('/api/me')).user); // and the connection still works
    await cop('/api/attachments', { key, name: 'voice.webm', mime: 'audio/webm;codecs=opus', data: Buffer.from('voice-bytes').toString('base64') });
    const d = await boss('/api/dashboard');
    const rep = d.reports.find(r => r.details === 'Broken lamp');
    assert.deepStrictEqual(rep.attachments.map(x => x.mime), ['image/png', 'audio/webm']);
    const got = await boss.raw('/api/attachments/' + a.id);
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers.get('content-type'), 'image/png');
    assert.strictEqual(got.buf.toString('base64'), PNG);
    assert.match(got.headers.get('content-security-policy'), /sandbox/);
    const stored = (await db.query('SELECT data FROM attachments WHERE id=$1', [a.id])).rows[0].data;
    assert.ok(!stored.includes(Buffer.from(PNG, 'base64'))); // not plaintext in the database
    const stranger = await s.officer('P2', 'Other');
    assert.strictEqual((await stranger.raw('/api/attachments/' + a.id)).status, 404);
    assert.strictEqual((await cop.raw('/api/attachments/' + a.id)).status, 200); // the author can see their own
    assert.strictEqual((await s.client().raw('/api/attachments/' + a.id)).status, 401);
    for (let i = 0; i < 4; i++) await cop('/api/attachments', { key, name: i + '.webm', mime: 'audio/webm', data: Buffer.from('v' + i).toString('base64') }, i < 3 ? 200 : 400); // five per report: two uploaded above, three more fit, the sixth is refused
  });

  await t.test('stats for charts', async () => {
    const st = await boss('/api/stats');
    assert.ok(st.reportsPerDay.length >= 1 && st.reportsPerDay[0].day === day());
    assert.ok(st.byType.some(x => x.type === 'Incident'));
    assert.strictEqual(st.hoursPerOfficer[0].badge, 'P1');
    assert.ok(st.tasks.open >= 1 && st.tasks.overdue >= 1);
  });

  await t.test('stations keep supervisors to their own officers', async () => {
    const st = await boss('/api/stations', { name: 'North Station' });
    await boss('/api/stations', { name: 'north station' }, 409);
    await boss('/api/officers', { badge: 'N1', name: 'North officer', password: 'password1', station_id: st.id });
    await boss('/api/officers', { badge: 'NSUP', name: 'North sup', password: 'password1', role: 'supervisor', station_id: st.id });
    const north = await s.login('NSUP', 'password1');
    const d = await north('/api/dashboard');
    assert.deepStrictEqual(d.officers.map(o => o.badge), ['N1']);
    assert.strictEqual(d.reports.length, 0);
    assert.strictEqual(d.staff, undefined);
    await north('/api/officers/reset', { badge: 'P1', password: 'password2' }, 404);
    await north('/api/tasks', { badge: 'P1', note: 'nope' }, 404);
    await north('/api/officers/station', { badge: 'N1', station_id: 1 }, 403);
    await north('/api/audit', null, 403);
    assert.strictEqual((await north.raw('/api/attachments/1')).status, 404); // a report from another station
    const all = await boss('/api/dashboard');
    assert.ok(all.officers.length > 2 && all.staff.length >= 2);
    assert.deepStrictEqual((await boss('/api/dashboard?station=' + st.id)).officers.map(o => o.badge), ['N1']);
    await boss('/api/officers/station', { badge: 'N1', station_id: 1 });
    assert.strictEqual((await north('/api/dashboard')).officers.length, 0);
    await boss('/api/officers/role', { badge: 'SUP001', role: 'officer' }, 400); // not yourself
  });

  await t.test('audit log records sensitive actions', async () => {
    await boss('/api/officers/toggle', { badge: 'P2' });
    await boss('/api/officers/toggle', { badge: 'SUP001' }, 400);
    const rows = (await boss('/api/audit')).rows;
    const has = (action, target) => rows.some(r => r.action === action && (!target || r.target === target));
    assert.ok(has('user.add', 'P1') && has('password.reset') === false && has('user.disable', 'P2') && has('task.assign', 'P1') && has('zone.add'));
    assert.ok(rows.every(r => r.actor === 'SUP001'));
  });

  await t.test('CSV and PDF exports', async () => {
    const csv = await boss('/api/export.csv');
    assert.match(csv, /"Kind","Badge","Name".*"Flag"/);
    assert.match(csv, /"Attendance","P1","Asha".*"outside-zone"/);
    const pdf = await boss.raw('/api/export.pdf?from=' + day() + '&to=' + day());
    assert.strictEqual(pdf.status, 200);
    assert.strictEqual(pdf.buf.subarray(0, 5).toString(), '%PDF-');
    assert.strictEqual((await cop.raw('/api/export.pdf')).status, 403);
    assert.ok((await boss('/api/audit')).rows.some(r => r.action === 'export.pdf'));
  });

  await t.test('pagination', async () => {
    const d = await boss('/api/dashboard?limit=1&offset=0');
    assert.strictEqual(d.attendance.length, 1);
    assert.ok(d.total.attendance >= 2);
    assert.strictEqual((await boss('/api/dashboard?limit=1&offset=1')).attendance.length, 1);
  });

  await t.test('push subscriptions are validated', async () => {
    await cop('/api/push/subscribe', { kind: 'web', endpoint: 'http://insecure', keys: {} }, 400);
    await cop('/api/push/subscribe', { kind: 'expo', endpoint: 'nonsense' }, 400);
    await cop('/api/push/subscribe', { kind: 'expo', endpoint: 'ExponentPushToken[abc123]' });
    await cop('/api/push/subscribe', { kind: 'web', endpoint: 'https://push.example/abc', keys: { p256dh: 'a', auth: 'b' } });
    await cop('/api/push/subscribe', { kind: 'web', endpoint: 'https://push.example/abc', keys: { p256dh: 'a', auth: 'b' } }); // upsert
    assert.strictEqual(Number((await db.query('SELECT count(*) AS n FROM push_subs')).rows[0].n), 2);
    await cop('/api/logout', { endpoint: 'https://push.example/abc' });
    assert.strictEqual(Number((await db.query('SELECT count(*) AS n FROM push_subs')).rows[0].n), 1);
  });

  await t.test('translations are served in three languages', async () => {
    const i = await (await fetch(s.base + '/i18n.json')).json();
    for (const lang of ['en', 'hi', 'gu']) assert.ok(i[lang]['type.Patrol'], lang);
    const keys = Object.keys(i.en);
    for (const lang of ['hi', 'gu']) assert.deepStrictEqual(keys.filter(k => !i[lang][k]), [], `missing ${lang} translations`);
  });

  await t.test('cross-site POSTs are rejected', async () => {
    const again = await s.login('P1', 'password1'); // the earlier logout ended the old session
    assert.strictEqual((await again.raw('/api/sos', { loc: '' }, { origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await again.raw('/api/sos', { loc: '' }, { origin: s.base })).status, 200);
  });
});
