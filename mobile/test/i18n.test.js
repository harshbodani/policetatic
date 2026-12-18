const test = require('node:test'), assert = require('node:assert');
const { makeT, fmtDate, localeOf } = require('../lib/i18n');
const strings = require('../lib/strings.json');

test('every string exists in English, Hindi and Gujarati', () => {
  const keys = Object.keys(strings.en);
  assert.ok(keys.length > 40);
  for (const lang of ['hi', 'gu']) {
    assert.deepStrictEqual(keys.filter(k => !strings[lang][k]), [], 'missing in ' + lang);
    assert.deepStrictEqual(Object.keys(strings[lang]).filter(k => !(k in strings.en)), [], 'extra in ' + lang);
  }
});
test('translations are real, not copies of English (except names)', () => {
  const same = k => strings.hi[k] === strings.en[k] || strings.gu[k] === strings.en[k];
  const copied = Object.keys(strings.en).filter(same).filter(k => !k.startsWith('lang.'));
  assert.ok(copied.length < 6, 'untranslated: ' + copied.join(', '));
});
test('fallback to English, then to the key; placeholders filled', () => {
  const s = { en: { a: 'Hello {name}', b: 'Only English' }, hi: { a: 'नमस्ते {name}' } };
  assert.strictEqual(makeT(s, 'hi')('a', { name: 'Asha' }), 'नमस्ते Asha');
  assert.strictEqual(makeT(s, 'hi')('b'), 'Only English');
  assert.strictEqual(makeT(s, 'gu')('b'), 'Only English');
  assert.strictEqual(makeT(s, 'hi')('missing'), 'missing');
  assert.strictEqual(makeT(s, 'en')('a', {}), 'Hello {name}');
});
test('locales', () => {
  assert.strictEqual(localeOf('gu'), 'gu-IN');
  assert.strictEqual(localeOf('xx'), 'en-IN');
  assert.strictEqual(fmtDate(null, 'en'), '');
  assert.ok(fmtDate('2026-12-17T10:00:00Z', 'en').length > 5);
});
test('strings.json is in sync with i18n/*.json', () => {
  const fs = require('node:fs'), path = require('node:path');
  const dir = path.join(__dirname, '..', '..', 'i18n'), out = { en: {}, hi: {}, gu: {} };
  for (const f of ['common.json', 'mobile.json']) for (const [l, m] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))) Object.assign(out[l], m);
  assert.deepStrictEqual(strings, out, 'run: npm run sync-i18n (in mobile/)');
});
