// Offline queue logic for reports, photos and SOS. Pure CommonJS: no React Native imports, so it is unit tested with node.
// Storage and network are injected, so the same code runs in the app and in the tests.

const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

// What to do with an item after a failed request.
//   'stop'  - keep it, stop this flush (offline, server error, signed out)
//   'drop'  - the server rejected it for good; remove it and tell the officer
function classify(status) {
  if (!status) return 'stop';              // no response: offline or server unreachable
  if (status === 401) return 'stop';       // signed out; keep everything until the next login
  if (status === 408 || status === 429) return 'stop';
  if (status >= 500) return 'stop';
  return 'drop';                           // other 4xx: the request itself is wrong, retrying cannot help
}

// Wait before trying an item again: 30 s, 1 min, 2 min ... capped at 5 min
const retryDelay = attempts => Math.min(30000 * 2 ** Math.max(0, attempts - 1), 300000);
const isDue = (item, now) => !item.next || item.next <= now;
const failedOnce = (item, now) => ({ ...item, attempts: (item.attempts || 0) + 1, next: now + retryDelay((item.attempts || 0) + 1) });

const base64Bytes = b64 => Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);

// A report with its photos. Adding the same key twice keeps the first copy.
function enqueueReport(queue, item) {
  if (queue.some(q => q.key === item.key)) return queue;
  return [...queue, { ...item, photos: (item.photos || []).slice(0, MAX_PHOTOS), reportSent: false, attempts: 0 }];
}

// One waiting SOS per officer. Pressing again keeps the original time and only refreshes the location.
function enqueueSos(list, badge, loc, now = Date.now()) {
  const i = list.findIndex(s => s.badge === badge);
  if (i < 0) return [...list, { badge, loc: loc || '', at: new Date(now).toISOString(), attempts: 0 }];
  if (!loc) return list;
  return list.map((s, n) => (n === i ? { ...s, loc } : s));
}

const waitingReports = (queue, badge) => queue.filter(q => q.badge === badge);
const waitingSos = (list, badge) => list.filter(s => s.badge === badge);

// Send everything queued for one officer, oldest first.
//   call(path, body)   -> resolves with the JSON, or rejects with an Error that may carry .status
//   save(queue)        -> persists the queue; called after every change so a crash loses nothing
// Order per report: the report first, then its photos one by one (the server needs the report to exist).
// Returns { queue, rejected: [{ key, message, what }], stopped }
async function flushReports(queue, badge, { call, save, now = Date.now() }) {
  let q = queue;
  const rejected = [];
  let stopped = false;
  const update = async fn => { q = fn(q); await save(q); };
  const replace = (key, fn) => update(list => list.map(x => (x.key === key ? fn(x) : x)));
  const remove = key => update(list => list.filter(x => x.key !== key));

  for (const first of q.filter(x => x.badge === badge)) {
    if (stopped) break;
    let item = q.find(x => x.key === first.key);
    if (!item || !isDue(item, now)) continue;
    try {
      if (!item.reportSent) {
        const { photos, badge: _b, reportSent, attempts, next, ...report } = item;
        await call('/api/reports', report);   // a duplicate answer is still a success
        await replace(item.key, x => ({ ...x, reportSent: true }));
        item = q.find(x => x.key === item.key);
      }
    } catch (e) {
      if (classify(e.status) === 'drop') { rejected.push({ key: item.key, what: 'report', message: e.message, details: item.details }); await remove(item.key); }
      else { await replace(item.key, x => failedOnce(x, now)); stopped = true; }
      continue;
    }
    for (const photo of item.photos) {
      try {
        await call('/api/attachments', { key: item.key, name: photo.name, mime: photo.mime, data: photo.data });
        await replace(item.key, x => ({ ...x, photos: x.photos.filter(p => p.id !== photo.id) }));
      } catch (e) {
        if (classify(e.status) === 'drop') { rejected.push({ key: item.key, what: 'photo', message: e.message }); await replace(item.key, x => ({ ...x, photos: x.photos.filter(p => p.id !== photo.id) })); }
        else { await replace(item.key, x => failedOnce(x, now)); stopped = true; break; }
      }
    }
    const now2 = q.find(x => x.key === item.key);
    if (now2 && now2.reportSent && now2.photos.length === 0) await remove(item.key);
  }
  return { queue: q, rejected, stopped };
}

// Send the waiting SOS for one officer. A rejected location is retried once without it: the alert matters more.
async function flushSos(list, badge, { call, save, now = Date.now() }) {
  let l = list, delivered = 0, stopped = false;
  for (const s of list.filter(x => x.badge === badge)) {
    try {
      try { await call('/api/sos', { loc: s.loc }); }
      catch (e) { if (e.status === 400 && s.loc) await call('/api/sos', { loc: '' }); else throw e; }
      l = l.filter(x => x !== s && x.badge !== badge); delivered++;
      await save(l);
    } catch (e) {
      stopped = true;
      if (classify(e.status) === 'drop') { l = l.filter(x => x.badge !== badge); await save(l); }  // e.g. account disabled: nothing more to do
      else { l = l.map(x => (x.badge === badge ? { ...x, attempts: (x.attempts || 0) + 1 } : x)); await save(l); }
    }
  }
  return { list: l, delivered, stopped };
}

module.exports = { MAX_PHOTOS, MAX_PHOTO_BYTES, classify, retryDelay, isDue, base64Bytes, enqueueReport, enqueueSos,
  waitingReports, waitingSos, flushReports, flushSos };
