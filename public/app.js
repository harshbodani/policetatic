import { $, state, say, call, el } from './js/util.js';
import { loadStrings, apply, langSelect, t } from './js/i18n.js';
import * as officer from './js/officer.js';
import * as boss from './js/boss.js';

let installEvent = null;

// ---------- theme: follows the device, with a manual override ----------
const MODES = ['auto', 'light', 'dark'];
const mode = () => { try { return localStorage.getItem('theme') || 'auto'; } catch { return 'auto'; } };
function applyTheme() {
  const m = mode();
  if (m === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = m;
  $('#theme').textContent = t('w.theme.' + m);
}
$('#theme').onclick = () => {
  const next = MODES[(MODES.indexOf(mode()) + 1) % 3];
  try { localStorage.setItem('theme', next); } catch { /* ignore */ }
  applyTheme();
};

// ---------- install and push ----------
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; $('#install').hidden = false; });
addEventListener('appinstalled', () => { $('#install').hidden = true; });
$('#install').onclick = async () => { if (installEvent) { installEvent.prompt(); await installEvent.userChoice; installEvent = null; $('#install').hidden = true; } };

const b64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
async function currentSub() { try { return await (await navigator.serviceWorker.ready).pushManager.getSubscription(); } catch { return null; } }
async function pushButton() {
  const b = $('#push');
  b.hidden = !(state.me && state.me.vapid && pushSupported());
  if (b.hidden) return;
  const sub = await currentSub();
  b.textContent = sub ? t('w.push.on') : Notification.permission === 'denied' ? t('w.push.denied') : t('w.push.enable');
  b.disabled = Notification.permission === 'denied' && !sub;
  b.onclick = async () => {
    b.disabled = true;
    try {
      const existing = await currentSub();
      if (existing) {
        await call('/api/push/unsubscribe', { endpoint: existing.endpoint });
        await existing.unsubscribe();
      } else if (await Notification.requestPermission() === 'granted') {
        const sub2 = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(state.me.vapid) });
        const j = sub2.toJSON();
        await call('/api/push/subscribe', { kind: 'web', endpoint: j.endpoint, keys: j.keys });
      }
    } catch (e) { say(e.message); }
    b.disabled = false;
    pushButton();
  };
}

// ---------- main refresh ----------
async function refresh() {
  let offline = false;
  try {
    state.me = await call('/api/me');
    try { localStorage.setItem('me', JSON.stringify(state.me)); } catch { /* full or private */ }
  } catch (e) {
    if (e.status === 401) {
      try { localStorage.removeItem('me'); } catch { /* ignore */ }
      state.me = null;
    } else {
      offline = true;
      try { state.me = JSON.parse(localStorage.getItem('me')); } catch { state.me = null; }
    }
    boss.stop();
  }
  $('#offline').hidden = !offline;
  render(offline);
}
state.reconnect = () => refresh();

function render(offline = false) {
  const { me } = state, isBoss = me && me.user.role !== 'officer';
  $('#password').hidden = !me;
  $('#login').hidden = !!me;
  $('#logout').hidden = !me;
  $('#who').textContent = me ? `${me.user.name} (${me.user.badge}) · ${t('role.' + me.user.role)}${me.user.station ? ' · ' + me.user.station : ''}` : '';
  $('#officer').hidden = !me || isBoss;
  $('#supervisor').hidden = !isBoss;
  if (!me) { officer.stopPings(); pushButton(); return; }
  if (isBoss) {
    officer.stopPings();
    boss.show();
    if (!offline) boss.load().catch(e => say(e.message));
  } else officer.render();
  pushButton();
}

// ---------- forms ----------
function submit(sel, fn) {
  $(sel).addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.target, b = e.submitter;
    b && (b.disabled = true);
    say('');
    try { await fn(Object.fromEntries(new FormData(form)), form); } catch (err) { say(err.message); } finally { b && (b.disabled = false); }
  });
}
submit('#login', async (d, f) => { await call('/api/login', d); f.reset(); await refresh(); await officer.flush(); });
submit('#password', async (d, f) => { await call('/api/password', d); f.reset(); say(t('w.pw.done'), true); });

$('#logout').onclick = async () => {
  try {
    const sub = pushSupported() ? await currentSub() : null;
    if (sub) await sub.unsubscribe().catch(() => {}); // this device stops getting this person's notifications
    await call('/api/logout', sub ? { endpoint: sub.endpoint } : {});
  } catch { /* already signed out or offline */ }
  officer.stopPings();
  await refresh();
};

officer.wire(refresh);
boss.wire();

// ---------- offline, sync and updates ----------
const sync = async () => { if (state.me?.user.role === 'officer') { await officer.flush(); await refresh(); } };
addEventListener('online', sync);
setInterval(sync, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) sync(); });

function watchUpdates(reg) {
  const ready = w => w && w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) $('#update').hidden = false; });
  if (reg.waiting && navigator.serviceWorker.controller) $('#update').hidden = false;
  reg.addEventListener('updatefound', () => ready(reg.installing));
  $('#reload').onclick = () => reg.waiting?.postMessage('skip');
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(watchUpdates).catch(() => {});
  // Reload only after the person asked for an update. On a first visit the worker also takes control; reloading then would wipe a half-typed form.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloading) { reloading = true; location.reload(); } });
}

// ---------- start ----------
await loadStrings();
langSelect($('#lang'), () => { applyTheme(); render(!$('#offline').hidden); });
apply();
applyTheme();
await refresh();
await officer.flush();
