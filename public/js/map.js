import { el } from './util.js';
import { parseLoc } from './util.js';
import { t, fmt } from './i18n.js';

// Leaflet is loaded as a plain script (window.L). Tooltips get DOM nodes, never HTML strings,
// because names and report text are entered by other people.
const COLORS = ['#1d6fe0', '#7b2cbf', '#0891b2', '#d97706', '#be185d', '#15803d', '#9333ea', '#b45309'];
let map, picker, groups = {}, fitted = false;

export function initMap(onPick) {
  if (map || !window.L) return;
  map = L.map('map', { worldCopyJump: true }).setView([22.5, 79], 5);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap contributors' }).addTo(map);
  for (const k of ['zones', 'routes', 'reports', 'checkins', 'officers', 'sos']) groups[k] = L.featureGroup().addTo(map);
  map.on('click', e => {
    picker?.remove();
    picker = L.circleMarker(e.latlng, { radius: 7, color: '#fff', weight: 2, fillColor: '#111', fillOpacity: 1 }).addTo(map);
    onPick(Number(e.latlng.lat.toFixed(6)), Number(e.latlng.lng.toFixed(6)));
  });
}

export const resize = () => map?.invalidateSize();
export function setVisible(layer, on) {
  const g = groups[layer];
  if (g) on ? g.addTo(map) : g.remove();
}
export function fit() {
  if (!map) return;
  const all = L.featureGroup(Object.values(groups).filter(g => map.hasLayer(g)).flatMap(g => g.getLayers()));
  const b = all.getBounds();
  if (b.isValid()) map.fitBounds(b.pad(0.15), { maxZoom: 16 });
}

const tip = (layer, lines) => layer.bindTooltip(el('div', lines.filter(Boolean).join('\n')), { direction: 'top' });
const at = loc => { const p = parseLoc(loc); return p && [p.lat, p.lng]; };

export function draw({ officers, alerts, zones, reports, attendance, routes }) {
  if (!map) return;
  Object.values(groups).forEach(g => g.clearLayers());
  for (const z of zones) tip(L.circle([z.lat, z.lng], { radius: z.radius_m, color: '#1b7f3b', weight: 2, fillOpacity: 0.1 }).addTo(groups.zones), [z.name, z.radius_m + ' m']);
  routes.forEach((r, n) => {
    const color = COLORS[n % COLORS.length], pts = r.points.map(p => ({ ...p, ll: at(p.loc) })).filter(p => p.ll);
    if (pts.length > 1) tip(L.polyline(pts.map(p => p.ll), { color, weight: 3, opacity: 0.8 }).addTo(groups.routes), [r.name]);
    for (const p of pts) if (p.flag === 'outside-zone')
      tip(L.circleMarker(p.ll, { radius: 5, color: '#fff', weight: 1, fillColor: '#e07a00', fillOpacity: 1 }).addTo(groups.routes), [r.name, fmt(p.at), t('flag.outside-zone')]);
  });
  for (const r of reports) { const ll = at(r.loc); if (ll) tip(L.circleMarker(ll, { radius: 5, color: '#fff', weight: 1, fillColor: '#6b7280', fillOpacity: 0.9 }).addTo(groups.reports), [`${r.name} · ${t('type.' + r.type)}`, fmt(r.created), r.details.slice(0, 120)]); }
  for (const a of attendance) { const ll = at(a.in_loc); if (ll) tip(L.circleMarker(ll, { radius: 4, color: '#fff', weight: 1, fillColor: '#0891b2', fillOpacity: 0.9 }).addTo(groups.checkins), [a.name, fmt(a.check_in)]); }
  for (const o of officers) {
    const ll = o.last && at(o.last.loc);
    if (ll) tip(L.circleMarker(ll, { radius: 9, color: o.last_flag === 'outside-zone' ? '#e07a00' : '#fff', weight: 3, fillColor: '#1d6fe0', fillOpacity: 1 }).addTo(groups.officers),
      [`${o.name} (${o.badge})`, fmt(o.last.at), o.last_flag === 'outside-zone' ? t('flag.outside-zone') : '']);
  }
  for (const a of alerts) {
    const ll = at(a.loc);
    if (ll) tip(L.circleMarker(ll, { radius: 12, color: '#fff', weight: 3, fillColor: '#d62828', fillOpacity: 1 }).addTo(groups.sos), ['SOS', `${a.name} (${a.badge})`, fmt(a.created)]);
  }
  if (!fitted) { fitted = true; fit(); }
}
