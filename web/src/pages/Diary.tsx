import { useEffect, useMemo, useState } from 'react';
import { api, openFile, uploadFile } from '../api';
import { useAuth } from '../auth';
import { addDays, localToday, useChild, useSections } from '../lookups';
import { Card, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, useAsync, useForm, useToast, errorText } from '../ui';

const TYPES = [['homework', 'Homework'], ['classwork', 'Classwork'], ['activity', 'Activity'], ['instruction', 'Instruction'], ['reminder', 'Reminder']] as const;
const typeChip = (t: string) => <span className={`chip ${t === 'homework' ? 'warn' : 'neutral'}`}>{TYPES.find(x => x[0] === t)?.[1] ?? t}</span>;

function DateStrip({ date, setDate, dots = [] }: { date: string; setDate: (d: string) => void; dots?: string[] }) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(date, i - 3));
  return (
    <div className="row" style={{ marginBottom: 12 }}>
      <button className="btn" onClick={() => setDate(addDays(date, -7))} aria-label="Previous week"><Icon name="i-chev-l" size="sm" /></button>
      {days.map(d => <button key={d} className={`fchip ${d === date ? 'on' : ''}`} onClick={() => setDate(d)}>
        {new Date(d + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit' })}{dots.includes(d) ? ' •' : ''}</button>)}
      <button className="btn" onClick={() => setDate(addDays(date, 7))} aria-label="Next week"><Icon name="i-chev-r" size="sm" /></button>
      <input type="date" className="input" value={date} onChange={e => setDate(e.target.value)} aria-label="Date" style={{ maxWidth: 160 }} />
    </div>
  );
}

function EntryCard({ e, children }: { e: any; children?: React.ReactNode }) {
  const toast = useToast();
  return (
    <div className="card"><div className="card-b">
      <div className="row"><b>{e.subjectName ?? 'General'}</b>{typeChip(e.entryType)}{e.status !== 'published' && <span className="chip warn">{e.status}</span>}
        <span className="right muted small">{e.teacherName}</span></div>
      <h4 style={{ margin: '8px 0 4px' }}>{e.title}</h4>
      {e.details && <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{e.details}</p>}
      {e.dueOn && <p className="small" style={{ marginBottom: 0 }}><Icon name="i-clock" size="sm" /> Due {fmtDate(e.dueOn)}{e.allowSubmission ? ' · submit online' : ''}</p>}
      {e.attachments?.length > 0 && <div className="row" style={{ marginTop: 6 }}>{e.attachments.map((f: any) =>
        <button key={f.id} className="btn sm" onClick={() => openFile(f.id).catch(x => toast(errorText(x), 'bad'))}><Icon name="i-paperclip" size="sm" /> {f.fileName}</button>)}</div>}
      {children}
    </div></div>
  );
}

export function DiaryPage() {
  const { can, me } = useAuth();
  if (can('diary.write')) return <TeacherDiary />;
  return ['parent', 'student'].includes(me!.activeRole) ? <FamilyDiary /> : <TeacherDiary readOnly />;
}

function TeacherDiary({ readOnly }: { readOnly?: boolean }) {
  const toast = useToast();
  const sections = useSections();
  const [sectionId, setSectionId] = useState('');
  const [date, setDate] = useState(localToday());
  useEffect(() => { if (!sectionId && sections.data?.[0]) setSectionId(sections.data[0].id); }, [sections.data, sectionId]);
  const d = useAsync(() => (sectionId ? api.get(`/sections/${sectionId}/diary?date=${date}`) : Promise.resolve(null)), [sectionId, date]);
  const missing = useAsync(() => api.get(`/diary/completeness?date=${date}`), [date]);
  const [editor, setEditor] = useState(false);
  const [subs, setSubs] = useState<string | null>(null);
  const [seen, setSeen] = useState(false);
  return (
    <>
      <PageHead title="Daily diary" sub="One place for each day's homework, classwork and instructions. Guardians see entries as soon as they are published."
        actions={!readOnly && <button className="btn primary" onClick={() => setEditor(true)}><Icon name="i-plus" size="sm" /> New entry</button>} />
      <div className="toolbar"><select className="input" value={sectionId} onChange={e => setSectionId(e.target.value)} aria-label="Section">
        {sections.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select></div>
      <DateStrip date={date} setDate={setDate} />
      {missing.data?.length > 0 && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" />
        <span>No entry yet for {date === localToday() ? 'today' : fmtDate(date)}: {missing.data.slice(0, 8).map((m: any) => `${m.sectionLabel} ${m.subjectName}`).join(', ')}{missing.data.length > 8 ? ` and ${missing.data.length - 8} more` : ''}</span></div>}
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : d.data && <>
        <div className="row" style={{ marginBottom: 10 }}>
          <span className="muted">{d.data.sectionLabel} · {fmtDate(d.data.date)}</span>
          <button className="btn sm ghost right" onClick={() => setSeen(true)}><Icon name="i-eye" size="sm" /> {d.data.seen.seen} of {d.data.seen.guardians} guardians have seen</button>
        </div>
        {d.data.entries.length === 0 ? <Empty text="No diary entries for this date. Add the first one." icon="i-book">{!readOnly && <button className="btn primary" onClick={() => setEditor(true)}>Add entry</button>}</Empty>
          : <div className="stack">{d.data.entries.map((e: any) => <EntryCard key={e.id} e={e}>
            {!readOnly && <div className="row" style={{ marginTop: 8 }}>
              {e.status !== 'published' && <button className="btn sm primary" onClick={async () => { await api.patch(`/diary-entries/${e.id}`, { action: 'publish' }); toast('Published'); d.reload(); }}>Publish now</button>}
              {e.homeworkId && <button className="btn sm" onClick={() => setSubs(e.homeworkId)}>Submissions</button>}
              <button className="btn sm ghost" onClick={async () => { try { await api.patch(`/diary-entries/${e.id}`, { action: 'withdraw' }); toast('Withdrawn'); d.reload(); } catch (x) { toast(errorText(x), 'bad'); } }}>Withdraw</button>
            </div>}
          </EntryCard>)}</div>}
      </>}
      {editor && <EntryEditor defaultSection={sectionId} date={date} onClose={() => setEditor(false)} onDone={msg => { setEditor(false); toast(msg); d.reload(); missing.reload(); }} />}
      {subs && <SubmissionsModal homeworkId={subs} onClose={() => setSubs(null)} />}
      {seen && d.data && <Modal title="Seen by guardians" onClose={() => setSeen(false)}>
        {d.data.seen.list.length ? <table className="tbl"><tbody>{d.data.seen.list.map((s: any, i: number) => <tr key={i}><td>{s.guardianName}</td><td>{s.studentName}</td><td className="small">{fmtDateTime(s.seenAt)}</td></tr>)}</tbody></table>
          : <Empty text="Nobody has marked this day as seen yet." />}
      </Modal>}
    </>
  );
}

function EntryEditor({ defaultSection, date, onClose, onDone }: { defaultSection: string; date: string; onClose: () => void; onDone: (msg: string) => void }) {
  const sections = useSections();
  const assignments = useAsync(() => api.get('/teacher-assignments'), []);
  const f = useForm<any>({ sectionIds: [defaultSection], subjectId: '', entryDate: date, entryType: 'homework', title: '', details: '', dueOn: addDays(date, 1),
    allowSubmission: false, publish: 'now', publishAt: '' });
  const [files, setFiles] = useState<File[]>([]);
  const v = f.values;
  // Subjects the teacher teaches in all chosen sections
  const subjects = useMemo(() => {
    const rows = (assignments.data ?? []).filter((x: any) => v.sectionIds.includes(x.sectionId));
    const byId = new Map<string, string>();
    rows.forEach((x: any) => byId.set(x.subjectId, x.subjectName));
    return [...byId.entries()].filter(([id]) => v.sectionIds.every((s: string) => rows.some((x: any) => x.sectionId === s && x.subjectId === id)));
  }, [assignments.data, v.sectionIds]);
  useEffect(() => { if (!subjects.some(([id]) => id === v.subjectId)) f.set('subjectId', subjects[0]?.[0] ?? ''); }, [subjects]); // eslint-disable-line
  const save = (publish: 'now' | 'schedule' | 'draft') => f.submit(async () => {
    const attachmentIds = [];
    for (const file of files) attachmentIds.push(await uploadFile(file));
    const r = await api.post('/diary-entries', {
      sectionIds: v.sectionIds, subjectId: v.subjectId || null, entryDate: v.entryDate, entryType: v.entryType, title: v.title, details: v.details || null,
      dueOn: v.entryType === 'homework' ? v.dueOn || null : null, allowSubmission: v.entryType === 'homework' ? v.allowSubmission : false, attachmentIds, publish,
      publishAt: publish === 'schedule' && v.publishAt ? new Date(v.publishAt).toISOString() : null,
    });
    onDone(publish === 'now' ? `Published to ${r.sections.join(', ')}` : publish === 'schedule' ? 'Scheduled' : 'Draft saved');
  });
  return (
    <Modal title="Diary entry" wide onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn" disabled={f.busy} onClick={() => save('draft')}>Save draft</button>
      {v.publish === 'schedule' ? <button className="btn primary" disabled={f.busy || !v.publishAt} onClick={() => save('schedule')}>Schedule</button>
        : <button className="btn primary" disabled={f.busy} onClick={() => save('now')}>Publish</button>}</>}>
      <div className="form-grid">
        <Field label="Sections" required error={f.errors.sectionIds} full hint="Publishing to several sections creates one entry for each">
          <div className="choice">{sections.data?.map(s => <label key={s.id}><input type="checkbox" checked={v.sectionIds.includes(s.id)}
            onChange={e => f.set('sectionIds', e.target.checked ? [...v.sectionIds, s.id] : v.sectionIds.filter((x: string) => x !== s.id))} /> {s.label}</label>)}</div></Field>
        <Field label="Subject" required error={f.errors.subjectId}><select {...f.bind('subjectId')}>{subjects.length ? subjects.map(([id, n]) => <option key={id} value={id}>{n}</option>) : <option value="">No common subject</option>}</select></Field>
        <Field label="Date" required error={f.errors.entryDate}><input type="date" {...f.bind('entryDate')} max={addDays(localToday(), 14)} /></Field>
        <Field label="Type" required full><div className="filterchips">{TYPES.map(([k, l]) => <button type="button" key={k} className={`fchip ${v.entryType === k ? 'on' : ''}`} onClick={() => f.set('entryType', k)}>{l}</button>)}</div></Field>
        <Field label="Title" required error={f.errors.title} full><input {...f.bind('title')} maxLength={120} /></Field>
        <Field label="Details" error={f.errors.details} full><textarea {...f.bind('details')} rows={4} maxLength={2000} /></Field>
        {v.entryType === 'homework' && <>
          <Field label="Due date" error={f.errors.dueOn}><input type="date" {...f.bind('dueOn')} min={v.entryDate} /></Field>
          <Field label="Online submission"><label className="row"><input type="checkbox" checked={v.allowSubmission} onChange={e => f.set('allowSubmission', e.target.checked)} /> Students can submit online</label></Field>
        </>}
        <Field label="Attachments" full hint="Up to 5 · PDF, JPG, PNG, DOCX · 10 MB each">
          <input type="file" multiple className="input" accept="application/pdf,image/jpeg,image/png,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            onChange={e => setFiles([...(e.target.files ?? [])].slice(0, 5))} /></Field>
        <Field label="Publish" full><div className="choice">
          <label><input type="radio" checked={v.publish === 'now'} onChange={() => f.set('publish', 'now')} /> Now</label>
          <label><input type="radio" checked={v.publish === 'schedule'} onChange={() => f.set('publish', 'schedule')} /> At a time</label>
          {v.publish === 'schedule' && <input type="datetime-local" className="input" value={v.publishAt} onChange={e => f.set('publishAt', e.target.value)} style={{ maxWidth: 220 }} />}
        </div>{f.errors.publishAt && <div className="hint" style={{ color: 'var(--danger)' }}>{f.errors.publishAt}</div>}</Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function SubmissionsModal({ homeworkId, onClose }: { homeworkId: string; onClose: () => void }) {
  const s = useAsync(() => api.get(`/homework/${homeworkId}/submissions`), [homeworkId]);
  const toast = useToast();
  const [review, setReview] = useState<Record<string, { grade: string; feedback: string }>>({});
  return (
    <Modal title={s.data ? `${s.data.homework.subjectName}: ${s.data.homework.title}` : 'Submissions'} wide onClose={onClose}>
      {s.loading ? <Loading /> : <table className="tbl">
        <thead><tr><th>Roll</th><th>Student</th><th>Submission</th><th>Grade</th><th>Feedback</th><th /></tr></thead>
        <tbody>{s.data.rows.map((r: any) => <tr key={r.enrolmentId}><td>{r.rollNo}</td><td>{r.studentName}</td>
          <td className="small">{r.submissionId ? <>{r.body?.slice(0, 80)} {r.fileId && <button className="btn sm" onClick={() => openFile(r.fileId)}>File</button>}
            <div className="muted">v{r.version} · {fmtDateTime(r.submittedAt)}{r.late ? ' · late' : ''}</div></> : <span className="muted">not submitted</span>}</td>
          <td>{r.submissionId && <input className="input" style={{ width: 70 }} defaultValue={r.grade ?? ''} onChange={e => setReview(x => ({ ...x, [r.submissionId]: { ...x[r.submissionId], grade: e.target.value } }))} aria-label="Grade" />}</td>
          <td>{r.submissionId && <input className="input" defaultValue={r.feedback ?? ''} onChange={e => setReview(x => ({ ...x, [r.submissionId]: { ...x[r.submissionId], feedback: e.target.value } }))} aria-label="Feedback" />}</td>
          <td>{r.submissionId && <button className={`btn sm ${r.checked ? '' : 'primary'}`} onClick={async () => {
            try { await api.patch(`/homework-submissions/${r.submissionId}`, { checked: true, grade: review[r.submissionId]?.grade ?? r.grade, feedback: review[r.submissionId]?.feedback ?? r.feedback }); toast('Checked'); s.reload(); }
            catch (e) { toast(errorText(e), 'bad'); }
          }}>{r.checked ? 'Update' : 'Mark checked'}</button>}</td></tr>)}</tbody></table>}
    </Modal>
  );
}

function FamilyDiary() {
  const { me } = useAuth();
  const toast = useToast();
  const { studentId, picker } = useChild();
  const [date, setDate] = useState(new URLSearchParams(location.search).get('date') || localToday());
  const d = useAsync(() => (studentId ? api.get(`/students/${studentId}/diary?date=${date}`) : Promise.resolve(null)), [studentId, date]);
  const [submit, setSubmit] = useState<any>(null);
  return (
    <>
      <PageHead title="Daily diary" />
      {picker}
      <DateStrip date={date} setDate={setDate} dots={d.data?.daysWithEntries ?? []} />
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : d.data && <>
        {d.data.absent && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span>{d.data.studentName.split(' ')[0]} was absent {date === localToday() ? 'today' : 'on this day'} — here is what was covered.</span></div>}
        <div className="row" style={{ marginBottom: 10 }}><span className="muted">{d.data.studentName} · {d.data.sectionLabel}</span>
          {d.data.canMarkSeen && d.data.entries.length > 0 && (d.data.seenAt ? <span className="right chip ok">Seen {fmtDateTime(d.data.seenAt)}</span>
            : <button className="btn sm primary right" onClick={async () => { await api.post(`/students/${studentId}/diary/seen`, { date }); toast('Marked as seen'); d.reload(); }}><Icon name="i-check" size="sm" /> Mark as seen</button>)}</div>
        {d.data.entries.length === 0 ? <Empty text="No diary entries for this day." icon="i-book" /> :
          <div className="stack">{d.data.entries.map((e: any) => <EntryCard key={e.id} e={e}>
            {e.homeworkId && e.allowSubmission && me!.activeRole === 'student' && <div style={{ marginTop: 8 }}>
              {e.submission ? <span className="chip ok">Submitted v{e.submission.version}{e.submission.checked ? ` · checked${e.submission.grade ? ` · ${e.submission.grade}` : ''}` : ''}</span> : null}
              <button className="btn sm" style={{ marginInlineStart: 8 }} onClick={() => setSubmit(e)}>{e.submission ? 'Resubmit' : 'Submit homework'}</button>
              {e.submission?.feedback && <p className="small">Teacher: {e.submission.feedback}</p>}
            </div>}
            {e.homeworkId && me!.activeRole === 'parent' && e.submission && <p className="small" style={{ marginTop: 6 }}>Submitted {fmtDateTime(e.submission.submittedAt)}{e.submission.checked ? ' · checked' : ''}</p>}
          </EntryCard>)}</div>}
      </>}
      {submit && <SubmitModal homework={submit} onClose={() => setSubmit(null)} onDone={() => { setSubmit(null); toast('Homework submitted'); d.reload(); }} />}
    </>
  );
}

function SubmitModal({ homework, onClose, onDone }: { homework: any; onClose: () => void; onDone: () => void }) {
  const [body, setBody] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Submit: ${homework.title}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy} onClick={async () => {
        setBusy(true); setErr(null);
        try { const fileId = file ? await uploadFile(file) : undefined; await api.post(`/homework/${homework.homeworkId}/submissions`, { body: body || undefined, fileId }); onDone(); }
        catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
      }}>Submit</button></>}>
      <Field label="Answer" full><textarea className="input" rows={5} value={body} onChange={e => setBody(e.target.value)} maxLength={4000} /></Field>
      <Field label="Photo or file" full><input type="file" className="input" accept="application/pdf,image/jpeg,image/png" onChange={e => setFile(e.target.files?.[0] ?? null)} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

export function HomeworkPage() {
  const { studentId } = useChild();
  const toast = useToast();
  const [status, setStatus] = useState('pending');
  const hw = useAsync(() => (studentId ? api.get(`/students/${studentId}/homework?status=${status}`) : Promise.resolve([])), [studentId, status]);
  const [submit, setSubmit] = useState<any>(null);
  return (
    <>
      <PageHead title="Homework" actions={<select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Filter">
        <option value="pending">To do</option><option value="submitted">Submitted</option><option value="all">All</option></select>} />
      {hw.loading ? <Loading /> : hw.data.length === 0 ? <Empty text="Nothing here." icon="i-clipboard" /> : <div className="stack">{hw.data.map((h: any) => (
        <Card key={h.id} title={<>{h.subjectName}: {h.title}</>} right={h.dueOn && <span className="muted small">Due {fmtDate(h.dueOn)}</span>}>
          {h.details && <p style={{ whiteSpace: 'pre-wrap' }}>{h.details}</p>}
          {h.submission ? <p><span className="chip ok">Submitted v{h.submission.version}</span> {h.submission.checked && <span className="chip neutral">checked{h.submission.grade ? ` · ${h.submission.grade}` : ''}</span>}
            {h.submission.feedback && <span className="small"> — {h.submission.feedback}</span>}</p> : null}
          {h.allowSubmission && <button className="btn sm" onClick={() => setSubmit({ ...h, homeworkId: h.id })}>{h.submission ? 'Resubmit' : 'Submit'}</button>}
        </Card>))}</div>}
      {submit && <SubmitModal homework={submit} onClose={() => setSubmit(null)} onDone={() => { setSubmit(null); toast('Homework submitted'); hw.reload(); }} />}
    </>
  );
}
