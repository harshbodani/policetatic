// Strings come from /i18n.json (the server merges i18n/*.json). The last copy is kept for offline use.
let strings = { en: {} };
export let lang = 'en';
const LOCALES = { en: 'en-IN', hi: 'hi-IN', gu: 'gu-IN' };

export async function loadStrings() {
  try {
    strings = await (await fetch('/i18n.json')).json();
    localStorage.setItem('i18n', JSON.stringify(strings));
  } catch {
    try { strings = JSON.parse(localStorage.getItem('i18n')) || strings; } catch { /* use keys */ }
  }
  let saved = 'en';
  try { saved = localStorage.getItem('lang') || (navigator.language || 'en').slice(0, 2); } catch { /* private mode */ }
  lang = LOCALES[saved] ? saved : 'en';
  document.documentElement.lang = lang;
}

export const t = (key, vars = {}) =>
  String(strings[lang]?.[key] ?? strings.en?.[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
export const fmt = v => (v ? new Date(v).toLocaleString(LOCALES[lang], { dateStyle: 'medium', timeStyle: 'short' }) : '');
export const fmtDay = v => (v ? new Date(v).toLocaleDateString(LOCALES[lang], { day: 'numeric', month: 'short' }) : '');
export const num = v => Number(v).toLocaleString(LOCALES[lang]);

export function apply(root = document) {
  for (const n of root.querySelectorAll('[data-i18n]')) n.textContent = t(n.dataset.i18n);
  for (const n of root.querySelectorAll('[data-i18n-placeholder]')) n.placeholder = t(n.dataset.i18nPlaceholder);
  for (const n of root.querySelectorAll('[data-i18n-aria]')) n.setAttribute('aria-label', t(n.dataset.i18nAria));
}

export function setLang(l, onChange) {
  lang = LOCALES[l] ? l : 'en';
  try { localStorage.setItem('lang', lang); } catch { /* ignore */ }
  document.documentElement.lang = lang;
  apply();
  onChange?.();
}
export function langSelect(select, onChange) {
  select.replaceChildren(...Object.keys(LOCALES).map(l => new Option(t('lang.' + l), l)));
  select.value = lang;
  select.onchange = () => setLang(select.value, onChange);
}
