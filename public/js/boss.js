import { $, $$, el, state, say, call, btn, table, options, attachmentNodes, flagText, debounce } from './util.js';
import { t, fmt, fmtDay, num } from './i18n.js';
import { hbars, vbars } from './charts.js';
import * as map from './map.js';

const PAGE = 200;
let data = null, stream = null, audit = [], auditMore = false, ctx = null;
const admin = () => state.me.user.role === 'admin';

// A short three-beep alarm. Browsers only allow sound after the person has touched the page once.
function beep() {
  try {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.25, 0.5].forEach(d => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.2, ctx.currentTime + d); g.gain.setValueAtTime(0, ctx.currentTime + d + 0.15);
      o.start(ctx.currentTime + d); o.stop(ctx.currentTime + d + 0.2);
    });
  } catch { /* no sound available */ }
}

function params(extra = {}) {
  const f = new FormData($('#filters')), p = new URLSearchParams();
  for (const k of ['from', 'to', 'officer', 'type', 'station']) if (f.get(k)) p.set(k, f.get(k)); // plain dates are whole days on the server
  for (const [k, v] of Object.entries(extra)) p.set(k, v);
  return p;
}

// ---------- loading ----------
export async function load() {
  const p = params();
  const [d, stats, routes] = await Promise.all([call('/api/dashboard?' + params({ limit: PAGE })), call('/api/stats?' + p), call('/api/routes?' + p)]);
  data = { ...d, stats, routes: routes.routes };
  $('#csv').href = '/api/export.csv?' + p;
  $('#pdf').href = '/api/export.pdf?' + p;
  draw();
  if (admin()) { await loadAudit(true); }
}

async function more(kind) {
  const have = data[kind].length;
  const d = await call('/api/dashboard?' + params({ limit: PAGE, offset: have }));
  data[kind].push(...d[kind]);
  data.total = d.total;
  draw();
}

async function loadAudit(reset) {
  const rows = (await call('/api/audit?limit=100&offset=' + (reset ? 0 : audit.length))).rows;
  audit = reset ? rows : [...audit, ...rows];
  auditMore = rows.length === 100;
  drawAudit();
}

// ---------- drawing ----------
const person = (name, badge) => `${name} (${badge})`;

