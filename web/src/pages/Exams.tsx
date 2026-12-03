import { useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, download, qs } from '../api';
import { useAuth } from '../auth';
import { useChild, useClasses, useSections, useSubjects } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';
import { rs } from './Fees';

const EXAM_CHIP: Record<string, [string, string]> = { setup: ['neutral', 'Setup'], marks_entry: ['warn', 'Marks entry'], review: ['', 'In review'], published: ['ok', 'Published'] };
const examChip = (s: string) => { const [c, l] = EXAM_CHIP[s] ?? ['neutral', s]; return <span className={`chip ${c}`} style={c === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{l}</span>; };
const TYPE: Record<string, string> = { monthly: 'Monthly test', mid_term: 'Mid term', final: 'Final', other: 'Other' };
const dl = (path: string, name: string, toast: (m: string, k?: 'ok' | 'bad') => void) => download(path, name).catch(e => toast(errorText(e), 'bad'));
const pct = (v: any) => `${Number(v).toFixed(Number(v) % 1 ? 2 : 0)}%`;
const progress = (done: number, total: number) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><div className="bar" style={{ flex: 1, minWidth: 60 }}><span style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }} /></div><span className="small muted">{done}/{total}</span></div>);

// ================================================================ exams list
export function ExamsPage() {
  const { can } = useAuth();
  const nav = useNavigate();
  const list = useAsync<any[]>(() => api.get('/exams'), []);
  const [add, setAdd] = useState(false);
  const toast = useToast();
  return (
    <>
      <PageHead title="Exams & results" sub="Set up exams, follow marks entry, review and publish results."
        actions={<>
          {can('results.release', 'fees.manage') && <Link className="btn" to="/results/holds"><Icon name="i-lock" size="sm" /> Held results</Link>}
          {can('exams.manage') && <button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> New exam</button>}
        </>} />
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No exams yet." icon="i-award" /> : (
        <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Exam</th><th>Type</th><th>Dates</th><th>Status</th><th>Marks submitted</th><th>Published</th></tr></thead>
          <tbody>{list.data.map(e => <tr key={e.id} onClick={() => nav(`/exams/${e.id}`)}>
            <td><b>{e.name}</b><div className="muted small">{e.sessionName}</div></td><td>{TYPE[e.examType] ?? e.examType}</td>
            <td className="small">{e.startsOn ? `${fmtDate(e.startsOn)}${e.endsOn && e.endsOn !== e.startsOn ? ` – ${fmtDate(e.endsOn)}` : ''}` : '—'}</td>
            <td>{examChip(e.status)}</td><td style={{ minWidth: 150 }}>{e.subjects ? progress(Number(e.marksSubmitted), Number(e.marksExpected) || 0) : <span className="muted small">No subjects</span>}</td>
            <td className="small">{e.publishedAt ? fmtDateTime(e.publishedAt) : '—'}</td></tr>)}</tbody>
        </table></div></div>
      )}
      {can('exams.manage', 'results.publish') && <div style={{ marginTop: 16 }}><GradingBands /></div>}
      {add && <ExamModal onClose={() => setAdd(false)} onDone={id => { setAdd(false); toast('Exam created'); nav(`/exams/${id}`); }} />}
    </>
  );
}

function ExamModal({ exam, onClose, onDone }: { exam?: any; onClose: () => void; onDone: (id: string) => void }) {
  const f = useForm({ name: exam?.name ?? '', examType: exam?.examType ?? 'monthly', startsOn: exam?.startsOn ?? '', endsOn: exam?.endsOn ?? '', weightage: exam ? String(Number(exam.weightage)) : '100' });
  const save = () => f.submit(async () => {
    const body: any = { name: f.values.name, startsOn: f.values.startsOn, endsOn: f.values.endsOn, weightage: Number(f.values.weightage) };
    if (exam) { await api.patch(`/exams/${exam.id}`, body); onDone(exam.id); }
    else { const r = await api.post('/exams', { ...body, examType: f.values.examType }); onDone(r.id); }
  });
  return (
    <Modal title={exam ? 'Edit exam' : 'New exam'} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Save</button></>}>
      <div className="form-grid">
        <Field label="Name" required error={f.errors.name} full><input {...f.bind('name')} maxLength={80} placeholder="e.g. Second Term 2026" /></Field>
        {!exam && <Field label="Type" required><select {...f.bind('examType')}>{Object.entries(TYPE).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>}
        <Field label="Weightage %" error={f.errors.weightage}><input type="number" min={0} max={100} {...f.bind('weightage')} /></Field>
        <Field label="Starts on" error={f.errors.startsOn}><input type="date" {...f.bind('startsOn')} /></Field>
        <Field label="Ends on" error={f.errors.endsOn}><input type="date" {...f.bind('endsOn')} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function GradingBands() {
  const { can } = useAuth();
  const toast = useToast();
  const b = useAsync<any[]>(() => api.get('/grading-bands'), []);
  const [rows, setRows] = useState<any[] | null>(null);
  useEffect(() => { if (b.data) setRows(b.data.map(x => ({ ...x, minPercent: Number(x.minPercent), maxPercent: Number(x.maxPercent) }))); }, [b.data]);
  const edit = can('exams.manage');
  const save = async () => { try { await api.put('/grading-bands', { bands: rows }); toast('Grading bands saved'); b.reload(); } catch (e) { toast(errorText(e), 'bad'); } };
  const set = (i: number, k: string, v: any) => setRows(r => r!.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  return (
    <Card title="Grading bands" right={edit && rows && <div className="row"><button className="btn sm" onClick={() => setRows([...rows, { grade: '', minPercent: 0, maxPercent: 0, isPass: true }])}>Add band</button><button className="btn sm primary" onClick={save}>Save</button></div>}>
      {!rows ? (b.error ? <ErrorBox error={b.error} /> : <Loading />) : <div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Grade</th><th>From %</th><th>To %</th><th>Pass</th>{edit && <th></th>}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i} style={{ cursor: 'default' }}>
          <td>{edit ? <input className="input marks-in" value={r.grade} maxLength={4} onChange={e => set(i, 'grade', e.target.value)} aria-label="Grade" /> : <b>{r.grade}</b>}</td>
          <td>{edit ? <input className="input marks-in" type="number" value={r.minPercent} onChange={e => set(i, 'minPercent', Number(e.target.value))} aria-label="From percent" /> : r.minPercent}</td>
          <td>{edit ? <input className="input marks-in" type="number" value={r.maxPercent} onChange={e => set(i, 'maxPercent', Number(e.target.value))} aria-label="To percent" /> : r.maxPercent}</td>
          <td>{edit ? <input type="checkbox" checked={r.isPass} onChange={e => set(i, 'isPass', e.target.checked)} aria-label="Pass grade" /> : r.isPass ? 'Yes' : 'No'}</td>
          {edit && <td><button className="icon-btn" aria-label="Remove band" onClick={() => setRows(rows.filter((_, j) => j !== i))}><Icon name="i-x" size="sm" /></button></td>}
        </tr>)}</tbody></table></div>}
      <p className="muted small">A student who fails any subject gets the lowest failing grade, whatever the percentage.</p>
    </Card>
  );
}

