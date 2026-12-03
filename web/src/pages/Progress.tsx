import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, download, qs } from '../api';
import { useAuth } from '../auth';
import { useChild, useSections } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useToast, errorText } from '../ui';

const ST: Record<string, [string, string]> = { draft: ['neutral', 'Draft'], submitted: ['warn', 'Submitted'], returned: ['bad', 'Returned'], approved: ['ok', 'Approved'] };
const stChip = (s?: string | null) => { const [c, l] = ST[s ?? ''] ?? ['neutral', 'Not started']; return <span className={`chip ${c}`} style={c === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{l}</span>; };
const dl = (id: string, toast: (m: string, k?: 'ok' | 'bad') => void) => download(`/progress-reports/${id}/pdf`, 'progress-report.pdf').catch(e => toast(errorText(e), 'bad'));

export function ProgressPage() {
  const { me, can } = useAuth();
  if (me!.activeRole === 'parent' || me!.activeRole === 'student') return <FamilyProgress />;
  if (can('progress.review')) return <ReviewerProgress />;
  return <TeacherProgress />;
}

// ------------------------------------------------------------- report view
function ReportBody({ d }: { d: any }) {
  const c = d.content ?? {};
  const t = d.template ?? {};
  if (d.reportType === 'teacher_work') {
    const au = c.auto;
    return <>
      {au && <div className="stat-row" style={{ marginTop: 0, marginBottom: 12 }}>
        <div><small>Classes taken</small><b>{au.classes.taken} / {au.classes.scheduled}</b></div><div><small>Substitutions</small><b>{au.classes.substitutionsTaken}</b></div>
        <div><small>Planners submitted</small><b>{au.planner.submitted} / {au.planner.planners}</b></div><div><small>Syllabus coverage</small><b>{au.planner.coveragePercent ?? '—'}%</b></div>
        <div><small>Homework set</small><b>{au.assessments.homework}</b></div><div><small>Online lectures</small><b>{au.onlineLectures.held} / {au.onlineLectures.scheduled}</b></div></div>}
      {(t.fields ?? []).map((f: any) => <div key={f.code} style={{ marginBottom: 8 }}><b className="small">{f.label}</b><div>{c.fields?.[f.code] || <span className="muted">—</span>}</div></div>)}
    </>;
  }
  const at = c.auto?.attendance;
  return <>
    {at && <p className="small">Attendance: <b>{at.present}</b> of {at.days} days ({at.percentage ?? '—'}%) · late {at.late} · leave {at.leave}</p>}
    <div className="grid g2">
      {[['Skills', t.skills, c.skills], ['Behaviour', t.behaviour, c.behaviour]].map(([title, items, vals]: any) => items?.length ? <div key={title}>
        <b className="small">{title}</b>{items.map((i: any) => <div key={i.code} className="row small" style={{ justifyContent: 'space-between' }}><span>{i.label}</span><b>{vals?.[i.code] ?? '—'}</b></div>)}</div> : null)}
    </div>
    {c.subjects?.some((s: any) => s.remark) && <div style={{ marginTop: 10 }}><b className="small">Subject remarks</b>{c.subjects.filter((s: any) => s.remark).map((s: any, i: number) => <div key={i} className="small"><b>{s.subject}:</b> {s.remark}</div>)}</div>}
    {[['strengths', 'Strengths'], ['improve', 'Areas to improve'], ['comment', 'Class teacher\'s comment']].map(([k, l]) => c[k] ? <div key={k} style={{ marginTop: 8 }}><b className="small">{l}</b><div>{c[k]}</div></div> : null)}
  </>;
}

function DetailModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged?: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const d = useAsync<any>(() => api.get(`/progress-reports/${id}`), [id]);
  const [mode, setMode] = useState<'' | 'return' | 'correct'>('');
  const [text, setText] = useState('');
  const [comment, setComment] = useState('');
  const act = async (fn: () => Promise<any>, msg: string) => { try { await fn(); toast(msg); setMode(''); d.reload(); onChanged?.(); } catch (e) { toast(errorText(e), 'bad'); } };
  const r = d.data;
  return (
    <Modal wide title={r ? `${r.reportType === 'student' ? r.studentName : r.teacherName} — ${r.periodLabel}` : 'Progress report'} onClose={onClose}
      footer={r && <>
        <button className="btn" onClick={() => dl(id, toast)}><Icon name="i-download" size="sm" /> PDF</button>
        {can('progress.review') && r.status === 'submitted' && <><button className="btn" onClick={() => setMode('return')}>Return</button>
          <button className="btn primary" onClick={() => act(() => api.post('/progress-reports/review', { ids: [id], action: 'approve' }), r.reportType === 'student' ? 'Approved; student and guardians notified' : 'Approved')}>Approve</button></>}
        {can('progress.review') && r.status === 'approved' && <button className="btn" onClick={() => { setMode('correct'); setComment(r.content.comment ?? ''); }}>Correct</button>}
      </>}>
      {d.loading && !r ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : r && <>
        <div className="row" style={{ marginBottom: 10 }}>{stChip(r.status)}{r.sectionLabel && <span className="muted">{r.sectionLabel} · Roll {r.rollNo ?? '—'}</span>}
          <span className="right muted small">{r.version > 1 ? `Version ${r.version} · ` : ''}by {r.authorName}{r.approvedAt ? ` · approved ${fmtDate(r.approvedAt)} by ${r.approvedBy}` : ''}</span></div>
        {r.reviewComment && r.status === 'returned' && <div className="info warn"><Icon name="i-alert" /><span>Returned: {r.reviewComment}</span></div>}
        {r.correctionReason && <div className="info"><Icon name="i-info" /><span>Corrected: {r.correctionReason}</span></div>}
        <ReportBody d={r} />
        {r.history?.length > 1 && <details style={{ marginTop: 12 }}><summary className="small">History ({r.history.length} versions)</summary>
          <ul className="timeline">{r.history.map((h: any) => <li key={h.version}><div className="small">v{h.version} · {fmtDateTime(h.createdAt)}{h.reviewAction ? ` · ${h.reviewAction} by ${h.reviewedBy ?? '—'}` : ''}{h.reviewComment ? ` — ${h.reviewComment}` : ''}{h.correctionReason ? ` — correction: ${h.correctionReason}` : ''}</div></li>)}</ul></details>}
        {mode === 'return' && <div style={{ marginTop: 12 }}><Field label="What should the teacher change?" required full><textarea className="input" rows={2} value={text} onChange={e => setText(e.target.value)} /></Field>
          <button className="btn primary" disabled={!text.trim()} onClick={() => act(() => api.post('/progress-reports/review', { ids: [id], action: 'return', comment: text }), 'Returned to the teacher')}>Return report</button></div>}
        {mode === 'correct' && <div style={{ marginTop: 12 }}>
          {r.reportType === 'student' && <Field label="Class teacher's comment" full><textarea className="input" rows={2} value={comment} onChange={e => setComment(e.target.value)} /></Field>}
          <Field label="Reason for the correction (shown with the report)" required full><input className="input" value={text} onChange={e => setText(e.target.value)} /></Field>
          <button className="btn primary" disabled={text.trim().length < 5} onClick={() => act(() => api.post(`/progress-reports/${id}/correct`, { content: r.reportType === 'student' ? { ...r.content, comment } : r.content, reason: text }), 'Correction published; family notified')}>Publish correction</button></div>}
      </>}
    </Modal>
  );
}

