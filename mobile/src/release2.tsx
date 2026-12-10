/**
 * Release 2 screens for the mobile app (SRS 15, separately approved): parent-teacher meeting days, online quizzes,
 * the event photo gallery, library books, school transport, payslips and store requests. They use the same
 * /api/v1 endpoints as the web portal; management work (planning PTM days, writing quizzes, uploading photos,
 * running the store or payroll) stays in the web portal.
 */
import { ReactNode, useEffect, useRef, useState } from 'react';
import { Alert, Image, Linking, Modal, Platform, Pressable, Text, TextInput, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { api, API_URL, ApiError, errorText, fmtDate, localToday, qs, rs } from './core';
import { Button, C, Card, Chip, Empty, ErrorBox, H, Input, Loading, Me, Route, Row, s, Screen, T, useApp, useLoad } from './ui';

// ------------------------------------------------------------------ helpers
type Tone = 'ok' | 'bad' | 'warn' | 'neutral' | 'accent';
type Tr = (s: string) => string;

/** Photo and file links come back as /api/v1/files/…?t=<signed token>; the app needs the full address. */
const ORIGIN = API_URL.replace(/\/api\/v\d+$/, '');
export const fileUrl = (u?: string | null) => (!u ? undefined : /^https?:/i.test(u) ? u : ORIGIN + u);

const tm = (d?: string | null) => (d ? new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—');
const dtm = (d?: string | null) => (d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const plus = (d: string, min: number) => new Date(Date.parse(d) + min * 60000).toISOString();
const pct = (sc?: number | null, max?: number | null) => (sc == null || !max ? null : Math.round((1000 * sc) / max) / 10);
const monthName = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const phone = (m?: string | null) => (m ? m.replace(/^\+92/, '0') : '');
const clock = (ms: number) => {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
  return `${h ? h + ':' : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(x).padStart(2, '0')}`;
};
const can = (me: Me | null, ...p: string[]) => p.some(k => !!me?.permissions?.[k]);

/** Yes/No question. Alert has no buttons in the web preview, so the browser's confirm is used there. */
export function ask(t: Tr, title: string, message: string, ok: string): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(!!globalThis.confirm?.(`${title}\n\n${message}`));
  return new Promise(res => Alert.alert(title, message, [
    { text: t('Cancel'), style: 'cancel', onPress: () => res(false) },
    { text: ok, onPress: () => res(true) },
  ], { cancelable: true, onDismiss: () => res(false) }));
}

const STATUS: Record<string, [string, Tone]> = {
  draft: ['Draft', 'neutral'], published: ['Published', 'ok'], completed: ['Completed', 'neutral'], cancelled: ['Cancelled', 'bad'],
  booked: ['Booked', 'accent'], attended: ['Attended', 'ok'], no_show: ['No-show', 'bad'],
  pending: ['Pending', 'warn'], approved: ['Approved', 'accent'], rejected: ['Rejected', 'bad'], partly_issued: ['Partly issued', 'warn'], issued: ['Issued', 'ok'],
  returned: ['Returned', 'ok'], lost: ['Lost', 'bad'], in_progress: ['In progress', 'warn'], to_mark: ['To mark', 'warn'], marked: ['Marked', 'ok'],
  submitted: ['Submitted', 'accent'], graded: ['Marked', 'ok'], paid: ['Paid', 'ok'], waived: ['Waived', 'neutral'], unpaid: ['Unpaid', 'bad'],
};
function Status({ s: st }: { s: string }) {
  const { t } = useApp();
  const [label, tone] = STATUS[st] ?? [st.replace(/_/g, ' '), 'neutral' as Tone];
  return <Chip label={t(label)} tone={tone} />;
}

function Stars({ n }: { n: number }) {
  return <Text accessibilityLabel={`${n} / 5`} style={{ color: C.warn, fontSize: 14, letterSpacing: 1 }}>{'★'.repeat(n)}<Text style={{ color: C.border }}>{'★'.repeat(5 - n)}</Text></Text>;
}

function Stat({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return <View style={{ flex: 1, minWidth: 90 }}><T small muted>{label}</T><T bold style={{ fontSize: 20 }}>{value}</T>{sub ? <T small muted>{sub}</T> : null}</View>;
}

const Note = ({ children, tone = 'accent' }: { children: ReactNode; tone?: 'accent' | 'warn' | 'bad' | 'ok' }) => {
  const bg = { accent: C.accentSoft, warn: C.warnSoft, bad: C.badSoft, ok: C.okSoft }[tone];
  const fg = { accent: C.accent, warn: C.warn, bad: C.bad, ok: C.ok }[tone];
  return <View style={{ backgroundColor: bg, borderRadius: 10, padding: 10 }}><Text style={{ color: fg, fontSize: 13.5 }}>{children}</Text></View>;
};

const Link = ({ title, onPress }: { title: string; onPress: () => void }) =>
  <Pressable onPress={onPress} accessibilityRole="link" hitSlop={6}><Text style={{ color: C.accent, fontSize: 13.5, fontWeight: '600' }}>{title}</Text></Pressable>;

const Tel = ({ m }: { m?: string | null }) => (m ? <Link title={phone(m)} onPress={() => Linking.openURL(`tel:${m}`)} /> : <T small muted>—</T>);

function KV({ rows }: { rows: [string, ReactNode][] }) {
  return <View style={{ gap: 6 }}>{rows.map(([k, v]) => <Row key={k} style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
    <View style={{ width: 110 }}><T small muted>{k}</T></View><View style={{ flex: 1 }}>{typeof v === 'string' || typeof v === 'number' ? <T small>{v}</T> : v}</View></Row>)}</View>;
}

function Pill({ label, on, disabled, strike, onPress }: { label: string; on?: boolean; disabled?: boolean; strike?: boolean; onPress: () => void }) {
  return <Pressable onPress={onPress} disabled={disabled} accessibilityRole="button" accessibilityState={{ selected: on, disabled }}
    style={[s.chipBtn, on && { backgroundColor: C.accent, borderColor: C.accent }, disabled && !on && { opacity: 0.4 }]}>
    <Text style={{ color: on ? '#fff' : C.text, fontSize: 13, textDecorationLine: strike ? 'line-through' : 'none' }}>{label}</Text></Pressable>;
}

function Body<D>({ d, empty, children }: { d: { data?: D; error?: unknown; loading: boolean; reload: () => void }; empty?: (x: D) => string | null; children: (x: D) => ReactNode }) {
  if (d.loading && d.data === undefined) return <Loading />;
  if (d.error && d.data === undefined) return <ErrorBox error={d.error} onRetry={d.reload} />;
  const msg = empty?.(d.data as D);
  return <>{d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : null}{msg ? <Empty text={msg} /> : children(d.data as D)}</>;
}

// ------------------------------------------------------------------ navigation
/** Release 2 entries for the More screen, by role and permission (same rules as the web menu). */
export function release2Links(app: ReturnType<typeof useApp>): [string, () => void, boolean][] {
  const { me, t, push } = app;
  const role = me?.activeRole ?? '';
  return [
    [t('Parent-teacher meetings'), () => push({ name: 'ptm' }), can(me, 'ptm.book', 'ptm.conduct')],
    [role === 'student' ? t('My quizzes') : t('Quizzes'), () => push({ name: 'quizzes' }), role !== 'teacher' && can(me, 'quizzes.take', 'quizzes.view')],
    [t('Photo gallery'), () => push({ name: 'gallery' }), can(me, 'gallery.view', 'gallery.manage')],
    [t('Library'), () => push({ name: 'library' }), ['parent', 'student', 'teacher'].includes(role)],
    [t('Transport'), () => push({ name: 'transport' }), ['parent', 'student'].includes(role)],
    [t('My payslips'), () => push({ name: 'payslips' }), can(me, 'payroll.payslips')],
    [t('Store requests'), () => push({ name: 'store' }), can(me, 'inventory.request')],
    [t('Books & notes'), () => push({ name: 'resources' }), can(me, 'resources.view')],
  ];
}

/** Opens the right screen for a notification link from a Release 2 module; null when the link is not one of them. */
export function release2Route(link: string): Route | null {
  const id = (re: RegExp) => link.match(re)?.[1];
  const uuid = '([0-9a-f-]{36})';
  if (/^\/ptm/.test(link)) { const x = id(new RegExp(`^/ptm/${uuid}`)); return x ? { name: 'ptmDay', params: { id: x } } : { name: 'ptm' }; }
  if (/^\/quizzes/.test(link)) { const x = id(new RegExp(`^/quizzes/attempts/${uuid}`)); return x ? { name: 'quizAttempt', params: { id: x } } : { name: 'quizzes' }; }
  if (/^\/gallery/.test(link)) { const x = id(new RegExp(`^/gallery/${uuid}`)); return x ? { name: 'album', params: { id: x } } : { name: 'gallery' }; }
  if (/^\/library/.test(link)) return { name: 'library' };
  if (/^\/transport/.test(link)) return { name: 'transport' };
  if (/^\/(payslips|payroll)/.test(link)) return { name: 'payslips' };
  if (/^\/books-notes/.test(link)) return { name: 'resources' };
  if (/^\/inventory/.test(link)) { const x = id(new RegExp(`[?&]id=${uuid}`)); return x ? { name: 'storeReq', params: { id: x } } : { name: 'store' }; }
  return null;
}

/** Stack screens added in Release 2, keyed by route name. */
export const RELEASE2_SCREENS: Record<string, (p: any) => ReactNode> = {
  ptm: () => <PtmScreen />, ptmDay: p => <PtmDayScreen {...p} />,
  quizzes: () => <QuizzesScreen />, quizAttempt: p => <QuizAttemptScreen {...p} />,
  gallery: () => <GalleryScreen />, album: p => <AlbumScreen {...p} />,
  library: () => <LibraryScreen />, transport: () => <TransportScreen />,
  payslips: () => <PayslipsScreen />, payslip: p => <PayslipScreen {...p} />,
  store: () => <StoreRequestsScreen />, storeReq: p => <StoreRequestScreen {...p} />, storeNew: () => <NewStoreRequestScreen />,
  resources: () => <ResourcesScreen />,
};

// =============================================================== PTM days
function BookingNote({ e }: { e: any }) {
  const { t } = useApp();
  if (e.status === 'cancelled') return <Note tone="bad">{t('This PTM day was cancelled.')} {e.cancelReason ?? ''}</Note>;
  if (e.status !== 'published') return null;
  if (e.bookingOpen) return <T small color={C.ok}>{t('Booking is open until')} {dtm(e.bookingClosesAt)}</T>;
  if (Date.parse(e.bookingOpensAt) > Date.now()) return <T small muted>{t('Booking opens')} {dtm(e.bookingOpensAt)}</T>;
  return <T small muted>{t('Booking has closed. Contact the school office to change a time.')}</T>;
}

export function PtmScreen() {
  const app = useApp();
  const { t } = app;
  const teacher = app.me!.activeRole === 'teacher';
  const d = useLoad(() => api.get<any[]>('/ptm/events'), []);
  return (
    <Screen title={t('Parent-teacher meetings')} back onRefresh={d.reload} refreshing={d.loading}>
      <T small muted>{teacher ? t('Your PTM schedules, attendance and notes') : t('Book a time with each of your child’s teachers')}</T>
      <Body d={d} empty={x => (x.length ? null : t('No parent-teacher meeting days yet.'))}>{list => list.map(e => (
        <Card key={e.id} onPress={() => app.push({ name: 'ptmDay', params: { id: e.id } })}>
          <Row style={{ flexWrap: 'nowrap', alignItems: 'flex-start' }}><View style={{ flex: 1 }}><T bold>{e.title}</T></View><Status s={e.status} /></Row>
          <T small muted>{fmtDate(e.eventDate)} · {e.startTime}–{e.endTime} · {e.slotMinutes} {t('min slots')}</T>
          <T small>{teacher ? `${e.booked} / ${e.slots} ${t('slots booked')}` : `${e.booked} / ${e.pairs} ${t('teachers booked')}`}</T>
          <BookingNote e={e} />
        </Card>))}</Body>
    </Screen>
  );
}

export function PtmDayScreen({ id }: { id: string }) {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any>(`/ptm/events/${id}`), [id]);
  const e = d.data;
  return (
    <Screen title={e?.title ?? t('Parent-teacher meetings')} back onRefresh={d.reload} refreshing={d.loading}>
      <Body d={d}>{e => <>
        <Card>
          <Row><Status s={e.status} /><T small>{fmtDate(e.eventDate)} · {e.startTime}–{e.endTime}</T></Row>
          <T small muted>{e.slotMinutes} {t('min slots')}{e.breakStart ? ` · ${t('break')} ${e.breakStart}–${e.breakEnd}` : ''} · {e.sections.map((x: any) => x.label).join(', ')}</T>
          <BookingNote e={e} />
          {e.instructions ? <Note>{e.instructions}</Note> : null}
        </Card>
        {e.view === 'guardian' ? e.children.map((c: any) => <ChildPtm key={c.id} e={e} c={c} reload={d.reload} />)
          : e.view === 'teacher' ? <TeacherPtm e={e} reload={d.reload} />
            : <Card><T>{t('Plan PTM days and follow bookings in the web portal.')}</T></Card>}
      </>}</Body>
    </Screen>
  );
}

function ChildPtm({ e, c, reload }: { e: any; c: any; reload: () => void }) {
  const { t } = useApp();
  return <>
    <Row style={{ marginTop: 6 }}><H>{c.name}</H><T small muted>{c.classSection}</T>
      <T small muted style={{ marginLeft: 'auto' }}>{c.teachers.filter((x: any) => x.booking).length} / {c.teachers.length} {t('teachers booked')}</T></Row>
    {!c.teachers.length && <Empty text={t('No teachers to meet for this class.')} />}
    {c.teachers.map((x: any) => <TeacherBooking key={x.id} e={e} child={c} x={x} reload={reload} />)}
  </>;
}

function TeacherBooking({ e, child, x, reload }: { e: any; child: any; x: any; reload: () => void }) {
  const app = useApp();
  const { t } = app;
  const [choose, setChoose] = useState(false);
  const [busy, setBusy] = useState(false);
  const b = x.booking;
  const canBook = e.bookingOpen && (!b || b.status === 'booked');
  const slots: any[] = x.slots ?? [];
  const book = async (slotId: string) => {
    setBusy(true);
    try {
      const r = await api.post<any>(`/ptm/events/${e.id}/bookings`, { slotId, studentId: child.id });
      app.toast(r.moved ? t('Time changed') : t('Booked')); setChoose(false); reload();
    } catch (er) { app.toast(errorText(er), true); reload(); } finally { setBusy(false); }
  };
  const cancel = async () => {
    if (!(await ask(t, t('Cancel booking'), `${x.name} · ${tm(b.startsAt)}`, t('Cancel booking')))) return;
    try { await api.post(`/ptm/bookings/${b.id}/cancel`, {}); app.toast(t('Booking cancelled')); reload(); } catch (er) { app.toast(errorText(er), true); }
  };
  return (
    <Card>
      <T bold>{x.name}</T>
      <T small muted>{x.role}{x.venue ? ` · ${x.venue}` : ''}</T>
      {b && <Row><Chip label={tm(b.startsAt)} tone="accent" /><Status s={b.status} />{b.source === 'office' && <T small muted>{t('booked by the school')}</T>}</Row>}
      {b?.status === 'booked' && x.delayMinutes > 0 && <T small color={C.warn}>{t('Running late')}: ~{tm(plus(b.startsAt, x.delayMinutes))}</T>}
      {canBook && b?.status === 'booked' && <Row>
        <Button small kind="plain" title={choose ? t('Keep this time') : t('Change time')} onPress={() => setChoose(!choose)} />
        <Button small kind="plain" title={t('Cancel')} onPress={cancel} /></Row>}
      {!b && !e.bookingOpen && e.status === 'published' && <T small muted>{t('Not booked')}</T>}
      {canBook && (!b || choose) && <>
        <T small muted>{b ? t('Choose a new time') : t('Choose a time')}</T>
        <Row style={{ gap: 6 }}>{slots.map(sl => {
          const mine = !!b && sl.id === b.slotId;
          const ok = sl.state === 'free' && !mine;
          return <Pill key={sl.id} label={`${tm(sl.startsAt)}${sl.state === 'clash' ? ' ⚠' : ''}`} on={mine} disabled={!ok || busy}
            strike={!ok && !mine && sl.state !== 'clash'} onPress={() => book(sl.id)} />;
        })}</Row>
        {slots.some(sl => sl.state === 'clash') && <T small muted>⚠ {t('You have another meeting at this time')}</T>}
        {!slots.some(sl => sl.state === 'free') && <T small muted>{t('No free times left. Please contact the school office.')}</T>}
      </>}
      {b && (b.notesShared || b.actionPoints) && <View style={{ backgroundColor: C.accentSoft, borderRadius: 10, padding: 10, gap: 4 }}>
        {!!b.notesShared && <><T small muted>{t('Teacher’s summary')}</T><T>{b.notesShared}</T></>}
        {!!b.actionPoints && <><T small muted>{t('Agreed next steps')}</T><T>{b.actionPoints}</T></>}
      </View>}
      {b?.status === 'attended' && <Feedback b={b} reload={reload} />}
    </Card>
  );
}

function Feedback({ b, reload }: { b: any; reload: () => void }) {
  const app = useApp();
  const { t } = app;
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  if (b.rating) return <Row><T small>{t('Your rating')}:</T><Stars n={b.rating} />{b.feedback ? <T small muted>{b.feedback}</T> : null}</Row>;
  const send = async () => {
    setBusy(true);
    try { await api.post(`/ptm/bookings/${b.id}/feedback`, { rating, comment: comment.trim() || null }); app.toast(t('Thank you for your feedback')); reload(); }
    catch (er) { app.toast(errorText(er), true); } finally { setBusy(false); }
  };
  return <View style={{ gap: 6 }}>
    <T small muted>{t('How useful was this meeting?')}</T>
    <Row style={{ gap: 2 }}>{[1, 2, 3, 4, 5].map(n => <Pressable key={n} onPress={() => setRating(n)} accessibilityRole="button" accessibilityLabel={`${n} / 5`}
      accessibilityState={{ selected: rating === n }} hitSlop={4} style={{ paddingHorizontal: 4 }}>
      <Text style={{ fontSize: 28, color: n <= rating ? C.warn : C.border }}>★</Text></Pressable>)}</Row>
    {rating > 0 && <><Input label={t('Comment (optional)')} value={comment} onChangeText={setComment} maxLength={1000} />
      <Button small title={busy ? '…' : t('Send')} disabled={busy} onPress={send} /></>}
  </View>;
}

function TeacherPtm({ e, reload }: { e: any; reload: () => void }) {
  const app = useApp();
  const { t } = app;
  const [notes, setNotes] = useState<string | null>(null);
  const live = e.status === 'published';
  const booked = e.slots.filter((x: any) => x.bookingId);
  const act = async (fn: () => Promise<any>, msg?: string) => { try { await fn(); if (msg) app.toast(msg); reload(); } catch (er) { app.toast(errorText(er), true); } };
  const setDelay = (n: number) => act(async () => {
    const r = await api.patch<any>(`/ptm/teachers/${e.me.id}`, { delayMinutes: n });
    app.toast(r?.told ? `${t('Families told')}: ${r.told}` : t('Saved'));
  });
  return <>
    <Card>
      <Row style={{ alignItems: 'flex-start' }}>
        <Stat label={t('Meetings booked')} value={`${booked.length} / ${e.slots.filter((x: any) => !x.blocked).length}`} />
        <Stat label={t('Attended')} value={booked.filter((x: any) => x.status === 'attended').length} sub={`${booked.filter((x: any) => x.status === 'no_show').length} ${t('no-show')}`} />
        <Stat label={t('Not booked yet')} value={e.notBooked.length} sub={t('of your students')} />
      </Row>
      {e.me.venue ? <T small muted>{t('Room')}: {e.me.venue}</T> : null}
    </Card>
    {live && <Card>
      <T bold>{t('Running late')}</T><T small muted>{t('Waiting families are told')}</T>
      <Row style={{ gap: 6 }}>{[0, 5, 10, 15, 20, 30, 45, 60].map(n => <Pill key={n} label={n ? `${n} ${t('min')}` : t('On time')} on={n === e.me.delayMinutes}
        onPress={() => n !== e.me.delayMinutes && setDelay(n)} />)}</Row>
    </Card>}
    <H>{t('My schedule')}</H>
    {e.slots.map((sl: any) => <Card key={sl.id} style={sl.blocked ? { opacity: 0.6 } : undefined}>
      <Row>
        <T bold>{tm(sl.startsAt)}</T>
        {e.me.delayMinutes > 0 && sl.bookingId && sl.status === 'booked' && <T small color={C.warn}>~{tm(plus(sl.startsAt, e.me.delayMinutes))}</T>}
        <View style={{ marginLeft: 'auto' }}>{sl.bookingId ? <Status s={sl.status} /> : <Chip label={sl.blocked ? t('Not available') : t('Free')} />}</View>
      </Row>
      {sl.bookingId ? <>
        <T>{sl.student} <T small muted>· {sl.classSection}</T></T>
        <Row><T small muted>{sl.guardian}</T><Tel m={sl.mobile} />{sl.source === 'office' && <T small muted>· {t('by office')}</T>}</Row>
        {sl.rating ? <Row><Stars n={sl.rating} />{sl.feedback ? <T small muted>{sl.feedback}</T> : null}</Row> : null}
        {e.started ? <Row>
          {sl.status !== 'attended' && <Button small title={t('Attended')} onPress={() => act(() => api.post(`/ptm/bookings/${sl.bookingId}/mark`, { status: 'attended' }))} />}
          {sl.status === 'booked' && <Button small kind="plain" title={t('No-show')} onPress={() => act(() => api.post(`/ptm/bookings/${sl.bookingId}/mark`, { status: 'no_show' }))} />}
          <Button small kind="plain" title={sl.notesShared || sl.notesStaff ? t('Edit notes') : t('Notes')} onPress={() => setNotes(notes === sl.id ? null : sl.id)} />
        </Row> : <T small muted>{t('Notes open at the meeting time')}</T>}
        {notes === sl.id && <NotesForm slot={sl} onSaved={() => { setNotes(null); reload(); }} />}
      </> : live && Date.parse(sl.startsAt) > Date.now() ? <Row>
        <Button small kind="plain" title={sl.blocked ? t('Make available') : t('Not available')} onPress={() => act(() => api.post(`/ptm/slots/${sl.id}/block`, { blocked: !sl.blocked }))} />
      </Row> : null}
    </Card>)}
    {e.notBooked.length > 0 && <>
      <H>{t('Students not booked yet')} ({e.notBooked.length})</H>
      <Card>{e.notBooked.map((x: any) => <Row key={x.id}><T small>{x.name}</T><T small muted>{x.classSection}{x.guardian ? ` · ${x.guardian}` : ''}</T></Row>)}</Card>
    </>}
    <T small muted>{t('Download the schedule PDF from the web portal.')}</T>
  </>;
}

function NotesForm({ slot, onSaved }: { slot: any; onSaved: () => void }) {
  const app = useApp();
  const { t } = app;
  const [v, setV] = useState({ notesShared: slot.notesShared ?? '', actionPoints: slot.actionPoints ?? '', notesStaff: slot.notesStaff ?? '' });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.put<any>(`/ptm/bookings/${slot.bookingId}/notes`, { notesShared: v.notesShared.trim() || null, actionPoints: v.actionPoints.trim() || null, notesStaff: v.notesStaff.trim() || null });
      app.toast(r?.shared && !slot.notesShared ? t('Notes saved and shared with the family') : t('Notes saved')); onSaved();
    } catch (er) { app.toast(errorText(er), true); } finally { setBusy(false); }
  };
  return <View style={{ gap: 8, borderTopWidth: 1, borderColor: C.border, paddingTop: 10 }}>
    <Input label={t('Summary for the family')} multiline value={v.notesShared} onChangeText={x => setV({ ...v, notesShared: x })} maxLength={2000} style={{ minHeight: 70, textAlignVertical: 'top' }} />
    <Input label={t('Agreed next steps')} multiline value={v.actionPoints} onChangeText={x => setV({ ...v, actionPoints: x })} maxLength={1000} style={{ minHeight: 60, textAlignVertical: 'top' }} />
    <Input label={t('Staff-only notes')} multiline value={v.notesStaff} onChangeText={x => setV({ ...v, notesStaff: x })} maxLength={2000} style={{ minHeight: 50, textAlignVertical: 'top' }} />
    <T small muted>{t('The family sees the summary and next steps. Staff-only notes are never shown to the family.')}</T>
    <Button small title={busy ? '…' : t('Save')} disabled={busy} onPress={save} />
  </View>;
}

