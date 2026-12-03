import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, download, qs } from '../api';
import { useAuth } from '../auth';
import { addDays, localToday, useCampuses, useChild, useSections } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Initials, Loading, Modal, PageHead, StatusChip, Tabs, useAsync, useToast, errorText } from '../ui';

const STATUSES = [['present', 'P', 'Present'], ['absent', 'A', 'Absent'], ['late', 'L', 'Late'], ['leave', 'LV', 'Leave'], ['half_day', 'H', 'Half day']] as const;

export function AttendancePage() {
  const { can, me } = useAuth();
  const { tab = '' } = useParams();
  const nav = useNavigate();
  const family = ['parent', 'student'].includes(me!.activeRole);
  const tabs: [string, string][] = [
    ...(can('attendance.mark') || (can('attendance.view') && !family) ? [['', 'Mark attendance'] as [string, string]] : []),
    ...(can('staff_attendance.manage') ? [['staff', 'Staff attendance'] as [string, string]] : can('staff_attendance.self') ? [['staff', 'My check-in'] as [string, string]] : []),
    ...(can('attendance.view') ? [['reports', family ? 'Attendance' : 'Reports'] as [string, string]] : []),
    ...(can('attendance.approve', 'attendance.mark') ? [['corrections', 'Corrections'] as [string, string]] : []),
  ];
  const current = tabs.some(t => t[0] === tab) ? tab : tabs[0]?.[0] ?? '';
  return (
    <>
      <PageHead title="Attendance" />
      {tabs.length > 1 && <Tabs value={current} onChange={k => nav(`/attendance${k ? '/' + k : ''}`)} tabs={tabs} />}
      <div style={{ marginTop: 16 }}>
        {current === '' && <MarkSheet />}
        {current === 'staff' && (can('staff_attendance.manage') ? <StaffSheet /> : <MyCheckIn />)}
        {current === 'reports' && <Reports />}
        {current === 'corrections' && <Corrections />}
      </div>
    </>
  );
}

