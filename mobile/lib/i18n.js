// Translation helper (pure CommonJS). strings = { en: {key: text}, hi: {...}, gu: {...} }
const LANGS = ['en', 'hi', 'gu'];
const LOCALES = { en: 'en-IN', hi: 'hi-IN', gu: 'gu-IN' };

// Missing keys fall back to English, then to the key itself. {name} placeholders are filled from vars.
function makeT(strings, lang) {
  const own = strings[lang] || {}, en = strings.en || {};
  return (key, vars = {}) => String(own[key] ?? en[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}
const localeOf = lang => LOCALES[lang] || LOCALES.en;
const fmtDate = (value, lang) => (value ? new Date(value).toLocaleString(localeOf(lang), { dateStyle: 'medium', timeStyle: 'short' }) : '');

module.exports = { LANGS, makeT, localeOf, fmtDate };