// =============================================================== quizzes
export function QuizzesScreen() {
  const app = useApp();
  const { t } = app;
  const isStudent = app.me!.activeRole === 'student';
  const d = useLoad(() => api.get<any[]>('/quizzes/mine'), []);
  const open = (attemptId: string) => app.push({ name: 'quizAttempt', params: { id: attemptId } });
  const start = async (z: any) => {
    if (z.inProgressId) return open(z.inProgressId);
    const lines = [
      `${z.questionCount} ${t('questions')} · ${z.totalMarks} ${t('marks')}`,
      z.timeLimitMin ? `${t('Time limit')}: ${z.timeLimitMin} ${t('min')}. ${t('The timer keeps running if you close the app.')}` : `${t('No time limit. Submit before')} ${dtm(z.closesAt)}.`,
      `${t('Attempts left')}: ${z.attemptsLeft}`,
      z.releaseResults === 'after_submit' ? t('You will see your score when you submit.') : `${t('Results will be shown after')} ${dtm(z.closesAt)}.`,
    ];
    if (!(await ask(t, z.title, lines.join('\n'), t('Start now')))) return;
    try { const r = await api.post<any>(`/quizzes/${z.id}/attempts`); open(r.attempt.id); }
    catch (e) { app.toast(errorText(e), true); d.reload(); }
  };
  return (
    <Screen title={isStudent ? t('My quizzes') : t('Quizzes')} back onRefresh={d.reload} refreshing={d.loading}>
      <T small muted>{isStudent ? t('Quizzes from your teachers. Answers are saved as you go.') : t('Your children’s online quizzes and results')}</T>
      <Body d={d} empty={x => (x.length ? null : t('No quizzes yet.'))}>{groups => groups.map(g => {
        const parts: [string, any[]][] = [[t('Open now'), g.quizzes.filter((z: any) => z.state === 'open')], [t('Coming up'), g.quizzes.filter((z: any) => z.state === 'scheduled')],
          [t('Finished'), g.quizzes.filter((z: any) => z.state === 'closed')]];
        return <View key={g.studentId} style={{ gap: 10 }}>
          {(groups.length > 1 || !isStudent) && <Row style={{ marginTop: 6 }}><H>{g.name}</H>{g.classSection ? <T small muted>{g.classSection}</T> : null}</Row>}
          {!g.quizzes.length && <Empty text={t('No quizzes yet.')} />}
          {parts.filter(p => p[1].length).map(([label, list]) => <View key={label} style={{ gap: 8 }}>
            <T small bold color={C.text2}>{label} ({list.length})</T>
            {list.map(z => {
              const done = z.attempts.filter((a: any) => a.status !== 'in_progress');
              return <Card key={z.id}>
                <T bold>{z.title}</T>
                <T small muted>{z.subjectName} · {z.questionCount} {t('questions')} · {z.totalMarks} {t('marks')}{z.timeLimitMin ? ` · ${z.timeLimitMin} ${t('min')}` : ''}</T>
                <T small muted>{z.state === 'scheduled' ? `${t('Opens')} ${dtm(z.opensAt)}` : `${t('Closes')} ${dtm(z.closesAt)}`}</T>
                <QuizResultLine z={z} />
                <Row>
                  {isStudent && z.canStart && <Button small title={z.inProgressId ? t('Continue') : z.attempts.length ? t('Try again') : t('Start quiz')} onPress={() => start(z)} />}
                  {z.best && <Button small kind="plain" title={t('View result')} onPress={() => open(z.best.attemptId)} />}
                  {!z.best && done.length > 0 && <Button small kind="plain" title={isStudent ? t('My answers') : t('Answers')} onPress={() => open(done[done.length - 1].id)} />}
                </Row>
              </Card>;
            })}
          </View>)}
        </View>;
      })}</Body>
    </Screen>
  );
}

