import { useEffect, useMemo, useState } from 'react';
import { api, download } from '../api';
import { useAuth } from '../auth';
import { addDays, DAY, localToday, useClasses, useSections } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';

const RESP: Record<string, string> = { attend: 'Will attend', cannot: 'Cannot attend', other_time: 'Asked for another time', pending: 'No response yet' };

export function MeetingsPage() {
  const { can, me } = useAuth();
  const toast = useToast();
  const guardian = me!.activeRole === 'parent';
  const [when, setWhen] = useState<'upcoming' | 'past'>('upcoming');
  const list = useAsync(() => api.get(`/meetings?when=${when}`), [when]);
  const [create, setCreate] = useState(false);
  const [respond, setRespond] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [change, setChange] = useState<any>(null);
  return (
    <>
      <PageHead title="Meetings" actions={can('meetings.manage') && !guardian && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="i-plus" size="sm" /> Invite guardians</button>} />
      <Tabs value={when} onChange={setWhen} tabs={[['upcoming', 'Upcoming'], ['past', 'Past']]} />
      <div style={{ marginTop: 12 }}>
        {list.loading ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : list.data.length === 0 ? <Empty text={when === 'upcoming' ? 'No upcoming meetings.' : 'No past meetings.'} icon="i-handshake" /> :
          <div className="stack">{list.data.map((m: any) => (
            <div key={m.id} className="card" style={m.status === 'cancelled' ? { opacity: .6 } : undefined}><div className="card-b">
              <div className="row"><b>{m.title}</b>{m.status === 'cancelled' && <span className="chip bad">Cancelled</span>}{m.status === 'changed' && <span className="chip warn">Time changed</span>}
                <span className="right muted small">{m.organiser}</span></div>
              <p style={{ margin: '6px 0' }}><Icon name="i-calendar" size="sm" /> {fmtDateTime(m.startsAt)} · {m.mode === 'online' ? 'Online' : m.venue}{m.relatedStudent ? ` · about ${m.relatedStudent}` : ''}</p>
              {m.previousStartsAt && m.status !== 'cancelled' && <div className="info warn"><Icon name="i-clock" /><span>Time changed from {fmtDateTime(m.previousStartsAt)} to {fmtDateTime(m.startsAt)}</span></div>}
              {m.cancelReason && <p className="small">Reason: {m.cancelReason}</p>}
              <p className="muted small" style={{ margin: 0 }}>{m.purpose}</p>
              {m.notesShared && <p className="small"><b>Notes:</b> {m.notesShared}</p>}
              <div className="row" style={{ marginTop: 8 }}>
                {guardian ? <>
                  <span className="chip neutral">{RESP[m.response]}</span>
                  {m.status !== 'cancelled' && when === 'upcoming' && <button className="btn sm primary" onClick={() => setRespond(m)}>Respond</button>}
                </> : m.responses && <span className="small">{m.responses.attend} attending · {m.responses.cannot} cannot · {m.responses.otherTime} other time · {m.responses.pending} pending</span>}
                {m.status !== 'cancelled' && <button className="btn sm" onClick={() => download(`/meetings/${m.id}/ics`, 'meeting.ics').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-calendar" size="sm" /> Add to calendar</button>}
                {!guardian && m.isOrganiser && <button className="btn sm" onClick={() => setDetail(m)}>Responses & notes</button>}
                {!guardian && m.isOrganiser && m.status !== 'cancelled' && when === 'upcoming' && <button className="btn sm ghost" onClick={() => setChange(m)}>Change / cancel</button>}
              </div>
            </div></div>))}</div>}
      </div>
      {create && <MeetingForm onClose={() => setCreate(false)} onDone={r => { setCreate(false); toast(`Invited ${r.invitees} guardian(s)`); list.reload(); }} />}
      {respond && <RespondModal m={respond} onClose={() => setRespond(null)} onDone={() => { setRespond(null); toast('Response sent'); list.reload(); }} />}
      {detail && <MeetingDetail id={detail.id} onClose={() => { setDetail(null); list.reload(); }} />}
      {change && <ChangeModal m={change} onClose={() => setChange(null)} onDone={msg => { setChange(null); toast(msg); list.reload(); }} />}
    </>
  );
}

function MeetingForm({ onClose, onDone }: { onClose: () => void; onDone: (r: any) => void }) {
  const { me } = useAuth();
  const sections = useSections();
  const classes = useClasses();
  const school = me!.permissions['meetings.manage'] === 'school';
  const [target, setTarget] = useState<'student' | 'section' | 'class'>('student');
  const [q, setQ] = useState('');
  const students = useAsync(() => (q.length >= 2 ? api.get(`/students?q=${encodeURIComponent(q)}&limit=10`).then(r => r.data) : Promise.resolve([])), [q]);
  const [picked, setPicked] = useState<any[]>([]);
  const f = useForm<any>({ title: '', purpose: '', date: addDays(localToday(), 3), time: '12:00', durationMinutes: '30', mode: 'in_person', venue: '', sectionId: '', classId: '' });
  return (
    <Modal title="Invite guardians to a meeting" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values;
        onDone(await api.post('/meetings', {
          title: v.title, purpose: v.purpose, startsAt: new Date(`${v.date}T${v.time}`).toISOString(), durationMinutes: Number(v.durationMinutes), mode: v.mode, venue: v.venue || null,
          studentIds: target === 'student' ? picked.map(p => p.id) : undefined, relatedStudentId: target === 'student' && picked.length === 1 ? picked[0].id : null,
          sectionId: target === 'section' ? v.sectionId || null : null, classId: target === 'class' ? v.classId || null : null,
        }));
      })}>Send invitations</button></>}>
      <div className="form-grid">
        <Field label="Title" required error={f.errors.title}><input {...f.bind('title')} /></Field>
        <Field label="Purpose" required error={f.errors.purpose}><input {...f.bind('purpose')} /></Field>
        <Field label="Date" required error={f.errors.startsAt}><input type="date" {...f.bind('date')} min={localToday()} /></Field>
        <Field label="Time" required><input type="time" {...f.bind('time')} /></Field>
        <Field label="Duration (minutes)"><input type="number" min={10} max={240} {...f.bind('durationMinutes')} /></Field>
        <Field label="Mode"><select {...f.bind('mode')}><option value="in_person">In person</option><option value="online">Online</option></select></Field>
        <Field label={f.values.mode === 'online' ? 'Link or note' : 'Venue'} required={f.values.mode === 'in_person'} error={f.errors.venue} full><input {...f.bind('venue')} /></Field>
        <Field label="Invite" full><div className="seg">
          <button type="button" className={target === 'student' ? 'P on' : ''} onClick={() => setTarget('student')}>Guardians of students</button>
          <button type="button" className={target === 'section' ? 'P on' : ''} onClick={() => setTarget('section')}>A section</button>
          {school && <button type="button" className={target === 'class' ? 'P on' : ''} onClick={() => setTarget('class')}>A class</button>}</div></Field>
        {target === 'student' && <Field label="Students" full error={f.errors.studentIds}>
          <input className="input" placeholder="Search a student…" value={q} onChange={e => setQ(e.target.value)} />
          <div className="row" style={{ marginTop: 6 }}>{(students.data ?? []).filter((s: any) => !picked.some(p => p.id === s.id)).map((s: any) =>
            <button key={s.id} type="button" className="fchip" onClick={() => setPicked(p => [...p, s])}>+ {s.fullName} ({s.classSection})</button>)}</div>
          <div className="row" style={{ marginTop: 6 }}>{picked.map(p => <span key={p.id} className="chip ok">{p.fullName} <a href="#" onClick={e => { e.preventDefault(); setPicked(x => x.filter(y => y.id !== p.id)); }}>×</a></span>)}</div></Field>}
        {target === 'section' && <Field label="Section" full><select {...f.bind('sectionId')}><option value="">Choose…</option>{sections.data?.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select></Field>}
        {target === 'class' && <Field label="Class" full><select {...f.bind('classId')}><option value="">Choose…</option>{classes.data?.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>}
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function RespondModal({ m, onClose, onDone }: { m: any; onClose: () => void; onDone: () => void }) {
  const [response, setResponse] = useState(m.response === 'pending' ? 'attend' : m.response);
  const [note, setNote] = useState(m.responseNote ?? '');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`Respond — ${m.title}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => { try { await api.post(`/meetings/${m.id}/responses`, { response, note: note || null }); onDone(); } catch (e) { setErr(errorText(e)); } }}>Send</button></>}>
      <div className="choice" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
        {['attend', 'cannot', 'other_time'].map(r => <label key={r}><input type="radio" checked={response === r} onChange={() => setResponse(r)} /> {RESP[r]}</label>)}</div>
      <Field label="Note" full><input className="input" value={note} onChange={e => setNote(e.target.value)} maxLength={300} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function MeetingDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const d = useAsync(() => api.get(`/meetings/${id}`), [id]);
  const toast = useToast();
  const [notesStaff, setNotesStaff] = useState('');
  const [notesShared, setNotesShared] = useState('');
  useEffect(() => { if (d.data) { setNotesStaff(d.data.notesStaff ?? ''); setNotesShared(d.data.notesShared ?? ''); } }, [d.data]);
  return (
    <Modal title={d.data?.title ?? 'Meeting'} wide onClose={onClose} footer={<button className="btn primary" onClick={async () => {
      await api.patch(`/meetings/${id}`, { notesStaff, notesShared, held: Date.parse(d.data.startsAt) < Date.now() }); toast('Notes saved'); onClose(); }}>Save notes</button>}>
      {d.loading ? <Loading /> : <>
        <table className="tbl"><thead><tr><th>Guardian</th><th>Children</th><th>Response</th><th>Note</th></tr></thead>
          <tbody>{d.data.invitees.map((i: any) => <tr key={i.guardianId}><td>{i.guardianName}<div className="muted small">{i.mobile}</div></td><td className="small">{i.children}</td><td>{RESP[i.response]}</td><td className="small">{i.responseNote ?? ''}</td></tr>)}</tbody></table>
        <div className="form-grid" style={{ marginTop: 12 }}>
          <Field label="Staff-only notes" full><textarea className="input" rows={3} value={notesStaff} onChange={e => setNotesStaff(e.target.value)} /></Field>
          <Field label="Notes shared with guardians" full><textarea className="input" rows={3} value={notesShared} onChange={e => setNotesShared(e.target.value)} /></Field>
        </div>
      </>}
    </Modal>
  );
}

function ChangeModal({ m, onClose, onDone }: { m: any; onClose: () => void; onDone: (msg: string) => void }) {
  const local = new Date(new Date(m.startsAt).getTime() - new Date().getTimezoneOffset() * 60000).toISOString();
  const [date, setDate] = useState(local.slice(0, 10));
  const [time, setTime] = useState(local.slice(11, 16));
  const [venue, setVenue] = useState(m.venue ?? '');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`Change — ${m.title}`} onClose={onClose} footer={<>
      <button className="btn danger" onClick={async () => { try { await api.patch(`/meetings/${m.id}`, { cancel: true, reason }); onDone('Meeting cancelled; guardians notified'); } catch (e) { setErr(errorText(e)); } }}>Cancel meeting</button>
      <button className="btn primary" onClick={async () => { try { await api.patch(`/meetings/${m.id}`, { startsAt: new Date(`${date}T${time}`).toISOString(), venue }); onDone('Meeting changed; guardians notified'); } catch (e) { setErr(errorText(e)); } }}>Save change</button></>}>
      <div className="form-grid">
        <Field label="Date"><input type="date" className="input" value={date} onChange={e => setDate(e.target.value)} /></Field>
        <Field label="Time"><input type="time" className="input" value={time} onChange={e => setTime(e.target.value)} /></Field>
        <Field label="Venue" full><input className="input" value={venue} onChange={e => setVenue(e.target.value)} /></Field>
        <Field label="Reason (for cancellation)" full><input className="input" value={reason} onChange={e => setReason(e.target.value)} /></Field>
      </div>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

// ----------------------------------------------------------- appointments
const APPT_CHIP: Record<string, string> = { pending: 'warn', approved: 'ok', rejected: 'bad', reschedule_proposed: 'warn', cancelled: 'neutral', attended: 'ok', no_show: 'bad' };
const apptLabel = (s: string) => ({ reschedule_proposed: 'New time proposed', no_show: 'No-show' } as Record<string, string>)[s] ?? s[0].toUpperCase() + s.slice(1);

export function AppointmentsPage() {
  const { can, me } = useAuth();
  const manage = can('appointments.manage');
  const [tab, setTab] = useState<'requests' | 'availability' | 'book'>(manage ? 'requests' : 'book');
  return (
    <>
      <PageHead title="Appointments" sub={manage ? 'Requests hold the slot until you decide. Default slot 15 minutes; guardians book at least 1 working day ahead.' : 'Book a meeting with the Principal from the free slots.'} />
      <Tabs value={tab} onChange={setTab} tabs={manage ? [['requests', 'Requests'], ['availability', 'My availability']] : [['book', 'Book'], ['requests', 'My appointments']]} />
      <div style={{ marginTop: 16 }}>
        {tab === 'requests' && <Requests manage={manage} />}
        {tab === 'availability' && <Availability />}
        {tab === 'book' && <Book onBooked={() => setTab('requests')} />}
      </div>
    </>
  );
}

function slotTime(s: string) { return new Date(s).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }

function Book({ onBooked }: { onBooked: () => void }) {
  const { me } = useAuth();
  const toast = useToast();
  const hosts = useAsync(() => api.get('/appointments/hosts'), []);
  const [hostId, setHostId] = useState('');
  useEffect(() => { if (!hostId && hosts.data?.[0]) setHostId(hosts.data[0].id); }, [hosts.data, hostId]);
  const slots = useAsync(() => (hostId ? api.get(`/appointments/slots?hostId=${hostId}`) : Promise.resolve([])), [hostId]);
  const byDay = useMemo(() => {
    const m = new Map<string, any[]>();
    (slots.data ?? []).forEach((s: any) => { const d = new Date(s.startsAt).toLocaleDateString('en-CA'); m.set(d, [...(m.get(d) ?? []), s]); });
    return [...m.entries()];
  }, [slots.data]);
  const [day, setDay] = useState('');
  useEffect(() => { if (byDay.length && !byDay.some(([d]) => d === day)) setDay(byDay[0][0]); }, [byDay, day]);
  const [slot, setSlot] = useState<any>(null);
  const f = useForm({ studentId: me!.linkedStudents[0]?.id ?? '', purposeCategory: 'academic', purposeText: '', mode: 'in_person' });
  if (hosts.loading) return <Loading />;
  if (!hosts.data?.length) return <Empty text="Appointments are not open yet." icon="i-clock" />;
  return (
    <div className="grid g2">
      <Card title="Choose a time" right={hosts.data.length > 1 && <select className="input" value={hostId} onChange={e => setHostId(e.target.value)}>{hosts.data.map((h: any) => <option key={h.id} value={h.id}>{h.fullName}</option>)}</select>}>
        {slots.loading ? <Loading /> : byDay.length === 0 ? <Empty text="No free slots in the next 30 days." /> : <>
          <div className="filterchips" style={{ marginBottom: 10 }}>{byDay.map(([d, s]) => <button key={d} className={`fchip ${d === day ? 'on' : ''}`} onClick={() => { setDay(d); setSlot(null); }}>
            {new Date(d + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' })} ({s.length})</button>)}</div>
          <div className="row">{byDay.find(([d]) => d === day)?.[1].map((s: any) => <button key={s.id} className={`slot ${slot?.id === s.id ? '' : 'free'} btn sm ${slot?.id === s.id ? 'primary' : ''}`} onClick={() => setSlot(s)}>{slotTime(s.startsAt)}</button>)}</div>
        </>}
      </Card>
      <Card title={slot ? `Request ${fmtDateTime(slot.startsAt)}` : 'Details'}>
        <div className="form-grid">
          <Field label="Child" required full><select {...f.bind('studentId')}>{me!.linkedStudents.map(k => <option key={k.id} value={k.id}>{k.fullName}</option>)}</select></Field>
          <Field label="Purpose" required><select {...f.bind('purposeCategory')}>{['academic', 'behaviour', 'fees', 'admission', 'other'].map(p => <option key={p} value={p}>{p[0].toUpperCase() + p.slice(1)}</option>)}</select></Field>
          <Field label="Mode"><select {...f.bind('mode')}><option value="in_person">In person</option><option value="online">Online</option></select></Field>
          <Field label="Details" required error={f.errors.purposeText} full hint="10–500 characters"><textarea {...f.bind('purposeText')} rows={3} maxLength={500} /></Field>
        </div>
        {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
        <button className="btn primary" disabled={!slot || f.busy} onClick={() => f.submit(async () => {
          try { await api.post('/appointments', { ...f.values, slotId: slot.id }); toast('Request sent. The slot is held for you.'); onBooked(); }
          catch (e: any) { if (e?.code === 'CONFLICT') { toast('This slot was just booked. Please choose another.', 'bad'); setSlot(null); slots.reload(); } else throw e; }
        })}>Request appointment</button>
      </Card>
    </div>
  );
}

function Requests({ manage }: { manage: boolean }) {
  const toast = useToast();
  const list = useAsync(() => api.get('/appointments'), []);
  const [act, setAct] = useState<any>(null);
  const [cancel, setCancel] = useState<any>(null);
  const run = async (fn: () => Promise<any>, msg: string) => { try { await fn(); toast(msg); list.reload(); } catch (e) { toast(errorText(e), 'bad'); } };
  return (
    <>
      {list.loading ? <Loading /> : list.data.length === 0 ? <Empty text="No appointments yet." icon="i-clock" /> : <div className="stack">{list.data.map((r: any) => (
        <div key={r.id} className="card"><div className="card-b">
          <div className="row"><b>{fmtDateTime(r.startsAt)}</b><span className={`chip ${APPT_CHIP[r.status]}`}>{apptLabel(r.status)}</span>
            <span className="right muted small">{manage ? `${r.guardianName} (${r.guardianMobile})` : `with ${r.hostName}`}</span></div>
          <p style={{ margin: '6px 0' }}>{r.studentName} · {r.purposeCategory} · {r.mode === 'online' ? 'Online' : 'In person'}<br /><span className="muted">{r.purposeText}</span></p>
          {r.proposedStartsAt && r.status === 'reschedule_proposed' && <div className="info warn"><Icon name="i-clock" /><span>New time proposed: <b>{fmtDateTime(r.proposedStartsAt)}</b></span></div>}
          {r.decisionReason && <p className="small">Reason: {r.decisionReason}</p>}
          <div className="row">
            {manage ? <>
              {r.status === 'pending' && <button className="btn sm primary" onClick={() => run(() => api.post(`/appointments/${r.id}/decision`, { action: 'approve' }), 'Approved')}>Approve</button>}
              {['pending', 'reschedule_proposed'].includes(r.status) && <button className="btn sm danger" onClick={() => setAct({ r, action: 'reject' })}>Reject</button>}
              {['pending', 'approved'].includes(r.status) && <button className="btn sm" onClick={() => setAct({ r, action: 'reschedule' })}>Propose new time</button>}
              {r.status === 'approved' && Date.parse(r.startsAt) < Date.now() && <>
                <button className="btn sm" onClick={() => run(() => api.post(`/appointments/${r.id}/decision`, { action: 'attended' }), 'Marked attended')}>Attended</button>
                <button className="btn sm" onClick={() => run(() => api.post(`/appointments/${r.id}/decision`, { action: 'no_show' }), 'Marked no-show')}>No-show</button></>}
            </> : <>
              {r.status === 'reschedule_proposed' && <>
                <button className="btn sm primary" onClick={() => run(() => api.post(`/appointments/${r.id}/reschedule-response`, { accept: true }), 'New time accepted')}>Accept new time</button>
                <button className="btn sm" onClick={() => run(() => api.post(`/appointments/${r.id}/reschedule-response`, { accept: false }), 'Declined')}>Decline</button></>}
              {['pending', 'approved', 'reschedule_proposed'].includes(r.status) && <button className="btn sm ghost" onClick={() => setCancel(r)}>Cancel</button>}
            </>}
            {['approved'].includes(r.status) && <button className="btn sm" onClick={() => download(`/appointments/${r.id}/ics`, 'appointment.ics').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-calendar" size="sm" /> Add to calendar</button>}
          </div>
        </div></div>))}</div>}
      {act && <ActModal {...act} onClose={() => setAct(null)} onDone={(msg: string) => { setAct(null); toast(msg); list.reload(); }} />}
      {cancel && <Confirm title="Cancel this appointment?" danger confirmLabel="Cancel appointment" onClose={() => setCancel(null)} text="Appointments can be cancelled up to 2 hours before."
        onConfirm={async () => { await api.post(`/appointments/${cancel.id}/cancel`); toast('Cancelled'); list.reload(); }} />}
    </>
  );
}

function ActModal({ r, action, onClose, onDone }: { r: any; action: 'reject' | 'reschedule'; onClose: () => void; onDone: (m: string) => void }) {
  const { me } = useAuth();
  const slots = useAsync(() => (action === 'reschedule' ? api.get(`/appointments/slots?hostId=${me!.id}`) : Promise.resolve([])), [action]);
  const [reason, setReason] = useState('');
  const [slotId, setSlotId] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={action === 'reject' ? 'Reject request' : 'Propose a new time'} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className={`btn ${action === 'reject' ? 'danger' : 'primary'}`} onClick={async () => {
        try { await api.post(`/appointments/${r.id}/decision`, { action, reason: reason || undefined, proposedSlotId: slotId || undefined }); onDone(action === 'reject' ? 'Rejected; guardian notified' : 'New time proposed; guardian notified'); }
        catch (e) { setErr(errorText(e)); }
      }}>{action === 'reject' ? 'Reject' : 'Propose'}</button></>}>
      {action === 'reschedule' && <Field label="New slot" required full><select className="input" value={slotId} onChange={e => setSlotId(e.target.value)}><option value="">Choose…</option>
        {slots.data?.slice(0, 120).map((s: any) => <option key={s.id} value={s.id}>{fmtDateTime(s.startsAt)}</option>)}</select></Field>}
      <Field label={action === 'reject' ? 'Reason (required)' : 'Note'} full><input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function Availability() {
  const toast = useToast();
  const cur = useAsync(() => api.get('/appointments/availability'), []);
  const [rules, setRules] = useState<any[] | null>(null);
  const [blocked, setBlocked] = useState('');
  useEffect(() => { if (cur.data && !rules) setRules(cur.data.length ? cur.data : [{ dayOfWeek: 1, startTime: '11:00', endTime: '13:00', slotMinutes: 15, maxPerDay: 6 }]); }, [cur.data, rules]);
  if (!rules) return <Loading />;
  const set = (i: number, k: string, v: any) => setRules(rs => rs!.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <Card title="Weekly availability" right={<button className="btn primary" onClick={async () => {
      try { const r = await api.put('/appointments/availability', { rules: rules.map(r => ({ ...r, slotMinutes: Number(r.slotMinutes), maxPerDay: r.maxPerDay ? Number(r.maxPerDay) : null })), blockedDates: blocked.split(/[\s,]+/).filter(Boolean) });
        toast(`Saved · ${r.slotsCreated} slots for the next 30 days`); } catch (e) { toast(errorText(e), 'bad'); }
    }}>Save & generate slots</button>}>
      <table className="tbl"><thead><tr><th>Day</th><th>From</th><th>To</th><th>Slot</th><th>Max / day</th><th /></tr></thead>
        <tbody>{rules.map((r, i) => <tr key={i}>
          <td><select className="input" value={r.dayOfWeek} onChange={e => set(i, 'dayOfWeek', Number(e.target.value))}>{[1, 2, 3, 4, 5, 6].map(d => <option key={d} value={d}>{DAY[d]}</option>)}</select></td>
          <td><input type="time" className="input" value={r.startTime} onChange={e => set(i, 'startTime', e.target.value)} /></td>
          <td><input type="time" className="input" value={r.endTime} onChange={e => set(i, 'endTime', e.target.value)} /></td>
          <td><select className="input" value={r.slotMinutes} onChange={e => set(i, 'slotMinutes', e.target.value)}>{[10, 15, 20, 30, 45, 60].map(m => <option key={m} value={m}>{m} min</option>)}</select></td>
          <td><input type="number" className="input" min={1} max={40} value={r.maxPerDay ?? ''} onChange={e => set(i, 'maxPerDay', e.target.value)} style={{ width: 80 }} /></td>
          <td><button className="icon-btn" aria-label="Remove" onClick={() => setRules(rs => rs!.filter((_, j) => j !== i))}><Icon name="i-x" /></button></td></tr>)}</tbody></table>
      <button className="btn sm" onClick={() => setRules(rs => [...rs!, { dayOfWeek: 2, startTime: '11:00', endTime: '13:00', slotMinutes: 15, maxPerDay: 6 }])}><Icon name="i-plus" size="sm" /> Add window</button>
      <Field label="Blocked dates" hint="YYYY-MM-DD, separated by commas. Holidays are blocked automatically." full><input className="input" value={blocked} onChange={e => setBlocked(e.target.value)} placeholder="2026-12-15, 2026-12-16" /></Field>
    </Card>
  );
}
