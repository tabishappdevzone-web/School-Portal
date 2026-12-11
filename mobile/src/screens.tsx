import { useEffect, useMemo, useState } from 'react';
import { Image, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { addDays, api, ApiError, cachedGet, DEFAULT_SCHOOL, errorText, lastSchool, request, fmtDate, fmtTime, localToday, OfflineError, outbox, OutboxItem, qs, rs, WEB_URL } from './core';
import { release2Links, release2Route } from './release2';
import { Button, C, Card, ChildPicker, Chip, Empty, ErrorBox, H, Input, Loading, OfflineNote, Row, s, Screen, studentFor, SUPPORTED_ROLES, T, useApp, useLoad } from './ui';

const ROLE_LABEL: Record<string, string> = { parent: 'Parent', student: 'Student', teacher: 'Teacher', school_admin: 'School Admin', principal: 'Principal', accountant: 'Accountant' };

// =============================================================== sign in
const ROLE_TILES: { key: string; label: string; icon: string; hint: string }[] = [
  { key: 'parent', label: 'Parent', icon: '👪', hint: 'Use the mobile number or email the school has for you.' },
  { key: 'student', label: 'Student', icon: '🎒', hint: 'Use the login your school gave you.' },
  { key: 'teacher', label: 'Teacher', icon: '📚', hint: 'Mark attendance, post diary and run lectures from your phone.' },
  { key: 'staff', label: 'Admin / Staff', icon: '🏫', hint: 'School Admin, Principal and Accountant work in the web portal.' },
];

/** FR-AUTH: sign-in in the portal's design: role tiles, school-code check, remember device, MFA step. */
export function SignInScreen() {
  const app = useApp();
  const [role, setRole] = useState('parent');
  const [school, setSchool] = useState(DEFAULT_SCHOOL);
  const [schoolState, setSchoolState] = useState<{ status: 'idle' | 'checking' | 'ok' | 'bad'; name?: string }>({ status: 'idle' });
  const [id, setId] = useState('');
  const [pw, setPw] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [remember, setRemember] = useState(true);
  const [mfa, setMfa] = useState<{ challengeId: string; devCode?: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const tile = ROLE_TILES.find(r => r.key === role)!;

  // Fill in the school this device used last time.
  useEffect(() => { if (!DEFAULT_SCHOOL) lastSchool.get().then(c => { if (c) setSchool((v: string) => v || c); }); }, []);
  // Confirm the school code as it is typed (public endpoint, rate-limited on the server).
  useEffect(() => {
    const c = school.trim().toLowerCase();
    if (!/^[a-z0-9-]{3,32}$/.test(c)) { setSchoolState({ status: 'idle' }); return; }
    setSchoolState({ status: 'checking' });
    let live = true;
    const h = setTimeout(() => {
      request<{ name: string }>('GET', `/public/schools/${c}`, { auth: false })
        .then(r => live && setSchoolState({ status: 'ok', name: r.name }))
        .catch(e => live && setSchoolState(e instanceof ApiError ? { status: 'bad' } : { status: 'idle' }));
    }, 400);
    return () => { live = false; clearTimeout(h); };
  }, [school]);

  const opts = { remember, role: role === 'staff' ? undefined : role };
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      if (mfa) await app.verifyMfa(school.trim().toLowerCase(), mfa.challengeId, code.trim(), opts);
      else {
        const r = await app.signIn(school.trim().toLowerCase(), id.trim(), pw, opts);
        if (r?.challengeId) { setMfa({ challengeId: r.challengeId, devCode: r.devCode }); if (r.devCode) setCode(r.devCode); }
      }
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const canGo = mfa ? code.trim().length === 6 : !!school && !!id && !!pw && schoolState.status !== 'bad';

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: C.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={{ paddingBottom: 32 }} keyboardShouldPersistTaps="handled">
        <View style={ls.hero}>
          <View style={[ls.blob, { width: 180, height: 180, top: -60, right: -50 }]} />
          <View style={[ls.blob, { width: 110, height: 110, bottom: 10, left: -40 }]} />
          <View style={ls.topRow}>
            <View style={ls.brandRow}>
              <Image source={require('../assets/splash-icon.png')} style={ls.logo} accessibilityIgnoresInvertColors />
              <View>
                <Text style={ls.brand} accessibilityLabel="CampusFlow">Campus<Text style={ls.brandFlow}>Flow</Text></Text>
                <Text style={ls.tagline}>{app.t('School Management Portal')}</Text>
              </View>
            </View>
            <Pressable onPress={() => app.setLang(app.lang === 'en' ? 'ur' : 'en')} accessibilityRole="button" accessibilityLabel={app.t('Language')} style={ls.langBtn}>
              <Text style={{ color: '#fff', fontWeight: '600' }}>{app.lang === 'en' ? 'اردو' : 'English'}</Text>
            </Pressable>
          </View>
          <Text style={ls.heroTitle} accessibilityRole="header">{schoolState.status === 'ok' ? schoolState.name : app.t('Your school in your pocket')}</Text>
          <Text style={ls.heroSub}>{app.t('Attendance · Diary · Fees · Results')}</Text>
        </View>

        <View style={ls.card}>
          {!mfa ? <>
            <Text style={ls.title}>{app.t('Sign in')}</Text>
            <Text style={{ color: C.text2, fontSize: 13 }}>{app.t('Choose how you use the portal')}</Text>
            <View style={ls.tiles} accessibilityRole="radiogroup">
              {ROLE_TILES.map(r => {
                const on = r.key === role;
                return <Pressable key={r.key} onPress={() => setRole(r.key)} accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={app.t(r.label)}
                  style={[ls.tile, on && ls.tileOn]}>
                  <Text style={{ fontSize: 22 }}>{r.icon}</Text>
                  <Text style={[ls.tileText, on && { color: C.brand }]} numberOfLines={1}>{app.t(r.label)}</Text>
                </Pressable>;
              })}
            </View>

            <View style={{ gap: 4 }}>
              <Input label={app.t('School code')} value={school} onChangeText={setSchool} autoCapitalize="none" autoCorrect={false} placeholder="e.g. bfschool"
                error={schoolState.status === 'bad' ? app.t('School code not found') : undefined} />
              {schoolState.status === 'checking' && <Text style={{ color: C.text2, fontSize: 12 }}>{app.t('Checking…')}</Text>}
              {schoolState.status === 'ok' && <Text style={{ color: C.ok, fontSize: 12, fontWeight: '600' }}>✓ {schoolState.name}</Text>}
            </View>
            <Input label={app.t('Email or mobile')} value={id} onChangeText={setId} autoCapitalize="none" autoCorrect={false}
              keyboardType={role === 'parent' ? 'default' : 'email-address'} textContentType="username"
              placeholder={role === 'parent' ? '03XX XXXXXXX' : 'name@school.edu.pk'} />
            <View style={{ gap: 4 }}>
              <Text style={{ color: C.text2, fontSize: 13 }}>{app.t('Password')}</Text>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <TextInput value={pw} onChangeText={setPw} secureTextEntry={!showPw} textContentType="password" onSubmitEditing={() => canGo && go()}
                  accessibilityLabel={app.t('Password')} placeholder={app.t('Enter your password')} placeholderTextColor="#98A2B3" style={[s.input, { flex: 1, paddingRight: 64 }]} />
                <Pressable onPress={() => setShowPw(v => !v)} accessibilityRole="button" accessibilityLabel={showPw ? app.t('Hide password') : app.t('Show password')} style={ls.showBtn}>
                  <Text style={{ color: C.brand, fontWeight: '600', fontSize: 13 }}>{showPw ? app.t('Hide') : app.t('Show')}</Text>
                </Pressable>
              </View>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
              <Pressable onPress={() => setRemember(v => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 }} accessibilityRole="switch" accessibilityState={{ checked: remember }}>
                <Switch value={remember} onValueChange={setRemember} trackColor={{ true: C.brand, false: C.border }} thumbColor="#fff" />
                <Text style={{ color: C.text, fontSize: 13, flexShrink: 1 }}>{app.t('Remember this device')}</Text>
              </Pressable>
              <Pressable onPress={() => WebBrowser.openBrowserAsync(`${WEB_URL}/sign-in`)} accessibilityRole="link">
                <Text style={{ color: C.brand, fontSize: 13, fontWeight: '600' }}>{app.t('Forgot password?')}</Text>
              </Pressable>
            </View>
            <Text style={{ color: C.text2, fontSize: 12 }}>{app.t(tile.hint)}</Text>
          </> : <>
            <Text style={ls.title}>{app.t('Two-step verification')}</Text>
            <T muted small>{app.t('Enter the code sent to your phone.')}{mfa.devCode ? ' (Development: the code is filled in.)' : ''}</T>
            <Input label={app.t('Verification code')} value={code} onChangeText={setCode} keyboardType="number-pad" textContentType="oneTimeCode" maxLength={6} />
          </>}
          {err && <View style={ls.err} accessibilityLiveRegion="polite"><Text style={{ color: C.bad, fontSize: 13 }}>{err}</Text></View>}
          <Pressable onPress={go} disabled={busy || !canGo} accessibilityRole="button" accessibilityState={{ disabled: busy || !canGo }}
            style={[ls.go, (busy || !canGo) && { opacity: 0.5 }]}>
            <Text style={{ color: '#fff', fontWeight: '700', fontSize: 16 }}>{busy ? '…' : mfa ? app.t('Verify') : app.t('Sign in')}</Text>
          </Pressable>
          {mfa && <Button kind="plain" title={app.t('Back')} onPress={() => { setMfa(null); setCode(''); }} />}
          {role === 'staff' && !mfa && <Button kind="plain" title={app.t('Open the web portal')} onPress={() => WebBrowser.openBrowserAsync(WEB_URL)} />}
        </View>
        <Text style={{ color: C.text2, fontSize: 12, textAlign: 'center', marginTop: 14 }}>{app.t('Your sign-in is protected. Never share your password or codes.')}</Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const ls = StyleSheet.create({
  hero: { backgroundColor: C.brand, paddingTop: 18, paddingHorizontal: 20, paddingBottom: 64, borderBottomLeftRadius: 28, borderBottomRightRadius: 28, overflow: 'hidden' },
  blob: { position: 'absolute', borderRadius: 999, backgroundColor: 'rgba(255,255,255,0.08)' },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  logo: { width: 48, height: 48, borderRadius: 12, borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.6)' },
  brand: { color: '#fff', fontWeight: '800', fontSize: 18, letterSpacing: -0.2, writingDirection: 'ltr' },
  brandFlow: { color: '#8FF0DE' },
  tagline: { color: 'rgba(255,255,255,0.85)', fontSize: 11.5, marginTop: 1 },
  langBtn: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.45)', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 5 },
  heroTitle: { color: '#fff', fontSize: 24, fontWeight: '800', marginTop: 26 },
  heroSub: { color: 'rgba(255,255,255,0.85)', fontSize: 14, marginTop: 4 },
  card: { backgroundColor: C.card, marginHorizontal: 16, marginTop: -40, borderRadius: 18, padding: 18, gap: 12, borderWidth: 1, borderColor: C.border,
    shadowColor: '#0B2A2A', shadowOpacity: 0.08, shadowRadius: 16, shadowOffset: { width: 0, height: 6 }, elevation: 3 },
  title: { fontSize: 22, fontWeight: '800', color: C.text },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  tile: { flexBasis: '47%', flexGrow: 1, borderWidth: 1.5, borderColor: C.border, borderRadius: 12, paddingVertical: 10, alignItems: 'center', gap: 2, backgroundColor: '#fff' },
  tileOn: { borderColor: C.brand, backgroundColor: C.brandSoft },
  tileText: { fontSize: 13, fontWeight: '600', color: C.text },
  showBtn: { position: 'absolute', right: 4, paddingHorizontal: 10, paddingVertical: 8 },
  err: { backgroundColor: C.badSoft, borderRadius: 10, padding: 10 },
  go: { backgroundColor: C.brand, borderRadius: 12, paddingVertical: 14, alignItems: 'center' },
});

export function UnsupportedRole() {
  const { me, signOut } = useApp();
  return <Screen title="Use the web portal"><Card>
    <T>{ROLE_LABEL[me!.activeRole] ?? me!.activeRole} accounts use the web portal on a computer:</T><T bold>{WEB_URL}</T>
    <Button title="Open the web portal" onPress={() => WebBrowser.openBrowserAsync(WEB_URL)} /><Button kind="plain" title="Sign out" onPress={signOut} />
  </Card></Screen>;
}

// =============================================================== home
export function HomeScreen() {
  const app = useApp();
  const { me } = app;
  const d = useLoad(() => cachedGet<any>('/dashboards/me'), [me?.activeRole]);
  const today = useLoad(() => (me!.activeRole === 'parent' ? Promise.resolve(null) : cachedGet<any>('/timetable?view=day')), [me?.activeRole]);
  const lectures = useLoad(() => api.get<any[]>(`/lectures${qs({ from: localToday(), to: addDays(localToday(), 1), studentId: me!.activeRole === 'parent' ? app.child : undefined })}`).catch(() => []), [app.child]);
  const pending = useOutbox();
  return (
    <Screen title={`${me!.fullName.split(' ')[0]} · ${me!.tenant.name}`} onRefresh={() => { d.reload(); today.reload(); lectures.reload(); }} refreshing={d.loading}>
      {pending.length > 0 && <Card onPress={() => app.setTab('attendance')} style={{ backgroundColor: C.warnSoft }}><T color={C.warn}>{pending.filter(p => p.status === 'pending').length} change(s) {app.t('Waiting to sync')}{pending.some(p => p.status !== 'pending') ? ' · needs your attention' : ''}</T></Card>}
      {d.data?.fromCache && <OfflineNote savedAt={d.data.savedAt} />}
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : me!.activeRole === 'parent' ? (
        (d.data!.data.children ?? []).map((c: any) => <Card key={c.id} onPress={() => { app.setChild(c.id); app.setTab('diary'); }}>
          <Row><T bold>{c.fullName}</T><T muted small>{c.classSection}</T>
            {c.todayAttendance && <Chip label={c.todayAttendance} tone={c.todayAttendance === 'absent' ? 'bad' : 'ok'} />}</Row>
          <T small muted>Attendance this month: {c.monthAttendance ?? '—'}% · homework due: {c.homeworkDue}</T>
          {c.latestDiary && <T small>Diary: {c.latestDiary.subject} — {c.latestDiary.title}</T>}
          {Number(c.dues) > 0 && <T small color={C.bad}>Fee due: {rs(c.dues)}</T>}
          {c.latestResult && <T small>{c.latestResult.exam}: {c.latestResult.held ? <T small color={C.bad}>{app.t('Result on hold')}</T> : 'published'}</T>}
        </Card>)
      ) : null}
      {today.data && <><H>{app.t('Today')}</H>
        {!hasDay(today.data.data.days?.[0]) ? <Empty text={today.data.data.days?.[0]?.holiday ? `Holiday: ${today.data.data.days[0].holiday}` : 'No periods today'} />
          : withBreaks(today.data.data.days[0]).map((x, i) => x.kind === 'break' ? <BreakCard key={`b${i}`} b={x.b} /> : <Card key={i}><Row><Chip label={`P${x.p.periodNo}`} tone="accent" /><T bold>{x.p.subjectName}</T>
            <T muted small>{x.p.startsAt}–{x.p.endsAt} · {me!.activeRole === 'teacher' ? x.p.sectionLabel : x.p.teacherName}{x.p.room ? ` · ${x.p.room}` : ''}</T>{x.p.substitute && <Chip label="substitution" tone="warn" />}</Row></Card>)}</>}
      {(lectures.data ?? []).filter((l: any) => ['scheduled', 'live'].includes(l.status)).length > 0 && <><H>{app.t('Online lectures')}</H>
        {lectures.data!.filter((l: any) => ['scheduled', 'live'].includes(l.status)).map((l: any) => <LectureCard key={l.id} l={l} onChange={lectures.reload} />)}</>}
      {d.data && (d.data.data.notices ?? []).length > 0 && <><H>Notices</H>{d.data.data.notices.slice(0, 3).map((n: any) => <Card key={n.id}><T>{n.title}</T><T small muted>{fmtDate(n.publishAt)}</T></Card>)}</>}
    </Screen>
  );
}

function useOutbox() {
  const [items, setItems] = useState<OutboxItem[]>([]);
  useEffect(() => { const load = () => outbox.list().then(setItems); load(); return outbox.subscribe(load); }, []);
  return items;
}

// =============================================================== diary
export function DiaryScreen() {
  const app = useApp();
  const sid = studentFor(app.me, app.child);
  const [date, setDate] = useState(localToday());
  const d = useLoad(() => cachedGet<any>(`/students/${sid}/diary?date=${date}`), [sid, date]);
  // Cache the last 7 days for offline reading (SRS 5.19)
  useEffect(() => { if (sid) for (let i = 1; i < 7; i++) cachedGet(`/students/${sid}/diary?date=${addDays(localToday(), -i)}`).catch(() => {}); }, [sid]);
  useEffect(() => { if (d.data && !d.data.fromCache && app.me!.activeRole === 'parent') api.post(`/students/${sid}/diary/seen`, { date }).catch(() => {}); }, [d.data]);
  return (
    <Screen title={app.t('Diary')} onRefresh={d.reload} refreshing={d.loading}>
      <ChildPicker />
      <Row style={{ justifyContent: 'space-between' }}>
        <Button small kind="plain" title="‹" onPress={() => setDate(addDays(date, -1))} />
        <T bold>{date === localToday() ? app.t('Today') : new Date(date + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' })}</T>
        <Button small kind="plain" title="›" disabled={date >= localToday()} onPress={() => setDate(addDays(date, 1))} />
      </Row>
      {d.data?.fromCache && <OfflineNote savedAt={d.data.savedAt} />}
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : !d.data!.data.entries?.length ? <Empty text={app.t('No entries')} /> :
        <>{d.data!.data.absent && <Card style={{ backgroundColor: C.badSoft }}><T color={C.bad}>Marked absent on this day — catch up with the work below.</T></Card>}
          {d.data!.data.entries.map((e: any) => <Card key={e.id}>
            <Row><Chip label={e.entryType} tone={e.entryType === 'homework' ? 'warn' : 'accent'} /><T bold>{e.subjectName ?? 'General'}</T><T muted small>{e.teacherName}</T></Row>
            <T>{e.title}</T>{e.details && <T small muted>{e.details}</T>}
            {e.dueOn && <T small color={C.warn}>Due {fmtDate(e.dueOn)}{e.submission ? ' · submitted' : ''}</T>}
          </Card>)}</>}
    </Screen>
  );
}

// =============================================================== timetable
type DayItem = { kind: 'slot'; p: any; at: string } | { kind: 'break'; b: any; at: string };

/** A day's periods with the breaks in between, in time order. Breaks come from the bell schedule; a teacher's carry their break duty. */
function withBreaks(day: any): DayItem[] {
  const items: DayItem[] = [
    ...(day?.slots ?? []).map((p: any) => ({ kind: 'slot' as const, p, at: p.startsAt })),
    ...(day?.breaks ?? []).map((b: any) => ({ kind: 'break' as const, b, at: b.startsAt })),
  ];
  return items.sort((x, y) => x.at.localeCompare(y.at));
}
/** Something to show for the day: a period, or a break duty on a day without periods. */
const hasDay = (day: any) => !!day && !day.holiday && ((day.slots ?? []).length > 0 || (day.breaks ?? []).some((b: any) => b.duties?.length));

function BreakCard({ b }: { b: any }) {
  const app = useApp();
  const duties: any[] = b.duties ?? [];
  if (!duties.length) return (
    <View accessible accessibilityLabel={`${app.t('Break')} ${b.startsAt}–${b.endsAt}`} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, borderWidth: 1, borderStyle: 'dashed', borderColor: C.border }}>
      <Chip label={app.t('Break')} /><T muted small>{b.startsAt}–{b.endsAt}</T>
    </View>);
  return (
    <Card style={{ backgroundColor: C.warnSoft, borderColor: C.warn }}>
      <Row><Chip label={app.t('Break duty')} tone="warn" /><T bold>{duties.map(d => d.area).join(', ')}</T></Row>
      <T small muted>{b.startsAt}–{b.endsAt}{duties.some(d => d.note) ? ` · ${duties.filter(d => d.note).map(d => d.note).join(', ')}` : ''}</T>
    </Card>);
}