function QuizResultLine({ z }: { z: any }) {
  const { t } = useApp();
  if (z.best) return <Row><T bold>{z.best.score} / {z.best.maxScore}</T><T small muted>({pct(z.best.score, z.best.maxScore)}%)</T>
    {z.awaitingMarking && <T small muted>{t('Long answers not marked yet')}</T>}</Row>;
  if (z.inProgressId) return <Row><Status s="in_progress" /></Row>;
  if (z.attempts.length) return <T small muted>{t('Submitted')} · {t('results after')} {dtm(z.closesAt)}</T>;
  if (z.state === 'closed') return <T small muted>{t('Not attempted')}</T>;
  return null;
}

export function QuizAttemptScreen({ id }: { id: string }) {
  const { t } = useApp();
  const a = useLoad(() => api.get<any>(`/quizzes/attempts/${id}`), [id]);
  const [review, setReview] = useState<any>(null);
  const data = review ?? a.data;
  if (!data) return <Screen title={t('Quiz')} back>{a.error ? <ErrorBox error={a.error} onRetry={a.reload} /> : <Loading />}</Screen>;
  return data.inProgress ? <TakeQuiz paper={data} onDone={setReview} /> : <QuizReview r={data} />;
}

function TakeQuiz({ paper, onDone }: { paper: any; onDone: (review: any) => void }) {
  const app = useApp();
  const { t } = app;
  const offset = useRef(new Date(paper.attempt.serverNow).getTime() - Date.now());
  const deadline = new Date(paper.attempt.deadlineAt).getTime();
  const [now, setNow] = useState(Date.now() + offset.current);
  const [answers, setAnswers] = useState<Record<string, any>>(() => Object.fromEntries(paper.questions.map((q: any) => [q.id, q.response])));
  const latest = useRef(answers);
  latest.current = answers;
  const dirty = useRef<Set<string>>(new Set());
  const [saved, setSaved] = useState<{ at?: Date; error?: string; busy?: boolean }>({});
  const submitting = useRef(false);
  const left = deadline - now;
  const timed = !!paper.quiz.timeLimitMin;
  const url = `/quizzes/attempts/${paper.attempt.id}`;

  const finish = async (auto = false) => {
    if (submitting.current) return;
    submitting.current = true;
    try {
      const body = { answers: Object.entries(latest.current).map(([questionId, response]) => ({ questionId, response: response ?? null })) };
      const r = await api.post<any>(`${url}/submit`, body).catch(async e => {
        if (e instanceof ApiError && e.code === 'ATTEMPT_SUBMITTED') return api.get<any>(url);
        throw e;
      });
      dirty.current.clear();
      app.toast(auto ? t('Time is up. Your answers were submitted.') : t('Quiz submitted'));
      onDone(r);
    } catch (e) { submitting.current = false; app.toast(errorText(e), true); }
  };
  const flush = async () => {
    if (!dirty.current.size || submitting.current) return;
    const ids = [...dirty.current];
    dirty.current.clear();
    setSaved(x => ({ ...x, busy: true }));
    try {
      await api.put(`${url}/answers`, { answers: ids.map(q => ({ questionId: q, response: latest.current[q] ?? null })) });
      setSaved({ at: new Date() });
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'TIME_UP' || e.code === 'ATTEMPT_SUBMITTED')) { await finish(true); return; }
      ids.forEach(q => dirty.current.add(q));
      setSaved({ error: errorText(e) });
    }
  };

  useEffect(() => { const h = setInterval(() => setNow(Date.now() + offset.current), 500); return () => clearInterval(h); }, []);
  useEffect(() => { if (left <= 0) finish(true); }, [left <= 0]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!dirty.current.size) return;
    const h = setTimeout(flush, 1500);
    return () => clearTimeout(h);
  }, [answers]); // eslint-disable-line react-hooks/exhaustive-deps
  // Leaving the screen saves what is not saved yet; the timer keeps running on the server.
  useEffect(() => () => { flush(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (qid: string, v: any) => { dirty.current.add(qid); setAnswers(a => ({ ...a, [qid]: v })); };
  const answered = paper.questions.filter((q: any) => { const v = answers[q.id]; return Array.isArray(v) ? v.length : !!(v && String(v).trim()); }).length;
  const submit = async () => {
    const missing = paper.questions.length - answered;
    const msg = missing ? `${missing} ${t('questions are not answered. Submit anyway? You cannot change answers after submitting.')}` : t('You cannot change answers after submitting.');
    if (await ask(t, t('Submit quiz'), msg, t('Submit'))) finish();
  };
  const urgent = timed && left < 60_000;
  return (
    <Screen title={paper.quiz.title} back right={<Text accessibilityRole="timer" accessibilityLiveRegion={urgent ? 'assertive' : 'none'}
      style={{ fontSize: 18, fontWeight: '700', fontVariant: ['tabular-nums'], color: urgent ? C.bad : left < 5 * 60_000 ? C.warn : C.text }}>⏱ {clock(left)}</Text>}>
      <Card>
        <T small muted>{paper.quiz.subjectName} · {paper.questions.length} {t('questions')} · {paper.quiz.totalMarks} {t('marks')}{paper.attempt.attemptNo > 1 ? ` · ${t('Attempt')} ${paper.attempt.attemptNo}` : ''}</T>
        <Row><T small>{answered}/{paper.questions.length} {t('answered')}</T><T small muted>{timed ? t('Time left') : t('Until the quiz closes')}: {clock(left)}</T></Row>
        <T small color={saved.error ? C.bad : C.text2}>{saved.busy ? t('Saving…') : saved.error ? `${t('Not saved')}: ${saved.error}` : saved.at ? `${t('Saved')} ${saved.at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : t('Answers are saved as you go.')}</T>
        {paper.quiz.instructions ? <Note>{paper.quiz.instructions}</Note> : null}
      </Card>
      {paper.questions.map((q: any) => <Card key={q.id}>
        <Row style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}><T bold>Q{q.n}.</T><View style={{ flex: 1 }}><T>{q.prompt}</T></View>
          <T small muted>{q.marks} {q.marks === 1 ? t('mark') : t('marks')}</T></Row>
        <AnswerInput q={q} value={answers[q.id]} onChange={v => set(q.id, v)} />
      </Card>)}
      <Button title={t('Submit quiz')} onPress={() => { flush(); submit(); }} />
    </Screen>
  );
}

function AnswerInput({ q, value, onChange }: { q: any; value: any; onChange: (v: any) => void }) {
  const { t } = useApp();
  if (q.kind === 'short' || q.kind === 'long') {
    const long = q.kind === 'long';
    return <TextInput value={value ?? ''} onChangeText={onChange} maxLength={long ? 5000 : 300} multiline={long} placeholder={t('Your answer')} placeholderTextColor="#98A2B3"
      accessibilityLabel={`Q${q.n}`} style={[s.input, long && { minHeight: 110, textAlignVertical: 'top' }]} />;
  }
  const multi = q.kind === 'multiple';
  const picked: string[] = Array.isArray(value) ? value : [];
  return <View style={{ gap: 6 }}>
    {multi && <T small muted>{t('Choose all that are correct.')}</T>}
    {q.options.map((o: any) => {
      const on = picked.includes(o.id);
      return <Pressable key={o.id} onPress={() => onChange(multi ? (on ? picked.filter(x => x !== o.id) : [...picked, o.id]) : [o.id])}
        accessibilityRole={multi ? 'checkbox' : 'radio'} accessibilityState={{ checked: on }}
        style={{ flexDirection: 'row', alignItems: 'center', gap: 10, padding: 11, borderRadius: 10, borderWidth: 1, borderColor: on ? C.accent : C.border, backgroundColor: on ? C.accentSoft : '#fff' }}>
        <Text style={{ fontSize: 16, color: on ? C.accent : C.text2 }}>{multi ? (on ? '☑' : '☐') : on ? '◉' : '○'}</Text>
        <Text style={{ flex: 1, fontSize: 15, color: C.text }}>{t(o.text)}</Text>
      </Pressable>;
    })}
  </View>;
}

function QuizReview({ r }: { r: any }) {
  const app = useApp();
  const { t } = app;
  const at = r.attempt;
  const choice = (q: any) => ['single', 'multiple', 'true_false'].includes(q.kind);
  return (
    <Screen title={r.quiz.title} back>
      <Card>
        <T small muted>{app.me!.activeRole === 'parent' && at.studentName ? `${at.studentName} · ` : ''}{t('Attempt')} {at.attemptNo} · {t('Submitted')} {dtm(at.submittedAt)}{at.autoSubmitted ? ` · ${t('time ran out')}` : ''}</T>
        <Row>
          <T bold style={{ fontSize: 24 }}>{r.released ? `${at.score} / ${at.maxScore}` : '—'}</T>
          {r.released && <T muted>({pct(at.score, at.maxScore)}%)</T>}
          <Status s={at.status === 'submitted' ? 'to_mark' : at.status === 'graded' ? 'marked' : at.status} />
        </Row>
        {at.status === 'submitted' && <T small muted>{t('Long answers not marked yet')}</T>}
        {!r.released && <Note>{t('Your answers are saved. Your teacher will release the results after the quiz closes.')}{r.resultsAt ? ` (${dtm(r.resultsAt)})` : ''}</Note>}
        {r.released && !r.answersShown && <Note>{t('Correct answers will be shown when the quiz closes or when you have no attempts left.')}</Note>}
      </Card>
      {r.questions.map((q: any) => {
        const key: string[] = q.answerKey ?? [];
        const picked: string[] = Array.isArray(q.response) ? q.response : [];
        const edge = q.isCorrect === true ? C.ok : q.isCorrect === false ? C.bad : C.warn;
        return <Card key={q.id} style={r.released ? { borderLeftWidth: 4, borderLeftColor: edge } : undefined}>
          <Row style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}><T bold>Q{q.n}.</T><View style={{ flex: 1 }}><T>{q.prompt}</T></View>
            <T small bold color={r.released && q.marksAwarded == null ? C.warn : C.text}>{r.released ? (q.marksAwarded == null ? t('to mark') : `${q.marksAwarded}/${q.marks}`) : `${q.marks} ${t('marks')}`}</T></Row>
          {choice(q) ? q.options.map((o: any) => {
            const mine = picked.includes(o.id), right = key.includes(o.id);
            return <Row key={o.id} style={{ flexWrap: 'nowrap', padding: 6, borderRadius: 8, backgroundColor: mine ? C.accentSoft : undefined }}>
              <Text style={{ width: 18, color: C.text2 }}>{mine ? '●' : '○'}</Text><View style={{ flex: 1 }}><T small>{t(o.text)}</T></View>
              {r.answersShown && right && <T small bold color={C.ok}>✓ {t('Correct answer')}</T>}
            </Row>;
          }) : <View style={{ gap: 4 }}>
            <T small muted>{t('Answer')}:</T>
            <View style={{ backgroundColor: '#EEF1F5', borderRadius: 8, padding: 8 }}><T small muted={!q.response}>{q.response ?? t('Not answered')}</T></View>
            {r.answersShown && q.kind === 'short' && key.length > 0 && <T small color={C.ok}>{t('Accepted answers')}: {key.join(' · ')}</T>}
          </View>}
          {choice(q) && !picked.length && <T small muted>{t('Not answered')}</T>}
          {r.answersShown && q.explanation ? <T small><T small muted>{t('Explanation')}: </T>{q.explanation}</T> : null}
          {q.feedback ? <Note>{t('Teacher')}: {q.feedback}</Note> : null}
        </Card>;
      })}
    </Screen>
  );
}

// =============================================================== photo gallery
export function GalleryScreen() {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any[]>('/gallery/albums'), []);
  const family = ['parent', 'student'].includes(app.me!.activeRole);
  return (
    <Screen title={t('Photo gallery')} back onRefresh={d.reload} refreshing={d.loading}>
      <T small muted>{family ? t('Photos from school events') : t('Add and send albums for approval in the web portal.')}</T>
      {app.me!.activeRole === 'parent' && <ConsentCard />}
      <Body d={d} empty={x => (x.length ? null : t('No photo albums yet.'))}>{list => list.map(a => (
        <Card key={a.id} onPress={() => app.push({ name: 'album', params: { id: a.id } })} style={{ padding: 0, overflow: 'hidden', gap: 0 }}>
          {a.coverUrl ? <Image source={{ uri: fileUrl(a.coverUrl) }} accessibilityIgnoresInvertColors style={{ width: '100%', aspectRatio: 16 / 9, backgroundColor: '#EEF1F5' }} resizeMode="cover" />
            : <View style={{ width: '100%', aspectRatio: 16 / 9, backgroundColor: '#EEF1F5', alignItems: 'center', justifyContent: 'center' }}><Text style={{ fontSize: 30, color: C.text2 }}>▣</Text></View>}
          <View style={{ padding: 12, gap: 3 }}>
            <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T bold>{a.title}</T></View>{a.status !== 'published' && <Status s={a.status} />}</Row>
            <T small muted>{fmtDate(a.eventDate)} · {a.photos} {t('photos')} · {a.schoolWide ? t('Whole school') : a.sections}</T>
          </View>
        </Card>))}</Body>
    </Screen>
  );
}

function ConsentCard() {
  const app = useApp();
  const { t } = app;
  const c = useLoad(() => api.get<any>('/gallery/consent'), []);
  if (!c.data?.students?.length) return null;
  const set = async (studentId: string, decision: 'yes' | 'no') => {
    try {
      await api.put(`/gallery/consent/${studentId}`, { decision });
      app.toast(decision === 'yes' ? t('Photo permission given') : t('Photo permission withdrawn. Photos of your child are hidden.')); c.reload();
    } catch (e) { app.toast(errorText(e), true); }
  };
  return <Card>
    <T bold>{t('Photo permission')}</T>
    <T small muted>{c.data.consentText} ({c.data.consentVersion})</T>
    {c.data.students.map((x: any) => <View key={x.studentId} style={{ gap: 4, paddingTop: 6 }}>
      <Row><T bold>{x.name}</T><Chip label={x.decision === 'yes' ? t('Allowed') : x.decision === 'no' ? t('Not allowed') : t('Not asked')} tone={x.decision === 'yes' ? 'ok' : x.decision === 'no' ? 'bad' : 'warn'} />
        {x.decidedAt ? <T small muted>{dtm(x.decidedAt)}</T> : null}</Row>
      <Row>
        <Button small kind={x.decision === 'yes' ? 'primary' : 'plain'} title={t('Allow')} disabled={x.decision === 'yes' && x.textVersion === c.data.consentVersion} onPress={() => set(x.studentId, 'yes')} />
        <Button small kind={x.decision === 'no' ? 'danger' : 'plain'} title={t('Do not allow')} disabled={x.decision === 'no'} onPress={() => set(x.studentId, 'no')} />
      </Row>
    </View>)}
  </Card>;
}

export function AlbumScreen({ id }: { id: string }) {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any>(`/gallery/albums/${id}`), [id]);
  const [view, setView] = useState<number | null>(null);
  const a = d.data;
  return (
    <Screen title={a?.title ?? t('Photo gallery')} back onRefresh={d.reload} refreshing={d.loading}>
      <Body d={d}>{a => <>
        <T small muted>{fmtDate(a.eventDate)} · {a.schoolWide ? t('Whole school') : a.sections.map((x: any) => x.label).join(', ')}</T>
        {a.description ? <T small>{a.description}</T> : null}
        {a.staffView && a.status !== 'published' && <Note tone="warn">{t('Families see this album after it is approved. Manage it in the web portal.')}</Note>}
        {!a.photos.length ? <Empty text={t('No photos to show.')} /> : <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 12 }}>
          {a.photos.map((p: any, i: number) => <Pressable key={p.id} onPress={() => setView(i)} accessibilityRole="imagebutton" accessibilityLabel={p.caption ?? `${t('Photo')} ${i + 1}`} style={{ width: '48.5%', gap: 4 }}>
            <Image source={{ uri: fileUrl(p.url) }} accessibilityIgnoresInvertColors resizeMode="cover" style={{ width: '100%', aspectRatio: 1, borderRadius: 10, backgroundColor: '#EEF1F5', opacity: a.staffView && p.shown === false ? 0.45 : 1 }} />
            {p.caption ? <T small>{p.caption}</T> : null}
            {p.myChildren?.length ? <T small muted>{p.myChildren.join(', ')}</T> : null}
          </Pressable>)}
        </View>}
        {view !== null && <PhotoViewer photos={a.photos} index={view} onIndex={setView} canReport={!a.staffView} onClose={() => setView(null)} onReported={() => { setView(null); d.reload(); }} />}
      </>}</Body>
    </Screen>
  );
}

function PhotoViewer({ photos, index, onIndex, canReport, onClose, onReported }: { photos: any[]; index: number; onIndex: (i: number) => void; canReport: boolean; onClose: () => void; onReported: () => void }) {
  const app = useApp();
  const { t } = app;
  const p = photos[index];
  const [report, setReport] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const step = (n: number) => { setReport(false); onIndex((index + n + photos.length) % photos.length); };
  const send = async () => {
    setBusy(true);
    try { await api.post(`/gallery/photos/${p.id}/report`, { reason: reason.trim() }); app.toast(t('Thank you. The photo is hidden until the school reviews it.')); onReported(); }
    catch (e) { app.toast(errorText(e), true); } finally { setBusy(false); }
  };
  const light = { color: '#fff', fontSize: 15 };
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} transparent={false}>
      <View style={{ flex: 1, backgroundColor: '#000', paddingTop: 30 }}>
        <Row style={{ paddingHorizontal: 16, paddingVertical: 10, flexWrap: 'nowrap' }}>
          <Text style={{ ...light, opacity: 0.8 }}>{index + 1} / {photos.length}</Text>
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel={t('Close')} hitSlop={10} style={{ marginLeft: 'auto' }}><Text style={{ ...light, fontSize: 17, fontWeight: '600' }}>✕ {t('Close')}</Text></Pressable>
        </Row>
        <Image source={{ uri: fileUrl(p.url) }} accessibilityIgnoresInvertColors accessibilityLabel={p.caption ?? ''} resizeMode="contain" style={{ flex: 1, width: '100%' }} />
        <View style={{ padding: 16, gap: 10 }}>
          {p.caption ? <Text style={light}>{p.caption}</Text> : null}
          <Row style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
            <Button small kind="plain" title={`‹ ${t('Previous')}`} disabled={photos.length < 2} onPress={() => step(-1)} />
            {canReport && <Pressable onPress={() => setReport(!report)} accessibilityRole="button"><Text style={{ color: '#FCA5A5', fontSize: 13.5 }}>{t('Report this photo')}</Text></Pressable>}
            <Button small kind="plain" title={`${t('Next')} ›`} disabled={photos.length < 2} onPress={() => step(1)} />
          </Row>
          {report && <View style={{ backgroundColor: '#fff', borderRadius: 12, padding: 12, gap: 8 }}>
            <T small>{t('Tell the school why this photo should be taken down. It is hidden at once until the school reviews it.')}</T>
            <TextInput value={reason} onChangeText={setReason} maxLength={500} multiline placeholder={t('Reason')} placeholderTextColor="#98A2B3" accessibilityLabel={t('Reason')} style={[s.input, { minHeight: 60, textAlignVertical: 'top' }]} />
            <Button small kind="danger" title={busy ? '…' : t('Report this photo')} disabled={busy || reason.trim().length < 5} onPress={send} />
          </View>}
        </View>
      </View>
    </Modal>
  );
}

// =============================================================== library
function LoanState({ l }: { l: any }) {
  const { t } = useApp();
  if (l.status === 'issued') return l.overdue
    ? <Row><Chip label={t('Late')} tone="bad" /><T small color={C.bad}>{l.daysLate} {t('days late')} · {rs(l.accruedFine)}</T></Row>
    : <Row><Chip label={t('Issued')} tone="ok" /></Row>;
  return <Row><Status s={l.status} />{l.fineStatus && l.fineStatus !== 'none' ? <><T small>{t('Fine')} {rs(l.fineAmount)}</T><Status s={l.fineStatus} /></> : null}</Row>;
}

export function LibraryScreen() {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any[]>('/library/mine'), []);
  const family = ['parent', 'student'].includes(app.me!.activeRole);
  const [history, setHistory] = useState<Record<string, boolean>>({});
  return (
    <Screen title={t('Library')} back onRefresh={d.reload} refreshing={d.loading}>
      <T small muted>{family ? t('Books borrowed from the school library') : t('Books you have borrowed')}</T>
      <Body d={d} empty={x => (x.length ? null : t('No library record.'))}>{people => people.map(p => {
        const key = p.kind + p.id;
        const open = p.loans.filter((l: any) => l.status === 'issued');
        const past = p.loans.filter((l: any) => l.status !== 'issued');
        return <Card key={key}>
          <Row><T bold>{p.name}</T>{p.detail ? <T small muted>{p.detail}</T> : null}</Row>
          <Row><T small>{t('Books out')} <T small bold>{open.length} / {p.limit}</T></T>{p.finesDue > 0 && <T small bold color={C.bad}>{t('Fine due')} {rs(p.finesDue)}</T>}</Row>
          {!open.length ? <T small muted>{t('No books out.')}</T> : open.map((l: any) => <View key={l.id} style={{ gap: 3, borderTopWidth: 1, borderColor: C.border, paddingTop: 8 }}>
            <T bold>{l.title}</T>{l.author ? <T small muted>{l.author}</T> : null}
            <T small>{t('Issued')} {fmtDate(l.issuedOn)} · {t('Return by')} <T small bold>{fmtDate(l.dueOn)}</T></T>
            <LoanState l={l} />
          </View>)}
          {open.some((l: any) => l.overdue) && <Note tone="warn">{t('Please return overdue books to the library. A fine is added for each day late.')}</Note>}
          {past.length > 0 && <Link title={`${history[key] ? '▾' : '▸'} ${t('History')} (${past.length})`} onPress={() => setHistory(h => ({ ...h, [key]: !h[key] }))} />}
          {history[key] && past.map((l: any) => <View key={l.id} style={{ gap: 2, borderTopWidth: 1, borderColor: C.border, paddingTop: 6 }}>
            <T small>{l.title}</T>
            <T small muted>{fmtDate(l.issuedOn)} → {fmtDate(l.returnedOn)}{l.fineReceiptNo ? ` · ${t('Receipt')} ${l.fineReceiptNo}` : ''}</T>
            <LoanState l={l} />
          </View>)}
        </Card>;
      })}</Body>
    </Screen>
  );
}

// =============================================================== transport
export function TransportScreen() {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any[]>('/transport/mine'), []);
  const live = !!d.data?.some(c => c.live?.direction);
  // While the bus is on a run, refresh its location every 30 seconds.
  useEffect(() => {
    if (!live) return;
    const h = setInterval(d.reload, 30_000);
    return () => clearInterval(h);
  }, [live]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Screen title={t('Transport')} back onRefresh={d.reload} refreshing={d.loading}>
      <T small muted>{t('School van or bus: route, stop, timings and driver')}</T>
      <Body d={d} empty={x => (x.length ? null : t('No students linked to your account.'))}>{list => list.map(c => {
        const r = c.current;
        return <Card key={c.studentId}>
          <Row><T bold>{c.name}</T>{r && <Chip label={r.routeCode} tone="ok" />}</Row>
          {!r ? <>
            <T small muted>{t('Not using school transport.')}</T>
            {!!c.upcoming && <T small>{t('From')} {fmtDate(c.upcoming.fromDate)}: {c.upcoming.routeCode} · {c.upcoming.routeName} · {c.upcoming.stopName}</T>}
          </> : <>
            <KV rows={[
              [t('Route'), `${r.routeCode} · ${r.routeName}`],
              [t('Stop'), `${r.stopName}${r.landmark ? ` (${r.landmark})` : ''}`],
              [t('Pickup'), r.direction === 'drop' ? '—' : r.pickupTime ?? '—'],
              [t('Drop'), r.direction === 'pickup' ? '—' : r.dropTime ?? '—'],
              [t('Vehicle'), `${r.vehicleRegNo ?? '—'}${r.vehicleModel ? ` · ${r.vehicleModel}` : ''}`],
              [t('Driver'), <Row key="d"><T small>{r.driverName ?? '—'}</T><Tel m={r.driverMobile} /></Row>],
              ...(r.attendantName ? [[t('Attendant'), <Row key="a"><T small>{r.attendantName}</T><Tel m={r.attendantMobile} /></Row>] as [string, ReactNode]] : []),
              [t('Monthly fare'), rs(r.fee)],
            ]} />
            {!!r.toDate && <T small>{t('Transport ends after')} {fmtDate(r.toDate)}.</T>}
            {c.upcoming && <T small>{t('From')} {fmtDate(c.upcoming.fromDate)}: {c.upcoming.routeCode} · {c.upcoming.stopName}</T>}
            {c.gpsEnabled && (c.live?.direction ? <Note tone="ok">
              {c.live.direction === 'pickup' ? t('The bus is on the morning run.') : t('The bus is on the afternoon run.')}{' '}
              {c.live.last ? `${t('Last seen')} ${dtm(c.live.last.recordedAt)}` : t('Waiting for its location.')}
            </Note> : <T small muted>{t('The bus location appears here during school runs.')}</T>)}
            {c.gpsEnabled && c.live?.last && <Button small kind="plain" title={t('See on map')} onPress={() => WebBrowser.openBrowserAsync(`https://www.google.com/maps?q=${c.live.last.lat},${c.live.last.lng}`)} />}
          </>}
        </Card>;
      })}</Body>
    </Screen>
  );
}

