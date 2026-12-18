const test = require('node:test'), assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ebeat-unit-'));
const geo = require('../lib/geo');
const C = require('../lib/crypto');
const { csvLine } = require('../lib/export');

test('locations', () => {
  assert.deepStrictEqual(geo.parseLoc('23.02250, 72.57140'), { lat: 23.0225, lng: 72.5714 });
  assert.deepStrictEqual(geo.parseLoc('-33.8,151.2'), { lat: -33.8, lng: 151.2 });
  for (const bad of ['', null, 'x', '91, 0', '0, 181', '1;2', '1,2,3']) assert.strictEqual(geo.parseLoc(bad), null, String(bad));
});
test('distance and zones', () => {
  const a = { lat: 23.0225, lng: 72.5714 }, b = { lat: 23.0225, lng: 72.5814 }; // 0.01 degrees of longitude
  const d = geo.distance(a, b);
  assert.ok(d > 1000 && d < 1100, String(d)); // about 1.02 km at this latitude
  assert.strictEqual(geo.distance(a, a), 0);
  const zone = { ...a, radius_m: 500 };
  assert.strictEqual(geo.zoneFlag('23.0226, 72.5715', [zone]), null);
  assert.strictEqual(geo.zoneFlag('23.1, 72.9', [zone]), 'outside-zone');
  assert.strictEqual(geo.zoneFlag('', [zone]), 'no-location');
  assert.strictEqual(geo.zoneFlag('23.1, 72.9', []), null); // no zones assigned, nothing to flag
});
test('encryption round trip and tamper detection', () => {
  assert.strictEqual(C.dec(C.enc('Ünïcode ગુજરાતી 🚓')), 'Ünïcode ગુજરાતી 🚓');
  assert.strictEqual(C.enc(''), null);
  assert.notStrictEqual(C.enc('same'), C.enc('same')); // fresh IV every time
  const blob = Buffer.from(C.enc('secret'), 'base64');
  blob[blob.length - 1] ^= 1;
  assert.throws(() => C.dec(blob.toString('base64')));
  const bytes = Buffer.from([1, 2, 3, 0, 255]);
  assert.deepStrictEqual(C.decBytes(C.encBytes(bytes)), bytes);
});
test('password hashing', async () => {
  const h = await C.hash('correct horse');
  assert.ok(await C.verify('correct horse', h));
  assert.ok(!await C.verify('wrong', h));
  assert.ok(!await C.verify('anything', undefined)); // unknown badge
  assert.notStrictEqual(await C.hash('correct horse'), h); // salted
});
test('csv blocks spreadsheet formulas', () => {
  assert.strictEqual(csvLine(['=1+1', '+cmd', '-x', '@y', 'ok', 'say "hi"', null]), `"'=1+1","'+cmd","'-x","'@y","ok","say ""hi""",""`);
});