function draw() {
  const d = data, isAdmin = admin();
  $$('.admin-only').forEach(n => (n.hidden = !isAdmin));

  const hours = d.stats.hoursPerOfficer.reduce((s, x) => s + x.hours, 0);
  const incidents = d.stats.byType.find(x => x.type === 'Incident')?.n || 0;
  $('#stats').replaceChildren(...[
    ['w.stat.onduty', d.onDuty], ['w.stat.officers', d.officers.length], ['w.stat.hours', hours.toFixed(1)],
    ['w.stat.reports', d.total.reports], ['w.stat.incidents', incidents], ['w.stat.open', d.stats.tasks.open],
    ['w.stat.overdue', d.stats.tasks.overdue, d.stats.tasks.overdue > 0],
  ].map(([key, n, bad]) => { const box = el('div', t(key), bad ? 'bad' : ''); box.prepend(el('b', num(n))); return box; }));

  $('#alerts').replaceChildren(...d.alerts.map(a => {
    const box = el('div', '', 'alert'), more = a.count > 1 ? ' ×' + a.count : '';
    box.append(el('span', t('w.sos.from', { name: a.name, badge: a.badge, time: fmt(a.created), loc: a.loc || t('w.sos.noloc') }) + more),
      btn(t('w.resolve'), async () => { await call('/api/alerts/resolve', { id: a.id }); await load(); }));
    return box;
  }));

  // selects
  const officers = d.officers.filter(o => !o.off);
  options($('#assign [name=badge]'), officers.map(o => [o.badge, person(o.name, o.badge)]));
  options($('#assign [name=priority]'), ['low', 'normal', 'high'].map(x => [x, t('priority.' + x)]));
  const prio = $('#assign [name=priority]');
  if (!prio.dataset.init) { prio.value = 'normal'; prio.dataset.init = '1'; } // normal is the default; later redraws keep the choice
  options($('#assign [name=repeat]'), ['none', 'daily', 'weekly'].map(x => [x, t('recur.' + x)]));
  options($('#assign [name=zone_id]'), d.zones.map(z => [z.id, z.name]), t('w.zone.none'));
  options($('#filters [name=officer]'), d.officers.map(o => [o.badge, person(o.name, o.badge)]), t('w.all.officers'));
  options($('#filters [name=type]'), d.types.map(x => [x, t('type.' + x)]), t('w.all.types'));
  const stations = d.stations.map(s => [s.id, s.name]);
  options($('#filters [name=station]'), stations, t('w.all.stations'));
  options($('#zoneform [name=station_id]'), stations);
  options($('#add [name=station_id]'), stations);
  options($('#add [name=role]'), ['officer', 'supervisor', 'admin'].map(x => [x, t('role.' + x)]));

  const stationName = id => d.stations.find(s => s.id === id)?.name || '';
  const status = o => ({ text: o.off ? t('w.status.disabled') : o.on_duty ? t('w.status.onduty') : t('w.status.off') });

  table($('#work'), [t('w.officer'), t('w.task.note'), t('w.col.priority'), t('w.col.due'), t('w.col.zone'), t('w.col.repeat'), t('w.col.status')],
    d.tasks.map(x => [person(x.name, x.badge), { text: x.note, cls: 'wrap' }, el('span', t('priority.' + x.priority), 'badge ' + x.priority),
      x.due ? el('span', fmt(x.due), x.overdue ? 'overdue' : '') : '', x.zone || '', x.recur === 'none' ? '' : t('recur.' + x.recur),
      x.done ? t('w.task.finished', { time: fmt(x.done) }) : x.overdue ? el('span', t('w.task.overdue'), 'overdue') : t('w.task.open')]));

  table($('#zonelist'), [t('w.zone.name'), t('w.zone.lat'), t('w.zone.lng'), t('w.zone.radius'), ...(admin() ? [t('w.station')] : []), ''],
    d.zones.map(z => [z.name, z.lat, z.lng, z.radius_m, ...(admin() ? [stationName(z.station_id)] : []),
      btn(t('w.delete'), async () => { if (confirm(t('w.zone.confirm', { name: z.name }))) { await call('/api/zones/delete', { id: z.id }); await load(); } }, 'ghost')]));

  table($('#people'), [t('w.officer'), t('w.badge'), t('w.col.status'), ...(admin() ? [t('w.station')] : []), t('w.col.access'), t('w.col.password')],
    d.officers.map(o => [o.name, o.badge, (() => { const s = el('span'); s.append(el('i', '', 'dot' + (o.on_duty ? ' on' : '')), status(o).text); return s; })(),
      ...(admin() ? [stationSelect(o, d.stations)] : []),
      btn(o.off ? t('w.enable') : t('w.disable'), async () => { await call('/api/officers/toggle', { badge: o.badge }); await load(); }, 'ghost'),
      resetButton(o)]));

  if (admin()) {
    table($('#staff'), [t('w.fullname'), t('w.badge'), t('w.col.role'), t('w.station'), t('w.col.access'), t('w.col.password')],
      d.staff.map(s => [s.name, s.badge, roleSelect(s), stationSelect(s, d.stations),
        s.badge === state.me.user.badge ? '' : btn(s.off ? t('w.enable') : t('w.disable'), async () => { await call('/api/officers/toggle', { badge: s.badge }); await load(); }, 'ghost'),
        resetButton(s)]));
    $('#stationlist').replaceChildren(...d.stations.map(s => el('li', s.name)));
  }

  table($('#att'), [t('w.officer'), t('w.col.in'), t('w.col.out'), t('w.col.loc_in'), t('w.col.loc_out'), t('w.col.flag')],
    d.attendance.map(a => [person(a.name, a.badge), fmt(a.check_in), a.check_out ? fmt(a.check_out) : t('w.status.onduty'), a.in_loc, a.out_loc,
      a.flag ? el('span', flagText(a.flag), 'badge warn') : '']));
  table($('#rep'), [t('w.col.time'), t('w.officer'), t('w.col.type'), t('w.col.details'), t('w.col.location'), t('w.col.files')],
    d.reports.map(r => { const files = el('div', '', 'thumbs'); files.append(...attachmentNodes(r.attachments));
      return [fmt(r.created), person(r.name, r.badge), t('type.' + r.type), { text: r.details, cls: 'wrap' }, r.loc, files]; }));
  count('att', d.attendance.length, d.total.attendance);
  count('rep', d.reports.length, d.total.reports);

  hbars($('#chart-types'), d.stats.byType.map(x => ({ label: t('type.' + x.type), value: x.n })));
  hbars($('#chart-hours'), d.stats.hoursPerOfficer.slice(0, 12).map(x => ({ label: x.name, value: x.hours })), { unit: ' h' });
  vbars($('#chart-days'), d.stats.reportsPerDay.map(x => ({ label: fmtDay(x.day + 'T12:00:00'), value: x.n })));

  map.draw({ officers: d.officers, alerts: d.alerts, zones: d.zones, reports: d.reports, attendance: d.attendance, routes: d.routes });
}