// =============================================================== payslips
const METHOD: Record<string, string> = { bank: 'Bank transfer', cash: 'Cash', cheque: 'Cheque' };

export function PayslipsScreen() {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any[]>('/payroll/my'), []);
  return (
    <Screen title={t('My payslips')} back onRefresh={d.reload} refreshing={d.loading}>
      <T small muted>{t('Your payslips appear here once the month’s salary is paid')}</T>
      <Body d={d} empty={x => (x.length ? null : t('No payslips yet.'))}>{list => list.map(p => (
        <Card key={p.id} onPress={() => app.push({ name: 'payslip', params: { id: p.id } })}>
          <Row><T bold>{monthName(p.month)}</T><T small muted>{p.slipNo}</T><T bold style={{ marginLeft: 'auto' }}>{rs(p.net)}</T></Row>
          <T small muted>{t('Paid on')} {fmtDate(p.paymentDate)} · {t(METHOD[p.paymentMethod] ?? p.paymentMethod)} · {t('Gross')} {rs(p.gross)} · {t('Deductions')} {rs(p.deductions)}</T>
        </Card>))}</Body>
    </Screen>
  );
}

export function PayslipScreen({ id }: { id: string }) {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any>(`/payroll/slips/${id}`), [id]);
  const lines = (kind: string) => (d.data?.lines ?? []).filter((l: any) => l.kind === kind);
  return (
    <Screen title={d.data ? monthName(d.data.month) : t('Payslip')} back onRefresh={d.reload} refreshing={d.loading}>
      <Body d={d}>{p => <>
        <Card>
          <T bold>{p.name}</T>
          <T small muted>{p.employeeNo} · {p.designation}{p.department ? ` · ${p.department}` : ''}</T>
          <T small muted>{p.slipNo} · {t('Paid on')} {fmtDate(p.paymentDate)}</T>
          <T small>{t('Days payable')}: {p.daysPayable} / {p.daysInMonth}{p.unpaidDays ? ` · ${t('Unpaid days')}: ${p.unpaidDays}` : ''}</T>
        </Card>
        {[['earning', t('Earnings'), p.gross], ['deduction', t('Deductions'), p.deductions]].map(([kind, label, total]: any) => <Card key={kind}>
          <T bold>{label}</T>
          {!lines(kind).length ? <T small muted>—</T> : lines(kind).map((l: any) => <View key={l.id}>
            <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T small>{l.name}</T></View><T small>{rs(l.amount)}</T></Row>
            {l.note ? <T small muted>{l.note}</T> : null}
          </View>)}
          <Row style={{ borderTopWidth: 1, borderColor: C.border, paddingTop: 6, flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T small bold>{t('Total')}</T></View><T small bold>{rs(total)}</T></Row>
        </Card>)}
        <Card style={{ backgroundColor: C.okSoft, borderColor: C.okSoft }}>
          <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T bold>{t('Net pay')}</T></View><T bold style={{ fontSize: 20 }}>{rs(p.net)}</T></Row>
          <T small muted>{t(METHOD[p.paymentMethod] ?? p.paymentMethod)}{p.bankName ? ` · ${p.bankName}` : ''}{p.accountLast4 ? ` · ****${p.accountLast4}` : ''}</T>
        </Card>
        <T small muted>{t('Download the payslip PDF from the web portal.')}</T>
      </>}</Body>
    </Screen>
  );
}

// =============================================================== store requests
export function StoreRequestsScreen() {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any[]>('/inventory/requisitions?mine=1'), []);
  return (
    <Screen title={t('Store requests')} back onRefresh={d.reload} refreshing={d.loading} right={<Button small title={`+ ${t('New request')}`} onPress={() => app.push({ name: 'storeNew' })} />}>
      <T small muted>{t('Ask the school store for stationery, lab, sports and other supplies')}</T>
      <Body d={d} empty={x => (x.length ? null : t('No store requests yet.'))}>{list => list.map(r => (
        <Card key={r.id} onPress={() => app.push({ name: 'storeReq', params: { id: r.id } })}>
          <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T bold>{r.purpose}</T></View><Status s={r.status} /></Row>
          <T small muted>{r.reqNo} · {fmtDate(r.createdAt)} · {r.lines} {r.lines === 1 ? t('item') : t('items')} · {r.location}{r.neededBy ? ` · ${t('Needed by')} ${fmtDate(r.neededBy)}` : ''}</T>
          {r.decisionNote ? <T small color={r.status === 'rejected' ? C.bad : C.text2}>{r.decisionNote}</T> : null}
        </Card>))}</Body>
    </Screen>
  );
}

