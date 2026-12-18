// Bundles the shared and mobile translations into lib/strings.json:  npm run sync-i18n
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', '..', 'i18n');
const out = { en: {}, hi: {}, gu: {} };
for (const f of ['common.json', 'mobile.json'])
  for (const [lang, map] of Object.entries(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))) Object.assign(out[lang] ||= {}, map);
fs.writeFileSync(path.join(__dirname, '..', 'lib', 'strings.json'), JSON.stringify(out, null, 1) + '\n');
console.log('lib/strings.json:', Object.keys(out.en).length, 'strings');