function MarkSheet() {
  const { can } = useAuth();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const sections = useSections();
  const [sectionId, setSectionId] = useState(params.get('section') || '');
  const [date, setDate] = useState(localToday());
  useEffect(() => { if (!sectionId && sections.data?.length) setSectionId(sections.data[0].id); }, [sections.data, sectionId]);
  const sheet = useAsync(() => (sectionId ? api.get(`/sections/${sectionId}/attendance/${date}`) : Promise.resolve(null)), [sectionId, date]);
  const unmarked = useAsync(() => (can('attendance.mark', 'attendance.view') ? api.get(`/attendance/unmarked?date=${date}`) : Promise.resolve([])), [date]);
  const [marks, setMarks] = useState<Record<string, { status: string | null; remark?: string }>>({});
  const [confirm, setConfirm] = useState(false);
  const [correct, setCorrect] = useState<any>(null);
  useEffect(() => {
    if (!sheet.data) return;
    setMarks(Object.fromEntries(sheet.data.rows.map((r: any) => [r.enrolmentId, { status: r.onLeave ? 'leave' : r.status, remark: r.remark ?? '' }])));
  }, [sheet.data]);
  const s = sheet.data;
  const counts = useMemo(() => {
    const c: Record<string, number> = { present: 0, absent: 0, late: 0, leave: 0, half_day: 0, unmarked: 0 };
    Object.values(marks).forEach(m => c[m.status ?? 'unmarked']++);
    return c;
  }, [marks]);
  const set = (id: string, status: string) => setMarks(m => ({ ...m, [id]: { ...m[id], status } }));
  const submit = async () => {
    const records = s.rows.filter((r: any) => !r.onLeave).map((r: any) => ({ enrolmentId: r.enrolmentId, status: marks[r.enrolmentId].status, remark: marks[r.enrolmentId].remark || undefined }));
    const r = await api.put(`/sections/${sectionId}/attendance/${date}`, { mode: 'list', records });
    toast(`Saved · ${r.counts.absent} absent · absence messages ${r.absenceAlerts}`);
    sheet.reload(); unmarked.reload();
  };
  return (
    <>
      <div className="toolbar">
        <select className="input" value={sectionId} onChange={e => { setSectionId(e.target.value); setParams({ section: e.target.value }, { replace: true }); }} aria-label="Section">
          {sections.data?.map(x => <option key={x.id} value={x.id}>{x.label} · {x.campusName}</option>)}</select>
        <button className="btn" onClick={() => setDate(addDays(date, -1))} aria-label="Previous day"><Icon name="i-chev-l" size="sm" /></button>
        <input type="date" className="input" value={date} max={localToday()} onChange={e => setDate(e.target.value)} aria-label="Date" />
        <button className="btn" disabled={date >= localToday()} onClick={() => setDate(addDays(date, 1))} aria-label="Next day"><Icon name="i-chev-r" size="sm" /></button>
      </div>
      {unmarked.data?.length > 0 && date === localToday() && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" />
        <span>Not yet marked today: {unmarked.data.map((u: any) => <a key={u.sectionId} href="#" style={{ marginInlineEnd: 8 }} onClick={e => { e.preventDefault(); setSectionId(u.sectionId); }}>{u.sectionLabel}</a>)}</span></div>}
      {sheet.loading && !s ? <Loading /> : sheet.error ? <ErrorBox error={sheet.error} onRetry={sheet.reload} /> : !s ? <Empty text="No section assigned to you." /> : (
        <div className="card">
          <div className="card-h"><h3>{s.sectionLabel} · {fmtDate(s.date)}</h3>
            <div className="right row">
              {s.editable && <button className="btn" onClick={() => setMarks(m => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.status ? v : { ...v, status: 'present' }])))}>
                <Icon name="i-check" size="sm" /> Mark all present</button>}
              <button className="btn" onClick={() => download(`/attendance/reports${qs({ scope: 'section', id: sectionId, from: date.slice(0, 8) + '01', to: date, format: 'pdf' })}`, 'attendance-register.pdf').catch(e => toast(errorText(e), 'bad'))}>
                <Icon name="i-download" size="sm" /> Monthly register</button>
            </div></div>
          {s.lockedReason && <div className="info" style={{ margin: '0 16px 12px' }}><Icon name="i-lock" /><span>{s.lockedReason}{!s.holiday && s.submitted && can('attendance.mark') && ' Click a student to request a correction.'}</span></div>}
          {s.submittedAt && <p className="muted small" style={{ margin: '0 16px 8px' }}>Last saved {fmtDateTime(s.submittedAt)}</p>}
          <div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>Roll</th><th>Student</th><th>Status</th><th>Remark</th></tr></thead>
            <tbody>{s.rows.map((r: any) => {
              const m = marks[r.enrolmentId] ?? { status: null };
              return <tr key={r.enrolmentId} onClick={() => !s.editable && s.submitted && can('attendance.mark') && !r.onLeave && setCorrect(r)} style={!s.editable && s.submitted ? { cursor: 'pointer' } : undefined}>
                <td>{r.rollNo}</td><td><div className="person"><Initials name={r.fullName} /><b>{r.fullName}</b>{r.onLeave && <span className="chip warn">approved leave</span>}</div></td>
                <td><div className="seg" role="radiogroup" aria-label={`Status for ${r.fullName}`}>
                  {STATUSES.map(([v, l, title]) => <button key={v} type="button" title={title} aria-pressed={m.status === v} disabled={!s.editable || r.onLeave}
                    className={`${l} ${m.status === v ? 'on' : ''}`} onClick={e => { e.stopPropagation(); set(r.enrolmentId, v); }}>{l}</button>)}
                </div>{!m.status && <span className="muted small"> unmarked</span>}</td>
                <td>{s.editable ? <input className="input" value={m.remark ?? ''} maxLength={120} onClick={e => e.stopPropagation()} onChange={e => setMarks(x => ({ ...x, [r.enrolmentId]: { ...x[r.enrolmentId], remark: e.target.value } }))} aria-label="Remark" /> : <span className="small">{r.remark ?? ''}</span>}</td>
              </tr>;
            })}</tbody></table></div>
          <div className="sticky-submit">
            <div className="counts">{STATUSES.map(([v, l]) => <span key={v}><b>{counts[v]}</b> {l}</span>)}<span><b>{counts.unmarked}</b> unmarked</span></div>
            {s.editable && <button className="btn primary" disabled={counts.unmarked > 0} onClick={() => setConfirm(true)}>{s.submitted ? 'Save changes' : 'Submit'}</button>}
          </div>
        </div>
      )}
      {confirm && <Confirm title="Submit attendance?" confirmLabel="Submit" onClose={() => setConfirm(false)} onConfirm={submit}
        text={`${counts.absent} absent, ${counts.late} late, ${counts.leave} on leave. Guardians of absent students get a WhatsApp/SMS message (at 10:00, or now if it is later).`} />}
      {correct && <CorrectionModal row={correct} date={date} onClose={() => setCorrect(null)} onDone={() => { setCorrect(null); toast('Correction sent for approval'); }} />}
    </>
  );
}