export function TimetableScreen() {
  const app = useApp();
  const sid = app.me!.activeRole === 'parent' ? app.child : undefined;
  const d = useLoad(() => cachedGet<any>(`/timetable${qs({ view: 'week', studentId: sid })}`), [sid]);
  const days = d.data?.data.days ?? [];
  const [day, setDay] = useState(0);
  useEffect(() => { const i = days.findIndex((x: any) => x.date === localToday()); if (i >= 0) setDay(i); }, [days.length]);
  const cur = days[day];
  return (
    <Screen title={app.t('Timetable')} onRefresh={d.reload} refreshing={d.loading}>
      <ChildPicker />
      {d.data?.fromCache && <OfflineNote savedAt={d.data.savedAt} />}
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : <>
        <Row>{days.map((x: any, i: number) => <Pressable key={x.date} onPress={() => setDay(i)} accessibilityRole="button" accessibilityState={{ selected: i === day }}
          style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: i === day ? C.accent : '#fff', borderWidth: 1, borderColor: C.border }}>
          <Text style={{ color: i === day ? '#fff' : C.text, fontSize: 13 }}>{['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][x.dow]}</Text></Pressable>)}</Row>
        {!cur ? <Empty text="No timetable" /> : cur.holiday ? <Card><T>Holiday: {cur.holiday}</T></Card> : !hasDay(cur) ? <Empty text="No periods" /> :
          withBreaks(cur).map((x, i) => x.kind === 'break' ? <BreakCard key={`b${i}`} b={x.b} /> : <Card key={i}><Row><Chip label={`P${x.p.periodNo}`} tone="accent" /><T bold>{x.p.subjectName}</T>{x.p.substitute && <Chip label="substitution" tone="warn" />}</Row>
            <T small muted>{x.p.startsAt}–{x.p.endsAt} · {app.me!.activeRole === 'teacher' ? x.p.sectionLabel : x.p.teacherName}{x.p.room ? ` · ${x.p.room}` : ''}</T></Card>)}
      </>}
    </Screen>
  );
}

// =============================================================== attendance (teacher, offline-capable)
const NEXT: Record<string, string> = { present: 'absent', absent: 'late', late: 'present' };
const TONE: Record<string, 'ok' | 'bad' | 'warn' | 'accent'> = { present: 'ok', absent: 'bad', late: 'warn', leave: 'accent' };

export function AttendanceScreen() {
  const app = useApp();
  const sections = useLoad(() => cachedGet<any[]>('/sections'), []);
  const mine = (sections.data?.data ?? []).filter((x: any) => x.classTeacherId === app.me!.staffId);
  const [sectionId, setSectionId] = useState('');
  useEffect(() => { if (!sectionId && mine.length) setSectionId(mine[0].id); }, [mine.length]);
  const date = localToday();
  const sheet = useLoad(() => (sectionId ? cachedGet<any>(`/sections/${sectionId}/attendance/${date}`) : Promise.resolve(null)), [sectionId]);
  const [marks, setMarks] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const items = useOutbox();
  useEffect(() => { if (sheet.data) setMarks(Object.fromEntries(sheet.data.data.rows.filter((r: any) => r.status).map((r: any) => [r.enrolmentId, r.status]))); }, [sheet.data]);
  const rows = sheet.data?.data.rows ?? [];
  const unmarked = rows.filter((r: any) => !r.onLeave && !marks[r.enrolmentId]).length;
  const submit = async () => {
    setBusy(true);
    const path = `/sections/${sectionId}/attendance/${date}`;
    const records = rows.filter((r: any) => !r.onLeave).map((r: any) => ({ enrolmentId: r.enrolmentId, status: marks[r.enrolmentId] }));
    try {
      await api.put(path, { mode: 'list', records, source: 'app' });
      app.toast('Attendance submitted'); sheet.reload();
    } catch (e) {
      if (e instanceof OfflineError) {
        await outbox.add({ label: `Attendance ${sheet.data!.data.sectionLabel ?? ''} ${date}`, method: 'PUT', path,
          body: { mode: 'list', records, source: 'offline_sync', clientMarkedAt: new Date().toISOString(), baseSubmitted: !!sheet.data!.data.submittedAt } });
        app.toast('Saved on the phone — it will be sent when you are online');
      } else app.toast(errorText(e), true);
    } finally { setBusy(false); }
  };
  const sync = async () => { const r = await outbox.flush(); app.toast(r.sent ? `${r.sent} sent` : r.conflicts ? 'Some changes need attention' : 'Still offline', !r.sent && r.conflicts > 0); sheet.reload(); };
  return (
    <Screen title={app.t('Attendance')} onRefresh={sheet.reload} refreshing={sheet.loading}>
      {items.length > 0 && <Card style={{ backgroundColor: C.warnSoft }}>
        {items.map(i => <View key={i.id} style={{ gap: 2 }}><Row><T small bold>{i.label}</T><Chip label={i.status === 'pending' ? app.t('Waiting to sync') : i.status} tone={i.status === 'pending' ? 'warn' : 'bad'} /></Row>
          {i.message && <T small color={C.bad}>{i.message}</T>}{i.status !== 'pending' && <Button small kind="plain" title="Discard" onPress={() => outbox.remove(i.id)} />}</View>)}
        <Button small title="Sync now" onPress={sync} /></Card>}
      {sections.loading && !sections.data ? <Loading /> : !mine.length ? <Empty text="You are not a class teacher, so there is no section to mark." /> : <>
        {mine.length > 1 && <Row>{mine.map((x: any) => <Button key={x.id} small kind={x.id === sectionId ? 'primary' : 'plain'} title={x.label} onPress={() => setSectionId(x.id)} />)}</Row>}
        {sheet.data?.fromCache && <OfflineNote savedAt={sheet.data.savedAt} />}
        {sheet.loading && !sheet.data ? <Loading /> : sheet.error ? <ErrorBox error={sheet.error} onRetry={sheet.reload} /> : sheet.data && (
          !sheet.data.data.workingDay || sheet.data.data.holiday ? <Card><T>{sheet.data.data.holiday ? `Holiday: ${sheet.data.data.holiday}` : 'Not a school day.'}</T></Card> : <>
            <Card><Row><T bold>{sheet.data.data.sectionLabel ?? ''} · {fmtDate(date)}</T>{sheet.data.data.submittedAt ? <Chip label="submitted" tone="ok" /> : <Chip label={`${unmarked} unmarked`} tone="warn" />}</Row>
              <T small muted>Tap a name to change: Present → Absent → Late. Guardians of absent students get a message at 10:00.</T>
              <Row><Button small kind="plain" title={app.t('Mark all present')} onPress={() => setMarks(Object.fromEntries(rows.filter((r: any) => !r.onLeave).map((r: any) => [r.enrolmentId, marks[r.enrolmentId] ?? 'present'])))} />
                <Button small title={busy ? '…' : app.t('Submit')} disabled={busy || unmarked > 0} onPress={submit} /></Row></Card>
            {rows.map((r: any) => <Card key={r.enrolmentId} onPress={r.onLeave ? undefined : () => setMarks(m => ({ ...m, [r.enrolmentId]: m[r.enrolmentId] ? NEXT[m[r.enrolmentId]] ?? 'present' : 'present' }))} style={{ paddingVertical: 10 }}>
              <Row><T muted small>{r.rollNo ?? '—'}</T><T>{r.fullName}</T><View style={{ marginLeft: 'auto' }}>
                {r.onLeave ? <Chip label={app.t('Leave')} tone="accent" /> : marks[r.enrolmentId] ? <Chip label={app.t(marks[r.enrolmentId][0].toUpperCase() + marks[r.enrolmentId].slice(1))} tone={TONE[marks[r.enrolmentId]]} /> : <Chip label="—" />}</View></Row>
            </Card>)}
          </>)}
      </>}
    </Screen>
  );
}

// =============================================================== fees (parent)
export function FeesScreen() {
  const app = useApp();
  const d = useLoad(() => api.get<any[]>('/guardians/me/invoices'), []);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const open = (d.data ?? []).filter(i => Number(i.balance) > 0 && !['cancelled', 'refunded'].includes(i.status));
  useEffect(() => { setSel(new Set(open.map(i => i.id))); }, [d.data]);
  const total = open.filter(i => sel.has(i.id)).reduce((n, i) => n + Number(i.balance), 0);
  const pay = async () => {
    try {
      const r = await api.post<any>('/payments/checkout', { invoiceIds: [...sel], returnUrl: `${WEB_URL}/fees/payment` }, { idempotent: true });
      await WebBrowser.openBrowserAsync(r.checkoutUrl);
      d.reload();
    } catch (e) { app.toast(errorText(e), true); }
  };
  return (
    <Screen title={app.t('Fees')} onRefresh={d.reload} refreshing={d.loading}>
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : !d.data!.length ? <Empty text="No vouchers" /> : <>
        {open.length > 0 && <Card><T muted small>Selected</T><T bold style={{ fontSize: 22 }}>{rs(total)}</T><Button title={app.t('Pay online')} disabled={!sel.size} onPress={pay} />
          <T small muted>You can also pay at any bank or with a banking app using the voucher's 1Bill reference.</T></Card>}
        {d.data!.map(i => { const payable = open.includes(i); return <Card key={i.id} onPress={payable ? () => setSel(s => { const n = new Set(s); n.has(i.id) ? n.delete(i.id) : n.add(i.id); return n; }) : undefined}>
          <Row>{payable && <Chip label={sel.has(i.id) ? '✓' : ' '} tone={sel.has(i.id) ? 'accent' : 'neutral'} />}<T bold>{i.studentName}</T><T muted small>{i.periodLabel}</T>
            <View style={{ marginLeft: 'auto' }}><Chip label={i.status.replace('_', ' ')} tone={i.status === 'paid' ? 'ok' : i.status === 'overdue' ? 'bad' : 'neutral'} /></View></Row>
          <Row><T>{rs(i.balance)}</T><T small muted>due {fmtDate(i.dueDate)} · {i.voucherNo}</T></Row>
          {payable && <T small muted>1Bill / bank ref: {i.offlineRef}</T>}
        </Card>; })}
      </>}
    </Screen>
  );
}

// =============================================================== results
export function ResultsScreen() {
  const app = useApp();
  const sid = studentFor(app.me, app.child);
  const d = useLoad(() => api.get<any[]>(`/students/${sid}/results`), [sid]);
  return (
    <Screen title={app.t('Results')} back onRefresh={d.reload} refreshing={d.loading}>
      <ChildPicker />
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : !d.data!.length ? <Empty text="No results yet" /> :
        d.data!.map(r => <Card key={r.examId} onPress={() => app.push({ name: 'result', params: { sid, examId: r.examId } })}><Row><T bold>{r.examName}</T>{r.held && <Chip label={app.t('Result on hold')} tone="bad" />}</Row><T small muted>Published {fmtDate(r.publishedAt)}</T></Card>)}
    </Screen>
  );
}