export function StoreRequestScreen({ id }: { id: string }) {
  const app = useApp();
  const { t } = app;
  const d = useLoad(() => api.get<any>(`/inventory/requisitions/${id}`), [id]);
  const [cancelling, setCancelling] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const cancel = async () => {
    setBusy(true);
    try { await api.post(`/inventory/requisitions/${id}/cancel`, { reason: reason.trim() }); app.toast(t('Request cancelled')); setCancelling(false); d.reload(); }
    catch (e) { app.toast(errorText(e), true); } finally { setBusy(false); }
  };
  return (
    <Screen title={d.data?.reqNo ?? t('Store requests')} back onRefresh={d.reload} refreshing={d.loading}>
      <Body d={d}>{r => <>
        <Card>
          <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T bold>{r.purpose}</T></View><Status s={r.status} /></Row>
          <T small muted>{fmtDate(r.createdAt)} · {r.location}{r.neededBy ? ` · ${t('Needed by')} ${fmtDate(r.neededBy)}` : ''}</T>
          {r.status === 'pending' && r.needsApproval && <Note>{t('Waiting for approval by the Principal or School Admin.')}</Note>}
          {r.status === 'approved' && <Note tone="ok">{t('Approved. Collect the items from the store.')}</Note>}
          {r.decisionNote ? <T small color={r.status === 'rejected' ? C.bad : C.text2}>{r.decidedBy ? `${r.decidedBy}: ` : ''}{r.decisionNote}</T> : null}
        </Card>
        <H>{t('Items')}</H>
        {r.lines.map((l: any) => <Card key={l.id}>
          <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T bold>{l.name}</T></View><T small muted>{l.code}</T></Row>
          <T small>{t('Asked')} {l.requested} {l.unit}{l.approved != null ? ` · ${t('Approved')} ${l.approved}` : ''} · {t('Issued')} {l.issued}</T>
        </Card>)}
        {r.mine && ['pending', 'approved'].includes(r.status) && (cancelling ? <Card>
          <Input label={t('Why cancel?')} value={reason} onChangeText={setReason} maxLength={300} />
          <Row><Button small kind="danger" title={busy ? '…' : t('Cancel request')} disabled={busy || reason.trim().length < 3} onPress={cancel} />
            <Button small kind="plain" title={t('Keep request')} onPress={() => setCancelling(false)} /></Row>
        </Card> : <Button kind="plain" title={t('Cancel request')} onPress={() => setCancelling(true)} />)}
      </>}</Body>
    </Screen>
  );
}