function CorrectionModal({ row, date, onClose, onDone }: { row: any; date: string; onClose: () => void; onDone: () => void }) {
  const [status, setStatus] = useState('present');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`Correction — ${row.fullName}, ${fmtDate(date)}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => { try { await api.post('/attendance/corrections', { enrolmentId: row.enrolmentId, date, newStatus: status, reason }); onDone(); } catch (e) { setErr(errorText(e)); } }}>Send for approval</button></>}>
      <p>Currently: <StatusChip status={row.status} /> {row.status}</p>
      <div className="form-grid">
        <Field label="Correct status" required><select className="input" value={status} onChange={e => setStatus(e.target.value)}>{STATUSES.map(([v, , t]) => <option key={v} value={v}>{t}</option>)}</select></Field>
        <Field label="Reason" required full><input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
      </div>
      <p className="muted small">The original mark is kept; the change applies after approval by the Admin or Principal.</p>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function StaffSheet() {
  const toast = useToast();
  const campuses = useCampuses();
  const nav = useNavigate();
  const [date, setDate] = useState(localToday());
  const [campusId, setCampusId] = useState('');
  const sheet = useAsync(() => api.get(`/staff-attendance${qs({ date, campusId })}`), [date, campusId]);
  const [marks, setMarks] = useState<Record<string, string | null>>({});
  const [prompt, setPrompt] = useState<any>(null);
  useEffect(() => { if (sheet.data) setMarks(Object.fromEntries(sheet.data.rows.map((r: any) => [r.staffId, r.onLeave ? 'leave' : r.status]))); }, [sheet.data]);
  const save = async () => {
    const records = Object.entries(marks).filter(([, v]) => v).map(([staffId, status]) => ({ staffId, status }));
    const r = await api.put('/staff-attendance', { date, records });
    toast(`Saved ${r.saved} staff`);
    if (r.periodsNeedingCover) setPrompt(r);
    sheet.reload();
  };
  const from = date.slice(0, 8) + '01';
  return (
    <>
      <div className="toolbar">
        <input type="date" className="input" value={date} max={localToday()} onChange={e => setDate(e.target.value)} aria-label="Date" />
        <select className="input" value={campusId} onChange={e => setCampusId(e.target.value)} aria-label="Campus"><option value="">All campuses</option>{campuses.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <button className="btn" onClick={() => setMarks(m => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v ?? 'present'])))}>Mark all present</button>
        <button className="btn primary" onClick={save}>Save</button>
        <button className="btn" onClick={() => download(`/attendance/reports${qs({ kind: 'staff', from, to: date, campusId, format: 'pdf' })}`, 'staff-attendance.pdf').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> PDF</button>
        <button className="btn" onClick={() => download(`/attendance/reports${qs({ kind: 'staff', from, to: date, campusId, format: 'excel' })}`, 'staff-attendance.csv').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> Excel</button>
      </div>
      {sheet.loading && !sheet.data ? <Loading /> : sheet.data?.holiday ? <div className="info"><Icon name="i-calendar" /><span>{sheet.data.holiday}</span></div> : (
        <div className="card"><table className="tbl">
          <thead><tr><th>Staff</th><th>Designation</th><th>Status</th><th>Check-in</th></tr></thead>
          <tbody>{sheet.data?.rows.map((r: any) => <tr key={r.staffId}>
            <td><b>{r.fullName}</b><div className="muted small">{r.campusName}</div></td><td>{r.designation}</td>
            <td><div className="seg">{STATUSES.map(([v, l, t]) => <button key={v} title={t} className={`${l} ${marks[r.staffId] === v ? 'on' : ''}`} disabled={r.onLeave}
              onClick={() => setMarks(m => ({ ...m, [r.staffId]: v }))}>{l}</button>)}</div>{r.onLeave && <span className="chip warn">approved leave</span>}</td>
            <td className="small">{r.checkInAt ? new Date(r.checkInAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—'}{r.outsideGeofence && <span className="chip warn"> outside campus</span>}</td>
          </tr>)}</tbody></table></div>)}
      {prompt && <Confirm title="Periods need cover" confirmLabel="Open substitutions" onClose={() => setPrompt(null)}
        text={`${prompt.absentTeachers} teacher(s) absent — ${prompt.periodsNeedingCover} period(s) need cover.`} onConfirm={async () => nav('/substitutions')} />}
    </>
  );
}

function MyCheckIn() {
  const toast = useToast();
  const mine = useAsync(() => api.get('/staff-attendance/me'), []);
  const today = mine.data?.find((r: any) => r.date === localToday());
  const go = (out: boolean) => {
    const send = async (pos?: GeolocationPosition) => {
      try {
        await api.post('/staff-attendance', { out, latitude: pos?.coords.latitude, longitude: pos?.coords.longitude });
        toast(out ? 'Checked out' : 'Checked in'); mine.reload();
      } catch (e) { toast(errorText(e), 'bad'); }
    };
    if (!navigator.geolocation) return send();
    navigator.geolocation.getCurrentPosition(p => send(p), () => send(), { timeout: 8000 });
  };
  return (
    <div className="grid g2">
      <Card title="Today">
        {today ? <p><StatusChip status={today.status === 'present' ? 'active' : 'invited'} /> {today.status} · in {today.checkInAt ? new Date(today.checkInAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—'}
          {today.checkOutAt && ` · out ${new Date(today.checkOutAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`}
          {today.outsideGeofence && <span className="chip warn"> outside campus area</span>}</p> : <p className="muted">Not checked in yet.</p>}
        <div className="row">
          {!today?.checkInAt && <button className="btn primary" onClick={() => go(false)}><Icon name="i-check" size="sm" /> Check in</button>}
          {today?.checkInAt && !today?.checkOutAt && <button className="btn" onClick={() => go(true)}>Check out</button>}
        </div>
        <p className="muted small">Your location is used once to confirm you are on campus. If location is off, check-in still works but is flagged.</p>
      </Card>
      <Card title="Last 30 days" pad={false}>
        <table className="tbl"><tbody>{mine.data?.map((r: any) => <tr key={r.date}><td>{fmtDate(r.date)}</td><td>{r.status}</td><td className="small muted">{r.source}</td></tr>)}</tbody></table>
      </Card>
    </div>
  );
}

function Reports() {
  const { me, can } = useAuth();
  const toast = useToast();
  const { studentId, picker, isFamily } = useChild();
  const sections = useSections();
  const [scope, setScope] = useState<'section' | 'school' | 'student'>(isFamily ? 'student' : 'section');
  const [id, setId] = useState('');
  const [from, setFrom] = useState(localToday().slice(0, 8) + '01');
  const [to, setTo] = useState(localToday());
  useEffect(() => { if (scope === 'section' && !id && sections.data?.[0]) setId(sections.data[0].id); }, [sections.data, scope, id]);
  const target = scope === 'student' ? studentId : scope === 'school' ? undefined : id;
  const r = useAsync(() => (scope !== 'school' && !target ? Promise.resolve(null) : api.get(`/attendance/reports${qs({ scope, id: target, from, to })}`)), [scope, target, from, to]);
  const file = (format: 'pdf' | 'excel') => download(`/attendance/reports${qs({ scope, id: target, from, to, format })}`, `attendance.${format === 'pdf' ? 'pdf' : 'csv'}`).catch(e => toast(errorText(e), 'bad'));
  const d = r.data;
  return (
    <>
      {isFamily && picker}
      <div className="toolbar">
        {!isFamily && <select className="input" value={scope} onChange={e => setScope(e.target.value as any)} aria-label="Report">
          <option value="section">Section register</option>{me!.permissions['attendance.view'] === 'school' && <option value="school">Whole school</option>}</select>}
        {scope === 'section' && <select className="input" value={id} onChange={e => setId(e.target.value)} aria-label="Section">{sections.data?.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}
        <input type="date" className="input" value={from} onChange={e => setFrom(e.target.value)} aria-label="From" />
        <input type="date" className="input" value={to} onChange={e => setTo(e.target.value)} aria-label="To" />
        <button className="btn" onClick={() => file('pdf')}><Icon name="i-download" size="sm" /> PDF</button>
        <button className="btn" onClick={() => file('excel')}><Icon name="i-download" size="sm" /> Excel</button>
      </div>
      {r.loading && !d ? <Loading /> : r.error ? <ErrorBox error={r.error} /> : !d ? null : d.scope === 'student' ? (
        <div className="grid g2">
          <Card title={d.title}>
            <div className="bigno" style={{ color: d.percentage !== null && d.percentage < d.threshold ? 'var(--danger)' : undefined }}>{d.percentage ?? '—'}%</div>
            <p className="muted">{fmtDate(d.from)} – {fmtDate(d.to)}{d.percentage !== null && d.percentage < d.threshold ? ` · below ${d.threshold}%` : ''}</p>
            <div className="counts"><span><b>{d.counts.present}</b> present</span><span><b>{d.counts.absent}</b> absent</span><span><b>{d.counts.late}</b> late</span><span><b>{d.counts.leave}</b> leave</span></div>
          </Card>
          <Card title="Days" pad={false}><table className="tbl"><tbody>{d.days.slice().reverse().map((x: any) => <tr key={x.date}><td>{fmtDate(x.date)}</td><td>{x.status}</td><td className="small muted">{x.remark ?? ''}</td></tr>)}</tbody></table></Card>
        </div>
      ) : d.scope === 'section' ? (
        <div className="card">
          <div className="card-h"><h3>{d.title} · {fmtDate(d.from)} – {fmtDate(d.to)}</h3>{d.lowCount > 0 && <span className="right chip bad">{d.lowCount} below {d.threshold}%</span>}</div>
          <div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>Roll</th><th>Student</th><th className="num">P</th><th className="num">A</th><th className="num">L</th><th className="num">LV</th><th className="num">%</th></tr></thead>
            <tbody>{d.rows.map((x: any) => <tr key={x.studentId}><td>{x.rollNo}</td><td>{x.fullName}</td><td className="num">{x.present}</td><td className="num">{x.absent}</td><td className="num">{x.late}</td><td className="num">{x.leave}</td>
              <td className="num" style={x.percentage !== null && x.percentage < d.threshold ? { color: 'var(--danger)', fontWeight: 700 } : undefined}>{x.percentage ?? '—'}</td></tr>)}</tbody></table></div>
        </div>
      ) : (
        <div className="card"><table className="tbl">
          <thead><tr><th>Section</th><th className="num">Present</th><th className="num">Absent</th><th className="num">Late</th><th className="num">Leave</th><th className="num">%</th></tr></thead>
          <tbody>{d.rows.map((x: any) => <tr key={x.sectionId}><td>{x.sectionLabel}</td><td className="num">{x.present}</td><td className="num">{x.absent}</td><td className="num">{x.late}</td><td className="num">{x.leave}</td><td className="num">{x.percentage ?? '—'}</td></tr>)}</tbody></table></div>
      )}
    </>
  );
}

function Corrections() {
  const { can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('pending');
  const list = useAsync(() => api.get(`/attendance/corrections?status=${status}`), [status]);
  return (
    <>
      <div className="toolbar"><select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
        <option value="pending">Pending</option><option value="approved">Approved</option><option value="rejected">Rejected</option><option value="all">All</option></select></div>
      {list.loading ? <Loading /> : <div className="card"><table className="tbl">
        <thead><tr><th>Date</th><th>Student</th><th>Change</th><th>Reason</th><th>Requested by</th><th>Status</th><th /></tr></thead>
        <tbody>{list.data.map((c: any) => <tr key={c.id}><td>{fmtDate(c.date)}</td><td>{c.studentName}<div className="muted small">{c.sectionLabel}</div></td>
          <td>{c.oldStatus} → <b>{c.newStatus}</b></td><td className="small">{c.reason}</td><td className="small">{c.requestedBy}</td><td>{c.status}</td>
          <td>{c.status === 'pending' && can('attendance.approve') && <div className="row">
            <button className="btn sm primary" onClick={async () => { try { await api.post(`/attendance/corrections/${c.id}/decision`, { decision: 'approved' }); toast('Approved'); list.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}>Approve</button>
            <button className="btn sm" onClick={async () => { try { await api.post(`/attendance/corrections/${c.id}/decision`, { decision: 'rejected' }); toast('Rejected'); list.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}>Reject</button>
          </div>}</td></tr>)}</tbody></table>{!list.data.length && <Empty text="No corrections" />}</div>}
    </>
  );
}
