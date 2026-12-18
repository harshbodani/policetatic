import { t, num } from './i18n.js';
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, text) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
};
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function frame(node, w, h, label) {
  const root = svg('svg', { viewBox: `0 0 ${w} ${h}`, class: 'chart', role: 'img', 'aria-label': label });
  node.replaceChildren(root);
  return root;
}
const empty = node => { node.replaceChildren(Object.assign(document.createElement('p'), { className: 'muted', textContent: t('w.nodata') })); };

// Horizontal bars: label on the left, value at the end. items = [{ label, value }]
export function hbars(node, items, { unit = '' } = {}) {
  if (!items.length) return empty(node);
  const row = 26, w = 400, h = items.length * row + 4, max = Math.max(...items.map(i => i.value), 1);
  const root = frame(node, w, h, items.map(i => `${i.label}: ${num(i.value)}${unit}`).join(', '));
  items.forEach((i, n) => {
    const y = n * row + 2, len = Math.max(2, (i.value / max) * 210);
    const g = svg('g');
    g.append(svg('title', {}, `${i.label}: ${num(i.value)}${unit}`),
      svg('text', { x: 0, y: y + 16 }, cut(i.label, 18)),
      svg('rect', { x: 130, y: y + 3, width: len, height: 17, rx: 3, class: 'bar' }),
      svg('text', { x: 136 + len, y: y + 16 }, num(i.value) + unit));
    root.append(g);
  });
}

// Vertical bars over time. items = [{ label, value }] in order
export function vbars(node, items) {
  if (!items.length) return empty(node);
  const w = 400, h = 170, pad = 22, base = h - 24, max = Math.max(...items.map(i => i.value), 1);
  const root = frame(node, w, h, items.map(i => `${i.label}: ${num(i.value)}`).join(', '));
  root.append(svg('line', { x1: 0, x2: w, y1: base, y2: base, class: 'axis' }));
  const slot = (w - 8) / items.length, bw = Math.min(28, slot * 0.7), every = Math.ceil(items.length / 7);
  items.forEach((i, n) => {
    const bh = Math.max(2, (i.value / max) * (base - pad)), x = 4 + n * slot + (slot - bw) / 2;
    const g = svg('g');
    g.append(svg('title', {}, `${i.label}: ${num(i.value)}`), svg('rect', { x, y: base - bh, width: bw, height: bh, rx: 3, class: 'bar' }));
    if (items.length <= 16) g.append(svg('text', { x: x + bw / 2, y: base - bh - 4, 'text-anchor': 'middle' }, num(i.value)));
    if (n % every === 0) g.append(svg('text', { x: x + bw / 2, y: h - 8, 'text-anchor': 'middle' }, i.label));
    root.append(g);
  });
}