// ============================================================== exam detail
type DetailTab = 'subjects' | 'review' | 'results' | 'analytics' | 'print';
export function ExamDetail() {
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const exams = useAsync<any[]>(() => api.get('/exams'), [id]);
  const ex = exams.data?.find(e => e.id === id);
  const [tab, setTab] = useState<DetailTab>('subjects');
  const [edit, setEdit] = useState(false);
  const [confirm, setConfirm] = useState<'' | 'open' | 'review' | 'publish' | 'republish'>('');
  const [reason, setReason] = useState('');
  useEffect(() => { if (ex?.status === 'published') setTab(t => (t === 'subjects' ? 'results' : t)); }, [ex?.status]);
  if (exams.loading && !exams.data) return <Loading />;
  if (exams.error) return <ErrorBox error={exams.error} />;
  if (!ex) return <Empty text="Exam not found." />;
  const manage = can('exams.manage'), publisher = can('results.publish');
  const tabs: [DetailTab, string][] = [['subjects', 'Subjects & marks'], ...(publisher || manage ? [['review', 'Review'] as [DetailTab, string]] : []),
    ...(ex.status === 'published' ? [['results', 'Results'], ['analytics', 'Analytics']] as [DetailTab, string][] : []), ['print', 'Date sheet & cards']];
  const setStatus = async (status: string) => { await api.patch(`/exams/${ex.id}`, { status }); toast(status === 'marks_entry' ? 'Marks entry opened; teachers notified' : 'Sent for review'); exams.reload(); };
  return (
    <>
      <PageHead title={ex.name} crumbs={<><Link to="/exams">Exams</Link> / {ex.name}</>}
        sub={<>{TYPE[ex.examType]} · {ex.sessionName}{ex.startsOn ? ` · ${fmtDate(ex.startsOn)}${ex.endsOn && ex.endsOn !== ex.startsOn ? ` – ${fmtDate(ex.endsOn)}` : ''}` : ''} · {examChip(ex.status)}</>}
        actions={<>
          {manage && ex.status !== 'published' && <button className="btn" onClick={() => setEdit(true)}><Icon name="i-pen" size="sm" /> Edit</button>}
          {manage && ex.status === 'setup' && <button className="btn primary" onClick={() => setConfirm('open')}>Open marks entry</button>}
          {(manage || publisher) && ex.status === 'marks_entry' && <button className="btn" onClick={() => setConfirm('review')}>Send for review</button>}
          {publisher && ['marks_entry', 'review'].includes(ex.status) && <button className="btn primary" onClick={() => setConfirm('publish')}>Publish results</button>}
          {publisher && ex.status === 'published' && <button className="btn" onClick={() => setConfirm('republish')}>Publish correction</button>}
        </>} />
      <Tabs value={tab} onChange={setTab} tabs={tabs} />
      <div style={{ marginTop: 16 }}>
        {tab === 'subjects' && <SubjectsTab exam={ex} onChanged={exams.reload} />}
        {tab === 'review' && <ReviewTab exam={ex} />}
        {tab === 'results' && <ResultsTab exam={ex} />}
        {tab === 'analytics' && <AnalyticsTab exam={ex} />}
        {tab === 'print' && <PrintTab exam={ex} />}
      </div>
      {edit && <ExamModal exam={ex} onClose={() => setEdit(false)} onDone={() => { setEdit(false); exams.reload(); }} />}
      {confirm === 'open' && <Confirm title="Open marks entry?" text="Subject teachers are notified and can enter marks for their own sections." onClose={() => setConfirm('')} onConfirm={() => setStatus('marks_entry')} />}
      {confirm === 'review' && <Confirm title="Send for review?" text="The Principal reviews completeness and anomalies before publishing." onClose={() => setConfirm('')} onConfirm={() => setStatus('review')} />}
      {confirm === 'publish' && <Confirm title={`Publish ${ex.name}?`} confirmLabel="Publish"
        text="All marks must be submitted. Results become visible to parents and students, except where fees are overdue — those results are held and the family sees the fee notice instead."
        onClose={() => setConfirm('')} onConfirm={async () => { const r = await api.post(`/exams/${ex.id}/publish`); toast(`Published ${r.published} results${r.held ? `; ${r.held} held for unpaid fees` : ''}`); exams.reload(); setTab('results'); }} />}
      {confirm === 'republish' && <Confirm title="Publish a correction" confirmLabel="Publish correction" onClose={() => { setConfirm(''); setReason(''); }}
        onConfirm={async () => { const r = await api.post(`/exams/${ex.id}/republish`, { reason }); toast(`Correction published — ${r.changed} result(s) changed`); exams.reload(); }}>
        <p className="muted small">Return the affected subject's marks first, let the teacher fix and resubmit them, then publish. Results are saved as a new version and families are told what changed.</p>
        <Field label="Reason for the correction" required full><textarea className="input" rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></Field>
      </Confirm>}
    </>
  );
  void nav;
}