function count(id, shown, total) {
  $('#' + id + '-count').textContent = t('w.count', { shown: num(shown), total: num(total) });
  $('#' + id + '-more').hidden = shown >= total;
}

function drawAudit() {
  table($('#audit'), [t('w.col.time'), t('w.col.actor'), t('w.col.action'), t('w.col.target'), t('w.col.detail')],
    audit.map(r => [fmt(r.at), r.actor || '', r.action, r.target || '', r.detail || '']));
  $('#audit-more').hidden = !auditMore;
}

function resetButton(o) {
  return btn(t('w.reset'), async () => {
    const password = prompt(t('w.reset.prompt', { name: o.name }));
    if (password) { await call('/api/officers/reset', { badge: o.badge, password }); say(t('w.reset.done'), true); }
  }, 'ghost');
}
function stationSelect(u, stations) {
  const s = document.createElement('select');
  s.setAttribute('aria-label', t('w.station'));
  options(s, stations.map(x => [x.id, x.name]));
  s.value = u.station_id;
  s.onchange = async () => { try { await call('/api/officers/station', { badge: u.badge, station_id: s.value }); await load(); } catch (e) { say(e.message); s.value = u.station_id; } };
  return s;
}
function roleSelect(u) {
  const s = document.createElement('select');
  s.setAttribute('aria-label', t('w.col.role'));
  options(s, ['officer', 'supervisor', 'admin'].map(x => [x, t('role.' + x)]));
  s.value = u.role;
  s.disabled = u.badge === state.me.user.badge;
  s.onchange = async () => { try { await call('/api/officers/role', { badge: u.badge, role: s.value }); await load(); } catch (e) { say(e.message); s.value = u.role; } };
  return s;
}

// ---------- wiring ----------
const act = fn => async function (e) {
  e.preventDefault?.();
  const form = e.target, submit = e.submitter;
  submit && (submit.disabled = true);
  say('');
  try { await fn(Object.fromEntries(new FormData(form)), form); } catch (err) { say(err.message); } finally { submit && (submit.disabled = false); }
};
const clean = d => Object.fromEntries(Object.entries(d).filter(([, v]) => v !== ''));

let mapReady = false;
export function wire() {
  $$('#layers [data-layer]').forEach(c => { c.onchange = () => map.setVisible(c.dataset.layer, c.checked); });
  $('#fit').onclick = map.fit;

  $('#filters').onchange = () => load().catch(e => say(e.message));
  $('#filters').onsubmit = e => e.preventDefault();
  $('#att-more').onclick = () => more('attendance').catch(e => say(e.message));
  $('#rep-more').onclick = () => more('reports').catch(e => say(e.message));
  $('#audit-more').onclick = () => loadAudit(false).catch(e => say(e.message));

  $('#assign').onsubmit = act(async (d, f) => {
    const body = clean(d);
    if (body.due) body.due = new Date(body.due).toISOString();
    await call('/api/tasks', body); f.reset(); f.priority.value = 'normal'; say(t('w.task.assigned'), true); await load();
  });
  $('#zoneform').onsubmit = act(async (d, f) => { await call('/api/zones', clean(d)); f.reset(); f.radius_m.value = 300; await load(); });
  $('#add').onsubmit = act(async (d, f) => { await call('/api/officers', clean(d)); f.reset(); say(t('w.add.done'), true); await load(); });
  $('#stationform').onsubmit = act(async (d, f) => { await call('/api/stations', d); f.reset(); await load(); });
}

export function show() {
  $('#supervisor').hidden = false;
  if (!mapReady) { // the map (and its tile downloads) is only started for supervisors
    mapReady = true;
    map.initMap((lat, lng) => { const f = $('#zoneform'); f.lat.value = lat; f.lng.value = lng; say(t('w.map.picked'), true); });
  }
  map.resize();
  if (!stream || stream.readyState === 2) {
    const reload = debounce(() => load().catch(() => {}), 600);
    stream = new EventSource('/api/stream');
    stream.onmessage = e => {
      let m = {};
      try { m = JSON.parse(e.data); } catch { /* old format */ }
      if (m.type === 'sos') beep();
      reload();
    };
    stream.onerror = () => { if (stream.readyState === 2) setTimeout(() => state.reconnect?.(), 5000); };
  }
}
export function stop() { stream?.close(); stream = null; }
export const redraw = () => data && draw();
