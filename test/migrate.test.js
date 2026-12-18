// A database made by the first version of Policetatic must upgrade in place, keeping its data.
const test = require('node:test'), assert = require('node:assert');
const crypto = require('node:crypto');
const { boot } = require('./helpers');

const OLD = `
CREATE TABLE users(id SERIAL PRIMARY KEY, badge TEXT UNIQUE, name TEXT, role TEXT, pass TEXT);
CREATE TABLE attendance(id SERIAL PRIMARY KEY, user_id INTEGER, check_in TEXT, check_out TEXT, in_loc TEXT, out_loc TEXT);
CREATE TABLE reports(id SERIAL PRIMARY KEY, user_id INTEGER, type TEXT, created TEXT, details TEXT, loc TEXT);
CREATE TABLE alerts(id SERIAL PRIMARY KEY, user_id INTEGER, created TEXT, loc TEXT, resolved TEXT);
CREATE TABLE tasks(id SERIAL PRIMARY KEY, user_id INTEGER, created TEXT, note TEXT, done TEXT);
CREATE TABLE disabled(user_id INTEGER PRIMARY KEY);
CREATE TABLE sent(key TEXT PRIMARY KEY);`;

test('upgrade from the original schema', async () => {
  const salt = 'ab'.repeat(16);
  const oldHash = salt + ':' + crypto.scryptSync('oldpassword', salt, 64).toString('hex');
  const s = await boot(3463, {}, async db => {
    await db.query(OLD);
    await db.query("INSERT INTO users(badge,name,role,pass) VALUES('SUP001','Boss','supervisor',$1),('P1','Asha','officer',$1)", [oldHash]);
    await db.query(`INSERT INTO attendance(user_id,check_in,check_out) VALUES
      (2,'2026-12-01T04:00:00.000Z','2026-12-01T12:00:00.000Z'), (2,'2026-12-02T04:00:00.000Z',NULL), (2,'2026-12-02T04:00:01.000Z',NULL)`); // two open shifts: the old bug
    await db.query("INSERT INTO reports(user_id,type,created) VALUES(2,'Patrol','2026-12-01T05:00:00.000Z')");
    await db.query("INSERT INTO alerts(user_id,created,resolved) VALUES(2,'2026-12-01T06:00:00.000Z',NULL)");
    await db.query("INSERT INTO tasks(user_id,created,done) VALUES(2,'2026-12-01T06:00:00.000Z','2026-12-01T09:00:00.000Z')");
  });
  try {
    const boss = await s.login('SUP001', 'oldpassword'); // old password hashes still work
    const d = await boss('/api/dashboard');
    assert.strictEqual(d.me.role, 'admin'); // first supervisor becomes the admin
    assert.strictEqual(d.attendance.length, 3);
    assert.strictEqual(d.reports.length, 1);
    assert.strictEqual(d.alerts.length, 1);
    assert.strictEqual(d.tasks[0].done !== null, true);
    assert.strictEqual(d.officers.find(o => o.badge === 'P1').on_duty, true);
    assert.strictEqual(Number((await s.db.query('SELECT count(*) AS n FROM attendance WHERE check_out IS NULL')).rows[0].n), 1); // duplicates closed
    const type = (await s.db.query("SELECT data_type FROM information_schema.columns WHERE table_name='attendance' AND column_name='check_in'")).rows[0].data_type;
    assert.strictEqual(type, 'timestamp with time zone');
    assert.strictEqual((await boss(`/api/dashboard?from=2026-12-01&to=2026-12-01`)).attendance.length, 1); // plain dates now work on old data
    await s.restart(); // a second start on an already-upgraded database is a no-op
    await s.login('P1', 'oldpassword');
  } finally { await s.stop(); }
});
