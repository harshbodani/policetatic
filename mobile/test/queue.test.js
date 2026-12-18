const test = require('node:test'), assert = require('node:assert');
const Q = require('../lib/queue');

const err = status => Object.assign(new Error('e' + status), status ? { status } : {});
const report = (key, photos = []) => ({ key, badge: 'P1', type: 'Patrol', details: 'd' + key, loc: '', at: 'x', photos });
const photo = id => ({ id, name: id + '.jpg', mime: 'image/jpeg', data: 'AAAA' });
const harness = (handler) => { const calls = []; let saved = null; return { calls, get saved() { return saved; },
  call: async (path, body) => { calls.push([path, body]); return handler(path, body, calls.length); }, save: async q => { saved = q; } }; };

test('queue keeps the first copy of a report', () => {
  let q = Q.enqueueReport([], report('a'));
  q = Q.enqueueReport(q, { ...report('a'), details: 'changed' });
  assert.strictEqual(q.length, 1);
  assert.strictEqual(q[0].details, 'da');
});
test('no more than five photos per report', () => {
  assert.strictEqual(Q.enqueueReport([], report('a', ['1', '2', '3', '4', '5', '6'].map(photo)))[0].photos.length, 5);
});
test('one waiting SOS per officer; pressing again refreshes the location only', () => {
  let l = Q.enqueueSos([], 'P1', '', 1000);
  l = Q.enqueueSos(l, 'P1', '23.0, 72.5', 2000);
  l = Q.enqueueSos(l, 'P1', '', 3000);
  assert.strictEqual(l.length, 1);
  assert.strictEqual(l[0].loc, '23.0, 72.5');
  assert.strictEqual(l[0].at, new Date(1000).toISOString());
  assert.strictEqual(Q.enqueueSos(l, 'P2', '').length, 2);
  assert.strictEqual(Q.waitingSos(l, 'P2').length, 0);
});
test('error classification', () => {
  for (const s of [0, undefined, 401, 408, 429, 500, 503]) assert.strictEqual(Q.classify(s), 'stop', String(s));
  for (const s of [400, 403, 404, 409, 413]) assert.strictEqual(Q.classify(s), 'drop', String(s));
});
test('retry backoff grows and is capped', () => {
  assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 9].map(Q.retryDelay), [30000, 60000, 120000, 240000, 300000, 300000, 300000]);
  assert.ok(Q.isDue({}, 5) && Q.isDue({ next: 5 }, 5) && !Q.isDue({ next: 6 }, 5));
});
test('report is sent before its photos, in order, then removed', async () => {
  const h = harness(() => ({ ok: true }));
  const out = await Q.flushReports([report('a', [photo('1'), photo('2')])], 'P1', h);
  assert.deepStrictEqual(h.calls.map(c => c[0]), ['/api/reports', '/api/attachments', '/api/attachments']);
  assert.strictEqual(h.calls[1][1].key, 'a');
  assert.deepStrictEqual(h.calls[0][1].photos, undefined); // photos are not part of the report body
  assert.deepStrictEqual(out.queue, []);
  assert.deepStrictEqual(h.saved, []);
});
test('other officers\' items are left alone', async () => {
  const h = harness(() => ({}));
  const out = await Q.flushReports([{ ...report('a'), badge: 'P2' }], 'P1', h);
  assert.strictEqual(h.calls.length, 0);
  assert.strictEqual(out.queue.length, 1);
});
test('offline: nothing is lost, flush stops, backoff is set', async () => {
  const h = harness(() => { throw err(0); });
  const out = await Q.flushReports([report('a'), report('b')], 'P1', { ...h, now: 1000 });
  assert.strictEqual(h.calls.length, 1); // stops at the first failure
  assert.strictEqual(out.queue.length, 2);
  assert.strictEqual(out.queue[0].attempts, 1);
  assert.strictEqual(out.queue[0].next, 31000);
  assert.ok(out.stopped);
  const later = await Q.flushReports(out.queue, 'P1', { ...harness(() => ({})), now: 2000 }); // 'a' is still backing off; untried 'b' goes out
  assert.deepStrictEqual(later.queue.map(x => x.key), ['a']);
  const ok = harness(() => ({}));
  assert.strictEqual((await Q.flushReports(later.queue, 'P1', { ...ok, now: 40000 })).queue.length, 0);
});
test('server error or signed out keeps the report; a rejected one is dropped and reported', async () => {
  for (const status of [401, 500]) {
    const out = await Q.flushReports([report('a')], 'P1', harness(() => { throw err(status); }));
    assert.strictEqual(out.queue.length, 1, String(status));
  }
  const out = await Q.flushReports([report('a'), report('b')], 'P1', harness((p, body) => { if (body.key === 'a') throw err(400); return {}; }));
  assert.deepStrictEqual(out.rejected.map(r => r.key), ['a']);
  assert.strictEqual(out.queue.length, 0); // b still went through
});
test('a failed photo is retried alone: the report is not sent twice', async () => {
  let fail = true;
  const h = harness(p => { if (p === '/api/attachments' && fail) throw err(500); return {}; });
  let out = await Q.flushReports([report('a', [photo('1')])], 'P1', { ...h, now: 0 });
  assert.strictEqual(out.queue[0].reportSent, true);
  fail = false;
  const h2 = harness(() => ({}));
  out = await Q.flushReports(out.queue, 'P1', { ...h2, now: 10 ** 6 });
  assert.deepStrictEqual(h2.calls.map(c => c[0]), ['/api/attachments']);
  assert.strictEqual(out.queue.length, 0);
});
test('a photo the server refuses is dropped but the report stays accepted', async () => {
  const out = await Q.flushReports([report('a', [photo('1')])], 'P1', harness(p => { if (p === '/api/attachments') throw err(400); return {}; }));
  assert.deepStrictEqual(out.rejected.map(r => r.what), ['photo']);
  assert.strictEqual(out.queue.length, 0);
});
test('SOS: delivered and cleared; location rejected falls back to none; offline keeps it', async () => {
  const h = harness(() => ({}));
  const out = await Q.flushSos(Q.enqueueSos([], 'P1', '1, 2'), 'P1', h);
  assert.strictEqual(out.delivered, 1);
  assert.deepStrictEqual(out.list, []);
  const h2 = harness((p, body) => { if (body.loc) throw err(400); return {}; });
  assert.strictEqual((await Q.flushSos(Q.enqueueSos([], 'P1', '1, 2'), 'P1', h2)).delivered, 1);
  assert.deepStrictEqual(h2.calls.map(c => c[1].loc), ['1, 2', '']);
  const off = await Q.flushSos(Q.enqueueSos([], 'P1', '1, 2'), 'P1', harness(() => { throw err(0); }));
  assert.strictEqual(off.delivered, 0);
  assert.strictEqual(off.list.length, 1);
  assert.strictEqual(off.list[0].attempts, 1);
});
test('base64 size', () => {
  assert.strictEqual(Q.base64Bytes(Buffer.from('hello world').toString('base64')), 11);
  assert.strictEqual(Q.base64Bytes(Buffer.from('ab').toString('base64')), 2);
});
