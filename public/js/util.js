import { t, fmt } from './i18n.js';

export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];
// Always textContent, never innerHTML: names and report text come from other people.
export const el = (tag, text = '', cls) => {
  const n = Object.assign(document.createElement(tag), { textContent: text });
  if (cls) n.className = cls;
  return n;
};
export const state = { me: null };

export function say(text, ok = false) {
  const m = $('#msg');
  m.textContent = text || '';
  m.classList.toggle('ok', ok);
}

export async function call(url, data) {
  const res = await fetch(url, data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(out.error || 'Error ' + res.status), { status: res.status });
  return out;
}
// Network trouble or a server problem: keep the item and try again later. Anything else: the server said no.
export const retryable = e => !e.status || e.status === 401 || e.status === 408 || e.status === 429 || e.status >= 500;

export const btn = (label, fn, cls) => {
  const b = el('button', label, cls);
  b.type = 'button';
  b.onclick = async () => {
    b.disabled = true;
    try { await fn(); } catch (e) { say(e.message); } finally { b.disabled = false; }
  };
  return b;
};

export function table(node, head, rows) {
  const thead = el('thead'), tr = el('tr');
  tr.append(...head.map(h => Object.assign(el('th', h), { scope: 'col' })));
  thead.append(tr);
  const tbody = el('tbody');
  for (const r of rows) {
    const row = el('tr');
    for (const c of r) {
      const td = el('td');
      if (c instanceof Node) td.append(c);
      else if (c && typeof c === 'object' && 'text' in c) { td.textContent = c.text; td.className = c.cls || ''; }
      else td.textContent = c ?? '';
      row.append(td);
    }
    tbody.append(row);
  }
  node.replaceChildren(thead, tbody);
}

export function options(select, list, all) {
  const old = select.value;
  select.replaceChildren(...(all != null ? [new Option(all, '')] : []), ...list.map(([v, text]) => new Option(text, v)));
  if ([...select.options].some(o => o.value === old)) select.value = old;
}

export const parseLoc = s => {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s || '');
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
};
export const flagText = f => (f ? t('flag.' + f) : '');

// Photos as thumbnails that open full size; voice notes as players. Served by the server only to people allowed to see them.
export function attachmentNodes(list) {
  return (list || []).map(a => {
    const box = el('span', '', 'thumb'), url = '/api/attachments/' + a.id;
    if (a.mime.startsWith('image/')) {
      const link = Object.assign(el('a'), { href: url, target: '_blank', rel: 'noopener' });
      const img = Object.assign(new Image(), { src: url, alt: a.name, loading: 'lazy' });
      link.append(img);
      box.append(link);
    } else {
      const audio = Object.assign(document.createElement('audio'), { controls: true, preload: 'none', src: url });
      audio.setAttribute('aria-label', a.name);
      box.append(audio);
    }
    return box;
  });
}

export const time = fmt;
export const debounce = (fn, ms) => { let id; return (...a) => { clearTimeout(id); id = setTimeout(() => fn(...a), ms); }; };

// Small key-value store in IndexedDB. Queued photos can be megabytes, too big for localStorage.
let dbp;
const open = () => (dbp ||= new Promise((ok, fail) => {
  const r = indexedDB.open('policetatic', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => fail(r.error);
}));
const run = async (mode, fn) => {
  const db = await open();
  return new Promise((ok, fail) => {
    const req = fn(db.transaction('kv', mode).objectStore('kv'));
    req.onsuccess = () => ok(req.result);
    req.onerror = () => fail(req.error);
  });
};
export const store = {
  get: async (k, fallback) => { try { return (await run('readonly', s => s.get(k))) ?? fallback; } catch { return fallback; } },
  set: (k, v) => run('readwrite', s => s.put(v, k)),
};

export const toBase64 = blob => new Promise((ok, fail) => {
  const r = new FileReader();
  r.onload = () => ok(String(r.result).split(',')[1]);
  r.onerror = () => fail(r.error);
  r.readAsDataURL(blob);
});
export const b64Bytes = b => Math.floor((b.length * 3) / 4) - (b.endsWith('==') ? 2 : b.endsWith('=') ? 1 : 0);
