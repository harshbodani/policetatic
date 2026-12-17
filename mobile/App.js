import { useEffect, useRef, useState } from 'react';
import { Alert, Button, RefreshControl, ScrollView, StatusBar, StyleSheet, Text, TextInput, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';

const load = async (key, fallback) => JSON.parse(await AsyncStorage.getItem(key)) ?? fallback;
const save = (key, value) => AsyncStorage.setItem(key, JSON.stringify(value));

async function where() {
  try {
    const { granted } = await Location.requestForegroundPermissionsAsync();
    if (!granted) return '';
    const p = await Promise.race([Location.getCurrentPositionAsync({}), new Promise(r => setTimeout(r, 8000))]);
    return p ? `${p.coords.latitude.toFixed(5)}, ${p.coords.longitude.toFixed(5)}` : '';
  } catch { return ''; }
}

export default function App() {
  const [server, setServer] = useState('');
  const [badge, setBadge] = useState('');
  const [password, setPassword] = useState('');
  const [me, setMe] = useState(null);
  const [type, setType] = useState('Patrol');
  const [details, setDetails] = useState('');
  const [note, setNote] = useState('');
  const [waiting, setWaiting] = useState(0);
  const [busy, setBusy] = useState(false);
  const flushing = useRef(false);

  async function call(path, data) {
    const res = await fetch(server.trim().replace(/\/+$/, '') + path, data && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const out = await res.json();
    if (!res.ok) throw Object.assign(new Error(out.error), { status: res.status });
    return out;
  }

  async function flush(user) {
    if (flushing.current) return;
    flushing.current = true;
    try {
      for (const item of (await load('queue', [])).filter(i => i.badge === user)) {
        try { await call('/api/reports', item); }
        catch (e) {
          if (!e.status || e.status === 401 || e.status >= 500) break;
          Alert.alert('Report not accepted', `${e.message}\n${item.details}`);
        }
        await save('queue', (await load('queue', [])).filter(i => i.key !== item.key));
      }
    } finally {
      flushing.current = false;
      setWaiting((await load('queue', [])).filter(i => i.badge === user).length);
    }
  }

  async function refresh() {
    try {
      const data = await call('/api/me');
      if (data.user.role !== 'officer') { setNote('Supervisors use the web dashboard'); return; }
      await flush(data.user.badge);
      const fresh = await call('/api/me');
      setMe(fresh); setNote(''); await save('me', fresh);
    } catch (e) {
      if (e.status === 401) { setMe(null); await AsyncStorage.removeItem('me'); }
      else setNote('Cannot reach server');
    }
  }

  const act = async fn => {
    setBusy(true);
    try { await fn(); } catch (e) { Alert.alert('Not done', e.message); }
    setBusy(false);
  };

  useEffect(() => { (async () => { setServer(await load('server', '')); setMe(await load('me', null)); })(); }, []);
  useEffect(() => {
    if (!me) return;
    refresh();
    const timer = setInterval(refresh, 30000);
    return () => clearInterval(timer);
  }, [me?.user.badge]);

  const login = () => act(async () => {
    await call('/api/login', { badge, password });
    await save('server', server);
    setPassword('');
    await refresh();
  });
  const report = () => act(async () => {
    if (!details.trim()) throw new Error('Enter details');
    const item = { type, details, loc: await where(), at: new Date().toISOString(),
      key: `${Date.now()}-${Math.random()}`, badge: me.user.badge };
    await save('queue', [...await load('queue', []), item]);
    setDetails('');
    await flush(me.user.badge);
  });
  const sos = () => Alert.alert('Send SOS?', 'Your supervisor will be alerted.', [
    { text: 'Cancel' },
    { text: 'Send', onPress: () => act(async () => {
      try { await call('/api/sos', { loc: await where() }); Alert.alert('SOS sent'); }
      catch { throw new Error('SOS NOT sent. Call 112.'); }
    }) },
  ]);

  const input = (value, onChange, placeholder, extra) => (
    <TextInput style={s.input} value={value} onChangeText={onChange} placeholder={placeholder}
      placeholderTextColor="#777" autoCapitalize="none" {...extra} />
  );

  return (
    <ScrollView style={s.page} contentContainerStyle={s.body} keyboardShouldPersistTaps="handled"
      refreshControl={me ? <RefreshControl refreshing={false} onRefresh={refresh} /> : undefined}>
      <StatusBar barStyle="dark-content" />
      <Text style={s.title}>Policetatic</Text>
      {!!note && <Text style={s.note}>{note}</Text>}
      {!me ? (
        <View style={s.card}>
          {input(server, setServer, 'Server address (https://...)')}
          {input(badge, setBadge, 'Badge number')}
          {input(password, setPassword, 'Password', { secureTextEntry: true })}
          <Button title="Log in" onPress={login} disabled={busy} />
        </View>
      ) : (
        <>
          <Text>{me.user.name} ({me.user.badge})</Text>
          <Button title="SOS: alert supervisor" color="#a4161a" onPress={sos} />
          <View style={s.card}>
            <Text style={s.head}>{me.onDuty ? 'On duty' : 'Off duty'}</Text>
            <Button title={me.onDuty ? 'Check out' : 'Check in'} disabled={busy}
              onPress={() => act(async () => { await call('/api/attendance', { loc: await where() }); await refresh(); })} />
          </View>
          <View style={s.card}>
            <Text style={s.head}>Beats and tasks</Text>
            {me.tasks.map(t => (
              <View key={t.id}>
                <Text>{t.done ? '✓ ' : ''}{t.note}</Text>
                {!t.done && <Button title="Mark done" onPress={() => act(async () => { await call('/api/tasks/done', { id: t.id }); await refresh(); })} />}
              </View>
            ))}
          </View>
          <View style={s.card}>
            <Text style={s.head}>New report</Text>
            <View style={s.row}>
              {me.types.map(t => <Button key={t} title={t} color={t === type ? '#13315c' : '#8a93a6'} onPress={() => setType(t)} />)}
            </View>
            {input(details, setDetails, 'What happened?', { multiline: true, maxLength: 4000, autoCapitalize: 'sentences' })}
            <Button title="Submit report" onPress={report} disabled={busy} />
            {waiting > 0 && <Text>{waiting} report(s) waiting to be sent</Text>}
          </View>
          <View style={s.card}>
            <Text style={s.head}>Recent reports</Text>
            {me.reports.map(r => <Text key={r.id}>{new Date(r.created).toLocaleString()} · {r.type}: {r.details}</Text>)}
          </View>
          <Button title="Log out" onPress={() => act(async () => { await call('/api/logout', {}); setMe(null); await AsyncStorage.removeItem('me'); })} />
        </>
      )}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#eef1f6' },
  body: { padding: 16, paddingTop: 56, paddingBottom: 48, gap: 12 },
  title: { fontSize: 26, fontWeight: '700', color: '#0b2545' },
  note: { color: '#a4161a' },
  card: { backgroundColor: '#fff', borderRadius: 10, padding: 14, gap: 10 },
  head: { fontSize: 17, fontWeight: '600' },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  input: { borderWidth: 1, borderColor: '#c5ccd8', borderRadius: 6, padding: 10 },
});