export function NewStoreRequestScreen() {
  const app = useApp();
  const { t } = app;
  const opts = useLoad(() => api.get<any>('/inventory/options'), []);
  const items = useLoad(() => api.get<any[]>('/inventory/items'), []);
  const stores = (opts.data?.locations ?? []).filter((l: any) => l.active);
  const [locationId, setLocationId] = useState('');
  const [purpose, setPurpose] = useState('');
  const [neededBy, setNeededBy] = useState('');
  const [search, setSearch] = useState('');
  const [lines, setLines] = useState<{ itemId: string; qty: string }[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!locationId && stores.length) setLocationId(stores[0].id); }, [stores.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const all = items.data ?? [];
  const byId = Object.fromEntries(all.map(i => [i.id, i]));
  const inStore = (i: any) => i?.stores?.find((x: any) => x.locationId === locationId)?.qty ?? 0;
  const q = search.trim().toLowerCase();
  const found = q ? all.filter(i => !lines.some(l => l.itemId === i.id) && `${i.name} ${i.code} ${i.category}`.toLowerCase().includes(q)).slice(0, 8) : [];
  const send = async () => {
    const clean = lines.map(l => ({ itemId: l.itemId, qty: Number(l.qty) })).filter(l => l.qty > 0);
    const errs: Record<string, string> = {};
    if (purpose.trim().length < 3) errs.purpose = t('Say what the items are for');
    if (!clean.length) errs.lines = t('Add at least one item');
    if (neededBy && !/^\d{4}-\d{2}-\d{2}$/.test(neededBy)) errs.neededBy = t('Use the form YYYY-MM-DD');
    else if (neededBy && neededBy < localToday()) errs.neededBy = t('Choose today or a later date');
    setErrors(errs);
    if (Object.keys(errs).length) return;
    setBusy(true);
    try {
      const r = await api.post<any>('/inventory/requisitions', { locationId, purpose: purpose.trim(), neededBy: neededBy || null, lines: clean });
      app.toast(r.needsApproval ? `${r.reqNo}: ${t('sent for approval')}` : `${r.reqNo}: ${t('sent to the store')}`);
      app.back();
    } catch (e) {
      if (e instanceof ApiError && Object.keys(e.fields).length) setErrors(e.fields);
      app.toast(errorText(e), true);
    } finally { setBusy(false); }
  };
  return (
    <Screen title={t('New store request')} back>
      {opts.loading && !opts.data ? <Loading /> : opts.error ? <ErrorBox error={opts.error} onRetry={opts.reload} /> : <>
        <T small muted>{t('Small requests go straight to the store; larger ones are approved by the Principal or School Admin first.')} ({t('Limit')} {rs(opts.data.settings.approvalAbove)})</T>
        <Card>
          {stores.length > 1 && <><T small muted>{t('Store')}</T><Row style={{ gap: 6 }}>{stores.map((l: any) => <Pill key={l.id} label={l.name} on={l.id === locationId} onPress={() => setLocationId(l.id)} />)}</Row></>}
          <Input label={t('Purpose')} value={purpose} onChangeText={setPurpose} maxLength={300} placeholder={t('For example: Class 5 science practical')} error={errors.purpose} />
          <Input label={`${t('Needed by')} (YYYY-MM-DD)`} value={neededBy} onChangeText={setNeededBy} maxLength={10} placeholder={localToday()} autoCapitalize="none" error={errors.neededBy} />
        </Card>
        <H>{t('Items')}</H>
        {lines.map((l, i) => { const it = byId[l.itemId]; return <Card key={l.itemId}>
          <Row style={{ flexWrap: 'nowrap' }}><View style={{ flex: 1 }}><T bold>{it?.name}</T><T small muted>{it?.code} · {t('In store')}: {inStore(it)} {it?.unit}</T></View>
            <Link title={t('Remove')} onPress={() => setLines(lines.filter((_, k) => k !== i))} /></Row>
          <Row style={{ flexWrap: 'nowrap' }}><TextInput value={l.qty} onChangeText={v => setLines(lines.map((x, k) => (k === i ? { ...x, qty: v.replace(/[^0-9.]/g, '') } : x)))} keyboardType="decimal-pad"
            accessibilityLabel={`${t('Quantity')} ${it?.name ?? ''}`} style={[s.input, { width: 100 }]} /><T muted>{it?.unit}</T>
            {Number(l.qty) > inStore(it) && <T small color={C.warn}>{t('More than the store has now')}</T>}</Row>
        </Card>; })}
        {!!errors.lines && <T small color={C.bad}>{errors.lines}</T>}
        <Card>
          <Input label={t('Add an item')} value={search} onChangeText={setSearch} placeholder={t('Type an item name or code')} autoCapitalize="none" />
          {items.loading && !items.data ? <Loading /> : found.map(i => <Pressable key={i.id} onPress={() => { setLines([...lines, { itemId: i.id, qty: '1' }]); setSearch(''); }} accessibilityRole="button"
            style={{ paddingVertical: 8, borderTopWidth: 1, borderColor: C.border }}>
            <T>{i.name}</T><T small muted>{i.code} · {i.category} · {t('In store')}: {inStore(i)} {i.unit}</T>
          </Pressable>)}
          {!!q && !found.length && !items.loading && <T small muted>{t('No matching items.')}</T>}
        </Card>
        <Button title={busy ? '…' : t('Send request')} disabled={busy} onPress={send} />
      </>}
    </Screen>
  );
}