export function ResultDetail({ sid, examId }: { sid: string; examId: string }) {
  const app = useApp();
  const d = useLoad(() => api.get<any>(`/students/${sid}/results/${examId}`), [sid, examId]);
  const r = d.data;
  return (
    <Screen title={r?.examName ?? app.t('Results')} back onRefresh={d.reload} refreshing={d.loading}>
      {d.loading && !r ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : r.status === 'on_hold' ? <Card style={{ backgroundColor: C.warnSoft }}>
        <T bold>{app.t('Result on hold')}</T><T>The result opens automatically when the pending fee is paid.</T>
        {r.feeNotice.invoices.map((i: any) => <Row key={i.id}><T small>{i.voucherNo} · due {fmtDate(i.dueDate)}</T><T small bold>{rs(i.balance)}</T></Row>)}
        <T bold>Amount due: {rs(r.feeNotice.amountDue)}</T>
        {app.me!.activeRole === 'parent' && <Button title={app.t('Pay online')} onPress={() => app.setTab('fees')} />}
        {r.feeNotice.accountsContact && <T small muted>Accounts office: {r.feeNotice.accountsContact.phone} · {r.feeNotice.accountsContact.hours}</T>}
      </Card> : <>
        <Card><Row><Chip label={r.passed ? 'Pass' : 'Fail'} tone={r.passed ? 'ok' : 'bad'} /><T bold>{Number(r.percentage)}% · Grade {r.grade}</T></Row>
          <T small muted>Total {Number(r.total)} / {Number(r.maxTotal)} · Position {r.position ?? '—'}{r.attendance?.percentage != null ? ` · Attendance ${r.attendance.percentage}%` : ''}</T></Card>
        {r.subjects.map((s: any) => <Card key={s.examSubjectId} style={{ paddingVertical: 10 }}><Row><T>{s.subject}</T><View style={{ marginLeft: 'auto' }}>
          <T bold>{s.attendance === 'present' ? `${s.obtained} / ${s.maxMarks}` : s.attendance}</T></View></Row>{s.remark && <T small muted>{s.remark}</T>}</Card>)}
        <T small muted>Download the report card from the web portal.</T>
      </>}
    </Screen>
  );
}

