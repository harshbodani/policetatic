import { $, el, state, say, call, retryable, btn, options, attachmentNodes, store, toBase64, b64Bytes } from './util.js';
import { t, fmt } from './i18n.js';

const MAX_FILES = 5, MAX_BYTES = 5 * 1024 * 1024;
let attached = [];           // files on the report being written: { id, name, mime, data }
let pingTimer = null, flushing = false, recorder = null;

const here = ({ fast = false } = {}) => new Promise(done => {
  if (!navigator.geolocation) return done('');
  navigator.geolocation.getCurrentPosition(
    p => done(`${p.coords.latitude.toFixed(5)}, ${p.coords.longitude.toFixed(5)}`),
    () => done(''), { timeout: fast ? 5000 : 8000, maximumAge: fast ? 120000 : 0 });
});

// ---------- queue (reports with their files, and SOS) ----------
async function showQueue() {
  const badge = state.me.user.badge;
  const reports = (await store.get('queue', [])).filter(i => i.badge === badge).length;
  const sos = (await store.get('sos', [])).filter(i => i.badge === badge).length;
  const parts = [];
  if (sos) parts.push(t('w.sos.waiting'));
  if (reports) parts.push(t('w.queued', { n: reports }));
  $('#queued').textContent = parts.join(' ');
  $('#queued').style.color = sos ? 'var(--danger)' : '';
}

export async function flush() {
  if (flushing || !state.me || state.me.user.role !== 'officer') return;
  flushing = true;
  const badge = state.me.user.badge;
  try {
    // SOS goes first. If the position is refused, the alert is still sent without it.
    for (const s of (await store.get('sos', [])).filter(x => x.badge === badge)) {
      let delivered = true;
      try {
        try { await call('/api/sos', { loc: s.loc }); }
        catch (e) { if (e.status === 400 && s.loc) await call('/api/sos', { loc: '' }); else throw e; }
      } catch (e) {
        if (retryable(e)) break;     // offline or server trouble: keep it and try again
        delivered = false;           // refused for good (for example a disabled account): do not keep retrying
        say(e.message);
      }
      await store.set('sos', (await store.get('sos', [])).filter(x => x.badge !== badge));
      if (delivered) say(t('w.sos.sent'), true);
    }
    for (const first of (await store.get('queue', [])).filter(i => i.badge === badge)) {
      let item = first;
      const patch = async fn => { await store.set('queue', (await store.get('queue', [])).map(x => (x.key === item.key ? (item = fn(x)) : x))); };
      try {
        if (!item.sent) { await call('/api/reports', { type: item.type, details: item.details, loc: item.loc, at: item.at, key: item.key }); await patch(x => ({ ...x, sent: true })); }
        for (const f of [...item.files]) {
          try { await call('/api/attachments', { key: item.key, name: f.name, mime: f.mime, data: f.data }); }
          catch (e) { if (retryable(e)) throw e; say(t('w.rejected', { message: e.message })); }
          await patch(x => ({ ...x, files: x.files.filter(y => y.id !== f.id) }));
        }
      } catch (e) {
        if (retryable(e)) break;
        say(t('w.rejected', { message: e.message + ' (' + item.details + ')' }));
      }
      await store.set('queue', (await store.get('queue', [])).filter(x => x.key !== item.key));
    }
  } finally { flushing = false; await showQueue(); }
}

// ---------- attachments ----------
// Photos are scaled down first: a phone photo is often 5 MB or more.
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = Object.assign(document.createElement('canvas'), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.8));
    if (blob) return { name: file.name.replace(/\.\w+$/, '') + '.jpg', mime: 'image/jpeg', data: await toBase64(blob) };
  } catch { /* fall through to the original file */ }
  return { name: file.name, mime: file.type || 'image/jpeg', data: await toBase64(file) };
}

function showAttached() {
  const box = $('#attached');
  box.replaceChildren(...attached.map(f => {
    const item = el('span', '', 'thumb');
    if (f.mime.startsWith('image/')) item.append(Object.assign(new Image(), { src: `data:${f.mime};base64,${f.data}`, alt: f.name }));
    else item.append(el('span', '🎙 ' + f.name));
    item.append(btn(t('w.attach.remove'), () => { attached = attached.filter(x => x.id !== f.id); showAttached(); }, 'ghost'));
    return item;
  }));
}
function addFile(f) {
  if (attached.length >= MAX_FILES) return say(t('w.attach.max_reached'));
  if (b64Bytes(f.data) > MAX_BYTES) return say(t('w.attach.too_big'));
  attached.push({ ...f, id: crypto.randomUUID() });
  showAttached();
}