// =============================================================== Books & notes (teachers' digital library)
const KIND: Record<string, string> = { book: 'E-book', notes: 'Notes', worksheet: 'Worksheet', past_paper: 'Past paper', other: 'Other' };
const KIND_TONE: Record<string, Tone> = { book: 'accent', notes: 'ok', worksheet: 'warn', past_paper: 'warn', other: 'neutral' };
const fileKind = (m: string) => m === 'application/pdf' ? 'PDF' : m?.includes('wordprocessing') ? 'Word' : m?.includes('presentation') ? 'PowerPoint' : m?.startsWith('image/') ? 'Picture' : 'File';
const fileSize = (b: number) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/** Books, notes, worksheets and past papers shared by teachers: search, open and download. Adding them is done in the web portal. */
export function ResourcesScreen() {
  const app = useApp();
  const { t } = app;
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [items, setItems] = useState<any[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const seq = useRef(0);
  const load = async (more = false) => {
    const n = ++seq.current;
    setLoading(true); setError(null);
    try {
      const r = await api.get<any>(`/resources${qs({ q: q.trim(), kind, limit: 20, cursor: more ? next : undefined })}`);
      if (n !== seq.current) return;
      setItems(xs => (more ? [...xs, ...r.data] : r.data)); setNext(r.page?.nextCursor ?? null);
    } catch (e) { if (n === seq.current) setError(e); } finally { if (n === seq.current) setLoading(false); }
  };
  useEffect(() => { const h = setTimeout(() => load(false), 300); return () => clearTimeout(h); }, [q, kind]);
  const open = async (r: any, download: boolean) => {
    try {
      const l = await api.get<{ url: string }>(`/resources/${r.id}/link${download ? '?download=1' : ''}`);
      const u = fileUrl(l.url)!;
      if (download) { await Linking.openURL(u); setItems(xs => xs.map(x => (x.id === r.id ? { ...x, downloadCount: x.downloadCount + 1 } : x))); }
      else await WebBrowser.openBrowserAsync(u);
    } catch (e) { app.toast(errorText(e), true); }
  };
  return (
    <Screen title={t('Books & notes')} back onRefresh={() => load(false)} refreshing={loading && items.length > 0}>
      <T small muted>{t('Books, notes, worksheets and past papers shared by teachers. Add new ones in the web portal.')}</T>
      <TextInput value={q} onChangeText={setQ} placeholder={t('Search title, author or file name…')} accessibilityLabel={t('Search books and notes')}
        style={{ backgroundColor: C.card, borderWidth: 1, borderColor: C.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, color: C.text }} />
      <Row>{[['', t('All types')], ...Object.entries(KIND).map(([k, v]) => [k, t(v)])].map(([k, label]) => (
        <Pressable key={k} onPress={() => setKind(k)} accessibilityRole="button" accessibilityState={{ selected: kind === k }}
          style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: kind === k ? C.accent : C.card, borderWidth: 1, borderColor: kind === k ? C.accent : C.border }}>
          <Text style={{ color: kind === k ? '#fff' : C.text, fontSize: 13 }}>{label}</Text></Pressable>))}</Row>
      {error ? <ErrorBox error={error} onRetry={() => load(false)} /> : null}
      {loading && !items.length ? <Loading /> : !items.length && !error ? <Empty text={q || kind ? t('Nothing matches these filters.') : t('No books or notes yet.')} /> : null}
      {items.map(r => (
        <Card key={r.id}>
          <Row><Chip label={t(KIND[r.kind] ?? r.kind)} tone={KIND_TONE[r.kind] ?? 'neutral'} /><T bold style={{ flexShrink: 1 }}>{r.title}</T></Row>
          {r.author ? <T small muted>{r.author}</T> : null}
          {r.description ? <T small>{r.description}</T> : null}
          <T small muted>{[r.subjectName, r.className, `${fileKind(r.mimeType)} · ${fileSize(r.sizeBytes)}`].filter(Boolean).join(' · ')}</T>
          <T small muted>{r.mine ? t('You') : r.uploaderName} · {fmtDate(r.createdAt)} · {r.downloadCount} {t('downloads')}</T>
          <Row style={{ marginTop: 4 }}>
            <Button small kind="plain" title={t('Open')} onPress={() => open(r, false)} />
            <Button small title={t('Download')} onPress={() => open(r, true)} />
          </Row>
        </Card>))}
      {next ? <Button kind="plain" title={loading ? t('Loading…') : t('Load more')} disabled={loading} onPress={() => load(true)} /> : null}
    </Screen>
  );
}
