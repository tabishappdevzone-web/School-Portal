// Parent-teacher meeting days (Release 2, "advanced PTM"). The office plans the day for chosen sections; publishing gives
// each class and subject teacher a slot timetable. Guardians book one time with each of their child's teachers; teachers
// run the day (block times, running late, attendance, notes shared with the family); families rate the meeting.
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, download } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const tm = (d?: string | null) => (d ? new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—');
const plus = (d: string, min: number) => new Date(Date.parse(d) + min * 60000).toISOString();
const isoDay = (n: number) => new Date(Date.now() + 5 * 3600_000 + n * 86400_000).toISOString().slice(0, 10);
const localInput = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso); const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

function Stars({ n }: { n: number }) {
  return <span aria-label={`${n} / 5`} style={{ letterSpacing: 1 }}>{[1, 2, 3, 4, 5].map(i => <span key={i} aria-hidden style={{ color: i <= n ? 'var(--warning)' : 'currentColor', opacity: i <= n ? 1 : 0.3 }}>★</span>)}</span>;
}

function Kpi({ label, value, sub }: { label: string; value: any; sub?: string }) {
  return <div className="kpi" style={{ cursor: 'default' }}><div className="top">{label}</div><div className="val">{value}</div>{sub && <div className="sub">{sub}</div>}</div>;
}

// =================================================================== list
export function PtmPage() {
  const t = useT();
  const { can } = useAuth();
  const manager = can('ptm.manage');
  const teacher = !manager && can('ptm.conduct');
  const nav = useNavigate();
  const [add, setAdd] = useState(false);
  const list = useAsync<any[]>(() => api.get('/ptm/events'), []);
  return (
    <div className="page">
      <PageHead title={t('Parent-teacher meetings')}
        sub={manager ? t('Plan PTM days, follow bookings and see how the day went') : teacher ? t('Your PTM schedules, attendance and notes') : t('Book a time with each of your child’s teachers')}
        actions={manager ? <button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('New PTM day')}</button> : undefined} />
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length
        ? <Empty text={t('No parent-teacher meeting days yet.')} icon="i-handshake" />
        : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 16 }}>
          {list.data!.map(e => (
            <Link key={e.id} to={`/ptm/${e.id}`} className="card" style={{ textDecoration: 'none', color: 'inherit', display: 'block', padding: '14px 16px' }}>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <b style={{ lineHeight: 1.3 }}>{e.title}</b><StatusChip status={e.status} />
              </div>
              <div className="muted small" style={{ marginTop: 4 }}>{fmtDate(e.eventDate)} · {e.startTime}–{e.endTime} · {e.slotMinutes} {t('min slots')}</div>
              <div className="muted small">{e.sections}</div>
              <div className="row small" style={{ gap: 12, marginTop: 8, flexWrap: 'wrap' }}>
                {manager && <><span><b>{e.booked}</b> / {e.pairs} {t('meetings booked')}</span><span>{e.teachers} {t('teachers')}</span>{e.status === 'completed' && <span>{e.attended} {t('attended')}</span>}</>}
                {teacher && <><span><b>{e.booked}</b> / {e.slots} {t('slots booked')}</span>{e.venue && <span>{e.venue}</span>}</>}
                {!manager && !teacher && <span><b>{e.booked}</b> / {e.pairs} {t('teachers booked')}</span>}
                {e.status === 'published' && (e.bookingOpen
                  ? <span style={{ color: 'var(--success)' }}>{t('Booking open until')} {fmtDateTime(e.bookingClosesAt)}</span>
                  : <span className="muted">{Date.parse(e.bookingOpensAt) > Date.now() ? `${t('Booking opens')} ${fmtDateTime(e.bookingOpensAt)}` : t('Booking closed')}</span>)}
              </div>
            </Link>))}
        </div>}
      {add && <EventModal onClose={() => setAdd(false)} onSaved={id => nav(`/ptm/${id}`)} />}
    </div>
  );
}

