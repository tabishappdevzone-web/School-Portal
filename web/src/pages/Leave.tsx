import { useState } from 'react';
import { api, openFile, uploadFile } from '../api';
import { useAuth } from '../auth';
import { addDays, localToday } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';

const LEAVE_CHIP: Record<string, string> = { pending: 'warn', approved: 'ok', not_approved: 'bad', cancelled: 'neutral' };
const leaveChip = (s: string) => <span className={`chip ${LEAVE_CHIP[s]}`}>{s === 'not_approved' ? 'Not Approved' : s[0].toUpperCase() + s.slice(1)}</span>;

export function LeavePage() {
  const { me, can } = useAuth();
  const toast = useToast();
  const reviewer = can('leave.review');
  const [tab, setTab] = useState<'review' | 'mine'>(reviewer ? 'review' : 'mine');
  const [status, setStatus] = useState(reviewer ? 'pending' : '');
  const list = useAsync(() => api.get(`/leave-applications?${tab === 'mine' ? 'mine=true&' : ''}${status ? `status=${status}` : ''}`), [tab, status]);
  const [apply, setApply] = useState(false);
  const [decide, setDecide] = useState<any>(null);
  const [cancel, setCancel] = useState<any>(null);
  const canApply = can('leave.apply');
  return (
    <>
      <PageHead title="Leave" sub="Pending applications are decided by the class teacher (students) or the Principal / Admin (staff)."
        actions={canApply && <button className="btn primary" onClick={() => setApply(true)}><Icon name="i-plus" size="sm" /> Apply for leave</button>} />
      {reviewer && canApply && <Tabs value={tab} onChange={setTab} tabs={[['review', 'To review'], ['mine', 'My applications']]} />}
      <div className="toolbar" style={{ marginTop: 12 }}>
        <select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
          <option value="">All</option><option value="pending">Pending</option><option value="approved">Approved</option><option value="not_approved">Not Approved</option><option value="cancelled">Cancelled</option></select>
      </div>
      {list.loading ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : list.data.length === 0 ? <Empty text="No leave applications yet." icon="i-file" /> : (
        <div className="stack">{list.data.map((l: any) => (
          <div className="card" key={l.id}><div className="card-b">
            <div className="row"><b>{l.studentName ?? l.staffName}</b>{l.classSection && <span className="muted">{l.classSection}</span>}{leaveChip(l.status)}
              <span className="right muted small">{l.leaveType} · {fmtDate(l.fromDate)}{l.toDate !== l.fromDate ? ` – ${fmtDate(l.toDate)}` : ''}</span></div>
            <p style={{ margin: '8px 0' }}>{l.reason}</p>
            {l.attachmentId && <button className="btn sm" onClick={() => openFile(l.attachmentId).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-paperclip" size="sm" /> Attachment</button>}
            <ul className="timeline" style={{ marginTop: 8 }}>
              <li><div className="small">Submitted by {l.submittedBy} · {fmtDateTime(l.createdAt)}</div></li>
              {l.history.map((h: any, i: number) => <li key={i}><div className="small"><b>{h.decision === 'not_approved' ? 'Not Approved' : h.decision}</b> by {h.by} · {fmtDateTime(h.at)}{h.remark ? ` — ${h.remark}` : ''}</div></li>)}
            </ul>
            <div className="row">
              {l.status === 'pending' && reviewer && !l.isMine && <>
                <button className="btn sm primary" onClick={() => setDecide({ l, decision: 'approved' })}>Approve</button>
                <button className="btn sm danger" onClick={() => setDecide({ l, decision: 'not_approved' })}>Not Approve</button></>}
              {((l.status === 'pending' && l.isMine) || (l.status === 'approved' && me!.permissions['leave.review'] === 'school')) &&
                <button className="btn sm ghost" onClick={() => setCancel(l)}>Cancel application</button>}
            </div>
          </div></div>))}</div>
      )}
      {apply && <ApplyModal onClose={() => setApply(false)} onDone={() => { setApply(false); toast('Leave application submitted'); list.reload(); }} />}
      {decide && <DecideModal {...decide} onClose={() => setDecide(null)} onDone={() => { setDecide(null); toast('Decision saved; applicant notified'); list.reload(); }} />}
      {cancel && <Confirm title="Cancel this leave application?" danger confirmLabel="Cancel application" onClose={() => setCancel(null)}
        onConfirm={async () => { await api.post(`/leave-applications/${cancel.id}/cancel`); toast('Cancelled'); list.reload(); }} />}
    </>
  );
}

function ApplyModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { me } = useAuth();
  const isParent = me!.activeRole === 'parent';
  const f = useForm({ studentId: me!.linkedStudents[0]?.id ?? '', fromDate: localToday(), toDate: localToday(), leaveType: 'sick', reason: '' });
  const [file, setFile] = useState<File | null>(null);
  const save = () => f.submit(async () => {
    const attachmentId = file ? await uploadFile(file) : undefined;
    await api.post('/leave-applications', { ...f.values, applicantType: isParent ? 'student' : 'staff', studentId: isParent ? f.values.studentId : undefined, attachmentId });
    onDone();
  });
  return (
    <Modal title="Apply for leave" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Submit</button></>}>
      <div className="form-grid">
        {isParent && <Field label="Child" required error={f.errors.studentId} full><select {...f.bind('studentId')}>{me!.linkedStudents.map(k => <option key={k.id} value={k.id}>{k.fullName} · {k.classSection}</option>)}</select></Field>}
        <Field label="From" required error={f.errors.fromDate}><input type="date" min={addDays(localToday(), -3)} {...f.bind('fromDate')} /></Field>
        <Field label="To" required error={f.errors.toDate} hint="Up to 30 days"><input type="date" {...f.bind('toDate')} /></Field>
        <Field label="Leave type" required full><div className="choice">{['sick', 'family', 'other'].map(t => <label key={t}><input type="radio" checked={f.values.leaveType === t} onChange={() => f.set('leaveType', t)} /> {t[0].toUpperCase() + t.slice(1)}</label>)}</div></Field>
        <Field label="Reason" required error={f.errors.reason} full><textarea {...f.bind('reason')} rows={3} maxLength={500} /></Field>
        <Field label="Attachment (e.g. medical certificate)" full hint="PDF, JPG or PNG, up to 10 MB">
          <input type="file" className="input" accept="application/pdf,image/jpeg,image/png" onChange={e => setFile(e.target.files?.[0] ?? null)} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function DecideModal({ l, decision, onClose, onDone }: { l: any; decision: 'approved' | 'not_approved'; onClose: () => void; onDone: () => void }) {
  const [remark, setRemark] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`${decision === 'approved' ? 'Approve' : 'Not approve'} — ${l.studentName ?? l.staffName}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button>
        <button className={`btn ${decision === 'approved' ? 'primary' : 'danger'}`} onClick={async () => { try { await api.post(`/leave-applications/${l.id}/decision`, { decision, remark: remark || undefined }); onDone(); } catch (e) { setErr(errorText(e)); } }}>
          {decision === 'approved' ? 'Approve' : 'Not Approve'}</button></>}>
      <p>{fmtDate(l.fromDate)}{l.toDate !== l.fromDate ? ` – ${fmtDate(l.toDate)}` : ''} · {l.leaveType} · {l.reason}</p>
      <Field label={decision === 'not_approved' ? 'Remark (required)' : 'Remark (optional)'} full><textarea className="input" rows={2} maxLength={300} value={remark} onChange={e => setRemark(e.target.value)} /></Field>
      {decision === 'approved' && l.applicantType === 'student' && <p className="muted small">Days already marked absent become Leave, and no absence messages are sent for these dates.</p>}
      {decision === 'approved' && l.applicantType === 'staff' && <p className="muted small">Affected periods appear under Substitutions for each day of the leave.</p>}
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

export function SubstitutionsPage() {
  const toast = useToast();
  const [date, setDate] = useState(localToday());
  const [tab, setTab] = useState<'day' | 'history'>('day');
  const s = useAsync(() => (tab === 'day' ? api.get(`/substitutions/suggestions?date=${date}`) : Promise.resolve(null)), [date, tab]);
  const [pick, setPick] = useState<Record<string, string>>({});
  const month = date.slice(0, 8) + '01';
  const hist = useAsync(() => (tab === 'history' ? api.get(`/substitutions?from=${month}&to=${addDays(month, 40).slice(0, 8) + '01'}`) : Promise.resolve(null)), [tab, month]);
  const decide = async (id: string, outcome: string, staffId?: string) => {
    try { await api.post(`/substitutions/${id}/approve`, { outcome, staffId }); toast(outcome === 'substitute' ? 'Substitute approved and notified' : 'Saved'); s.reload(); }
    catch (e) { toast(errorText(e), 'bad'); s.reload(); }
  };
  return (
    <>
      <PageHead title="Substitutions" sub="Absent teachers come from staff attendance and approved staff leave. Suggestions are ranked: same subject, same section, fewest substitutions this month, fewest periods today."
        actions={<>
          <input type="date" className="input" value={date} onChange={e => setDate(e.target.value)} aria-label="Date" />
          {tab === 'day' && <button className="btn primary" onClick={async () => { try { const r = await api.post('/substitutions/approve-all', { date }); toast(`Approved ${r.approved}; ${r.uncovered} uncovered`); s.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}>Approve all suggested</button>}
        </>} />
      <Tabs value={tab} onChange={setTab} tabs={[['day', 'Day'], ['history', 'Monthly report']]} />
      <div style={{ marginTop: 16 }}>
        {tab === 'day' && (s.loading && !s.data ? <Loading /> : s.error ? <ErrorBox error={s.error} /> : s.data && (
          <>
            <div className="row" style={{ marginBottom: 12 }}>{s.data.absentTeachers.length ? s.data.absentTeachers.map((t: any) => <span key={t.staffId} className="chip bad">{t.fullName} — {t.reason}</span>)
              : <Empty text="No teacher absences on this day." icon="i-check" />}</div>
            {s.data.periods.length > 0 && <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
              <thead><tr><th>Period</th><th>Section / subject</th><th>Absent</th><th>Suggested teachers</th><th>Outcome</th></tr></thead>
              <tbody>{s.data.periods.map((p: any) => {
                const done = ['approved', 'merged', 'free_period'].includes(p.status);
                return <tr key={p.id} style={done ? { background: 'var(--success-50)' } : p.suggestions.length === 0 ? { background: 'var(--warning-50)' } : undefined}>
                  <td><b>P{p.periodNo}</b><div className="muted small">{p.startsAt}–{p.endsAt}</div></td>
                  <td>{p.sectionLabel}<div className="muted small">{p.subjectName}</div></td><td>{p.absentTeacher}</td>
                  <td>{done ? <b>{p.status === 'approved' ? p.substituteName : p.status === 'merged' ? 'Merged class' : 'Free period'}</b> : p.suggestions.length === 0 && !p.others.length ? <span className="muted">No free teacher</span> : (
                    <div style={{ display: 'grid', gap: 4 }}>
                      {p.suggestions.map((c: any) => <label key={c.staffId} className="small"><input type="radio" name={p.id} checked={(pick[p.id] ?? p.suggestions[0]?.staffId) === c.staffId} onChange={() => setPick(x => ({ ...x, [p.id]: c.staffId }))} /> <b>{c.fullName}</b> <span className="muted">— {c.reason}</span></label>)}
                      {p.others.length > 0 && <select className="input" value={p.others.some((o: any) => o.staffId === pick[p.id]) ? pick[p.id] : ''} onChange={e => setPick(x => ({ ...x, [p.id]: e.target.value }))} aria-label="Other free teachers">
                        <option value="">Other free teachers…</option>{p.others.map((o: any) => <option key={o.staffId} value={o.staffId}>{o.fullName}</option>)}</select>}
                    </div>)}</td>
                  <td>{done ? <span className="muted small">{p.approvedBy ? `by ${p.approvedBy}` : ''}</span> : <div className="row">
                    {(pick[p.id] ?? p.suggestions[0]?.staffId) && <button className="btn sm primary" onClick={() => decide(p.id, 'substitute', pick[p.id] ?? p.suggestions[0].staffId)}>Approve</button>}
                    <button className="btn sm" onClick={() => decide(p.id, 'merged')}>Merge</button>
                    <button className="btn sm" onClick={() => decide(p.id, 'free_period')}>Free period</button>
                  </div>}</td></tr>;
              })}</tbody></table></div></div>}
          </>))}
        {tab === 'history' && (hist.loading ? <Loading /> : hist.data && <div className="grid g2">
          <Card title="Substitutions per teacher" pad={false}><table className="tbl"><tbody>{hist.data.perTeacher.map((t: any) => <tr key={t.teacher}><td>{t.teacher}</td><td className="num">{t.substitutions}</td></tr>)}</tbody></table>
            {!hist.data.perTeacher.length && <Empty text="None this month" />}</Card>
          <Card title="All records" pad={false}><table className="tbl"><tbody>{hist.data.rows.map((r: any) => <tr key={r.id}><td>{fmtDate(r.date)} P{r.periodNo}</td><td>{r.sectionLabel} {r.subjectName}</td>
            <td className="small">{r.absentTeacher} → {r.substitute ?? r.status}</td></tr>)}</tbody></table></Card>
        </div>)}
      </div>
    </>
  );
}
