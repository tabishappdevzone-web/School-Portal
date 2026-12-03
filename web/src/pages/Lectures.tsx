import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { api, qs, request } from '../api';
import { useAuth } from '../auth';
import { addDays, localToday, useChild, useSections, useSubjects } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';

const STATUS: Record<string, [string, string]> = { scheduled: ['', 'Scheduled'], live: ['ok', 'Live'], completed: ['neutral', 'Held'], cancelled: ['bad', 'Cancelled'], not_held: ['bad', 'Not held'] };
const chip = (s: string) => <span className={`chip ${STATUS[s]?.[0] ?? 'neutral'}`}>{STATUS[s]?.[1] ?? s}</span>;
const ATT: Record<string, string> = { present: 'ok', partial: 'warn', absent: 'bad' };
const attChip = (a?: string | null) => a ? <span className={`chip ${ATT[a]}`} style={ATT[a] === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{a}</span> : null;
const time = (d: string) => new Date(d).toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const mins = (s: number) => `${Math.floor(s / 60)} min`;

export function LecturesPage() {
  const { me, can } = useAuth();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const { studentId, picker } = useChild();
  const family = me!.activeRole === 'parent';
  const [tab, setTab] = useState<'upcoming' | 'past' | 'report'>('upcoming');
  const today = localToday();
  const range = tab === 'upcoming' ? { from: today, to: addDays(today, 30) } : { from: addDays(today, -60), to: today };
  const list = useAsync<any[]>(() => api.get(`/lectures${qs({ ...range, studentId: family ? studentId : undefined })}`), [tab, studentId]);
  const [schedule, setSchedule] = useState(false);
  const [att, setAtt] = useState<any>(null);
  const [cancel, setCancel] = useState<any>(null);
  const [recs, setRecs] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => { const e = sp.get('error'); if (e) { toast(e, 'bad'); setSp({}, { replace: true }); } }, []);
  const join = async (l: any, audioOnly = false) => {
    setBusy(l.id);
    try { const r = await api.post(`/lectures/${l.id}/join`, { audioOnly }); window.open(r.joinUrl, '_blank', 'noopener'); list.reload(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(null); }
  };
  const end = async (l: any) => { try { const r = await api.post(`/lectures/${l.id}/end`); toast(`Lecture ended · ${r.present} present, ${r.partial} partly, ${r.absent} absent`); list.reload(); } catch (e) { toast(errorText(e), 'bad'); } };
  const rows = (list.data ?? []).filter(l => (tab === 'upcoming' ? ['scheduled', 'live'].includes(l.status) : !['scheduled', 'live'].includes(l.status) || new Date(l.endsAt) < new Date()));
  const ordered = tab === 'past' ? [...rows].reverse() : rows;
  const canJoin = !family;
  return (
    <>
      <PageHead title="Online lectures" sub={family ? 'Your child joins from their own account; here you can see the schedule and lecture attendance.' : 'Join opens 10 minutes before the start. Each join link works once.'}
        actions={can('lectures.schedule') && <button className="btn primary" onClick={() => setSchedule(true)}><Icon name="i-plus" size="sm" /> Schedule lecture</button>} />
      {picker}
      <Tabs value={tab} onChange={setTab} tabs={[['upcoming', 'Upcoming'], ['past', 'Past'], ...(can('lectures.observe') ? [['report', 'Report'] as ['report', string]] : [])]} />
      <div style={{ marginTop: 14 }}>
        {tab === 'report' ? <ReportTab /> : list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !ordered.length ? <Empty text={tab === 'upcoming' ? 'No lectures scheduled.' : 'No past lectures.'} icon="i-video" /> : (
          <div className="stack">{ordered.map(l => <div key={l.id} className="card"><div className="card-b">
            <div className="row"><Icon name="i-video" /><b>{l.title}</b>{chip(l.status)}{l.record && <span className="chip neutral">recorded</span>}
              <span className="right muted small">{time(l.startsAt)} – {new Date(l.endsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</span></div>
            <div className="muted small" style={{ margin: '4px 0 8px' }}>{l.subjectName} · {l.sectionLabel} · {l.hostName}{l.cancelReason ? ` · ${l.cancelReason}` : ''}</div>
            <div className="row">
              {l.myAttendance !== undefined && l.status === 'completed' && <span className="small">Attendance: {attChip(l.myAttendance)}</span>}
              {canJoin && l.joinable && <><button className="btn sm primary" disabled={busy === l.id} onClick={() => join(l)}>{l.canManage && l.status === 'scheduled' ? 'Start lecture' : 'Join'}</button>
                {!l.canManage && <button className="btn sm" disabled={busy === l.id} onClick={() => join(l, true)}>Join audio only</button>}</>}
              {canJoin && !l.joinable && l.status === 'scheduled' && <span className="muted small">Join opens {time(l.joinOpensAt)}</span>}
              {l.recordings > 0 && <button className="btn sm ghost" onClick={() => setRecs(l)}><Icon name="i-video" size="sm" /> Recording</button>}
              {l.canManage && l.status === 'live' && <button className="btn sm danger" onClick={() => end(l)}>End lecture</button>}
              {(l.canManage || can('lectures.observe')) && l.status === 'completed' && <button className="btn sm" onClick={() => setAtt(l)}>Attendance</button>}
              {l.canManage && l.status === 'scheduled' && <button className="btn sm ghost right" onClick={() => setCancel(l)}>Cancel</button>}
            </div>
          </div></div>)}</div>
        )}
      </div>
      {schedule && <ScheduleModal onClose={() => setSchedule(false)} onDone={n => { setSchedule(false); toast(`${n} lecture(s) scheduled; students and guardians notified`); list.reload(); }} />}
      {att && <AttendanceModal lecture={att} onClose={() => setAtt(null)} />}
      {recs && <RecordingsModal lecture={recs} onClose={() => setRecs(null)} />}
      {cancel && <CancelModal l={cancel} onClose={() => setCancel(null)} onDone={() => { setCancel(null); toast('Lecture cancelled; students notified'); list.reload(); }} />}
    </>
  );
}

function ScheduleModal({ onClose, onDone }: { onClose: () => void; onDone: (n: number) => void }) {
  const { me } = useAuth();
  const sections = useSections();
  const subjects = useSubjects();
  const mine = useAsync<any[]>(() => api.get('/timetable?view=week').then((r: any) => r.days.flatMap((d: any) => d.slots)).catch(() => []), []);
  const start = new Date(Date.now() + 60 * 60_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 14) + '00';
  const f = useForm({ sectionId: '', subjectId: '', title: '', description: '', startsAt: start, durationMin: '40', repeatWeeks: '0', record: false });
  const [warn, setWarn] = useState<string[] | null>(null);
  // Teachers pick from their own section/subject pairs (from the timetable); the office can pick any
  const pairs = useMemo(() => {
    const m = new Map<string, { sectionId: string; sectionLabel: string; subjectId: string; subjectName: string }>();
    for (const s of mine.data ?? []) m.set(`${s.sectionId}:${s.subjectId}`, s);
    return [...m.values()];
  }, [mine.data]);
  const teacher = me!.activeRole === 'teacher';
  const save = (force: boolean) => f.submit(async () => {
    const r = await api.post('/lectures', { ...f.values, durationMin: Number(f.values.durationMin), repeatWeeks: Number(f.values.repeatWeeks), force });
    if (r.needsConfirmation) { setWarn(r.warnings); return; }
    onDone(r.created);
  });
  return (
    <Modal title="Schedule an online lecture" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      {warn ? <button className="btn primary" disabled={f.busy} onClick={() => save(true)}>Schedule anyway</button> : <button className="btn primary" disabled={f.busy} onClick={() => save(false)}>Schedule</button>}</>}>
      <div className="form-grid">
        {teacher && pairs.length ? <Field label="Class and subject" required full error={f.errors.sectionId || f.errors.subjectId}>
          <select className="input" value={`${f.values.sectionId}:${f.values.subjectId}`} onChange={e => { const [a, b] = e.target.value.split(':'); f.set('sectionId', a); f.set('subjectId', b); setWarn(null); }}>
            <option value=":">Choose…</option>{pairs.map(p => <option key={`${p.sectionId}:${p.subjectId}`} value={`${p.sectionId}:${p.subjectId}`}>{p.sectionLabel} — {p.subjectName}</option>)}</select></Field>
          : <>
            <Field label="Section" required error={f.errors.sectionId}><select {...f.bind('sectionId')}><option value="">Choose…</option>{(sections.data ?? []).map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select></Field>
            <Field label="Subject" required error={f.errors.subjectId}><select {...f.bind('subjectId')}><option value="">Choose…</option>{(subjects.data ?? []).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
          </>}
        <Field label="Title" required error={f.errors.title} full><input {...f.bind('title')} maxLength={120} placeholder="e.g. Fractions revision" /></Field>
        <Field label="Starts" required error={f.errors.startsAt}><input type="datetime-local" {...f.bind('startsAt')} onChange={e => { f.set('startsAt', e.target.value); setWarn(null); }} /></Field>
        <Field label="Duration" required error={f.errors.durationMin}><select {...f.bind('durationMin')}>{[20, 30, 40, 45, 60, 90].map(m => <option key={m} value={m}>{m} minutes</option>)}</select></Field>
        <Field label="Repeat weekly"><select {...f.bind('repeatWeeks')}><option value="0">No</option>{[1, 2, 3, 4, 7, 11, 15].map(n => <option key={n} value={n}>{n + 1} weeks</option>)}</select></Field>
        <Field label="Recording"><label className="small"><input type="checkbox" checked={f.values.record} onChange={e => f.set('record', e.target.checked)} /> Record (kept privately for the section, 90 days)</label></Field>
        <Field label="Notes for students" full><textarea {...f.bind('description')} rows={2} maxLength={1000} /></Field>
      </div>
      {warn && <div className="info warn"><Icon name="i-alert" /><span><b>Check before scheduling:</b><br />{warn.map((w, i) => <span key={i}>{w}<br /></span>)}</span></div>}
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function AttendanceModal({ lecture, onClose }: { lecture: any; onClose: () => void }) {
  const toast = useToast();
  const d = useAsync<any>(() => api.get(`/lectures/${lecture.id}/attendance`), [lecture.id]);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const save = async () => {
    try {
      await api.patch(`/lectures/${lecture.id}/attendance`, { items: Object.entries(edits).map(([userId, attendance]) => ({ userId, attendance, reason })) });
      toast('Attendance updated'); setEdits({}); d.reload();
    } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Modal wide title={`Lecture attendance — ${lecture.title}`} onClose={onClose}
      footer={lecture.canManage && Object.keys(edits).length > 0 && <><input className="input" style={{ flex: 1 }} placeholder="Reason for the change (required)" value={reason} onChange={e => setReason(e.target.value)} />
        <button className="btn primary" disabled={reason.trim().length < 3} onClick={save}>Save changes</button></>}>
      {d.loading ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : <>
        <p className="muted small">Recorded automatically from join and leave times; kept separate from daily attendance. {d.data.observers.filter((o: any) => o.role === 'observer').map((o: any) => o.name).join(', ') && `Observers: ${d.data.observers.filter((o: any) => o.role === 'observer').map((o: any) => o.name).join(', ')}.`}</p>
        <table className="tbl"><thead><tr><th>Roll</th><th>Student</th><th>Joined</th><th>Time in lecture</th><th>Attendance</th></tr></thead>
          <tbody>{d.data.rows.map((r: any) => <tr key={r.userId ?? r.studentName} style={{ cursor: 'default' }}>
            <td>{r.rollNo ?? '—'}</td><td>{r.studentName}{r.audioOnly && <span className="muted small"> · audio only</span>}</td><td className="small">{r.joinedAt ? new Date(r.joinedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—'}</td>
            <td className="small">{mins(r.secondsPresent)}</td>
            <td>{lecture.canManage && r.userId ? <select className="input" value={edits[r.userId] ?? r.attendance ?? 'absent'} onChange={e => setEdits({ ...edits, [r.userId]: e.target.value })} aria-label={`Attendance for ${r.studentName}`}>
              <option value="present">Present</option><option value="partial">Partly</option><option value="absent">Absent</option></select> : attChip(r.attendance ?? 'absent')}
              {r.adjustedBy && <div className="muted small">changed by {r.adjustedBy}: {r.adjustReason}</div>}</td></tr>)}</tbody></table>
      </>}
    </Modal>
  );
}

function RecordingsModal({ lecture, onClose }: { lecture: any; onClose: () => void }) {
  const r = useAsync<any[]>(() => api.get(`/lectures/${lecture.id}/recordings`), [lecture.id]);
  return (
    <Modal title={`Recording — ${lecture.title}`} onClose={onClose}>
      {r.loading ? <Loading /> : r.error ? <ErrorBox error={r.error} /> : !r.data?.length ? <Empty text="No recording available." /> : r.data.map(x => <div key={x.id} className="row">
        <a className="btn sm primary" href={x.playbackUrl} target="_blank" rel="noopener noreferrer"><Icon name="i-video" size="sm" /> Play</a>
        <span className="small">{x.durationSec ? mins(x.durationSec) : ''} · available until {fmtDateTime(x.expiresAt)}</span></div>)}
    </Modal>
  );
}

function CancelModal({ l, onClose, onDone }: { l: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [scope, setScope] = useState<'one' | 'series'>('one');
  return (
    <Confirm title={`Cancel "${l.title}"?`} danger confirmLabel="Cancel lecture" onClose={onClose} onConfirm={async () => { await api.patch(`/lectures/${l.id}`, { cancel: true, reason, scope }); onDone(); }}>
      {l.seriesId && <div className="choice" style={{ marginBottom: 8 }}><label><input type="radio" checked={scope === 'one'} onChange={() => setScope('one')} /> This lecture</label>
        <label><input type="radio" checked={scope === 'series'} onChange={() => setScope('series')} /> This and the following weeks</label></div>}
      <Field label="Reason (shown to students)" required full><input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
    </Confirm>
  );
}

function ReportTab() {
  const t = localToday();
  const [r, setR] = useState({ from: t.slice(0, 8) + '01', to: t });
  const d = useAsync<any[]>(() => api.get(`/lecture-reports${qs(r)}`), [r.from, r.to]);
  return (
    <>
      <div className="toolbar"><input type="date" className="input" value={r.from} onChange={e => setR({ ...r, from: e.target.value })} aria-label="From" />
        <input type="date" className="input" value={r.to} onChange={e => setR({ ...r, to: e.target.value })} aria-label="To" /></div>
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : !d.data?.length ? <Empty text="No lectures in this period." icon="i-chart" /> : (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Teacher</th><th>Section</th><th>Scheduled</th><th>Held</th><th>Not held</th><th>Cancelled</th><th>Avg. length</th><th>Attendance</th></tr></thead>
          <tbody>{d.data.map((x, i) => <tr key={i} style={{ cursor: 'default' }}><td><b>{x.teacher}</b></td><td>{x.section}</td><td>{x.scheduled}</td><td>{x.held}</td>
            <td style={x.notHeld ? { color: 'var(--danger)' } : undefined}>{x.notHeld}</td><td>{x.cancelled}</td><td>{x.avgMinutes != null ? `${x.avgMinutes} min` : '—'}</td><td>{x.attendancePercent != null ? `${x.attendancePercent}%` : '—'}</td></tr>)}</tbody>
        </table></div></div>
      )}
    </>
  );
}

// ======================================================= built-in practice room
/** Room page for the development video provider: presence, roles and controls without real video. */
export function LiveRoomPage() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const auth = { t: sp.get('t') ?? '', u: sp.get('u') ?? '', k: sp.get('k') ?? '' };
  const [audioOnly, setAudioOnly] = useState(sp.get('audio') === '1');
  const [left, setLeft] = useState(false);
  const room = useAsync<any>(() => request('GET', `/lecture-room/${id}${qs(auth)}`, { auth: false }), [id]);
  const timer = useRef<number | undefined>(undefined);
  const ping = (event: 'heartbeat' | 'leave') => fetch(`/api/v1/lecture-room/${id}/presence`, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...auth, event }) }).then(r => r.json()).catch(() => null);
  useEffect(() => {
    if (left || !room.data) return;
    ping('heartbeat');
    timer.current = window.setInterval(async () => { const r = await ping('heartbeat'); if (r?.status && !['live', 'scheduled'].includes(r.status)) { setLeft(true); } room.reload(); }, 20_000);
    const bye = () => ping('leave');
    window.addEventListener('pagehide', bye);
    return () => { clearInterval(timer.current); window.removeEventListener('pagehide', bye); };
  }, [room.data?.id, left]);
  const leave = async () => { await ping('leave'); setLeft(true); };
  const endIt = async () => { await request('POST', `/lecture-room/${id}/end`, { auth: false, body: auth }); setLeft(true); };
  const d = room.data;
  return (
    <div style={{ minHeight: '100vh', background: '#101418', color: '#e8eef3', padding: 16, display: 'grid', placeItems: 'center' }}>
      <div style={{ width: 'min(860px, 100%)' }}>
        {room.loading && !d ? <Loading /> : room.error ? <ErrorBox error={room.error} /> : left ? (
          <div className="card"><div className="card-b"><h2>You have left the lecture</h2><p className="muted">Your attendance has been recorded. You can close this tab.</p></div></div>
        ) : <>
          <div className="row" style={{ marginBottom: 12 }}><Icon name="i-video" size="lg" /><div><h2 style={{ margin: 0 }}>{d.title}</h2>
            <div className="small" style={{ opacity: .75 }}>{d.subjectName} · {d.sectionLabel} · host {d.hostName}</div></div>
            <span className={`chip ${d.status === 'live' ? 'ok' : ''} right`}>{d.status === 'live' ? '● Live' : 'Waiting for the teacher'}</span></div>
          <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr', gap: 12 }}>
            <div style={{ background: '#1b232b', borderRadius: 12, minHeight: 300, display: 'grid', placeItems: 'center', textAlign: 'center', padding: 20 }}>
              <div><Icon name="i-video" size="lg" /><p style={{ margin: '10px 0 4px' }}><b>Practice room</b></p>
                <p className="small" style={{ opacity: .7, maxWidth: 380 }}>This school uses the built-in development video provider: attendance, roles and controls work, but there is no audio or video. The Admin connects BigBlueButton or Jitsi in Messaging &amp; integrations.</p>
                {d.record && <p className="small" style={{ color: '#ff8a80' }}>● This lecture is recorded</p>}</div>
            </div>
            <div style={{ background: '#1b232b', borderRadius: 12, padding: 12 }}>
              <b className="small">In the room ({d.participants.length})</b>
              <ul style={{ listStyle: 'none', padding: 0, margin: '8px 0' }}>{d.participants.map((p: any, i: number) => <li key={i} className="small" style={{ padding: '3px 0' }}>
                {p.name} {p.role !== 'student' && <span className="chip neutral" style={{ fontSize: 10 }}>{p.role === 'host' ? 'Teacher' : 'Observer'}</span>}</li>)}</ul>
            </div>
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <label className="small"><input type="checkbox" checked={audioOnly} onChange={e => setAudioOnly(e.target.checked)} /> Audio only (saves mobile data)</label>
            <span className="small" style={{ opacity: .7 }}>Your role: {d.role}</span>
            <button className="btn right" onClick={leave}>Leave</button>
            {d.role === 'host' && <button className="btn danger" onClick={endIt}>End lecture for everyone</button>}
          </div>
        </>}
      </div>
    </div>
  );
}

export function RecordingPage() {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 16 }}>
      <div className="card" style={{ maxWidth: 480 }}><div className="card-b"><h2>Recording</h2>
        <p className="muted">Recordings from the built-in practice room contain no video. With BigBlueButton or Jitsi connected, the provider's playback page opens here.</p></div></div>
    </div>
  );
}