// =============================================================== lectures
function LectureCard({ l, onChange }: { l: any; onChange: () => void }) {
  const app = useApp();
  const role = app.me!.activeRole;
  const join = async (audioOnly: boolean) => {
    try { const r = await api.post<any>(`/lectures/${l.id}/join`, { audioOnly }); await WebBrowser.openBrowserAsync(r.joinUrl); onChange(); }
    catch (e) { app.toast(errorText(e), true); }
  };
  const end = async () => { try { await api.post(`/lectures/${l.id}/end`); app.toast('Lecture ended; attendance recorded'); onChange(); } catch (e) { app.toast(errorText(e), true); } };
  const tone = l.status === 'live' ? 'ok' : l.status === 'scheduled' ? 'accent' : l.status === 'completed' ? 'neutral' : 'bad';
  return (
    <Card>
      <Row><T bold>{l.title}</T><Chip label={l.status === 'completed' ? 'held' : l.status.replace('_', ' ')} tone={tone as any} /></Row>
      <T small muted>{l.subjectName} · {l.sectionLabel} · {new Date(l.startsAt).toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}–{fmtTime(l.endsAt)}</T>
      {l.myAttendance && l.status === 'completed' && <T small>Attendance: <T small bold>{l.myAttendance}</T></T>}
      {role !== 'parent' && l.joinable && <Row><Button small title={l.canManage && l.status === 'scheduled' ? app.t('Start lecture') : app.t('Join')} onPress={() => join(false)} />
        {!l.canManage && <Button small kind="plain" title={app.t('Join audio only')} onPress={() => join(true)} />}
        {l.canManage && l.status === 'live' && <Button small kind="danger" title="End" onPress={end} />}</Row>}
      {role !== 'parent' && !l.joinable && l.status === 'scheduled' && <T small muted>Join opens {fmtTime(l.joinOpensAt)}</T>}
    </Card>
  );
}