// ------------------------------------------------------------- family view
function FamilyProgress() {
  const toast = useToast();
  const [sp] = useSearchParams();
  const { studentId, picker } = useChild();
  const d = useAsync<any>(() => (studentId ? api.get(`/students/${studentId}/progress-reports`) : Promise.resolve(null)), [studentId]);
  const [open, setOpen] = useState<string | null>(sp.get('report'));
  return (
    <>
      <PageHead title="Progress reports" sub="Reports appear here after the Principal approves them." />
      {picker}
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : !d.data?.reports.length ? <Empty text="No progress reports yet." icon="i-file" /> : <>
        {d.data.trend.length > 1 && <Card title="Progress over time">
          <div style={{ display: 'flex', gap: 18, alignItems: 'flex-end', height: 130 }}>{d.data.trend.map((t: any) => <div key={t.period} style={{ textAlign: 'center', flex: 1 }}>
            <div className="small"><b>{t.average ?? '—'}</b></div>
            <div style={{ height: `${t.average ? (t.average / t.max) * 90 : 2}px`, background: 'var(--accent)', borderRadius: 6, margin: '4px auto', width: 36 }} />
            <div className="muted small">{t.period}</div>{t.attendance != null && <div className="muted small">{t.attendance}% attendance</div>}</div>)}</div>
          <p className="muted small">Average rating across skills and behaviour (4 = {d.data.scale[0]}).</p>
        </Card>}
        <div className="stack" style={{ marginTop: 12 }}>{[...d.data.reports].reverse().map((r: any) => <div key={r.id} className="card"><div className="card-b">
          <div className="row"><b>{r.periodLabel}</b>{r.version > 1 && <span className="chip neutral">corrected</span>}<span className="muted small">approved {fmtDate(r.approvedAt)}</span>
            <div className="row right"><button className="btn sm" onClick={() => setOpen(r.id)}>View</button><button className="btn sm" onClick={() => dl(r.id, toast)}><Icon name="i-download" size="sm" /> PDF</button></div></div>
        </div></div>)}</div>
      </>}
      {open && <DetailModal id={open} onClose={() => setOpen(null)} />}
    </>
  );
}