// =================================================================== plan / edit a day
function EventModal({ ev, onClose, onSaved }: { ev?: any; onClose: () => void; onSaved: (id: string) => void }) {
  const t = useT();
  const toast = useToast();
  const opts = useAsync<any>(() => api.get('/ptm/options'), []);
  const locked = ev && ev.status !== 'draft';
  const f = useForm({
    title: ev?.title ?? '', instructions: ev?.instructions ?? '', eventDate: ev?.eventDate ?? isoDay(7),
    startTime: ev?.startTime ?? '09:00', endTime: ev?.endTime ?? '12:00', slotMinutes: String(ev?.slotMinutes ?? 10),
    breakStart: ev?.breakStart ?? '', breakEnd: ev?.breakEnd ?? '', mode: ev?.mode ?? 'in_person',
    bookingOpensAt: localInput(ev?.bookingOpensAt), bookingClosesAt: localInput(ev?.bookingClosesAt) || `${isoDay(6)}T20:00`,
    sectionIds: (ev?.sections ?? []).map((s: any) => s.id) as string[],
  });
  const toggle = (id: string) => f.set('sectionIds', f.values.sectionIds.includes(id) ? f.values.sectionIds.filter(x => x !== id) : [...f.values.sectionIds, id]);
  return (
    <Modal title={ev ? t('PTM day details') : t('New PTM day')} wide onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values;
        const body = { ...v, slotMinutes: Number(v.slotMinutes), instructions: v.instructions || null, breakStart: v.breakStart || null, breakEnd: v.breakEnd || null,
          bookingOpensAt: v.bookingOpensAt ? new Date(v.bookingOpensAt).toISOString() : null, bookingClosesAt: new Date(v.bookingClosesAt).toISOString() };
        const r = ev ? await api.put(`/ptm/events/${ev.id}`, body) : await api.post('/ptm/events', body);
        toast(t('PTM day saved')); onSaved(ev?.id ?? r.id);
      })}>{ev ? t('Save') : t('Create')}</button></>}>
      {locked && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-info" /><span>{t('The day is published: only the title, instructions and booking close can change.')}</span></div>}
      <div className="form-grid">
        <Field label={t('Title')} required full error={f.errors.title}><input {...f.bind('title')} maxLength={120} placeholder={t('For example: Term 1 parent-teacher meeting')} /></Field>
        <Field label={t('Date')} required error={f.errors.eventDate}><input type="date" {...f.bind('eventDate')} disabled={locked} min={isoDay(0)} /></Field>
        <Field label={t('Mode')} error={f.errors.mode}><select {...f.bind('mode')} disabled={locked}>
          <option value="in_person">{t('In person')}</option><option value="online">{t('Online')}</option></select></Field>
        <Field label={t('Meetings from')} required error={f.errors.startTime}><input type="time" {...f.bind('startTime')} disabled={locked} /></Field>
        <Field label={t('Meetings until')} required error={f.errors.endTime}><input type="time" {...f.bind('endTime')} disabled={locked} /></Field>
        <Field label={t('Minutes per meeting')} required error={f.errors.slotMinutes}><select {...f.bind('slotMinutes')} disabled={locked}>
          {[5, 10, 15, 20, 30].map(n => <option key={n} value={n}>{n}</option>)}</select></Field>
        <Field label={t('Break (optional)')} error={f.errors.breakStart || f.errors.breakEnd}>
          <div className="row" style={{ gap: 6 }}><input type="time" className="input" value={f.values.breakStart} onChange={e => f.set('breakStart', e.target.value)} disabled={locked} aria-label={t('Break starts')} />
            <span>–</span><input type="time" className="input" value={f.values.breakEnd} onChange={e => f.set('breakEnd', e.target.value)} disabled={locked} aria-label={t('Break ends')} /></div></Field>
        <Field label={t('Booking opens')} hint={t('Leave empty to open when published')} error={f.errors.bookingOpensAt}><input type="datetime-local" {...f.bind('bookingOpensAt')} disabled={locked} /></Field>
        <Field label={t('Booking closes')} required error={f.errors.bookingClosesAt}><input type="datetime-local" {...f.bind('bookingClosesAt')} /></Field>
        <Field label={t('Sections')} required full error={f.errors.sectionIds}>
          <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
            {opts.data?.sections.map((s: any) => <label key={s.id} className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={f.values.sectionIds.includes(s.id)} onChange={() => toggle(s.id)} disabled={locked} /> {s.label}</label>)}
          </div></Field>
        <Field label={t('Instructions for families')} full error={f.errors.instructions}><textarea {...f.bind('instructions')} rows={2} maxLength={1000} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== one day
export function PtmDayPage() {
  const t = useT();
  const { id } = useParams();
  const d = useAsync<any>(() => api.get(`/ptm/events/${id}`), [id]);
  if (d.loading && !d.data) return <div className="page"><Loading /></div>;
  if (d.error) return <div className="page"><ErrorBox error={d.error} onRetry={d.reload} /></div>;
  const e = d.data!;
  const head = (actions?: any) => (
    <PageHead title={e.title} crumbs={<Link to="/ptm">{t('Parent-teacher meetings')}</Link>} actions={actions}
      sub={<><StatusChip status={e.status} /> {fmtDate(e.eventDate)} · {e.startTime}–{e.endTime}{e.breakStart ? ` (${t('break')} ${e.breakStart}–${e.breakEnd})` : ''} · {e.slotMinutes} {t('min slots')} · {e.sections.map((s: any) => s.label).join(', ')}</>} />
  );
  if (e.view === 'manager') return <ManagerDay e={e} head={head} reload={d.reload} />;
  if (e.view === 'teacher') return <TeacherDay e={e} head={head} reload={d.reload} />;
  return <GuardianDay e={e} head={head} reload={d.reload} />;
}

function BookingBanner({ e }: { e: any }) {
  const t = useT();
  if (e.status === 'cancelled') return <div className="info warn"><Icon name="i-alert" /><span>{t('This PTM day was cancelled.')} {e.cancelReason}</span></div>;
  if (e.status !== 'published') return null;
  return e.bookingOpen
    ? <div className="info"><Icon name="i-info" /><span>{t('Booking is open until')} <b>{fmtDateTime(e.bookingClosesAt)}</b>.</span></div>
    : Date.parse(e.bookingOpensAt) > Date.now()
      ? <div className="info"><Icon name="i-info" /><span>{t('Booking opens')} <b>{fmtDateTime(e.bookingOpensAt)}</b>.</span></div>
      : <div className="info"><Icon name="i-info" /><span>{t('Booking has closed. Contact the school office to change a time.')}</span></div>;
}

// ------------------------------------------------------------------- office
function ManagerDay({ e, head, reload }: { e: any; head: (a?: any) => any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [edit, setEdit] = useState(false);
  const [confirm, setConfirm] = useState<null | 'publish' | 'cancel' | 'remind'>(null);
  const [reason, setReason] = useState('');
  type Tab = 'teachers' | 'bookings' | 'book' | 'report';
  const tabs: [Tab, string][] = e.status === 'draft' ? [['teachers', t('Teachers')]]
    : [['teachers', t('Teachers')], ['bookings', t('Bookings')], ['book', t('Book for a family')], ['report', t('Report')]];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? 'teachers') as Tab;
  const s = e.summary;
  return (
    <div className="page">
      {head(<>
        {['draft', 'published'].includes(e.status) && <button className="btn" onClick={() => setEdit(true)}>{t('Details')}</button>}
        {e.status === 'published' && e.bookingOpen && <button className="btn" onClick={() => setConfirm('remind')}><Icon name="i-bell" size="sm" /> {t('Remind families')}</button>}
        {['draft', 'published'].includes(e.status) && <button className="btn" onClick={() => setConfirm('cancel')}>{t('Cancel day')}</button>}
        {e.status === 'draft' && <button className="btn primary" onClick={() => setConfirm('publish')}><Icon name="i-check" size="sm" /> {t('Publish')}</button>}
      </>)}
      <BookingBanner e={e} />
      {e.status !== 'draft' && <div className="grid g4" style={{ marginTop: 12 }}>
        <Kpi label={t('Students')} value={s.students} sub={`${s.studentsBooked} ${t('with a booking')}`} />
        <Kpi label={t('Meetings booked')} value={`${s.booked} / ${s.pairs}`} sub={t('child–teacher meetings')} />
        <Kpi label={t('Attended')} value={s.attended} sub={`${s.noShow} ${t('no-show')}`} />
        <Kpi label={t('Family rating')} value={s.rating ?? '—'} sub={t('out of 5')} />
      </div>}
      <div style={{ marginTop: 14 }}><Tabs tabs={tabs} value={tab} onChange={k => setParams(k === 'teachers' ? {} : { tab: k })} /></div>
      <div style={{ marginTop: 14 }}>
        {tab === 'teachers' && <TeachersTab e={e} reload={reload} />}
        {tab === 'bookings' && <BookingsTab e={e} reload={reload} />}
        {tab === 'book' && <BookForFamily e={e} reload={reload} />}
        {tab === 'report' && <ReportTab e={e} />}
      </div>
      {edit && <EventModal ev={e} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); reload(); }} />}
      {confirm === 'publish' && <Confirm title={t('Publish PTM day')} confirmLabel={t('Publish')} onClose={() => setConfirm(null)}
        text={t('Each teacher gets a slot timetable and the families of these sections are told. Times cannot change after this.')}
        onConfirm={async () => { const r = await api.post(`/ptm/events/${e.id}/publish`); toast(`${t('Published')}: ${r.teachers} ${t('teachers')}, ${r.slots} ${t('slots')}`); reload(); }} />}
      {confirm === 'remind' && <Confirm title={t('Remind families')} confirmLabel={t('Send reminder')} onClose={() => setConfirm(null)}
        text={t('Families who have not booked every teacher yet get a reminder.')}
        onConfirm={async () => { const r = await api.post(`/ptm/events/${e.id}/remind`); toast(`${t('Reminder sent to')} ${r.guardians} ${t('guardians')}`); }} />}
      {confirm === 'cancel' && <Confirm title={t('Cancel PTM day')} confirmLabel={t('Cancel day')} danger onClose={() => setConfirm(null)}
        text={t('All bookings are cancelled and families and teachers are told.')}
        onConfirm={async () => { await api.post(`/ptm/events/${e.id}/cancel`, { reason }); toast(t('PTM day cancelled')); reload(); }}>
        <Field label={t('Reason for families')} required><textarea className="input" rows={2} value={reason} onChange={x => setReason(x.target.value)} maxLength={300} /></Field>
      </Confirm>}
    </div>
  );
}