export function LecturesScreen() {
  const app = useApp();
  const role = app.me!.activeRole;
  const d = useLoad(() => api.get<any[]>(`/lectures${qs({ from: addDays(localToday(), -14), to: addDays(localToday(), 21), studentId: role === 'parent' ? app.child : undefined })}`), [app.child]);
  const up = (d.data ?? []).filter(l => ['scheduled', 'live'].includes(l.status));
  const past = (d.data ?? []).filter(l => !['scheduled', 'live'].includes(l.status)).reverse();
  return (
    <Screen title={app.t('Online lectures')} back={role === 'parent'} onRefresh={d.reload} refreshing={d.loading}>
      <ChildPicker />
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : <>
        {up.length === 0 ? <Empty text="No upcoming lectures" /> : up.map(l => <LectureCard key={l.id} l={l} onChange={d.reload} />)}
        {past.length > 0 && <><H>Past</H>{past.slice(0, 10).map(l => <LectureCard key={l.id} l={l} onChange={d.reload} />)}</>}
        {role === 'teacher' && <T small muted>Schedule new lectures from the web portal.</T>}
      </>}
    </Screen>
  );
}

// =============================================================== progress reports
export function ProgressScreen() {
  const app = useApp();
  const sid = studentFor(app.me, app.child);
  const d = useLoad(() => api.get<any>(`/students/${sid}/progress-reports`), [sid]);
  return (
    <Screen title={app.t('Progress reports')} back onRefresh={d.reload} refreshing={d.loading}>
      <ChildPicker />
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : !d.data.reports.length ? <Empty text="No progress reports yet" /> : <>
        {d.data.trend.length > 1 && <Card><T bold>Progress over time</T><Row style={{ alignItems: 'flex-end', gap: 16, minHeight: 90 }}>
          {d.data.trend.map((t: any) => <View key={t.period} style={{ alignItems: 'center', flex: 1 }}><T small bold>{t.average ?? '—'}</T>
            <View style={{ height: t.average ? (t.average / t.max) * 60 : 2, width: 26, backgroundColor: C.accent, borderRadius: 5, marginVertical: 4 }} /><T small muted>{t.period}</T></View>)}</Row></Card>}
        {[...d.data.reports].reverse().map((r: any) => <Card key={r.id} onPress={() => app.push({ name: 'progressDetail', params: { id: r.id } })}>
          <Row><T bold>{r.periodLabel}</T>{r.version > 1 && <Chip label="corrected" />}</Row><T small muted>Approved {fmtDate(r.approvedAt)}</T></Card>)}
      </>}
    </Screen>
  );
}