// ------------------------------------------------------------- teacher view
function TeacherProgress() {
  const periods = useAsync<any[]>(() => api.get('/progress-periods'), []);
  const [sel, setSel] = useState<any>(null);
  useEffect(() => { if (periods.data?.length && !sel) setSel(periods.data.find(p => new Date(p.deadline) >= new Date(Date.now() - 86400_000)) ?? periods.data[0]); }, [periods.data]);
  return (
    <>
      <PageHead title="Progress reports" sub="Class teachers prepare student reports for their section; every teacher prepares a monthly work report. Reports go to the Principal for approval." />
      {periods.loading ? <Loading /> : periods.error ? <ErrorBox error={periods.error} /> : !periods.data?.length ? <Empty text="No report periods yet. The Principal or Admin opens them." /> : <>
        <div className="filterchips" style={{ marginBottom: 12 }}>{periods.data.map(p => <button key={p.id} className={`fchip ${sel?.id === p.id ? 'on' : ''}`} onClick={() => setSel(p)}>
          {p.label} · {p.reportType === 'student' ? 'students' : 'my work'} · due {fmtDate(p.deadline)}</button>)}</div>
        {sel && (sel.reportType === 'student' ? <StudentSheet period={sel} /> : <WorkReport period={sel} />)}
      </>}
    </>
  );
}

