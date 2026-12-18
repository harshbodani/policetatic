import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Linking, Platform, Pressable, RefreshControl, ScrollView, StatusBar, StyleSheet, Text, TextInput, View, useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import strings from './lib/strings.json';
import { LANGS, fmtDate, makeT } from './lib/i18n';
import { MAX_PHOTOS, MAX_PHOTO_BYTES, base64Bytes, enqueueReport, enqueueSos, flushReports, flushSos, waitingReports, waitingSos } from './lib/queue';

try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
  });
} catch { /* notifications are optional */ }

const load = async (key, fallback) => { try { return JSON.parse(await AsyncStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => AsyncStorage.setItem(key, JSON.stringify(value));
const timeout = ms => new Promise(r => setTimeout(() => r(null), ms));
const fmtPos = p => (p ? `${p.coords.latitude.toFixed(5)}, ${p.coords.longitude.toFixed(5)}` : '');

// Position as "lat, lng". With fast: true (SOS) a recent known position is better than waiting for a new one.
async function where({ fast = false } = {}) {
  try {
    const { granted } = await Location.requestForegroundPermissionsAsync();
    if (!granted) return '';
    const fresh = await Promise.race([Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }), timeout(fast ? 5000 : 8000)]);
    if (fresh) return fmtPos(fresh);
    return fast ? fmtPos(await Location.getLastKnownPositionAsync()) : '';
  } catch { return ''; }
}

export default function App() {
  const scheme = useColorScheme();
  const c = scheme === 'dark' ? DARK : LIGHT;
  const s = useMemo(() => styles(c), [scheme]);

  const [lang, setLang] = useState('en');
  const t = useMemo(() => makeT(strings, lang), [lang]);
  const [server, setServer] = useState('');
  const [badge, setBadge] = useState('');
  const [password, setPassword] = useState('');
  const [me, setMe] = useState(null);
  const [type, setType] = useState('Patrol');
  const [details, setDetails] = useState('');
  const [photos, setPhotos] = useState([]);
  const [note, setNote] = useState('');
  const [waiting, setWaiting] = useState({ reports: 0, photos: 0, sos: 0 });
  const [busy, setBusy] = useState(false);
  const [active, setActive] = useState(AppState.currentState === 'active');
  const flushing = useRef(false);
  const refreshRef = useRef(() => {});

  async function call(path, data) {
    const res = await fetch(server.trim().replace(/\/+$/, '') + path, data && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(out.error || 'Error ' + res.status), { status: res.status });
    return out;
  }

  const countWaiting = async user => {
    const reports = waitingReports(await load('queue', []), user);
    setWaiting({ reports: reports.length, photos: reports.reduce((n, r) => n + r.photos.length, 0), sos: waitingSos(await load('sos', []), user).length });
  };

  // Sends queued SOS first, then reports with their photos.
  async function flush(user) {
    if (flushing.current) return;
    flushing.current = true;
    try {
      const sos = await flushSos(await load('sos', []), user, { call, save: l => save('sos', l) });
      const out = await flushReports(await load('queue', []), user, { call, save: q => save('queue', q) });
      for (const r of out.rejected) Alert.alert(t('m.rejected'), `${r.message}${r.details ? '\n' + r.details : ''}`);
      if (sos.delivered) Alert.alert(t('m.sos_sent'));
    } finally {
      flushing.current = false;
      await countWaiting(user);
    }
  }

  async function refresh() {
    try {
      const data = await call('/api/me');
      if (data.user.role !== 'officer') { setNote(t('m.supervisors_web')); return; }
      await flush(data.user.badge);
      const fresh = await call('/api/me');
      setMe(fresh); setNote(''); await save('me', fresh);
    } catch (e) {
      if (e.status === 401) { setMe(null); await AsyncStorage.removeItem('me'); }
      else setNote(t('m.offline'));
    }
  }
  refreshRef.current = refresh;

  const act = async fn => {
    setBusy(true);
    try { await fn(); } catch (e) { Alert.alert(t('m.not_done'), e.message); }
    setBusy(false);
  };

  useEffect(() => { (async () => {
    setServer(await load('server', '')); setMe(await load('me', null)); setLang(await load('lang', 'en'));
    if (await load('me', null)) setNote(t('m.saved_data'));
  })(); }, []);
  useEffect(() => {
    const sub = AppState.addEventListener('change', st => { setActive(st === 'active'); if (st === 'active') refreshRef.current(); });
    return () => sub.remove();
  }, []);

  // Refresh every 30 s while signed in; this is also what retries anything queued offline.
  useEffect(() => {
    if (!me) return;
    refresh();
    countWaiting(me.user.badge);
    const timer = setInterval(() => refreshRef.current(), 30000);
    return () => clearInterval(timer);
  }, [me?.user.badge]);

  // Duty pings: every 60 s while on duty and the app is open. Not sent in the background.
  useEffect(() => {
    if (!me?.onDuty || !active) return;
    let stop = false;
    const tick = async () => {
      const loc = await where();
      if (stop || !loc) return;
      try { await call('/api/ping', { loc }); } catch (e) { if (e.status === 409) refreshRef.current(); }
    };
    tick();
    const timer = setInterval(tick, 60000);
    return () => { stop = true; clearInterval(timer); };
  }, [me?.onDuty, active, me?.user.badge]);

  // Push: ask once after sign-in. Needs an EAS projectId in app.json; without one this does nothing.
  useEffect(() => {
    if (!me) return;
    (async () => {
      try {
        const projectId = Constants.expoConfig?.extra?.eas?.projectId;
        if (!projectId) return;
        let { status } = await Notifications.getPermissionsAsync();
        if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status;
        if (status !== 'granted') return;
        if (Platform.OS === 'android')
          await Notifications.setNotificationChannelAsync('default', { name: 'default', importance: Notifications.AndroidImportance.MAX });
        const { data } = await Notifications.getExpoPushTokenAsync({ projectId });
        await call('/api/push/subscribe', { kind: 'expo', endpoint: data });
        await save('pushToken', data);
      } catch { /* push is best effort */ }
    })();
  }, [me?.user.badge]);

  const changeLang = l => { setLang(l); save('lang', l); };

  const login = () => act(async () => {
    await call('/api/login', { badge, password });
    await save('server', server);
    setPassword('');
    await refresh();
  });
  const logout = () => act(async () => {
    const endpoint = await load('pushToken', null);
    try { await call('/api/logout', endpoint ? { endpoint } : {}); } catch { /* already signed out or offline */ }
    await AsyncStorage.multiRemove(['me', 'pushToken']);
    setMe(null);
  });

  const toggleDuty = () => act(async () => {
    const out = await call('/api/attendance', { action: me.onDuty ? 'out' : 'in', loc: await where() });
    if (out.flag) Alert.alert(t('m.warning'), t(out.flag === 'outside-zone' ? 'm.warn_outside' : 'm.warn_noloc'));
    await refresh();
  });

  const pickPhoto = camera => act(async () => {
    if (photos.length >= MAX_PHOTOS) throw new Error(t('m.photo_max'));
    const perm = camera ? await ImagePicker.requestCameraPermissionsAsync() : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) throw new Error(t('m.photo_denied'));
    const opts = { quality: 0.5, base64: true, mediaTypes: ['images'] };
    const r = camera ? await ImagePicker.launchCameraAsync(opts) : await ImagePicker.launchImageLibraryAsync(opts);
    const a = !r.canceled && r.assets?.[0];
    if (!a?.base64) return;
    if (base64Bytes(a.base64) > MAX_PHOTO_BYTES) throw new Error(t('m.photo_big'));
    setPhotos(p => [...p, { id: `${Date.now()}-${p.length}`, name: a.fileName || 'photo.jpg', mime: a.mimeType || 'image/jpeg', data: a.base64 }]);
  });

  const report = () => act(async () => {
    if (!details.trim()) throw new Error(t('m.enter_details'));
    const item = { type, details, loc: await where(), at: new Date().toISOString(), badge: me.user.badge, photos,
      key: `${Date.now()}-${Math.random().toString(36).slice(2)}` };
    await save('queue', enqueueReport(await load('queue', []), item));
    setDetails(''); setPhotos([]);
    await countWaiting(me.user.badge);
    await flush(me.user.badge);
    if (waitingReports(await load('queue', []), me.user.badge).length) Alert.alert(t('m.report_saved'));
  });

  // SOS is queued first, so a press is never lost; then it is sent. Pressing again updates the one waiting entry.
  const sos = () => Alert.alert(t('m.sos_confirm_title'), t('m.sos_confirm_body'), [
    { text: t('m.cancel') },
    { text: t('m.send'), onPress: () => act(async () => {
      const user = me.user.badge;
      await save('sos', enqueueSos(await load('sos', []), user, await where({ fast: true })));
      await countWaiting(user);
      await flush(user);
      if (waitingSos(await load('sos', []), user).length) Alert.alert(t('m.sos_waiting'));
    }) },
  ]);

  const done = id => act(async () => { await call('/api/tasks/done', { id }); await refresh(); });
  const dt = v => fmtDate(v, lang);

  const Btn = ({ title, onPress, color = c.primary, disabled, big, small }) => (
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled: !!disabled }} onPress={onPress} disabled={disabled}
      style={({ pressed }) => [s.btn, { backgroundColor: color }, big && s.btnBig, small && s.btnSmall, (disabled || pressed) && { opacity: 0.6 }]}>
      <Text style={[s.btnText, big && { fontSize: 20 }]}>{title}</Text>
    </Pressable>
  );
  const input = (value, onChange, placeholder, extra) => (
    <TextInput style={s.input} value={value} onChangeText={onChange} placeholder={placeholder} accessibilityLabel={placeholder}
      placeholderTextColor={c.muted} autoCapitalize="none" {...extra} />
  );

  const langPicker = (
    <View style={s.row} accessibilityLabel={t('m.language')}>
      {LANGS.map(l => <Btn key={l} small title={strings.en['lang.' + l]} color={l === lang ? c.primary : c.chip} onPress={() => changeLang(l)} />)}
    </View>
  );

  return (
    <ScrollView style={s.page} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled"
      refreshControl={me ? <RefreshControl refreshing={false} onRefresh={refresh} /> : undefined}>
      <StatusBar barStyle={scheme === 'dark' ? 'light-content' : 'dark-content'} />
      <Text style={s.title} accessibilityRole="header">{t('app.name')}</Text>
      {!!note && <Text style={s.note}>{note}</Text>}
      {waiting.sos > 0 && (
        <View style={s.alertBox} accessibilityLiveRegion="polite">
          <Text style={s.alertText}>{t('m.sos_waiting')}</Text>
          <Btn title={t('m.call_112')} color="#7a0c10" onPress={() => Linking.openURL('tel:112')} />
        </View>
      )}
      {!me ? (
        <View style={s.card}>
          {input(server, setServer, t('m.server'), { keyboardType: 'url' })}
          {input(badge, setBadge, t('m.badge'))}
          {input(password, setPassword, t('m.password'), { secureTextEntry: true })}
          <Btn title={t('m.login')} onPress={login} disabled={busy} />
          <Text style={s.head}>{t('m.language')}</Text>
          {langPicker}
        </View>
      ) : (
        <>
          <Text style={s.text}>{me.user.name} ({me.user.badge})</Text>
          <Btn big title={t('m.sos')} color={c.danger} onPress={sos} disabled={busy} />
          <View style={s.card}>
            <Text style={s.head}>{me.onDuty ? t('m.on_duty') : t('m.off_duty')}</Text>
            {me.onDuty && <Text style={s.muted}>{t('m.sharing')}</Text>}
            <Btn title={me.onDuty ? t('m.check_out') : t('m.check_in')} disabled={busy} onPress={toggleDuty} />
          </View>
          <View style={s.card}>
            <Text style={s.head}>{t('m.tasks')}</Text>
            {!me.tasks.length && <Text style={s.muted}>{t('m.no_tasks')}</Text>}
            {me.tasks.map(k => (
              <View key={k.id} style={s.task}>
                <Text style={s.text}>{k.done ? '✓ ' : ''}{k.note}</Text>
                <Text style={s.muted}>
                  {[k.due && t('m.due', { date: dt(k.due) }), k.zone && t('m.zone', { name: k.zone }),
                    k.priority !== 'normal' && t('m.priority', { name: t('priority.' + k.priority) }),
                    k.recur !== 'none' && t('m.repeats', { name: t('recur.' + k.recur) })].filter(Boolean).join(' · ')}
                </Text>
                {k.overdue && <Text style={s.overdue}>{t('m.overdue')}</Text>}
                {!k.done && <Btn small title={t('m.mark_done')} onPress={() => done(k.id)} disabled={busy} />}
              </View>
            ))}
          </View>
          <View style={s.card}>
            <Text style={s.head}>{t('m.new_report')}</Text>
            <View style={s.row}>
              {me.types.map(k => <Btn key={k} small title={t('type.' + k)} color={k === type ? c.primary : c.chip} onPress={() => setType(k)} />)}
            </View>
            {input(details, setDetails, t('m.details_ph'), { multiline: true, maxLength: 4000, autoCapitalize: 'sentences', style: [s.input, { minHeight: 90 }] })}
            <View style={s.row}>
              <Btn small title={t('m.take_photo')} color={c.chip} onPress={() => pickPhoto(true)} disabled={busy} />
              <Btn small title={t('m.choose_photo')} color={c.chip} onPress={() => pickPhoto(false)} disabled={busy} />
            </View>
            {photos.length > 0 && (
              <View style={s.row}>
                <Text style={s.text}>{t('m.photos', { n: photos.length })}</Text>
                <Btn small title={t('m.remove_photo')} color={c.chip} onPress={() => setPhotos(p => p.slice(0, -1))} />
              </View>
            )}
            <Btn title={t('m.submit_report')} onPress={report} disabled={busy} />
            {waiting.reports > 0 && (
              <Text style={s.muted}>{t('m.waiting_reports', { n: waiting.reports })}{waiting.photos > 0 ? ' ' + t('m.waiting_photos', { n: waiting.photos }) : ''}</Text>
            )}
          </View>
          <View style={s.card}>
            <Text style={s.head}>{t('m.recent_reports')}</Text>
            {!me.reports.length && <Text style={s.muted}>{t('m.no_reports')}</Text>}
            {me.reports.map(r => (
              <Text key={r.id} style={s.text}>
                {dt(r.created)} · {t('type.' + r.type)}: {r.details}{r.attachments?.length ? ` (${t('m.attachments', { n: r.attachments.length })})` : ''}
              </Text>
            ))}
          </View>
          <View style={s.card}>
            <Text style={s.head}>{t('m.language')}</Text>
            {langPicker}
          </View>
          <Btn title={t('m.logout')} color={c.chip} onPress={logout} disabled={busy} />
        </>
      )}
    </ScrollView>
  );
}