export function ProgressDetail({ id }: { id: string }) {
  const d = useLoad(() => api.get<any>(`/progress-reports/${id}`), [id]);
  const r = d.data;
  const c = r?.content ?? {}, t = r?.template ?? {};
  return (
    <Screen title={r?.periodLabel ?? 'Progress report'} back>
      {d.loading && !r ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : <>
        {c.auto?.attendance && <Card><T small>Attendance: {c.auto.attendance.present} of {c.auto.attendance.days} days ({c.auto.attendance.percentage ?? '—'}%)</T></Card>}
        {[['Skills', t.skills, c.skills], ['Behaviour', t.behaviour, c.behaviour]].map(([title, items, vals]: any) => items?.length ? <Card key={title}><T bold>{title}</T>
          {items.map((i: any) => <Row key={i.code} style={{ justifyContent: 'space-between' }}><T small>{i.label}</T><T small bold>{vals?.[i.code] ?? '—'}</T></Row>)}</Card> : null)}
        {c.subjects?.some((s: any) => s.remark) && <Card><T bold>Subject remarks</T>{c.subjects.filter((s: any) => s.remark).map((s: any, i: number) => <T key={i} small><T small bold>{s.subject}: </T>{s.remark}</T>)}</Card>}
        {[['strengths', 'Strengths'], ['improve', 'Areas to improve'], ['comment', "Class teacher's comment"]].map(([k, l]) => c[k] ? <Card key={k}><T bold>{l}</T><T>{c[k]}</T></Card> : null)}
        {r.correctionReason && <T small muted>Corrected: {r.correctionReason}</T>}
      </>}
    </Screen>
  );
}