async function toggleRecording() {
  const b = $('#rec'), s = $('#recstate');
  if (recorder) { recorder.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [], r = new MediaRecorder(stream);
    recorder = r;
    r.ondataavailable = e => e.data.size && chunks.push(e.data);
    r.onstop = async () => {
      clearTimeout(limit);
      stream.getTracks().forEach(x => x.stop());
      recorder = null;
      b.textContent = t('w.voice.record');
      s.hidden = true;
      const mime = (r.mimeType || 'audio/webm').split(';')[0];
      if (chunks.length) addFile({ name: 'voice-note.' + (mime.split('/')[1] || 'webm').replace('mpeg', 'mp3'), mime, data: await toBase64(new Blob(chunks, { type: mime })) });
    };
    const limit = setTimeout(() => r.state === 'recording' && r.stop(), 120000); // two minutes keeps the file small
    r.start();
    b.textContent = t('w.voice.stop');
    s.textContent = t('w.voice.recording');
    s.hidden = false;
  } catch { say(t('w.voice.denied')); }
}

// ---------- duty pings ----------
function pings(on) {
  clearInterval(pingTimer);
  pingTimer = null;
  if (!on) return;
  const send = async () => { const loc = await here(); if (loc) call('/api/ping', { loc }).catch(() => {}); };
  send();
  pingTimer = setInterval(send, 60000);
}
export const stopPings = () => pings(false);

// ---------- screen ----------
export function render() {
  const { me } = state;
  options($('#r-type'), me.types.map(x => [x, t('type.' + x)]));
  $('#tasks').replaceChildren(...(me.tasks.length ? me.tasks : [{ empty: true }]).map(task => {
    if (task.empty) return el('p', t('w.tasks.none'), 'muted');
    const row = el('div', '', 'task'), body = el('div', '', 'body');
    body.append(el('div', (task.done ? '✓ ' : '') + task.note));
    const meta = [];
    if (task.due) meta.push(t('w.task.due_at', { time: fmt(task.due) }));
    if (task.zone) meta.push(t('w.task.in_zone', { zone: task.zone }));
    if (task.recur !== 'none') meta.push(t('recur.' + task.recur));
    body.append(el('div', meta.join(' · '), 'meta' + (task.overdue ? ' overdue' : '')));
    if (task.overdue) body.append(el('span', t('w.task.overdue'), 'overdue'));
    row.append(el('span', t('priority.' + task.priority), 'badge ' + task.priority), body);
    if (!task.done) row.append(btn(t('w.task.done'), async () => { await call('/api/tasks/done', { id: task.id }); await refreshNow(); }));
    return row;
  }));
  $('#duty').textContent = me.onDuty ? t('w.duty.on') : t('w.duty.off');
  $('#toggle').textContent = me.onDuty ? t('w.checkout') : t('w.checkin');
  $('#sharing').hidden = !me.onDuty;
  $('#mine').replaceChildren(...(me.reports.length ? me.reports : [{ empty: true }]).map(r => {
    if (r.empty) return el('p', t('w.reports.none'), 'muted');
    const box = el('div', '', 'report');
    box.append(el('div', `${fmt(r.created)} · ${t('type.' + r.type)}: ${r.details}`));
    if (r.attachments.length) { const th = el('div', '', 'thumbs'); th.append(...attachmentNodes(r.attachments)); box.append(th); }
    return box;
  }));
  $('#rec').hidden = !(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  if (!recorder) $('#rec').textContent = t('w.voice.record');
  pings(me.onDuty);
  showQueue();
}

let refreshNow = async () => {};
export function wire(refresh) {
  refreshNow = refresh;
  $('#toggle').onclick = async function () {
    this.disabled = true;
    try {
      const out = await call('/api/attendance', { action: state.me.onDuty ? 'out' : 'in', loc: await here() });
      if (out.flag) say(t('flag.' + out.flag));
      await refresh();
    } catch (e) { say(e.message); } finally { this.disabled = false; }
  };
  $('#photo').onchange = async e => {
    for (const file of e.target.files) addFile(await shrink(file));
    e.target.value = '';
  };
  $('#rec').onclick = toggleRecording;
  $('#report').onsubmit = async e => {
    e.preventDefault();
    const form = e.target, submit = e.submitter;
    submit && (submit.disabled = true);
    try {
      const item = { key: crypto.randomUUID(), badge: state.me.user.badge, type: form.type.value, details: form.details.value,
        loc: await here(), at: new Date().toISOString(), files: attached, sent: false };
      await store.set('queue', [...await store.get('queue', []), item]); // saved first: nothing is lost if the network is down
      form.reset(); attached = []; showAttached();
      say('');
      await flush();
      await refresh();
    } catch (err) { say(err.message); } finally { submit && (submit.disabled = false); }
  };
  $('#sos').onclick = async () => {
    if (!confirm(t('w.sos.confirm'))) return;
    const badge = state.me.user.badge, loc = await here({ fast: true });
    const list = await store.get('sos', []);
    const i = list.findIndex(s => s.badge === badge);
    // Pressing again while one is waiting only refreshes its location
    if (i < 0) list.push({ badge, loc, at: new Date().toISOString() }); else if (loc) list[i].loc = loc;
    await store.set('sos', list);
    await flush();
    if ((await store.get('sos', [])).some(s => s.badge === badge)) say(t('w.sos.waiting'));
  };
}