function TeachersTab({ e, reload }: { e: any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [room, setRoom] = useState<any | null>(null);
  if (!e.teachers.length) return <Empty text={t('No class or subject teachers are assigned to these sections.')} icon="i-users" />;
  const draft = e.status === 'draft';
  return (
    <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
      <thead><tr><th>{t('Teacher')}</th><th>{t('Teaches')}</th>{!draft && <><th>{t('Room')}</th><th className="num">{t('Students')}</th><th className="num">{t('Booked')}</th>
        <th className="num">{t('Attended')}</th><th className="num">{t('Rating')}</th><th></th></>}</tr></thead>
      <tbody>{e.teachers.map((x: any) => (
        <tr key={x.id ?? x.staffId} style={x.active === false ? { opacity: .55 } : undefined}>
          <td><b>{x.name}</b>{x.delayMinutes > 0 && <div className="small" style={{ color: 'var(--warning)' }}>{t('Running late')}: {x.delayMinutes} {t('min')}</div>}
            {x.active === false && <div className="small muted">{t('Not taking part')}</div>}</td>
          <td className="small">{x.teaches}</td>
          {!draft && <>
            <td>{x.venue ?? <span className="muted">—</span>}</td>
            <td className="num">{x.students}{x.students > x.slots && <div className="small" style={{ color: 'var(--warning)' }}>{t('more than slots')}</div>}</td><td className="num">{x.booked} / {x.slots}</td>
            <td className="num">{x.attended}{x.noShow ? <span className="muted small"> (+{x.noShow} {t('no-show')})</span> : ''}</td>
            <td className="num">{x.rating ?? '—'}</td>
            <td className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
              {e.status === 'published' && <button className="btn sm" onClick={() => setRoom(x)}>{t('Room')}</button>}
              <button className="btn sm" onClick={() => download(`/ptm/teachers/${x.id}/schedule.pdf`, 'ptm-schedule.pdf').catch(er => toast(errorText(er)))}><Icon name="i-download" size="sm" /> PDF</button>
              {e.status === 'published' && <button className="btn sm" onClick={async () => {
                try { await api.patch(`/ptm/teachers/${x.id}`, { active: !x.active }); reload(); } catch (er) { toast(errorText(er)); }
              }}>{x.active ? t('Take off the day') : t('Put back')}</button>}
            </td></>}
        </tr>))}</tbody>
    </table></div>
      {draft && <div className="card-b muted small">{t('These teachers will get slots when the day is published.')}</div>}
      {!draft && e.teachers.some((x: any) => x.active && x.students > x.slots) && <div className="card-b small" style={{ color: 'var(--warning)' }}>{t('Some teachers have more students than meeting slots. Families who book first get a time; consider a second session or longer hours.')}</div>}
      {room && <RoomModal pt={room} onClose={() => setRoom(null)} onSaved={() => { setRoom(null); reload(); }} />}
    </div>
  );
}

function RoomModal({ pt, onClose, onSaved }: { pt: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const f = useForm({ venue: pt.venue ?? '' });
  return (
    <Modal title={`${t('Room')} — ${pt.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => { await api.patch(`/ptm/teachers/${pt.id}`, { venue: f.values.venue || null }); onSaved(); })}>{t('Save')}</button></>}>
      <Field label={t('Room or meeting link')} error={f.errors.venue}><input {...f.bind('venue')} maxLength={200} placeholder={t('For example: Room 12, first floor')} /></Field>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function BookingsTab({ e, reload }: { e: any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [teacher, setTeacher] = useState('');
  const [q, setQ] = useState('');
  const [cancel, setCancel] = useState<any | null>(null);
  const [reason, setReason] = useState('');
  const list = useAsync<any[]>(() => api.get(`/ptm/events/${e.id}/bookings?${new URLSearchParams({ ...(teacher ? { teacher } : {}), ...(q.trim() ? { q: q.trim() } : {}) })}`), [teacher, q]);
  return (
    <>
      <div className="row" style={{ gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
        <select className="input" style={{ maxWidth: 260 }} value={teacher} onChange={x => setTeacher(x.target.value)} aria-label={t('Teacher')}>
          <option value="">{t('All teachers')}</option>{e.teachers.filter((x: any) => x.active).map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        <input className="input" style={{ maxWidth: 260 }} placeholder={t('Search student, GR no. or guardian')} value={q} onChange={x => setQ(x.target.value)} />
      </div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No bookings yet.')} icon="i-calendar" />
        : <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>{t('Time')}</th><th>{t('Teacher')}</th><th>{t('Student')}</th><th>{t('Guardian')}</th><th>{t('Status')}</th><th></th></tr></thead>
          <tbody>{list.data!.map(b => (
            <tr key={b.id}>
              <td>{tm(b.startsAt)}</td><td>{b.teacher}</td>
              <td><b>{b.student}</b><div className="muted small">{b.grNo} · {b.classSection}</div></td>
              <td>{b.guardian}<div className="muted small">{b.mobile}</div></td>
              <td><StatusChip status={b.status} />{b.source === 'office' && <span className="muted small"> · {t('by office')}</span>}
                {b.cancelReason && <div className="muted small">{b.cancelReason}</div>}</td>
              <td>{b.status === 'booked' && e.status === 'published' && <button className="btn sm" onClick={() => { setReason(''); setCancel(b); }}>{t('Cancel')}</button>}</td>
            </tr>))}</tbody></table></div></div>}
      {cancel && <Confirm title={t('Cancel booking')} confirmLabel={t('Cancel booking')} danger onClose={() => setCancel(null)}
        text={`${cancel.student} · ${cancel.teacher} · ${tm(cancel.startsAt)}. ${t('The family is told and can choose another time.')}`}
        onConfirm={async () => { await api.post(`/ptm/bookings/${cancel.id}/cancel`, { reason }); toast(t('Booking cancelled')); list.reload(); reload(); }}>
        <Field label={t('Reason for the family')} required><textarea className="input" rows={2} value={reason} onChange={x => setReason(x.target.value)} maxLength={300} /></Field>
      </Confirm>}
    </>
  );
}

function BookForFamily({ e, reload }: { e: any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [q, setQ] = useState('');
  const [sid, setSid] = useState<string | null>(null);
  const list = useAsync<any[]>(() => api.get(`/ptm/events/${e.id}/students${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`), [q]);
  const det = useAsync<any>(() => (sid ? api.get(`/ptm/events/${e.id}/students/${sid}`) : Promise.resolve(null)), [sid]);
  const [guardian, setGuardian] = useState('');
  const [pick, setPick] = useState<Record<string, string>>({});
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(260px, 1fr) 2fr', gap: 16, alignItems: 'start' }}>
      <Card title={t('Students')}>
        <input className="input" placeholder={t('Search name or GR no.')} value={q} onChange={x => setQ(x.target.value)} style={{ marginBottom: 10 }} />
        {list.loading && !list.data ? <Loading /> : <div style={{ maxHeight: 420, overflow: 'auto' }}>
          {list.data?.map(s => (
            <button key={s.id} className={`btn ghost ${sid === s.id ? 'active' : ''}`} style={{ width: '100%', justifyContent: 'space-between', marginBottom: 2, background: sid === s.id ? 'var(--accent-50)' : undefined }}
              onClick={() => { setSid(s.id); setGuardian(''); setPick({}); }}>
              <span style={{ textAlign: 'left' }}>{s.name}<span className="muted small"> · {s.classSection}</span></span>
              <span className="small" style={{ color: s.booked >= s.teachers ? 'var(--success)' : s.booked ? 'var(--warning)' : 'var(--muted)' }}>{s.booked}/{s.teachers}</span>
            </button>))}
        </div>}
      </Card>
      <Card title={det.data ? `${det.data.student.name} · ${det.data.student.classSection}` : t('Book for a family')}>
        {!sid ? <p className="muted">{t('Choose a student to see their teachers and free times. Use this for families who call or walk in.')}</p>
          : det.error ? <ErrorBox error={det.error} /> : !det.data ? <Loading /> : <>
            <Field label={t('Guardian attending')}><select className="input" value={guardian} onChange={x => setGuardian(x.target.value)}>
              {det.data.guardians.map((g: any, i: number) => <option key={g.id} value={i === 0 ? '' : g.id}>{g.name} ({t(g.relationship)}) · {g.mobile}</option>)}</select></Field>
            <table className="tbl" style={{ marginTop: 8 }}><tbody>{det.data.teachers.map((x: any) => (
              <tr key={x.id}>
                <td><b>{x.name}</b><div className="muted small">{x.role}</div></td>
                <td>{x.booking ? <><StatusChip status={x.booking.status} /> {tm(x.booking.startsAt)}</> : <span className="muted small">{t('Not booked')}</span>}</td>
                <td className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                  <select className="input" style={{ maxWidth: 120 }} value={pick[x.id] ?? ''} onChange={ev => setPick({ ...pick, [x.id]: ev.target.value })} aria-label={t('Time')}>
                    <option value="">{x.free?.length ? t('Time') : t('No free time')}</option>{(x.free ?? []).map((s: any) => <option key={s.id} value={s.id}>{tm(s.startsAt)}</option>)}</select>
                  <button className="btn sm primary" disabled={!pick[x.id]} onClick={async () => {
                    try {
                      const r = await api.post(`/ptm/events/${e.id}/bookings`, { slotId: pick[x.id], studentId: sid, guardianId: guardian || null });
                      toast(r.moved ? t('Booking moved') : t('Booked')); setPick({ ...pick, [x.id]: '' }); det.reload(); list.reload(); reload();
                    } catch (er) { toast(errorText(er)); }
                  }}>{x.booking ? t('Move') : t('Book')}</button>
                </td>
              </tr>))}</tbody></table>
          </>}
      </Card>
    </div>
  );
}

function ReportTab({ e }: { e: any }) {
  const t = useT();
  const toast = useToast();
  const r = useAsync<any>(() => api.get(`/ptm/events/${e.id}/report`), [e.id]);
  if (r.loading && !r.data) return <Loading />;
  if (r.error) return <ErrorBox error={r.error} onRetry={r.reload} />;
  const d = r.data!;
  return (
    <>
      <Card title={t('By teacher')} right={<button className="btn sm" onClick={() => download(`/ptm/events/${e.id}/report?format=csv`, 'ptm-report.csv').catch(er => toast(errorText(er)))}><Icon name="i-download" size="sm" /> CSV</button>} pad={false}>
        <div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>{t('Teacher')}</th><th className="num">{t('Students')}</th><th className="num">{t('Booked')}</th><th className="num">{t('Attended')}</th>
            <th className="num">{t('No-show')}</th><th className="num">{t('Not marked')}</th><th className="num">{t('Notes shared')}</th><th className="num">{t('Rating')}</th></tr></thead>
          <tbody>{d.teachers.map((x: any) => (
            <tr key={x.teacher}><td>{x.teacher}{x.venue && <span className="muted small"> · {x.venue}</span>}</td><td className="num">{x.students}</td><td className="num">{x.booked}</td>
              <td className="num">{x.attended}</td><td className="num">{x.noShow}</td><td className="num">{x.notMarked}</td><td className="num">{x.notesShared}</td>
              <td className="num">{x.rating ?? '—'}{x.ratings ? <span className="muted small"> ({x.ratings})</span> : ''}</td></tr>))}</tbody></table></div>
      </Card>
      <div style={{ height: 14 }} />
      <Card title={`${t('Students with teachers not booked')} (${d.notBooked.length})`} pad={false}>
        {!d.notBooked.length ? <div className="card-b muted">{t('Every student has booked all their teachers.')}</div> : <div className="tbl-wrap" tabIndex={0} style={{ maxHeight: 360 }}><table className="tbl">
          <thead><tr><th>{t('Student')}</th><th>{t('Class')}</th><th>{t('Guardian')}</th><th className="num">{t('Teachers not booked')}</th></tr></thead>
          <tbody>{d.notBooked.map((x: any) => (
            <tr key={x.grNo}><td>{x.student}<div className="muted small">{x.grNo}</div></td><td>{x.classSection}</td><td>{x.guardian}<div className="muted small">{x.mobile}</div></td><td className="num">{x.teachersMissing}</td></tr>))}</tbody></table></div>}
      </Card>
      {d.comments.length > 0 && <><div style={{ height: 14 }} /><Card title={t('Family comments')}>
        {d.comments.map((c: any, i: number) => <div key={i} style={{ padding: '8px 0', borderTop: i ? '1px solid var(--border)' : undefined }}>
          <div className="small"><Stars n={c.rating} /> · {c.teacher} · <span className="muted">{fmtDate(c.createdAt)}</span></div>
          <div>{c.comment}</div></div>)}
      </Card></>}
    </>
  );
}

// ------------------------------------------------------------------- teacher
function TeacherDay({ e, head, reload }: { e: any; head: (a?: any) => any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [notes, setNotes] = useState<any | null>(null);
  const [delay, setDelay] = useState(String(e.me.delayMinutes));
  const [room, setRoom] = useState(false);
  const live = e.status === 'published';
  const booked = e.slots.filter((s: any) => s.bookingId);
  const act = async (fn: () => Promise<any>, msg?: string) => { try { await fn(); if (msg) toast(msg); reload(); } catch (er) { toast(errorText(er)); } };
  return (
    <div className="page">
      {head(<>
        {live && <button className="btn" onClick={() => setRoom(true)}>{t('Room')}{e.me.venue ? `: ${e.me.venue}` : ''}</button>}
        <button className="btn" onClick={() => download(`/ptm/teachers/${e.me.id}/schedule.pdf`, 'ptm-schedule.pdf').catch(er => toast(errorText(er)))}><Icon name="i-download" size="sm" /> {t('Schedule PDF')}</button>
      </>)}
      {e.instructions && <div className="info"><Icon name="i-info" /><span>{e.instructions}</span></div>}
      <div className="grid g4" style={{ marginTop: 12 }}>
        <Kpi label={t('Meetings booked')} value={`${booked.length} / ${e.slots.filter((s: any) => !s.blocked).length}`} sub={t('slots')} />
        <Kpi label={t('Attended')} value={booked.filter((s: any) => s.status === 'attended').length} sub={`${booked.filter((s: any) => s.status === 'no_show').length} ${t('no-show')}`} />
        <Kpi label={t('Not booked yet')} value={e.notBooked.length} sub={t('of your students')} />
        <div className="kpi" style={{ cursor: 'default' }}><div className="top">{t('Running late')}</div>
          {live ? <div className="row" style={{ gap: 6, marginTop: 6 }}>
            <select className="input" value={delay} onChange={x => setDelay(x.target.value)} aria-label={t('Running late')}>
              {[0, 5, 10, 15, 20, 30, 45, 60].map(n => <option key={n} value={n}>{n ? `${n} ${t('min')}` : t('On time')}</option>)}</select>
            <button className="btn sm" disabled={Number(delay) === e.me.delayMinutes} onClick={() => act(async () => {
              const r = await api.patch(`/ptm/teachers/${e.me.id}`, { delayMinutes: Number(delay) });
              toast(r.told ? `${t('Families told')}: ${r.told}` : t('Saved'));
            })}>{t('Save')}</button></div> : <div className="val">{e.me.delayMinutes ? `${e.me.delayMinutes} ${t('min')}` : '—'}</div>}
          <div className="sub">{t('Waiting families are told')}</div></div>
      </div>
      <div style={{ height: 14 }} />
      <Card title={t('My schedule')} pad={false}>
        <div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>{t('Time')}</th><th>{t('Student')}</th><th>{t('Guardian')}</th><th>{t('Status')}</th><th></th></tr></thead>
          <tbody>{e.slots.map((s: any) => (
            <tr key={s.id} style={s.blocked ? { opacity: .6 } : undefined}>
              <td><b>{tm(s.startsAt)}</b>{e.me.delayMinutes > 0 && s.bookingId && s.status === 'booked' && <div className="small" style={{ color: 'var(--warning)' }}>~{tm(plus(s.startsAt, e.me.delayMinutes))}</div>}</td>
              {s.bookingId ? <>
                <td><b>{s.student}</b><div className="muted small">{s.classSection} · {s.myRole}</div></td>
                <td>{s.guardian}<div className="muted small">{s.mobile}</div></td>
                <td><StatusChip status={s.status} />{s.source === 'office' && <span className="muted small"> · {t('by office')}</span>}
                  {s.rating && <div className="small"><Stars n={s.rating} /></div>}</td>
                <td className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                  {e.started && s.status !== 'attended' && <button className="btn sm" onClick={() => act(() => api.post(`/ptm/bookings/${s.bookingId}/mark`, { status: 'attended' }))}>{t('Attended')}</button>}
                  {e.started && s.status === 'booked' && <button className="btn sm" onClick={() => act(() => api.post(`/ptm/bookings/${s.bookingId}/mark`, { status: 'no_show' }))}>{t('No-show')}</button>}
                  {e.started && <button className="btn sm" onClick={() => setNotes(s)}>{s.notesShared || s.notesStaff ? t('Edit notes') : t('Notes')}</button>}
                  {!e.started && s.notesShared == null && <span className="muted small">{t('Notes open at the meeting time')}</span>}
                </td></>
                : <>
                  <td colSpan={3} className="muted">{s.blocked ? t('Not available') : t('Free')}</td>
                  <td>{live && Date.parse(s.startsAt) > Date.now() && <button className="btn sm" onClick={() => act(() => api.post(`/ptm/slots/${s.id}/block`, { blocked: !s.blocked }))}>
                    {s.blocked ? t('Make available') : t('Not available')}</button>}</td>
                </>}
            </tr>))}</tbody></table></div>
      </Card>
      {e.notBooked.length > 0 && <><div style={{ height: 14 }} /><Card title={`${t('Students not booked yet')} (${e.notBooked.length})`} pad={false}>
        <div className="tbl-wrap" tabIndex={0} style={{ maxHeight: 320 }}><table className="tbl"><tbody>{e.notBooked.map((s: any) => (
          <tr key={s.id}><td>{s.name}</td><td>{s.classSection}</td><td className="muted small">{s.guardian}</td></tr>))}</tbody></table></div>
      </Card></>}
      {notes && <NotesModal slot={notes} onClose={() => setNotes(null)} onSaved={() => { setNotes(null); reload(); }} />}
      {room && <RoomModal pt={{ id: e.me.id, venue: e.me.venue, name: t('My room') }} onClose={() => setRoom(false)} onSaved={() => { setRoom(false); reload(); }} />}
    </div>
  );
}

function NotesModal({ slot, onClose, onSaved }: { slot: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ notesShared: slot.notesShared ?? '', actionPoints: slot.actionPoints ?? '', notesStaff: slot.notesStaff ?? '' });
  return (
    <Modal title={`${t('Meeting notes')} — ${slot.student}`} wide onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.put(`/ptm/bookings/${slot.bookingId}/notes`, { notesShared: f.values.notesShared || null, actionPoints: f.values.actionPoints || null, notesStaff: f.values.notesStaff || null });
        toast(r.shared && !slot.notesShared ? t('Notes saved and shared with the family') : t('Notes saved')); onSaved();
      })}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Summary for the family')} full hint={t('The family sees this and is told when you first share it.')} error={f.errors.notesShared}>
          <textarea {...f.bind('notesShared')} rows={3} maxLength={2000} /></Field>
        <Field label={t('Agreed next steps')} full hint={t('Shared with the family.')} error={f.errors.actionPoints}><textarea {...f.bind('actionPoints')} rows={3} maxLength={1000} /></Field>
        <Field label={t('Staff-only notes')} full hint={t('Never shown to the family.')} error={f.errors.notesStaff}><textarea {...f.bind('notesStaff')} rows={2} maxLength={2000} /></Field>
      </div>
      {slot.feedback && <div className="info" style={{ marginTop: 10 }}><Icon name="i-info" /><span>{t('Family feedback')}: <Stars n={slot.rating} /> — {slot.feedback}</span></div>}
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------------------------- guardian
function GuardianDay({ e, head, reload }: { e: any; head: (a?: any) => any; reload: () => void }) {
  const t = useT();
  return (
    <div className="page">
      {head()}
      <BookingBanner e={e} />
      {e.instructions && <div className="info" style={{ marginTop: 8 }}><Icon name="i-info" /><span>{e.instructions}</span></div>}
      {e.children.map((c: any) => (
        <div key={c.id} style={{ marginTop: 16 }}>
          <Card title={<>{c.name} <span className="muted small">· {c.classSection}</span></>}
            right={<span className="small">{c.teachers.filter((x: any) => x.booking).length} / {c.teachers.length} {t('teachers booked')}</span>} pad={false}>
            {c.teachers.map((x: any, i: number) => <TeacherRow key={x.id} e={e} child={c} x={x} first={i === 0} reload={reload} />)}
          </Card>
        </div>))}
    </div>
  );
}

function TeacherRow({ e, child, x, first, reload }: { e: any; child: any; x: any; first: boolean; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [choose, setChoose] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cancel, setCancel] = useState(false);
  const b = x.booking;
  const canBook = e.bookingOpen && (!b || b.status === 'booked');
  const book = async (slotId: string) => {
    setBusy(true);
    try { const r = await api.post(`/ptm/events/${e.id}/bookings`, { slotId, studentId: child.id }); toast(r.moved ? t('Time changed') : t('Booked')); setChoose(false); reload(); }
    catch (er) { toast(errorText(er)); reload(); } finally { setBusy(false); }
  };
  const showSlots = canBook && (!b || choose);
  return (
    <div style={{ padding: '12px 16px', borderTop: first ? undefined : '1px solid var(--border)' }}>
      <div className="row" style={{ justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div><b>{x.name}</b> <span className="muted small">· {x.role}</span>
          {x.venue && <div className="muted small">{x.venue}</div>}</div>
        {b && <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="chip" style={{ fontWeight: 600 }}>{tm(b.startsAt)}</span><StatusChip status={b.status} />
          {b.source === 'office' && <span className="muted small">{t('booked by the school')}</span>}
          {b.status === 'booked' && x.delayMinutes > 0 && <span className="small" style={{ color: 'var(--warning)' }}>{t('Running late')}: ~{tm(plus(b.startsAt, x.delayMinutes))}</span>}
          {b.status === 'booked' && <button className="btn sm" onClick={() => download(`/ptm/bookings/${b.id}/ics`, 'ptm.ics').catch(er => toast(errorText(er)))}><Icon name="i-calendar" size="sm" /> {t('Add to calendar')}</button>}
          {canBook && b.status === 'booked' && <button className="btn sm" onClick={() => setChoose(!choose)}>{choose ? t('Keep this time') : t('Change time')}</button>}
          {canBook && b.status === 'booked' && <button className="btn sm" onClick={() => setCancel(true)}>{t('Cancel')}</button>}
        </div>}
        {!b && !e.bookingOpen && e.status === 'published' && <span className="muted small">{t('Not booked')}</span>}
      </div>
      {showSlots && <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 10 }}>
        {(x.slots ?? []).map((s: any) => {
          const mine = b && s.id === b.slotId;
          const ok = s.state === 'free' && !mine;
          return <button key={s.id} className={`btn sm ${mine ? 'primary' : ''}`} disabled={!ok || busy} onClick={() => book(s.id)}
            title={s.state === 'clash' ? t('You have another meeting at this time') : s.state === 'taken' ? t('Booked by another family') : s.state === 'blocked' ? t('Teacher not available') : undefined}
            style={!ok && !mine ? { textDecoration: s.state === 'clash' ? 'none' : 'line-through', opacity: .5 } : undefined}>
            {tm(s.startsAt)}{s.state === 'clash' ? ' ⚠' : ''}</button>;
        })}
        {!(x.slots ?? []).some((s: any) => s.state === 'free') && <span className="muted small">{t('No free times left. Please contact the school office.')}</span>}
      </div>}
      {b && (b.notesShared || b.actionPoints) && <div style={{ marginTop: 10, padding: '10px 12px', background: 'var(--accent-50)', borderRadius: 8 }}>
        {b.notesShared && <><div className="small muted">{t('Teacher’s summary')}</div><div style={{ whiteSpace: 'pre-wrap' }}>{b.notesShared}</div></>}
        {b.actionPoints && <><div className="small muted" style={{ marginTop: 6 }}>{t('Agreed next steps')}</div><div style={{ whiteSpace: 'pre-wrap' }}>{b.actionPoints}</div></>}
      </div>}
      {b?.status === 'attended' && <Feedback b={b} reload={reload} />}
      {cancel && <Confirm title={t('Cancel booking')} confirmLabel={t('Cancel booking')} danger onClose={() => setCancel(false)}
        text={`${x.name} · ${tm(b.startsAt)}`} onConfirm={async () => { await api.post(`/ptm/bookings/${b.id}/cancel`, {}); toast(t('Booking cancelled')); reload(); }} />}
    </div>
  );
}

function Feedback({ b, reload }: { b: any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  if (b.rating) return <div className="small" style={{ marginTop: 8 }}>{t('Your rating')}: <Stars n={b.rating} />{b.feedback && <span className="muted"> — {b.feedback}</span>}</div>;
  return (
    <div style={{ marginTop: 10 }}>
      <div className="small muted">{t('How useful was this meeting?')}</div>
      <div className="row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
        {[1, 2, 3, 4, 5].map(n => <button key={n} className="btn sm ghost" aria-label={`${n} / 5`} aria-pressed={rating === n} onClick={() => setRating(n)}
          style={{ fontSize: 20, color: n <= rating ? 'var(--warning)' : 'currentColor', opacity: n <= rating ? 1 : 0.35, padding: '0 6px' }}>★</button>)}
        {rating > 0 && <>
          <input className="input" style={{ maxWidth: 320 }} placeholder={t('Comment (optional)')} value={comment} onChange={x => setComment(x.target.value)} maxLength={1000} />
          <button className="btn sm primary" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await api.post(`/ptm/bookings/${b.id}/feedback`, { rating, comment: comment || null }); toast(t('Thank you for your feedback')); reload(); }
            catch (er) { toast(errorText(er)); } finally { setBusy(false); }
          }}>{t('Send')}</button></>}
      </div>
    </div>
  );
}
