// Emergency password reset for any account, including the admin, run on the server:
//   docker compose exec server node scripts/reset-password.js SUP001
//   node scripts/reset-password.js SUP001 'a new password'
const crypto = require('node:crypto');
const db = require('../lib/db');
const C = require('../lib/crypto');

(async () => {
  const badge = String(process.argv[2] || '').trim().toUpperCase();
  if (!badge) { console.error('Usage: node scripts/reset-password.js BADGE [new password]'); process.exit(1); }
  const pw = process.argv[3] || crypto.randomBytes(9).toString('base64url');
  if (pw.length < 8) { console.error('Password needs 8+ characters'); process.exit(1); }
  const u = await db.one('SELECT id FROM users WHERE badge=?', badge);
  if (!u) { console.error('No such badge: ' + badge); process.exit(1); }
  await db.run('UPDATE users SET pass=? WHERE id=?', await C.hash(pw), u.id);
  await db.run('DELETE FROM sessions WHERE user_id=?', u.id);
  await db.run('DELETE FROM attempts WHERE key LIKE ?', `u:${badge}|%`);
  await db.run('DELETE FROM disabled WHERE user_id=?', u.id);
  await db.run("INSERT INTO audit(actor,action,target,detail) VALUES('cli','password.reset',?,'command line')", badge);
  console.log(`Password for ${badge} is now: ${pw}`);
  await db.pool.end();
})().catch(e => { console.error(e.message); process.exit(1); });
