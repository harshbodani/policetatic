const { Pool, Client } = require('pg');

const URL = process.env.DATABASE_URL || 'postgres://ebeat:ebeat@localhost:5432/ebeat';
const pool = new Pool({ connectionString: URL, max: Number(process.env.DB_POOL || 10) });
pool.on('error', e => console.error('Database pool error:', e.message));

const toSql = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + ++i); };
const api = exec => {
  const run = (sql, ...a) => exec(toSql(sql), a);
  const q = async (sql, ...a) => (await run(sql, ...a)).rows;
  const one = async (sql, ...a) => (await q(sql, ...a))[0];
  return { run, q, one };
};
const { run, q, one } = api((sql, a) => pool.query(sql, a));

// Run fn inside one transaction on one connection
async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(api((sql, a) => c.query(sql, a)));
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS stations(id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL);
INSERT INTO stations(id,name) VALUES(1,'Main Station') ON CONFLICT DO NOTHING;
SELECT setval(pg_get_serial_sequence('stations','id'), (SELECT MAX(id) FROM stations));

CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY, badge TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL, pass TEXT NOT NULL,
  station_id INTEGER NOT NULL DEFAULT 1 REFERENCES stations(id));
CREATE TABLE IF NOT EXISTS disabled(user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS zones(id SERIAL PRIMARY KEY, station_id INTEGER NOT NULL DEFAULT 1 REFERENCES stations(id),
  name TEXT NOT NULL, lat DOUBLE PRECISION NOT NULL, lng DOUBLE PRECISION NOT NULL, radius_m INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS attendance(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  check_in TIMESTAMPTZ NOT NULL, check_out TIMESTAMPTZ, in_loc TEXT, out_loc TEXT, flag TEXT);
CREATE TABLE IF NOT EXISTS reports(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL, created TIMESTAMPTZ NOT NULL, details TEXT, loc TEXT, key TEXT);
CREATE TABLE IF NOT EXISTS alerts(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  created TIMESTAMPTZ NOT NULL, loc TEXT, resolved TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS tasks(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  created TIMESTAMPTZ NOT NULL, note TEXT, done TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS pings(id BIGSERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at TIMESTAMPTZ NOT NULL DEFAULT now(), loc TEXT, flag TEXT);
CREATE TABLE IF NOT EXISTS attachments(id SERIAL PRIMARY KEY, report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id), name TEXT, mime TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT NOT NULL,
  data BYTEA NOT NULL, created TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS attempts(key TEXT PRIMARY KEY, n INTEGER NOT NULL, until TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), actor_id INTEGER,
  actor TEXT, action TEXT NOT NULL, target TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS push_subs(id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, endpoint TEXT NOT NULL, keys TEXT, UNIQUE(kind, endpoint));
`;

const COLUMNS = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS station_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE attendance ADD COLUMN IF NOT EXISTS flag TEXT;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS key TEXT;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS updated TIMESTAMPTZ;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE alerts ADD COLUMN IF NOT EXISTS resolved_by TEXT;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due TIMESTAMPTZ;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS recur TEXT NOT NULL DEFAULT 'none';
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS zone_id INTEGER REFERENCES zones(id) ON DELETE SET NULL;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS overdue_notified BOOLEAN NOT NULL DEFAULT FALSE;
`;

// Older versions stored timestamps as ISO text; convert them in place.
const TEXT_TIMES = [['attendance', 'check_in'], ['attendance', 'check_out'], ['reports', 'created'],
  ['alerts', 'created'], ['alerts', 'resolved'], ['tasks', 'created'], ['tasks', 'done']];

const INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS attendance_one_open ON attendance(user_id) WHERE check_out IS NULL;
CREATE INDEX IF NOT EXISTS attendance_in ON attendance(check_in);
CREATE INDEX IF NOT EXISTS attendance_user ON attendance(user_id, check_in);
CREATE UNIQUE INDEX IF NOT EXISTS reports_user_key ON reports(user_id, key);
CREATE INDEX IF NOT EXISTS reports_created ON reports(created);
CREATE INDEX IF NOT EXISTS reports_user ON reports(user_id, created);
CREATE INDEX IF NOT EXISTS alerts_open ON alerts(user_id) WHERE resolved IS NULL;
CREATE INDEX IF NOT EXISTS tasks_user ON tasks(user_id, done);
CREATE INDEX IF NOT EXISTS tasks_due ON tasks(due) WHERE done IS NULL;
CREATE INDEX IF NOT EXISTS pings_user_at ON pings(user_id, at);
CREATE INDEX IF NOT EXISTS attachments_report ON attachments(report_id);
CREATE UNIQUE INDEX IF NOT EXISTS attachments_dedupe ON attachments(report_id, sha);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS audit_at ON audit(at);
`;

async function migrate() {
  // One advisory lock so several servers starting together do not race on the schema.
  const c = new Client({ connectionString: URL });
  await c.connect();
  try {
    await c.query('SELECT pg_advisory_lock(7342001)');
    await c.query(SCHEMA);
    await c.query(COLUMNS);
    for (const [t, col] of TEXT_TIMES) {
      const r = await c.query('SELECT data_type FROM information_schema.columns WHERE table_name=$1 AND column_name=$2', [t, col]);
      if (r.rows[0]?.data_type === 'text')
        await c.query(`ALTER TABLE ${t} ALTER COLUMN ${col} TYPE TIMESTAMPTZ USING NULLIF(${col},'')::timestamptz`);
    }
    // Keep only the newest open shift per officer before the unique index goes on.
    await c.query(`UPDATE attendance a SET check_out=a.check_in WHERE a.check_out IS NULL AND EXISTS
      (SELECT 1 FROM attendance b WHERE b.user_id=a.user_id AND b.check_out IS NULL AND b.id>a.id)`);
    // Same idempotency key twice (the old race) collapses to the first report.
    await c.query(`DELETE FROM reports a USING reports b WHERE a.key IS NOT NULL AND a.user_id=b.user_id AND a.key=b.key AND a.id>b.id`);
    await c.query(INDEXES);
    await c.query("UPDATE alerts SET updated=created WHERE updated IS NULL");
    // Move the old idempotency table's job to reports.key; it is no longer used.
    await c.query('DROP TABLE IF EXISTS sent');
    // The first account becomes the admin when upgrading from a version without roles.
    await c.query(`UPDATE users SET role='admin' WHERE id=(SELECT MIN(id) FROM users WHERE role='supervisor')
      AND NOT EXISTS (SELECT 1 FROM users WHERE role='admin')`);
  } finally {
    await c.query('SELECT pg_advisory_unlock(7342001)').catch(() => {});
    await c.end();
  }
}

module.exports = { pool, run, q, one, tx, migrate, URL };
