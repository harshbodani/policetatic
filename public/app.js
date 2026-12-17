const $ = s => document.querySelector(s);
let me, stream;

async function call(url, data) {
  const res = await fetch(url, data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const out = await res.json();
  if (!res.ok) throw Object.assign(new Error(out.error), { status: res.status });
  return out;
}
const el = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const when = t => t ? new Date(t).toLocaleString() : 'On duty';
const location_ = () => new Promise(done => {
  if (!navigator.geolocation) return done('');
  navigator.geolocation.getCurrentPosition(
    p => done(`${p.coords.latitude.toFixed(5)}, ${p.coords.longitude.toFixed(5)}`),
    () => done(''), { timeout: 8000 });
});
const options = (select, list, all) => {
  const old = select.value;
  select.replaceChildren(...(all ? [new Option(all, '')] : []), ...list.map(([v, t]) => new Option(t, v)));
  if (old) select.value = old;
};
const table = (node, head, rows) => node.replaceChildren(...[head, ...rows].map((r, i) => {
  const tr = el('tr', '');
  tr.append(...r.map(c => {
    const cellEl = el(i ? 'td' : 'th', '');
    cellEl.append(c ?? '');
    return cellEl;
  }));
  return tr;
}));

async function refresh() {
  try {
    me = await call('/api/me');
    localStorage.setItem('me', JSON.stringify(me));
  } catch (e) {
    if (e.status !== 401) {
      me = JSON.parse(localStorage.getItem('me'));
      $('#msg').textContent = 'Offline: showing saved information';
    } else {
      localStorage.removeItem('me');
      me = null;
    }
    stream?.close();
  }
  $('#password').hidden = !me;
  $('#login').hidden = !!me;
  $('#logout').hidden = !me;
  $('#who').textContent = me ? `${me.user.name} (${me.user.badge})` : '';
  const boss = me?.user.role === 'supervisor';
  $('#officer').hidden = !me || boss;
  $('#supervisor').hidden = !boss;
  if (!me) return;
  const types = me.types.map(t => [t, t]);
  if (boss) {
    options($('#filters [name=type]'), types, 'All types');
    if (!stream || stream.readyState === 2) {
      stream = new EventSource('/api/stream');
      stream.onmessage = () => act(dashboard);
    }
    return dashboard();
  }
  options($('#report [name=type]'), types);
  $('#tasks').replaceChildren(...me.tasks.map(t => {
    const p = el('p', (t.done ? '✓ ' : '') + t.note + ' ');
    if (!t.done) p.append(btn('Mark done', () => post('/api/tasks/done', { id: t.id })));
    return p;
  }));
  showQueue();
  $('#duty').textContent = me.onDuty ? 'You are on duty' : 'You are off duty';
  $('#toggle').textContent = me.onDuty ? 'Check out' : 'Check in';
  $('#mine').replaceChildren(...me.reports.map(r => el('p', `${when(r.created)} · ${r.type}: ${r.details}`)));
}

async function dashboard() {
  const f = new FormData($('#filters'));
  const p = new URLSearchParams({ officer: f.get('officer') || '', type: f.get('type') || '' });
  if (f.get('from')) p.set('from', new Date(f.get('from') + 'T00:00:00').toISOString());
  if (f.get('to')) p.set('to', new Date(f.get('to') + 'T23:59:59.999').toISOString());
  const d = await call('/api/dashboard?' + p);
  $('#csv').href = '/api/export.csv?' + p;
  options($('#filters [name=officer]'), d.officers.map(o => [o.badge, `${o.name} (${o.badge})`]), 'All officers');
  const hours = d.attendance.reduce((s, a) => s + (new Date(a.check_out || Date.now()) - new Date(a.check_in)) / 3600000, 0);
  $('#stats').replaceChildren(...[['On duty now', d.onDuty], ['Officers', d.officers.length],
    ['Duty hours', hours.toFixed(1)], ['Reports', d.reports.length],
    ['Incidents', d.reports.filter(r => r.type === 'Incident').length]].map(([label, n]) => {
    const box = el('div', label);
    box.prepend(el('b', n));
    return box;
  }));
  $('#alerts').replaceChildren(...d.alerts.map(a => {
    const box = el('div', `SOS from ${a.name} (${a.badge}) at ${when(a.created)}. Location: ${a.loc || 'not shared'} `);
    box.className = 'alert';
    box.append(btn('Resolve', () => post('/api/alerts/resolve', { id: a.id })));
    return box;
  }));
  options($('#assign [name=badge]'), d.officers.filter(o => !o.off).map(o => [o.badge, o.name]));
  table($('#work'), ['Officer', 'Beat or task', 'Status'], d.tasks.map(t => [t.name, t.note, t.done ? 'Done ' + when(t.done) : 'Open']));
  table($('#people'), ['Officer', 'Badge', 'Access', 'Password'], d.officers.map(o => [o.name, o.badge,
    btn(o.off ? 'Enable' : 'Disable', () => post('/api/officers/toggle', { badge: o.badge })),
    btn('Reset', async () => {
      const password = prompt('New password for ' + o.name + ' (8+ characters)');
      if (password) await post('/api/officers/reset', { badge: o.badge, password });
    })]));
  table($('#att'), ['Officer', 'Check in', 'Check out', 'Location in', 'Location out'],
    d.attendance.map(a => [a.name, when(a.check_in), when(a.check_out), a.in_loc, a.out_loc]));
  table($('#rep'), ['Time', 'Officer', 'Type', 'Details', 'Location'],
    d.reports.map(r => [when(r.created), r.name, r.type, r.details, r.loc]));
}

async function act(fn) {
  $('#msg').textContent = '';
  try { await fn(); } catch (e) { $('#msg').textContent = e.message; }
}
const submit = (id, fn) => $(id).addEventListener('submit', e => {
  e.preventDefault();
  const form = e.target, button = e.submitter;
  if (button) button.disabled = true;
  act(async () => { await fn(Object.fromEntries(new FormData(form)), form); })
    .finally(() => { if (button) button.disabled = false; });
});

submit('#login', async (d, form) => { await call('/api/login', d); form.reset(); await refresh(); });
submit('#report', async (d, form) => {
  const item = { ...d, loc: await location_(), at: new Date().toISOString(), key: Date.now() + '-' + Math.random(), badge: me.user.badge };
  save([...queue(), item]);
  form.reset();
  await flush();
  await refresh();
});
submit('#add', async (d, form) => { await call('/api/officers', d); form.reset(); });
$('#filters').addEventListener('change', () => act(dashboard));
$('#toggle').onclick = () => act(async () => {
  $('#toggle').disabled = true;
  try { await call('/api/attendance', { loc: await location_() }); await refresh(); }
  finally { $('#toggle').disabled = false; }
});
$('#logout').onclick = () => act(async () => { await call('/api/logout', {}); await refresh(); });
const queue = () => JSON.parse(localStorage.getItem('queue') || '[]');
const save = list => localStorage.setItem('queue', JSON.stringify(list));
const btn = (label, fn) => Object.assign(el('button', label), { type: 'button', onclick: () => act(fn) });
const post = async (url, data) => { await call(url, data); await refresh(); };
function showQueue() {
  const n = queue().filter(i => i.badge === me.user.badge).length;
  $('#queued').textContent = n ? n + ' report(s) waiting to be sent' : '';
}
let flushing = false;
async function flush() {
  if (flushing || !me) return;
  flushing = true;
  try {
    for (const item of queue().filter(i => i.badge === me.user.badge)) {
      try { await call('/api/reports', item); }
      catch (e) {
        if (!e.status || e.status === 401 || e.status >= 500) break;
        $('#msg').textContent = 'Report not accepted: ' + e.message + ' (' + item.details + ')';
      }
      save(queue().filter(i => i.key !== item.key));
    }
  } finally { flushing = false; showQueue(); }
}
submit('#assign', async (d, form) => { await post('/api/tasks', d); form.reset(); });
submit('#password', async (d, form) => { await call('/api/password', d); form.reset(); $('#msg').textContent = 'Password changed'; });
$('#sos').onclick = () => {
  if (!confirm('Send an SOS alert to your supervisor?')) return;
  act(async () => {
    try { await call('/api/sos', { loc: await location_() }); $('#msg').textContent = 'SOS sent'; }
    catch (e) { throw new Error('SOS NOT sent (' + e.message + '). Call 112.'); }
  });
};
const sync = () => act(async () => { if (me && me.user.role === 'officer') { await flush(); await refresh(); } });
addEventListener('online', sync);
setInterval(sync, 30000);
navigator.serviceWorker?.register('/sw.js');
act(async () => { await refresh(); await flush(); });
