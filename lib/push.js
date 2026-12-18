// Push notifications: Web Push (browsers, VAPID) and Expo push (the phone app).
// Everything here is best-effort: a failed push never fails the request that caused it.
const fs = require('node:fs');
const path = require('node:path');
const webpush = require('web-push');
const { DIR } = require('./crypto');
const { q, run } = require('./db');

const enabled = process.env.PUSH !== 'off';
let vapid = null;

function init() {
  if (!enabled) return;
  const file = path.join(DIR, 'vapid.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(webpush.generateVAPIDKeys()), { mode: 0o600 });
  vapid = JSON.parse(fs.readFileSync(file, 'utf8'));
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@localhost.invalid', vapid.publicKey, vapid.privateKey);
}
const publicKey = () => vapid?.publicKey || null;

async function deliver(subs, payload) {
  if (!enabled || !subs.length) return;
  const expo = [];
  await Promise.all(subs.map(async s => {
    if (s.kind === 'expo') return expo.push(s);
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, JSON.stringify(payload), { TTL: 3600 });
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await run('DELETE FROM push_subs WHERE id=?', s.id).catch(() => {});
    }
  }));
  if (!expo.length) return;
  try {
    const res = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(expo.map(s => ({ to: s.endpoint, title: payload.title, body: payload.body, data: { url: payload.url }, sound: 'default' }))),
    });
    const { data } = await res.json();
    await Promise.all((data || []).map((t, i) => t.details?.error === 'DeviceNotRegistered'
      ? run('DELETE FROM push_subs WHERE id=?', expo[i].id).catch(() => {}) : null));
  } catch { /* offline or Expo unreachable: ignore */ }
}

const toUsers = (ids, payload) => enabled && ids.length
  ? q('SELECT * FROM push_subs WHERE user_id = ANY(?::int[])', ids).then(s => deliver(s, payload)).catch(() => {}) : null;

// Every supervisor of a station plus all admins
const toBosses = (station, payload) => enabled
  ? q(`SELECT p.* FROM push_subs p JOIN users u ON u.id=p.user_id
       WHERE (u.role='admin' OR (u.role='supervisor' AND u.station_id=?))
       AND NOT EXISTS (SELECT 1 FROM disabled d WHERE d.user_id=u.id)`, station).then(s => deliver(s, payload)).catch(() => {}) : null;

module.exports = { init, publicKey, toUsers, toBosses };