// =============================================================== notifications
export function NotificationsScreen() {
  const app = useApp();
  const d = useLoad(() => api.get<any>('/notifications?limit=50'), []);
  const open = async (n: any) => {
    api.post('/notifications/read', { id: n.id }).catch(() => {});
    const l: string = n.link ?? '';
    const map: [RegExp, () => void][] = [[/^\/diary|^\/homework/, () => app.setTab('diary')], [/^\/fees/, () => app.setTab(app.me!.activeRole === 'parent' ? 'fees' : 'home')],
      [/^\/results/, () => app.push({ name: 'results' })], [/^\/lectures/, () => (app.me!.activeRole === 'parent' ? app.push({ name: 'lectures' }) : app.setTab('lectures'))],
      [/^\/progress/, () => app.push({ name: 'progress' })], [/^\/attendance/, () => app.setTab('attendance')], [/^\/timetable/, () => app.setTab('timetable')]];
    const hit = map.find(([re]) => re.test(l));
    if (hit) hit[1]();
    else { const r = release2Route(l); if (r) app.push(r); }
    d.reload();
  };
  return (
    <Screen title={app.t('Notifications')} back onRefresh={d.reload} refreshing={d.loading}
      right={d.data?.unread ? <Button small kind="plain" title="Mark all read" onPress={async () => { await api.post('/notifications/read', {}); d.reload(); }} /> : null}>
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : !d.data.data.length ? <Empty text="No notifications" /> :
        d.data.data.map((n: any) => <Card key={n.id} onPress={() => open(n)} style={!n.readAt ? { borderColor: C.accent } : undefined}>
          <Row><T bold>{n.title}</T>{n.priority === 'urgent' && <Chip label="urgent" tone="bad" />}</Row><T small>{n.body}</T>
          <T small muted>{new Date(n.createdAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</T></Card>)}
    </Screen>
  );
}

// =============================================================== more / settings
export function MoreScreen() {
  const app = useApp();
  const role = app.me!.activeRole;
  const links: [string, () => void, boolean][] = [
    [app.t('Results'), () => app.push({ name: 'results' }), role !== 'teacher'],
    [app.t('Progress reports'), () => app.push({ name: 'progress' }), role !== 'teacher'],
    [app.t('Online lectures'), () => app.push({ name: 'lectures' }), role === 'parent'],
    [app.t('Timetable'), () => app.push({ name: 'timetable' }), role === 'parent'],
    ...release2Links(app),
    [app.t('Notifications'), () => app.push({ name: 'notifications' }), true],
    [app.t('Settings'), () => app.push({ name: 'settings' }), true],
  ];
  return (
    <Screen title={app.t('More')}>
      <Card><T bold>{app.me!.fullName}</T><T small muted>{ROLE_LABEL[role]} · {app.me!.tenant.name}</T></Card>
      {links.filter(l => l[2]).map(([label, go]) => <Card key={label} onPress={go}><Row><T>{label}</T><T muted style={{ marginLeft: 'auto' }}>›</T></Row></Card>)}
      {app.me!.roles.filter(r => SUPPORTED_ROLES.includes(r) && r !== role).map(r => <Button key={r} kind="plain" title={`Switch to ${ROLE_LABEL[r]}`} onPress={() => app.switchRole(r).catch(e => app.toast(errorText(e), true))} />)}
      <Button kind="plain" title="Open the web portal" onPress={() => WebBrowser.openBrowserAsync(WEB_URL)} />
    </Screen>
  );
}

export function SettingsScreen() {
  const app = useApp();
  const prefs = useLoad(() => api.get<any>('/me/notification-preferences'), []);
  const toggle = async (code: string) => {
    const muted = prefs.data.events.filter((e: any) => (e.code === code ? !e.muted : e.muted)).map((e: any) => e.code);
    try { await api.put('/me/notification-preferences', { muted }); prefs.reload(); } catch (e) { app.toast(errorText(e), true); }
  };
  return (
    <Screen title={app.t('Settings')} back>
      <Card><T bold>{app.t('Language')}</T><Row><Button small kind={app.lang === 'en' ? 'primary' : 'plain'} title="English" onPress={() => app.setLang('en')} />
        <Button small kind={app.lang === 'ur' ? 'primary' : 'plain'} title="اردو" onPress={() => app.setLang('ur')} /></Row></Card>
      <Card><T bold>{app.t('Notifications')}</T>
        {prefs.loading && !prefs.data ? <Loading /> : prefs.error ? <ErrorBox error={prefs.error} /> : <>
          <T small muted>{prefs.data.note}</T>
          {prefs.data.events.map((e: any) => <Row key={e.code} style={{ justifyContent: 'space-between' }}><T>{e.label}</T>
            <Switch value={!e.muted} onValueChange={() => toggle(e.code)} accessibilityLabel={e.label} /></Row>)}</>}
      </Card>
      {Platform.OS === 'web' && <T small muted>Push notifications work in the installed Android and iOS app.</T>}
      <Button kind="danger" title={app.t('Sign out')} onPress={app.signOut} />
    </Screen>
  );
}

export { ApiError, useMemo };