function StudentSheet({ period }: { period: any }) {
  const { me, can } = useAuth();
  const toast = useToast();
  const sections = useSections();
  const mine = (sections.data ?? []).filter(s => can('progress.review') || s.classTeacherId === me!.staffId);
  const [sectionId, setSectionId] = useState('');
  useEffect(() => { if (!sectionId && mine.length) setSectionId(mine[0].id); }, [mine.length]);
  const sheet = useAsync<any>(() => (sectionId ? api.get(`/progress-periods/${period.id}/sheet?sectionId=${sectionId}`) : Promise.resolve(null)), [period.id, sectionId]);
  const [edits, setEdits] = useState<Record<string, any>>({});
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [more, setMore] = useState<any>(null);
  const [view, setView] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setEdits({}); setPick(new Set()); }, [sheet.data]);
  if (sections.loading) return <Loading />;
  if (!mine.length) return <Empty text="You are not the class teacher of a section, so you have no student reports to prepare." />;
  const d = sheet.data;
  const t = d?.template ?? {};
  const content = (s: any) => edits[s.enrolmentId] ?? s.content ?? { skills: {}, behaviour: {}, subjects: (d?.subjects ?? []).map((x: any) => ({ subjectId: x.id, subject: x.name, remark: '' })) };
  const editable = (s: any) => !s.status || ['draft', 'returned'].includes(s.status);
  const set = (s: any, path: 'skills' | 'behaviour' | 'comment', key: string, v: string) => {
    const c = content(s);
    setEdits(e => ({ ...e, [s.enrolmentId]: path === 'comment' ? { ...c, comment: v } : { ...c, [path]: { ...c[path], [key]: v || null } } }));
  };
  const save = async () => {
    setBusy(true);
    try {
      const reports = Object.entries(edits).map(([enrolmentId, c]) => ({ enrolmentId, content: c }));
      if (reports.length) await api.put(`/progress-periods/${period.id}/sheet`, { sectionId, reports });
      toast(`Saved ${reports.length} draft(s)`); sheet.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  const submit = async () => {
    setBusy(true);
    try {
      if (Object.keys(edits).length) await api.put(`/progress-periods/${period.id}/sheet`, { sectionId, reports: Object.entries(edits).map(([enrolmentId, c]) => ({ enrolmentId, content: c })) });
      const fresh = await api.get(`/progress-periods/${period.id}/sheet?sectionId=${sectionId}`);
      const ids = fresh.students.filter((s: any) => pick.has(s.enrolmentId) && s.reportId && ['draft', 'returned'].includes(s.status)).map((s: any) => s.reportId);
      if (!ids.length) { toast('Select saved draft reports to submit', 'bad'); return; }
      const r = await api.post('/progress-reports/submit', { ids });
      toast(`${r.submitted} report(s) submitted for approval`); sheet.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  const abbr = (v?: string | null) => (v ? v.split(' ').map(w => w[0]).join('').toUpperCase() : '');
  return (
    <>
      <div className="toolbar">
        {mine.length > 1 && <select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section">{mine.map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select>}
        {d && <span className="muted small">{d.period.templateName} · {fmtDate(d.period.startsOn)} – {fmtDate(d.period.endsOn)} · deadline <b>{fmtDate(d.period.deadline)}</b></span>}
        <div className="row right"><button className="btn" disabled={busy || !Object.keys(edits).length} onClick={save}>Save drafts</button>
          <button className="btn primary" disabled={busy || !pick.size} onClick={submit}>Submit selected ({pick.size})</button></div>
      </div>
      {sheet.loading && !d ? <Loading /> : sheet.error ? <ErrorBox error={sheet.error} /> : d && (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th><input type="checkbox" aria-label="Select all" onChange={e => setPick(e.target.checked ? new Set(d.students.filter(editable).map((s: any) => s.enrolmentId)) : new Set())} /></th>
            <th>Student</th><th>Attendance</th>{[...(t.skills ?? []), ...(t.behaviour ?? [])].map((i: any) => <th key={i.code} className="small" title={i.label}>{i.label.split(' ')[0]}</th>)}<th>Comment</th><th>Status</th><th></th></tr></thead>
          <tbody>{d.students.map((s: any) => { const c = content(s); const ed = editable(s); return <tr key={s.enrolmentId} style={{ cursor: 'default', background: edits[s.enrolmentId] ? 'var(--accent-50)' : undefined }}>
            <td>{ed && <input type="checkbox" aria-label={`Select ${s.studentName}`} checked={pick.has(s.enrolmentId)} onChange={e => setPick(p => { const n = new Set(p); e.target.checked ? n.add(s.enrolmentId) : n.delete(s.enrolmentId); return n; })} />}</td>
            <td><b className="small">{s.studentName}</b><div className="muted small">Roll {s.rollNo ?? '—'}</div></td>
            <td className="small">{s.auto.attendance.percentage ?? '—'}%</td>
            {(['skills', 'behaviour'] as const).flatMap(g => (t[g] ?? []).map((i: any) => <td key={i.code}>
              {ed ? <select className="input" style={{ padding: '2px 4px', fontSize: 12, width: 58 }} value={c[g]?.[i.code] ?? ''} onChange={e => set(s, g, i.code, e.target.value)} aria-label={`${i.label} for ${s.studentName}`}>
                <option value="">–</option>{(t.scale ?? []).map((v: string) => <option key={v} value={v}>{abbr(v)}</option>)}</select> : <span className="small">{abbr(c[g]?.[i.code])}</span>}</td>))}
            <td>{ed ? <input className="input" style={{ minWidth: 160 }} value={c.comment ?? ''} onChange={e => set(s, 'comment', '', e.target.value)} maxLength={600} aria-label={`Comment for ${s.studentName}`} /> : <span className="small">{c.comment}</span>}</td>
            <td>{stChip(s.status)}{s.status === 'returned' && <div className="small" style={{ color: 'var(--danger)' }}>{s.reviewComment}</div>}</td>
            <td><div className="row">{ed && <button className="btn sm ghost" onClick={() => setMore(s)}>More</button>}{s.reportId && <button className="btn sm ghost" onClick={() => setView(s.reportId)}>View</button>}</div></td>
          </tr>; })}</tbody>
        </table></div>
          <div className="card-b muted small">Scale: {(t.scale ?? []).map((v: string) => `${abbr(v)} = ${v}`).join(' · ')}. Attendance is filled in automatically. Use “More” for subject remarks, strengths and areas to improve.</div></div>
      )}
      {more && <MoreModal s={more} c={content(more)} subjects={d.subjects} onClose={() => setMore(null)} onSave={c => { setEdits(e => ({ ...e, [more.enrolmentId]: c })); setMore(null); }} />}
      {view && <DetailModal id={view} onClose={() => setView(null)} />}
    </>
  );
}

function MoreModal({ s, c, subjects, onClose, onSave }: { s: any; c: any; subjects: any[]; onClose: () => void; onSave: (c: any) => void }) {
  const [v, setV] = useState(() => ({ ...c, subjects: subjects.map(sb => ({ subjectId: sb.id, subject: sb.name, remark: c.subjects?.find((x: any) => x.subjectId === sb.id || x.subject === sb.name)?.remark ?? '' })) }));
  return (
    <Modal wide title={`${s.studentName} — remarks`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={() => onSave(v)}>Keep changes</button></>}>
      <div className="form-grid">
        {v.subjects.map((sb: any, i: number) => <Field key={sb.subjectId} label={sb.subject}><input className="input" value={sb.remark} maxLength={300}
          onChange={e => setV({ ...v, subjects: v.subjects.map((x: any, j: number) => (j === i ? { ...x, remark: e.target.value } : x)) })} /></Field>)}
        <Field label="Strengths" full><textarea className="input" rows={2} value={v.strengths ?? ''} onChange={e => setV({ ...v, strengths: e.target.value })} maxLength={600} /></Field>
        <Field label="Areas to improve" full><textarea className="input" rows={2} value={v.improve ?? ''} onChange={e => setV({ ...v, improve: e.target.value })} maxLength={600} /></Field>
      </div>
      <p className="muted small">Remember to press “Save drafts” on the sheet.</p>
    </Modal>
  );
}

function WorkReport({ period, staffId }: { period: any; staffId?: string }) {
  const toast = useToast();
  const d = useAsync<any>(() => api.get(`/progress-periods/${period.id}/work-report${qs({ staffId })}`), [period.id, staffId]);
  const [fields, setFields] = useState<Record<string, string>>({});
  useEffect(() => { if (d.data) setFields(d.data.report?.content?.fields ?? {}); }, [d.data]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} />;
  const r = d.data.report;
  const editable = !r || ['draft', 'returned'].includes(r.status);
  const save = async (submit: boolean) => {
    try {
      const s = await api.put(`/progress-periods/${period.id}/work-report`, { fields });
      if (submit) await api.post('/progress-reports/submit', { ids: [s.id] });
      toast(submit ? 'Submitted to the Principal' : 'Draft saved'); d.reload();
    } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Card title={<>Work report — {d.data.period.label} {stChip(r?.status)}</>} right={editable && !staffId && <div className="row"><button className="btn sm" onClick={() => save(false)}>Save draft</button><button className="btn sm primary" onClick={() => save(true)}>Submit</button></div>}>
      {r?.status === 'returned' && <div className="info warn"><Icon name="i-alert" /><span>Returned: {r.reviewComment}</span></div>}
      <ReportBody d={{ reportType: 'teacher_work', template: d.data.template, content: { ...(r?.content ?? {}), auto: r?.content?.auto ?? d.data.auto, fields: editable ? {} : r?.content?.fields } }} />
      {editable && !staffId && <div className="form-grid">{(d.data.template.fields ?? []).map((f: any) => <Field key={f.code} label={f.label} full>
        <textarea className="input" rows={2} maxLength={1500} value={fields[f.code] ?? ''} onChange={e => setFields({ ...fields, [f.code]: e.target.value })} /></Field>)}</div>}
      <p className="muted small">Classes, planners, homework and online lectures are counted automatically for {fmtDate(d.data.period.startsOn)} – {fmtDate(d.data.period.endsOn)} and saved when you submit.</p>
    </Card>
  );
}

// ------------------------------------------------------------- reviewer view
function ReviewerProgress() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'queue' | 'tracker' | 'write' | 'setup'>('queue');
  return (
    <>
      <PageHead title="Progress reports" sub="Approve or return reports. Student reports become visible to the student and guardians only after approval." />
      <Tabs value={tab} onChange={setTab} tabs={[['queue', 'To review'], ['tracker', 'Completion'], ...(can('progress.write') ? [['write', 'Prepare'] as ['write', string]] : []), ['setup', 'Periods & templates']]} />
      <div style={{ marginTop: 14 }}>
        {tab === 'queue' && <Queue />}
        {tab === 'tracker' && <Tracker />}
        {tab === 'write' && <TeacherProgress />}
        {tab === 'setup' && <Setup />}
      </div>
    </>
  );
}

function Queue() {
  const toast = useToast();
  const periods = useAsync<any[]>(() => api.get('/progress-periods'), []);
  const [f, setF] = useState({ periodId: '', status: 'submitted' });
  const list = useAsync<any[]>(() => api.get(`/progress-reports${qs(f)}`), [f.periodId, f.status]);
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => setPick(new Set()), [list.data]);
  return (
    <>
      <div className="toolbar">
        <select className="input" value={f.periodId} onChange={e => setF({ ...f, periodId: e.target.value })} aria-label="Period"><option value="">All periods</option>{(periods.data ?? []).map(p => <option key={p.id} value={p.id}>{p.label} ({p.reportType === 'student' ? 'students' : 'teachers'})</option>)}</select>
        <select className="input" value={f.status} onChange={e => setF({ ...f, status: e.target.value })} aria-label="Status"><option value="submitted">Waiting for approval</option><option value="returned">Returned</option><option value="approved">Approved</option><option value="draft">Draft</option><option value="">All</option></select>
        {f.status === 'submitted' && <button className="btn primary right" disabled={!pick.size} onClick={() => setConfirm(true)}>Approve selected ({pick.size})</button>}
      </div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="Nothing here." icon="i-check" /> : (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr>{f.status === 'submitted' && <th><input type="checkbox" aria-label="Select all" onChange={e => setPick(e.target.checked ? new Set(list.data!.map(r => r.id)) : new Set())} /></th>}
            <th>Report</th><th>Period</th><th>Prepared by</th><th>Submitted</th><th>Status</th></tr></thead>
          <tbody>{list.data.map(r => <tr key={r.id} onClick={() => setOpen(r.id)}>
            {f.status === 'submitted' && <td onClick={e => e.stopPropagation()}><input type="checkbox" aria-label="Select" checked={pick.has(r.id)} onChange={e => setPick(p => { const n = new Set(p); e.target.checked ? n.add(r.id) : n.delete(r.id); return n; })} /></td>}
            <td><b>{r.reportType === 'student' ? r.studentName : r.teacherName}</b><div className="muted small">{r.reportType === 'student' ? `${r.sectionLabel} · Roll ${r.rollNo ?? '—'}` : 'Teacher work report'}</div></td>
            <td className="small">{r.periodLabel}</td><td className="small">{r.authorName}</td><td className="small">{r.submittedAt ? fmtDateTime(r.submittedAt) : '—'}</td><td>{stChip(r.status)}{r.version > 1 && <span className="muted small"> v{r.version}</span>}</td></tr>)}</tbody>
        </table></div></div>
      )}
      {open && <DetailModal id={open} onClose={() => setOpen(null)} onChanged={list.reload} />}
      {confirm && <Confirm title={`Approve ${pick.size} report(s)?`} confirmLabel="Approve" text="Approved student reports are locked and sent to the student and guardians." onClose={() => setConfirm(false)}
        onConfirm={async () => { const r = await api.post('/progress-reports/review', { ids: [...pick], action: 'approve' }); toast(`${r.reviewed} approved`); list.reload(); }} />}
    </>
  );
}

function Tracker() {
  const periods = useAsync<any[]>(() => api.get('/progress-periods'), []);
  const [pid, setPid] = useState('');
  useEffect(() => { if (!pid && periods.data?.length) setPid(periods.data[0].id); }, [periods.data]);
  const t = useAsync<any>(() => (pid ? api.get(`/progress-periods/${pid}/tracker`) : Promise.resolve(null)), [pid]);
  return (
    <>
      <div className="toolbar"><select className="input" value={pid} onChange={e => setPid(e.target.value)} aria-label="Period">{(periods.data ?? []).map(p => <option key={p.id} value={p.id}>{p.label} ({p.reportType === 'student' ? 'students' : 'teachers'})</option>)}</select>
        {t.data && <span className="muted small">Deadline {fmtDate(t.data.period.deadline)} · reminders go 3 days and 1 day before</span>}</div>
      {t.loading && !t.data ? <Loading /> : t.error ? <ErrorBox error={t.error} /> : t.data && <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        {t.data.period.reportType === 'student' ? <>
          <thead><tr><th>Section</th><th>Class teacher</th><th>Students</th><th>Draft</th><th>Submitted</th><th>Approved</th><th style={{ minWidth: 160 }}>Progress</th></tr></thead>
          <tbody>{t.data.rows.map((r: any) => <tr key={r.sectionId} style={{ cursor: 'default' }}><td><b>{r.label}</b></td><td className="small">{r.classTeacher ?? '—'}</td><td>{r.students}</td><td>{r.draft}</td><td>{r.submitted}</td><td>{r.approved}</td>
            <td><div className="bar"><span style={{ width: `${r.students ? Math.round(((r.approved + r.submitted) / r.students) * 100) : 0}%` }} /></div></td></tr>)}</tbody>
        </> : <>
          <thead><tr><th>Teacher</th><th>Status</th><th>Submitted</th></tr></thead>
          <tbody>{t.data.rows.map((r: any) => <tr key={r.staffId} style={{ cursor: 'default' }}><td><b>{r.label}</b></td><td>{stChip(r.status)}</td><td className="small">{r.submittedAt ? fmtDateTime(r.submittedAt) : '—'}</td></tr>)}</tbody>
        </>}
      </table></div></div>}
    </>
  );
}

function Setup() {
  const toast = useToast();
  const periods = useAsync<any[]>(() => api.get('/progress-periods'), []);
  const templates = useAsync<any[]>(() => api.get('/progress-templates'), []);
  const [p, setP] = useState({ reportType: 'student', label: '', templateCode: 'STUDENT_TERM', startsOn: '', endsOn: '', deadline: '' });
  const [edit, setEdit] = useState<any>(null);
  return (
    <div className="grid g2">
      <Card title="Report periods">
        <div className="stack small">{(periods.data ?? []).map(x => <div key={x.id} className="row"><b>{x.label}</b><span className="muted">{x.reportType === 'student' ? 'Students' : 'Teachers'} · {fmtDate(x.startsOn)}–{fmtDate(x.endsOn)} · due {fmtDate(x.deadline)}</span>
          <span className="right">{x.approved} approved · {x.submitted} waiting</span></div>)}</div>
        <h4 style={{ margin: '14px 0 6px' }}>Open a new period</h4>
        <div className="form-grid">
          <Field label="Type"><select className="input" value={p.reportType} onChange={e => setP({ ...p, reportType: e.target.value, templateCode: e.target.value === 'student' ? 'STUDENT_TERM' : 'TEACHER_MONTH' })}><option value="student">Student progress</option><option value="teacher_work">Teacher work</option></select></Field>
          <Field label="Template"><select className="input" value={p.templateCode} onChange={e => setP({ ...p, templateCode: e.target.value })}>{(templates.data ?? []).filter(t => t.reportType === p.reportType).map(t => <option key={t.code} value={t.code}>{t.name}</option>)}</select></Field>
          <Field label="Label" full><input className="input" value={p.label} onChange={e => setP({ ...p, label: e.target.value })} placeholder="e.g. 2026-27 Term 2 or December 2026" /></Field>
          <Field label="From"><input type="date" className="input" value={p.startsOn} onChange={e => setP({ ...p, startsOn: e.target.value })} /></Field>
          <Field label="To"><input type="date" className="input" value={p.endsOn} onChange={e => setP({ ...p, endsOn: e.target.value })} /></Field>
          <Field label="Deadline"><input type="date" className="input" value={p.deadline} onChange={e => setP({ ...p, deadline: e.target.value })} /></Field>
        </div>
        <button className="btn primary" onClick={async () => { try { await api.post('/progress-periods', p); toast('Period opened; teachers will see it'); periods.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}>Open period</button>
      </Card>
      <Card title="Templates">
        {(templates.data ?? []).map(t => <div key={t.code} className="setrow"><div><b>{t.name}</b><div className="muted small">{t.reportType === 'student'
          ? `${t.config.skills?.length ?? 0} skills · ${t.config.behaviour?.length ?? 0} behaviour · scale ${t.config.scale?.join(' / ')}` : `${t.config.fields?.length ?? 0} fields`}</div></div>
          <button className="btn sm" onClick={() => setEdit(t)}>Edit</button></div>)}
      </Card>
      {edit && <TemplateModal t={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); toast('Template saved'); templates.reload(); }} />}
    </div>
  );
}

function TemplateModal({ t, onClose, onDone }: { t: any; onClose: () => void; onDone: () => void }) {
  const lines = (items?: any[]) => (items ?? []).map(i => i.label).join('\n');
  const [name, setName] = useState(t.name);
  const [scale, setScale] = useState((t.config.scale ?? []).join(', '));
  const [skills, setSkills] = useState(lines(t.config.skills));
  const [behaviour, setBehaviour] = useState(lines(t.config.behaviour));
  const [fields, setFields] = useState(lines(t.config.fields));
  const [subjectRemarks, setSubjectRemarks] = useState(!!t.config.subjectRemarks);
  const [err, setErr] = useState<string | null>(null);
  const toItems = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean).map(label => ({ code: label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'item', label }));
  const save = async () => {
    setErr(null);
    const config = t.reportType === 'student' ? { scale: scale.split(',').map((x: string) => x.trim()).filter(Boolean), skills: toItems(skills), behaviour: toItems(behaviour), subjectRemarks } : { fields: toItems(fields) };
    try { await api.put(`/progress-templates/${t.code}`, { name, reportType: t.reportType, config, active: true }); onDone(); } catch (e) { setErr(errorText(e)); }
  };
  return (
    <Modal title={`Template — ${t.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save}>Save</button></>}>
      <Field label="Name" full><input className="input" value={name} onChange={e => setName(e.target.value)} /></Field>
      {t.reportType === 'student' ? <>
        <Field label="Rating scale (best first, comma separated)" full><input className="input" value={scale} onChange={e => setScale(e.target.value)} /></Field>
        <Field label="Skills (one per line)" full><textarea className="input" rows={4} value={skills} onChange={e => setSkills(e.target.value)} /></Field>
        <Field label="Behaviour (one per line)" full><textarea className="input" rows={3} value={behaviour} onChange={e => setBehaviour(e.target.value)} /></Field>
        <label className="small"><input type="checkbox" checked={subjectRemarks} onChange={e => setSubjectRemarks(e.target.checked)} /> Subject remarks</label>
      </> : <Field label="Fields (one per line)" full><textarea className="input" rows={4} value={fields} onChange={e => setFields(e.target.value)} /></Field>}
      <p className="muted small">Changes apply to reports prepared from now on.</p>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}