const LIGHT = { bg: '#eef1f6', card: '#ffffff', text: '#111827', muted: '#4b5563', primary: '#13315c', chip: '#6b7280', danger: '#a4161a', border: '#c5ccd8' };
const DARK = { bg: '#0b1220', card: '#162033', text: '#f3f4f6', muted: '#aab4c5', primary: '#3b6fb6', chip: '#4b5563', danger: '#d1242a', border: '#3a475c' };

const styles = c => StyleSheet.create({
  page: { flex: 1, backgroundColor: c.bg },
  body: { padding: 16, paddingTop: 56, paddingBottom: 48, gap: 12 },
  title: { fontSize: 26, fontWeight: '700', color: c.text },
  note: { color: c.danger },
  text: { color: c.text, fontSize: 15 },
  muted: { color: c.muted, fontSize: 14 },
  overdue: { color: c.danger, fontWeight: '700' },
  card: { backgroundColor: c.card, borderRadius: 10, padding: 14, gap: 10 },
  head: { fontSize: 17, fontWeight: '600', color: c.text },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  task: { gap: 6, paddingBottom: 8 },
  input: { borderWidth: 1, borderColor: c.border, borderRadius: 6, padding: 12, color: c.text, fontSize: 16, backgroundColor: c.card },
  btn: { minHeight: 48, borderRadius: 8, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  btnBig: { minHeight: 72 },
  btnSmall: { minHeight: 44, paddingHorizontal: 12 },
  btnText: { color: '#fff', fontWeight: '600', fontSize: 16 },
  alertBox: { backgroundColor: '#fde8e8', borderRadius: 10, padding: 14, gap: 10, borderWidth: 2, borderColor: '#a4161a' },
  alertText: { color: '#7a0c10', fontWeight: '700', fontSize: 16 },
});