function SubjectsTab({ exam, onChanged }: { exam: any; onChanged: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const subs = useAsync<any[]>(() => api.get(`/exams/${exam.id}/subjects`), [exam.id, exam.status]);
  const [add, setAdd] = useState(false);
  const [ret, setRet] = useState<any>(null);
  const [del, setDel] = useState<any>(null);
  const bySection = useMemo(() => {
    const m = new Map<string, any[]>();
    for (const s of subs.data ?? []) m.set(s.sectionLabel, [...(m.get(s.sectionLabel) ?? []), s]);
    return [...m.entries()];
  }, [subs.data]);
  const manage = can('exams.manage') && exam.status !== 'published';
  return (
    <>
      {manage && <div className="toolbar"><button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> Add subjects</button></div>}
      {subs.loading && !subs.data ? <Loading /> : subs.error ? <ErrorBox error={subs.error} /> : !bySection.length ? <Empty text="No subjects added to this exam yet." icon="i-book" /> : (
        <div className="stack">{bySection.map(([label, rows]) => <Card key={label} title={label} pad={false}>
          <div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>Subject</th><th>Teacher</th><th>Date</th><th>Max / pass</th><th>Entered</th><th>Submitted</th><th></th></tr></thead>
            <tbody>{rows.map(s => <tr key={s.id} onClick={() => nav(`/marks/${s.id}`)}>
              <td><b>{s.subjectName}</b></td><td className="small">{s.teacherName ?? '—'}</td><td className="small">{fmtDate(s.examDate)}</td>
              <td className="small">{Number(s.maxMarks)} / {Number(s.passMarks)}</td><td style={{ minWidth: 120 }}>{progress(s.entered, s.students)}</td>
              <td>{s.submitted >= s.students && s.students ? <span className="chip ok">Submitted</span> : s.submitted ? <span className="chip warn" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>Partly</span> : <span className="chip neutral">Not yet</span>}</td>
              <td onClick={e => e.stopPropagation()}><div className="row" style={{ justifyContent: 'flex-end' }}>
                {can('results.publish') && s.submitted > 0 && <button className="btn sm ghost" onClick={() => setRet(s)}>Return</button>}
                {manage && s.entered === 0 && <button className="icon-btn" aria-label="Remove subject" onClick={() => setDel(s)}><Icon name="i-x" size="sm" /></button>}
              </div></td></tr>)}</tbody>
          </table></div></Card>)}</div>
      )}
      {add && <AddSubjectsModal exam={exam} onClose={() => setAdd(false)} onDone={n => { setAdd(false); toast(`${n} exam subjects added`); subs.reload(); onChanged(); }} />}
      {ret && <ReturnModal s={ret} onClose={() => setRet(null)} onDone={() => { setRet(null); toast('Marks returned to the teacher'); subs.reload(); onChanged(); }} />}
      {del && <Confirm title={`Remove ${del.subjectName} (${del.sectionLabel})?`} danger confirmLabel="Remove" onClose={() => setDel(null)}
        onConfirm={async () => { await api.del(`/exam-subjects/${del.id}`); subs.reload(); onChanged(); }} />}
    </>
  );
}

function AddSubjectsModal({ exam, onClose, onDone }: { exam: any; onClose: () => void; onDone: (n: number) => void }) {
  const classes = useClasses();
  const subjects = useSubjects();
  const [classIds, setClassIds] = useState<string[]>([]);
  const [rows, setRows] = useState<Record<string, { on: boolean; maxMarks: string; passMarks: string; examDate: string }>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const row = (id: string) => rows[id] ?? { on: false, maxMarks: '100', passMarks: '40', examDate: exam.startsOn ?? '' };
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const picked = Object.entries(rows).filter(([, r]) => r.on).map(([subjectId, r]) => ({ subjectId, maxMarks: Number(r.maxMarks), passMarks: Number(r.passMarks), examDate: r.examDate || null }));
      const r = await api.post(`/exams/${exam.id}/subjects`, { classIds, subjects: picked });
      onDone(r.saved);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal wide title="Add subjects" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !classIds.length} onClick={save}>Add</button></>}>
      <Field label="Classes (all their sections)" full><div className="filterchips">{(classes.data ?? []).map(c => <button key={c.id} className={`fchip ${classIds.includes(c.id) ? 'on' : ''}`}
        onClick={() => setClassIds(x => (x.includes(c.id) ? x.filter(y => y !== c.id) : [...x, c.id]))}>{c.name}</button>)}</div></Field>
      <table className="tbl" style={{ marginTop: 10 }}><thead><tr><th></th><th>Subject</th><th>Max marks</th><th>Pass marks</th><th>Paper date</th></tr></thead>
        <tbody>{(subjects.data ?? []).map(s => { const r = row(s.id); const set = (k: string, v: any) => setRows(x => ({ ...x, [s.id]: { ...r, [k]: v } })); return <tr key={s.id} style={{ cursor: 'default' }}>
          <td><input type="checkbox" checked={r.on} onChange={e => set('on', e.target.checked)} aria-label={s.name} /></td><td>{s.name}</td>
          <td><input className="input marks-in" type="number" value={r.maxMarks} onChange={e => set('maxMarks', e.target.value)} aria-label="Max marks" /></td>
          <td><input className="input marks-in" type="number" value={r.passMarks} onChange={e => set('passMarks', e.target.value)} aria-label="Pass marks" /></td>
          <td><input className="input" type="date" value={r.examDate} onChange={e => set('examDate', e.target.value)} aria-label="Paper date" /></td></tr>; })}</tbody></table>
      <p className="muted small">Only subjects taught in a section (per teacher assignments) are added to it.</p>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function ReturnModal({ s, onClose, onDone }: { s: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`Return marks — ${s.subjectName}, ${s.sectionLabel}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={async () => { try { await api.post(`/exam-subjects/${s.id}/return`, { reason }); onDone(); } catch (e) { setErr(errorText(e)); } }}>Return to teacher</button></>}>
      <p className="muted small">{s.teacherName ?? 'The teacher'} is notified and can edit and resubmit.</p>
      <Field label="What needs fixing?" required full><textarea className="input" rows={3} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function ReviewTab({ exam }: { exam: any }) {
  const sections = useSections();
  const [sectionId, setSectionId] = useState('');
  const r = useAsync<any>(() => api.get(`/exams/${exam.id}/review${qs({ sectionId })}`), [exam.id, sectionId, exam.status]);
  const secLabel = (id: string) => sections.data?.find(s => s.id === id)?.label ?? '';
  return (
    <>
      <div className="toolbar"><select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section"><option value="">All sections</option>{(sections.data ?? []).map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select></div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} /> : <>
        {r.data.ready ? <div className="info ok"><Icon name="i-check" /><span>All marks are submitted — ready to publish.</span></div>
          : <div className="info warn"><Icon name="i-alert" /><span>Not ready: some marks are still missing.</span></div>}
        {r.data.anomalies.length > 0 && <Card title={`Check before publishing (${r.data.anomalies.length})`}><ul className="small" style={{ margin: 0, paddingInlineStart: 18 }}>{r.data.anomalies.map((a: string, i: number) => <li key={i}>{a}</li>)}</ul></Card>}
        <div style={{ marginTop: 12 }}><Card title="Result preview" pad={false}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Pos.</th><th>Student</th><th>Section</th><th style={{ textAlign: 'right' }}>Total</th><th style={{ textAlign: 'right' }}>%</th><th>Grade</th><th>Result</th></tr></thead>
          <tbody>{r.data.preview.map((p: any) => <tr key={p.enrolmentId} style={{ cursor: 'default' }}>
            <td>{p.position}</td><td>{p.studentName}<div className="muted small">Roll {p.rollNo ?? '—'}</div></td><td className="small">{secLabel(p.sectionId)}</td>
            <td style={{ textAlign: 'right' }}>{p.total} / {p.maxTotal}</td><td style={{ textAlign: 'right' }}>{pct(p.percentage)}</td><td><b>{p.grade}</b></td>
            <td>{p.passed ? <span className="chip ok">Pass</span> : <span className="chip bad">Fail</span>}</td></tr>)}</tbody>
        </table></div></Card></div>
      </>}
    </>
  );
}

function ResultsTab({ exam }: { exam: any }) {
  const toast = useToast();
  const nav = useNavigate();
  const sections = useSections();
  const [sectionId, setSectionId] = useState('');
  const r = useAsync<any[]>(() => api.get(`/exams/${exam.id}/results${qs({ sectionId })}`), [exam.id, sectionId]);
  return (
    <>
      <div className="toolbar">
        <select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section"><option value="">All sections</option>{(sections.data ?? []).map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select>
        {sectionId && <button className="btn right" onClick={() => dl(`/exams/${exam.id}/report-cards.pdf${qs({ sectionId })}`, `report-cards-${sections.data?.find(s => s.id === sectionId)?.label}.pdf`, toast)}><Icon name="i-download" size="sm" /> Report cards (PDF)</button>}
      </div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} /> : !r.data?.length ? <Empty text="No results." /> : (
        <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Pos.</th><th>Student</th><th>Section</th><th style={{ textAlign: 'right' }}>Total</th><th style={{ textAlign: 'right' }}>%</th><th>Grade</th><th>Result</th><th>Visibility</th></tr></thead>
          <tbody>{r.data.map(x => <tr key={x.id} onClick={() => nav(`/results?student=${x.studentId}&exam=${exam.id}`)}>
            <td>{x.position}</td><td>{x.studentName}<div className="muted small">Roll {x.rollNo ?? '—'}</div></td><td className="small">{x.sectionLabel}</td>
            <td style={{ textAlign: 'right' }}>{Number(x.total)} / {Number(x.maxTotal)}</td><td style={{ textAlign: 'right' }}>{pct(x.percentage)}</td><td><b>{x.grade}</b></td>
            <td>{x.passed ? <span className="chip ok">Pass</span> : <span className="chip bad">Fail</span>}{x.version > 1 && <div className="muted small">v{x.version}: {x.correctionReason}</div>}</td>
            <td>{x.holdId ? <span className="chip bad" title={`Due ${rs(x.amountDue)}`}>Held · {rs(x.amountDue)}</span> : <span className="chip ok">Visible</span>}</td></tr>)}</tbody>
        </table></div></div>
      )}
    </>
  );
}

function AnalyticsTab({ exam }: { exam: any }) {
  const a = useAsync<any>(() => api.get(`/exams/${exam.id}/analytics`), [exam.id]);
  if (a.loading && !a.data) return <Loading />;
  if (a.error) return <ErrorBox error={a.error} />;
  const d = a.data;
  return (
    <div className="stack">
      <Card title="By section" pad={false}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Section</th><th>Students</th><th>Average</th><th>Pass rate</th><th>Top score</th></tr></thead>
        <tbody>{d.sections.map((s: any) => <tr key={s.sectionLabel} style={{ cursor: 'default' }}><td><b>{s.sectionLabel}</b></td><td>{s.students}</td>
          <td style={{ minWidth: 160 }}><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><div className="bar" style={{ flex: 1 }}><span style={{ width: `${s.averagePercent}%` }} /></div><span className="small">{s.averagePercent}%</span></div></td>
          <td>{s.passPercent}%</td><td>{s.topPercent}%</td></tr>)}</tbody></table></div></Card>
      {d.subjects && <Card title="By subject" pad={false}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Subject</th><th>Average</th><th>Pass rate</th></tr></thead>
        <tbody>{d.subjects.map((s: any) => <tr key={s.subject} style={{ cursor: 'default' }}><td><b>{s.subject}</b></td><td>{s.averagePercent}%</td><td>{s.passPercent}%</td></tr>)}</tbody></table></div></Card>}
      {d.grades && <Card title="Grade distribution"><div className="row">{d.grades.map((g: any) => <span key={g.grade} className="chip neutral"><b>{g.grade}</b>&nbsp;{g.count}</span>)}</div></Card>}
    </div>
  );
}

function PrintTab({ exam }: { exam: any }) {
  const { can } = useAuth();
  const toast = useToast();
  const sections = useSections();
  const [sectionId, setSectionId] = useState('');
  useEffect(() => { if (!sectionId && sections.data?.length) setSectionId(sections.data[0].id); }, [sections.data, sectionId]);
  const ds = useAsync<any[]>(() => (sectionId ? api.get(`/exams/${exam.id}/date-sheet${qs({ sectionId })}`) : Promise.resolve([])), [exam.id, sectionId]);
  const label = sections.data?.find(s => s.id === sectionId)?.label ?? '';
  return (
    <>
      <div className="toolbar">
        <select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section">{(sections.data ?? []).map(s => <option key={s.id} value={s.id}>{s.label}</option>)}</select>
        {can('exams.manage') && <button className="btn right" onClick={() => dl(`/exams/${exam.id}/admit-cards.pdf${qs({ sectionId })}`, `admit-cards-${label}.pdf`, toast)}><Icon name="i-download" size="sm" /> Admit cards (PDF)</button>}
      </div>
      <Card title={`Date sheet — ${label}`}>{ds.loading ? <Loading /> : ds.error ? <ErrorBox error={ds.error} /> : !ds.data?.length ? <span className="muted small">No papers for this section.</span> : (
        <table className="tbl"><thead><tr><th>Date</th><th>Subject</th><th>Max marks</th></tr></thead>
          <tbody>{ds.data.map((d: any, i: number) => <tr key={i} style={{ cursor: 'default' }}><td>{fmtDate(d.examDate)}</td><td>{d.subject}</td><td>{Number(d.maxMarks)}</td></tr>)}</tbody></table>)}</Card>
    </>
  );
}

// ============================================================== marks entry
export function MarksListPage() {
  const nav = useNavigate();
  const exams = useAsync<any[]>(async () => {
    const all: any[] = await api.get('/exams');
    const open = all.filter(e => ['marks_entry', 'review'].includes(e.status));
    return Promise.all(open.map(async e => ({ ...e, mine: await api.get(`/exams/${e.id}/subjects`) })));
  }, []);
  return (
    <>
      <PageHead title="Marks entry" sub="Enter marks for your subjects. Save a draft any time; submit when every student has marks, Absent or Exempt." />
      {exams.loading ? <Loading /> : exams.error ? <ErrorBox error={exams.error} /> : !exams.data!.some(e => e.mine.length) ? <Empty text="No exams are open for marks entry." icon="i-award" /> : (
        <div className="stack">{exams.data!.filter(e => e.mine.length).map(e => <Card key={e.id} title={<>{e.name} {examChip(e.status)}</>} pad={false}>
          <div className="tbl-wrap" tabIndex={0}><table className="tbl"><thead><tr><th>Section</th><th>Subject</th><th>Paper date</th><th>Progress</th><th>Status</th></tr></thead>
            <tbody>{e.mine.map((s: any) => <tr key={s.id} onClick={() => nav(`/marks/${s.id}`)}>
              <td><b>{s.sectionLabel}</b></td><td>{s.subjectName}</td><td className="small">{fmtDate(s.examDate)}</td><td style={{ minWidth: 140 }}>{progress(s.entered, s.students)}</td>
              <td>{s.submitted >= s.students && s.students ? <span className="chip ok">Submitted</span> : <span className="chip warn" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>To do</span>}</td></tr>)}</tbody></table></div>
        </Card>)}</div>
      )}
    </>
  );
}

export function MarksSheetPage() {
  const { id } = useParams();
  const toast = useToast();
  const sheet = useAsync<any>(() => api.get(`/exam-subjects/${id}/marks`), [id]);
  const [rows, setRows] = useState<any[]>([]);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (sheet.data) setRows(sheet.data.rows.map((r: any) => ({ ...r, obtained: r.obtained == null ? '' : String(Number(r.obtained)), attendance: r.attendance ?? 'present', grace: r.grace ? String(Number(r.grace)) : '', remark: r.remark ?? '' })));
  }, [sheet.data]);
  if (sheet.loading && !sheet.data) return <Loading />;
  if (sheet.error) return <ErrorBox error={sheet.error} />;
  const s = sheet.data;
  const max = s.maxMarks;
  const set = (i: number, k: string, v: string) => { setRows(r => r.map((x, j) => (j === i ? { ...x, [k]: v, ...(k === 'attendance' && v !== 'present' ? { obtained: '' } : {}) } : x))); setErrs(e => { const { [rows[i].enrolmentId]: _, ...rest } = e; return rest; }); };
  const check = (submit: boolean) => {
    const e: Record<string, string> = {};
    for (const r of rows) {
      if (r.attendance === 'present' && r.obtained !== '') { const n = Number(r.obtained); if (Number.isNaN(n) || n < 0) e[r.enrolmentId] = 'Not a number'; else if (n > max) e[r.enrolmentId] = `Max ${max}`; }
      if (submit && r.attendance === 'present' && r.obtained === '') e[r.enrolmentId] = 'Required';
      if (r.grace && Number(r.grace) > s.maxGrace) e[r.enrolmentId] = `Grace max ${s.maxGrace}`;
    }
    setErrs(e);
    return !Object.keys(e).length;
  };
  const save = async (submit: boolean) => {
    if (!check(submit)) { toast(submit ? 'Fill in every student before submitting' : 'Fix the highlighted marks', 'bad'); return; }
    setBusy(true);
    try {
      const entries = rows.filter(r => r.attendance !== 'present' || r.obtained !== '' || submit).map(r => ({
        enrolmentId: r.enrolmentId, attendance: r.attendance, obtained: r.attendance === 'present' && r.obtained !== '' ? Number(r.obtained) : null,
        ...(r.grace ? { grace: Number(r.grace) } : {}), remark: r.remark || null,
      }));
      await api.put(`/exam-subjects/${id}/marks`, { entries, submit });
      toast(submit ? 'Marks submitted for review' : 'Draft saved'); sheet.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  const done = rows.filter(r => r.attendance !== 'present' || r.obtained !== '').length;
  return (
    <>
      <PageHead title={`${s.subjectName} — ${s.sectionLabel}`} crumbs={<><Link to="/marks">Marks entry</Link> / {s.examName}</>}
        sub={<>Max {max} · pass {s.passMarks} · {done}/{rows.length} entered · {s.state === 'locked' ? <span className="chip neutral">Locked (published)</span> : s.state === 'submitted' ? <span className="chip ok">Submitted</span> : <span className="chip warn" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>Draft</span>}</>}
        actions={s.editable && <><button className="btn" disabled={busy} onClick={() => save(false)}>Save draft</button><button className="btn primary" disabled={busy} onClick={() => { if (check(true)) setConfirm(true); else toast('Fill in every student before submitting', 'bad'); }}>Submit</button></>} />
      {!s.editable && s.state !== 'locked' && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-lock" /><span>{s.state === 'submitted' ? 'Submitted marks are read-only. Ask the reviewer to return them if something needs changing.' : 'Marks entry is not open for this exam.'}</span></div>}
      <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Roll</th><th>Student</th><th>Attendance</th><th>Marks / {max}</th>{s.maxGrace > 0 && <th>Grace</th>}<th>Remark</th></tr></thead>
        <tbody>{rows.map((r, i) => <tr key={r.enrolmentId} style={{ cursor: 'default' }}>
          <td>{r.rollNo ?? '—'}</td><td>{r.studentName}</td>
          <td><div className="seg">{(['present', 'absent', 'exempt'] as const).map(a => <button key={a} className={`${a === 'present' ? 'P' : a === 'absent' ? 'A' : 'LV'} ${r.attendance === a ? 'on' : ''}`} disabled={!s.editable} onClick={() => set(i, 'attendance', a)}>{a === 'present' ? 'P' : a === 'absent' ? 'Absent' : 'Exempt'}</button>)}</div></td>
          <td><input className={`input marks-in ${errs[r.enrolmentId] ? 'err' : ''}`} inputMode="decimal" disabled={!s.editable || r.attendance !== 'present'} value={r.obtained}
            onChange={e => set(i, 'obtained', e.target.value)} aria-label={`Marks for ${r.studentName}`} aria-invalid={!!errs[r.enrolmentId]} />
            {errs[r.enrolmentId] && <div className="small" style={{ color: 'var(--danger)' }}>{errs[r.enrolmentId]}</div>}</td>
          {s.maxGrace > 0 && <td><input className="input marks-in" inputMode="decimal" disabled={!s.editable || r.attendance !== 'present'} value={r.grace} onChange={e => set(i, 'grace', e.target.value)} aria-label="Grace marks" /></td>}
          <td><input className="input" style={{ minWidth: 160 }} maxLength={200} disabled={!s.editable} value={r.remark} onChange={e => set(i, 'remark', e.target.value)} aria-label="Remark" /></td>
        </tr>)}</tbody>
      </table></div></div>
      {confirm && <Confirm title="Submit marks?" confirmLabel="Submit" text={`${rows.length} students. After submitting, the marks are read-only unless the reviewer returns them.`}
        onClose={() => setConfirm(false)} onConfirm={() => save(true)} />}
    </>
  );
}

// ======================================================== family / staff results
export function ResultsPage() {
  const { me } = useAuth();
  const family = me!.activeRole === 'parent' || me!.activeRole === 'student';
  const sp = new URLSearchParams(location.search);
  if (!family && !sp.get('student')) return <Navigate to="/exams" replace />;
  return <StudentResults />;
}

function StudentResults() {
  const { studentId: picked, picker, isFamily } = useChild();
  const sp = new URLSearchParams(location.search);
  const studentId = sp.get('student') && !isFamily ? sp.get('student')! : picked;
  const list = useAsync<any[]>(() => (studentId ? api.get(`/students/${studentId}/results`) : Promise.resolve([])), [studentId]);
  const [examId, setExamId] = useState(sp.get('exam') ?? '');
  useEffect(() => { if (list.data?.length && !list.data.some(r => r.examId === examId)) setExamId(list.data[0].examId); }, [list.data]);
  return (
    <>
      <PageHead title="Results" sub="Published exam results and report cards." />
      {picker}
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No results have been published yet." icon="i-award" /> : <>
        <div className="filterchips" style={{ marginBottom: 12 }}>{list.data.map(r => <button key={r.examId} className={`fchip ${r.examId === examId ? 'on' : ''}`} onClick={() => setExamId(r.examId)}>
          {r.examName}{r.held ? ' 🔒' : ''}</button>)}</div>
        {examId && <ResultCard studentId={studentId} examId={examId} onPaid={list.reload} />}
      </>}
    </>
  );
}

function ResultCard({ studentId, examId, onPaid }: { studentId: string; examId: string; onPaid: () => void }) {
  const toast = useToast();
  const nav = useNavigate();
  const { can } = useAuth();
  const r = useAsync<any>(() => api.get(`/students/${studentId}/results/${examId}`), [studentId, examId]);
  if (r.loading && !r.data) return <Loading />;
  if (r.error) return <ErrorBox error={r.error} />;
  const d = r.data;
  if (d.status === 'on_hold') {
    const n = d.feeNotice;
    return (
      <div className="held-card">
        <div className="row"><Icon name="i-lock" size="lg" /><div><h3 style={{ margin: 0 }}>{d.examName} result is on hold</h3><div className="muted small">{d.studentName}</div></div></div>
        <p style={{ margin: '12px 0' }}>The result will open automatically as soon as the pending fee is paid.</p>
        <div className="voucher" style={{ background: 'var(--surface)' }}>
          {n.invoices.map((i: any) => <div key={i.id} className="row"><span>Voucher {i.voucherNo} · due {fmtDate(i.dueDate)}</span><b>{rs(i.balance)}</b></div>)}
          {Number(n.fine?.amount) > 0 && <div className="row muted"><span>includes late fine</span><span>{rs(n.fine)}</span></div>}
          <div className="row" style={{ borderTop: '1px solid var(--border)', marginTop: 6, paddingTop: 6 }}><b>Amount due</b><b style={{ fontSize: 18 }}>{rs(n.amountDue)}</b></div>
        </div>
        <div className="row" style={{ marginTop: 14 }}>
          {can('fees.pay') && <button className="btn primary" onClick={() => nav(n.payUrl)}><Icon name="i-card" size="sm" /> Pay now</button>}
          <button className="btn" onClick={() => download(n.challanPdf.replace('/api/v1', ''), `${n.voucherNo}.pdf`).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> Bank challan</button>
          {can('fees.pay') && (n.openDisputeTicket ? <span className="chip warn" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>Ticket {n.openDisputeTicket} with accounts</span>
            : <button className="btn ghost" onClick={() => nav(n.disputeUrl)}>Fee already paid?</button>)}
        </div>
        {n.accountsContact && <p className="muted small" style={{ marginTop: 12 }}>Accounts office: <Icon name="i-phone" size="sm" /> {n.accountsContact.phone}{n.accountsContact.whatsapp ? <> · <Icon name="i-whatsapp" size="sm" /> {n.accountsContact.whatsapp}</> : null} · {n.accountsContact.hours}</p>}
        <button className="btn sm ghost" onClick={() => { r.reload(); onPaid(); }}>Check again</button>
      </div>
    );
  }
  return (
    <Card title={<>{d.examName} <span className="muted small">· {d.studentName} · {d.sectionLabel} · Roll {d.rollNo ?? '—'}</span></>}
      right={<button className="btn sm" onClick={() => download(`/students/${studentId}/results/${examId}/report-card.pdf`, `report-card-${d.grNo}.pdf`).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> Report card</button>}>
      <div className="stat-row" style={{ marginTop: 0, marginBottom: 14 }}>
        <div><small>Total</small><b>{Number(d.total)} / {Number(d.maxTotal)}</b></div><div><small>Percentage</small><b>{pct(d.percentage)}</b></div>
        <div><small>Grade</small><b>{d.grade}</b></div><div><small>Position</small><b>{d.position ?? '—'}</b></div>
        <div><small>Result</small><b style={{ color: d.passed ? 'var(--success)' : 'var(--danger)' }}>{d.passed ? 'Pass' : 'Fail'}</b></div>
        {d.attendance?.percentage != null && <div><small>Attendance</small><b>{d.attendance.present}/{d.attendance.days} ({d.attendance.percentage}%)</b></div>}
      </div>
      <table className="tbl"><thead><tr><th>Subject</th><th style={{ textAlign: 'right' }}>Marks</th><th style={{ textAlign: 'right' }}>Max</th><th>Status</th><th>Remark</th></tr></thead>
        <tbody>{d.subjects.map((s: any) => <tr key={s.examSubjectId} style={{ cursor: 'default' }}>
          <td>{s.subject}</td><td style={{ textAlign: 'right' }}>{s.attendance === 'present' ? <>{s.obtained}{s.grace ? <span className="muted small"> +{s.grace}</span> : null}</> : <span className="muted">{s.attendance === 'absent' ? 'Absent' : 'Exempt'}</span>}</td>
          <td style={{ textAlign: 'right' }}>{s.maxMarks}</td><td>{s.attendance === 'exempt' ? '—' : s.passed ? <span className="chip ok">Pass</span> : <span className="chip bad">Fail</span>}</td><td className="small">{s.remark ?? ''}</td></tr>)}</tbody></table>
      {d.version > 1 && <p className="muted small" style={{ marginTop: 10 }}>Corrected result (version {d.version}): {d.correctionReason}</p>}
      <p className="muted small">Published {fmtDateTime(d.publishedAt)}</p>
    </Card>
  );
}

// ================================================================ held results
export function HoldsPage() {
  const { can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState<'active' | 'released' | 'all'>('active');
  const list = useAsync<any[]>(() => api.get(`/result-holds?status=${status}`), [status]);
  const [rel, setRel] = useState<any>(null);
  const [reason, setReason] = useState('');
  const total = (list.data ?? []).filter(h => !h.releasedAt).reduce((n, h) => n + Number(h.amountDue), 0);
  return (
    <>
      <PageHead title="Results on hold" crumbs={<><Link to="/exams">Exams</Link> / Held results</>}
        sub="Results are held while fees are overdue. They are released automatically when the dues are paid or a payment query is confirmed; the Principal can release one manually." />
      <div className="toolbar"><Tabs value={status} onChange={setStatus} tabs={[['active', 'On hold'], ['released', 'Released'], ['all', 'All']]} />
        {status === 'active' && list.data && <span className="right small">{list.data.length} students · outstanding <b>{rs(total)}</b></span>}</div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No held results." icon="i-check" /> : (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Student</th><th>Exam</th><th>Voucher</th><th style={{ textAlign: 'right' }}>Due</th><th>Held</th><th>Status</th><th></th></tr></thead>
          <tbody>{list.data.map(h => <tr key={h.id} style={{ cursor: 'default' }}>
            <td><b>{h.studentName}</b><div className="muted small">{h.grNo} · {h.sectionLabel}</div></td><td>{h.examName}</td><td className="small">{h.voucherNo}</td>
            <td style={{ textAlign: 'right' }}>{rs(h.amountDue)}</td><td className="small">{fmtDate(h.heldAt)}</td>
            <td>{h.releasedAt ? <><span className="chip ok">Released</span><div className="muted small">{h.releaseType?.replace(/_/g, ' ')} · {fmtDate(h.releasedAt)}{h.releasedBy ? ` · ${h.releasedBy}` : ''}{h.overrideReason ? ` — ${h.overrideReason}` : ''}</div></>
              : h.ticket ? <span className="chip warn" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>Ticket {h.ticket}</span> : <span className="chip bad">On hold</span>}</td>
            <td>{!h.releasedAt && can('results.release') && <button className="btn sm" onClick={() => setRel(h)}>Release</button>}</td></tr>)}</tbody>
        </table></div></div>
      )}
      {rel && <Confirm title={`Release ${rel.studentName}'s result?`} confirmLabel="Release result" onClose={() => { setRel(null); setReason(''); }}
        onConfirm={async () => { await api.post(`/result-holds/${rel.id}/release`, { reason }); toast('Result released; family notified'); list.reload(); }}>
        <p className="muted small">The fee stays due ({rs(rel.amountDue)}); only the result becomes visible. This is recorded in the audit log.</p>
        <Field label="Reason" required full><textarea className="input" rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></Field>
      </Confirm>}
    </>
  );
}
