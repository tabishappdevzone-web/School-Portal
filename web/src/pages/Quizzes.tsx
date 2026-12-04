// Online quizzes (Release 2). Teachers build, publish and mark quizzes for the sections and subject they teach;
// students take them with a timer (the deadline is enforced by the server) and answers saved as they go;
// students and parents see results after submission or after the quiz closes; Principal and School Admin oversee.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

type Kind = 'single' | 'multiple' | 'true_false' | 'short' | 'long';
const KINDS: [Kind, string][] = [['single', 'Single choice'], ['multiple', 'Multiple choice'], ['true_false', 'True / False'], ['short', 'Short answer'], ['long', 'Long answer']];
const kindLabel = (k: string) => KINDS.find(x => x[0] === k)?.[1] ?? k;
const toLocal = (iso?: string | null) => {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const fromLocal = (v: string) => (v ? new Date(v).toISOString() : '');
const pct = (s: number | null | undefined, m: number | null | undefined) => (s == null || !m ? null : Math.round((1000 * s) / m) / 10);
const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h ? h + ':' : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(sec).padStart(2, '0')}`;
};

function useStaff() {
  const { can, me } = useAuth();
  return can('quizzes.manage') || ['school', 'assigned'].includes(me?.permissions['quizzes.view'] ?? '');
}

// =================================================================== entry
export function QuizzesPage() {
  return useStaff() ? <QuizList /> : <MyQuizzes />;
}

// =================================================================== staff list
function QuizList() {
  const t = useT();
  const nav = useNavigate();
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const list = useAsync<any[]>(() => api.get('/quizzes'), []);
  const [add, setAdd] = useState(false);
  type Tab = 'open' | 'scheduled' | 'draft' | 'closed' | 'archived';
  const count = (s: Tab) => list.data?.filter(z => z.state === s).length;
  const tabs: [Tab, string, number?][] = [['open', t('Open'), count('open')], ['scheduled', t('Scheduled'), count('scheduled')], ['draft', t('Drafts'), count('draft')],
    ['closed', t('Closed'), count('closed')], ['archived', t('Archived')]];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? 'open') as Tab;
  const rows = list.data?.filter(z => z.state === tab) ?? [];
  const showTeacher = list.data?.some(z => !z.mine);
  return (
    <div className="page">
      <PageHead title={t('Quizzes')} sub={t('Online quizzes for your sections: build, publish, mark and see results')}
        actions={can('quizzes.manage') ? <button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('New quiz')}</button> : undefined} />
      <Tabs tabs={tabs} value={tab} onChange={k => setParams(k === 'open' ? {} : { tab: k })} />
      <div style={{ marginTop: 14 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !rows.length ? <Empty text={t('No quizzes here.')} icon="i-quiz" /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Quiz')}</th><th>{t('Sections')}</th>{showTeacher && <th>{t('Teacher')}</th>}<th>{t('Opens')}</th><th>{t('Closes')}</th>
              <th>{t('Questions')}</th><th>{t('Submitted')}</th><th>{t('To mark')}</th></tr></thead>
            <tbody>{rows.map(z => (
              <tr key={z.id} onClick={() => nav(`/quizzes/${z.id}`)}>
                <td><b>{z.title}</b><div className="muted small">{z.subjectName}{z.timeLimitMin ? ` · ${z.timeLimitMin} ${t('min')}` : ''}</div></td>
                <td>{z.sections}</td>
                {showTeacher && <td>{z.teacherName ?? '—'}</td>}
                <td>{fmtDateTime(z.opensAt)}</td>
                <td>{fmtDateTime(z.closesAt)}</td>
                <td>{z.questionCount} · {z.totalMarks} {t('marks')}</td>
                <td>{z.submitted}</td>
                <td>{z.toMark ? <span className="chip" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>{z.toMark}</span> : '—'}</td>
              </tr>))}</tbody>
          </table></div></div>}
      </div>
      {add && <QuizModal onClose={() => setAdd(false)} onSaved={id => nav(`/quizzes/${id}`)} />}
    </div>
  );
}

// =================================================================== settings modal
function QuizModal({ quiz, onClose, onSaved }: { quiz?: any; onClose: () => void; onSaved: (id: string) => void }) {
  const t = useT();
  const toast = useToast();
  const options = useAsync<any[]>(() => api.get('/quizzes/options'), []);
  const locked = quiz && quiz.status !== 'draft';
  const inDay = (h: number) => { const d = new Date(Date.now() + h * 3600_000); d.setMinutes(0, 0, 0); return d.toISOString(); };
  const f = useForm({
    subjectId: quiz?.subjectId ?? '', sectionIds: (quiz?.sections ?? []).map((s: any) => s.id) as string[],
    title: quiz?.title ?? '', instructions: quiz?.instructions ?? '',
    opensAt: toLocal(quiz?.opensAt ?? inDay(1)), closesAt: toLocal(quiz?.closesAt ?? inDay(49)),
    timeLimitMin: quiz?.timeLimitMin ? String(quiz.timeLimitMin) : '20', maxAttempts: String(quiz?.maxAttempts ?? 1),
    shuffleQuestions: quiz?.shuffleQuestions ?? false, shuffleOptions: quiz?.shuffleOptions ?? false,
    releaseResults: quiz?.releaseResults ?? 'after_submit', showAnswers: quiz?.showAnswers ?? true,
  });
  const subjects = useMemo(() => {
    const m = new Map<string, string>();
    for (const o of options.data ?? []) m.set(o.subjectId, o.subjectName);
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [options.data]);
  const sections = (options.data ?? []).filter(o => o.subjectId === f.values.subjectId);
  const toggle = (id: string) => f.set('sectionIds', f.values.sectionIds.includes(id) ? f.values.sectionIds.filter(x => x !== id) : [...f.values.sectionIds, id]);
  const body = () => {
    const v = f.values;
    const common = { title: v.title, instructions: v.instructions || null, closesAt: fromLocal(v.closesAt), showAnswers: v.showAnswers };
    if (locked) return common;
    return { ...common, subjectId: v.subjectId, sectionIds: v.sectionIds, opensAt: fromLocal(v.opensAt), timeLimitMin: v.timeLimitMin ? Number(v.timeLimitMin) : null,
      maxAttempts: Number(v.maxAttempts), shuffleQuestions: v.shuffleQuestions, shuffleOptions: v.shuffleOptions, releaseResults: v.releaseResults };
  };
  return (
    <Modal wide title={quiz ? t('Quiz settings') : t('New quiz')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = quiz ? await api.patch(`/quizzes/${quiz.id}`, body()) : await api.post('/quizzes', body());
        toast(t('Quiz saved')); onSaved(quiz?.id ?? r.id);
      })}>{quiz ? t('Save') : t('Create and add questions')}</button></>}>
      {locked && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-info" /><span>{t('This quiz is published. You can change the title, instructions, closing time and whether answers are shown.')}</span></div>}
      <div className="form-grid">
        <Field label={t('Subject')} required error={f.errors.subjectId}>
          <select {...f.bind('subjectId')} disabled={locked} onChange={e => { f.set('subjectId', e.target.value); f.set('sectionIds', []); }}>
            <option value="">—</option>{subjects.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></Field>
        <Field label={t('Title')} required error={f.errors.title}><input {...f.bind('title')} maxLength={120} placeholder={t('For example: Chapter 3 revision')} /></Field>
        <Field label={t('Sections')} required full error={f.errors.sectionIds} hint={!f.values.subjectId ? t('Choose the subject first') : undefined}>
          <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
            {sections.map(s => <label key={s.sectionId} className="row" style={{ gap: 6 }}>
              <input type="checkbox" disabled={locked} checked={f.values.sectionIds.includes(s.sectionId)} onChange={() => toggle(s.sectionId)} /> {s.label}</label>)}
            {f.values.subjectId && !sections.length && <span className="muted">{t('No sections for this subject')}</span>}
          </div></Field>
        <Field label={t('Instructions')} full error={f.errors.instructions}><textarea {...f.bind('instructions')} rows={2} maxLength={2000} /></Field>
        <Field label={t('Opens')} required error={f.errors.opensAt}><input type="datetime-local" {...f.bind('opensAt')} disabled={locked} /></Field>
        <Field label={t('Closes')} required error={f.errors.closesAt}><input type="datetime-local" {...f.bind('closesAt')} /></Field>
        <Field label={t('Time limit (minutes)')} error={f.errors.timeLimitMin} hint={t('Leave empty for no time limit within the window')}>
          <input {...f.bind('timeLimitMin')} inputMode="numeric" disabled={locked} /></Field>
        <Field label={t('Attempts allowed')} error={f.errors.maxAttempts}><select {...f.bind('maxAttempts')} disabled={locked}>{[1, 2, 3, 4, 5].map(n => <option key={n}>{n}</option>)}</select></Field>
        <Field label={t('Show results')} error={f.errors.releaseResults}><select {...f.bind('releaseResults')} disabled={locked}>
          <option value="after_submit">{t('As soon as the student submits')}</option><option value="after_close">{t('After the quiz closes')}</option></select></Field>
        <Field label={t('Options')}>
          <div className="stack" style={{ gap: 6 }}>
            <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.values.shuffleQuestions} disabled={locked} onChange={e => f.set('shuffleQuestions', e.target.checked)} /> {t('Shuffle question order')}</label>
            <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.values.shuffleOptions} disabled={locked} onChange={e => f.set('shuffleOptions', e.target.checked)} /> {t('Shuffle answer options')}</label>
            <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.values.showAnswers} onChange={e => f.set('showAnswers', e.target.checked)} /> {t('Show correct answers with results')}</label>
          </div></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== staff: one quiz
export function QuizDetailPage() {
  const t = useT();
  const { id } = useParams();
  const nav = useNavigate();
  const toast = useToast();
  const z = useAsync<any>(() => api.get(`/quizzes/${id}`), [id]);
  const [params, setParams] = useSearchParams();
  const [edit, setEdit] = useState(false);
  const [question, setQuestion] = useState<any | null>(null);
  const [confirm, setConfirm] = useState<null | 'publish' | 'unpublish' | 'close' | 'archive' | 'duplicate'>(null);
  if (z.loading && !z.data) return <div className="page"><Loading /></div>;
  if (z.error) return <div className="page"><ErrorBox error={z.error} onRetry={z.reload} /></div>;
  const q = z.data!;
  const draft = q.status === 'draft';
  const manage = q.canManage;
  const tab = q.status === 'draft' ? 'questions' : (params.get('tab') ?? 'results');
  const act = async (what: string) => {
    if (what === 'duplicate') { const r = await api.post(`/quizzes/${q.id}/duplicate`); toast(t('Copy created as a draft')); nav(`/quizzes/${r.id}`); return; }
    await api.post(`/quizzes/${q.id}/${what}`);
    toast(what === 'publish' ? t('Quiz published. Students and parents have been told.') : t('Saved'));
    z.reload();
  };
  const move = async (i: number, d: -1 | 1) => {
    const ids = q.questions.map((x: any) => x.id);
    [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
    await api.put(`/quizzes/${q.id}/questions/order`, { ids });
    z.reload();
  };
  const CONFIRM: Record<string, [string, string]> = {
    publish: [t('Publish quiz'), t('Students of the chosen sections and their parents will be told. Questions cannot be changed after a student starts.')],
    unpublish: [t('Back to draft'), t('The quiz goes back to draft so you can change it. No student has started yet.')],
    close: [t('Close now'), t('The quiz closes now. Attempts in progress are submitted as they are.')],
    archive: [t('Archive quiz'), t('The quiz moves to Archived. Results stay available.')],
    duplicate: [t('Duplicate quiz'), t('A copy with the same questions is created as a draft. Change the dates and sections before publishing.')],
  };
  return (
    <div className="page">
      <PageHead title={q.title} crumbs={<><Link to="/quizzes">{t('Quizzes')}</Link> / {q.subjectName}</>}
        sub={<><StatusChip status={q.state} /> {q.sections.map((s: any) => s.label).join(', ')} · {fmtDateTime(q.opensAt)} – {fmtDateTime(q.closesAt)}</>}
        actions={manage ? <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {q.status !== 'archived' && <button className="btn" onClick={() => setEdit(true)}><Icon name="i-settings" size="sm" /> {t('Settings')}</button>}
          <button className="btn" onClick={() => setConfirm('duplicate')}>{t('Duplicate')}</button>
          {q.status === 'published' && !q.attempts && <button className="btn" onClick={() => setConfirm('unpublish')}>{t('Back to draft')}</button>}
          {(q.state === 'open' || q.state === 'scheduled') && <button className="btn" onClick={() => setConfirm('close')}>{t('Close now')}</button>}
          {q.status !== 'archived' && q.state !== 'open' && !draft && <button className="btn ghost" onClick={() => setConfirm('archive')}>{t('Archive')}</button>}
          {draft && <button className="btn primary" onClick={() => setConfirm('publish')}><Icon name="i-send" size="sm" /> {t('Publish')}</button>}
        </div> : undefined} />

      <div className="grid g4" style={{ marginBottom: 14 }}>
        <Kpi label={t('Questions')} value={q.questions.length} sub={`${q.totalMarks} ${t('marks')}`} />
        <Kpi label={t('Time limit')} value={q.timeLimitMin ? `${q.timeLimitMin} ${t('min')}` : t('None')} sub={`${q.maxAttempts} ${q.maxAttempts > 1 ? t('attempts') : t('attempt')}`} />
        <Kpi label={t('Show results')} value={q.releaseResults === 'after_submit' ? t('On submit') : t('After close')} sub={q.showAnswers ? t('with correct answers') : t('score only')} />
        <Kpi label={t('Attempts')} value={q.attempts} />
      </div>
      {q.instructions && <div className="info" style={{ marginBottom: 14 }}><Icon name="i-info" /><span>{q.instructions}</span></div>}

      {!draft && <Tabs tabs={[['results', t('Results')], ['questions', t('Questions')]]} value={tab as any} onChange={k => setParams(k === 'results' ? {} : { tab: k })} />}
      <div style={{ marginTop: draft ? 0 : 14 }}>
        {tab === 'results' ? <ResultsTab quizId={q.id} /> :
          <Card title={`${t('Questions')} (${q.questions.length})`} right={draft && manage ? <button className="btn primary sm" onClick={() => setQuestion({})}><Icon name="i-plus" size="sm" /> {t('Add question')}</button> : undefined}>
            {!q.questions.length ? <Empty text={t('No questions yet. Add the first one.')} icon="i-quiz" /> :
              <div className="stack" style={{ gap: 12 }}>
                {q.questions.map((x: any, i: number) => (
                  <div key={x.id} className="card" style={{ padding: 12 }}>
                    <div className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
                      <b style={{ minWidth: 28 }}>Q{i + 1}.</b>
                      <div style={{ flex: 1 }}>
                        <div style={{ whiteSpace: 'pre-wrap' }}>{x.prompt}</div>
                        <div className="muted small" style={{ marginTop: 2 }}>{t(kindLabel(x.kind))} · {x.marks} {x.marks === 1 ? t('mark') : t('marks')}</div>
                        <KeyView q={x} />
                        {x.explanation && <div className="small" style={{ marginTop: 6 }}><span className="muted">{t('Explanation')}:</span> {x.explanation}</div>}
                      </div>
                      {draft && manage && <div className="row" style={{ gap: 4 }}>
                        <button className="icon-btn" disabled={i === 0} onClick={() => move(i, -1)} aria-label={t('Move up')} style={{ transform: 'rotate(180deg)' }}><Icon name="i-chev" /></button>
                        <button className="icon-btn" disabled={i === q.questions.length - 1} onClick={() => move(i, 1)} aria-label={t('Move down')}><Icon name="i-chev" /></button>
                        <button className="btn sm" onClick={() => setQuestion(x)}>{t('Edit')}</button>
                      </div>}
                    </div>
                  </div>))}
              </div>}
          </Card>}
      </div>
      {edit && <QuizModal quiz={q} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); z.reload(); }} />}
      {question && <QuestionModal quizId={q.id} question={question.id ? question : undefined} onClose={() => setQuestion(null)} onSaved={() => { setQuestion(null); z.reload(); }} />}
      {confirm && <Confirm title={CONFIRM[confirm][0]} text={CONFIRM[confirm][1]} confirmLabel={CONFIRM[confirm][0]} danger={confirm === 'close'}
        onConfirm={() => act(confirm)} onClose={() => setConfirm(null)} />}
    </div>
  );
}

function Kpi({ label, value, sub }: { label: string; value: any; sub?: string }) {
  return <div className="kpi" style={{ cursor: 'default' }}><div className="top">{label}</div><div className="val">{value}</div>{sub && <div className="sub">{sub}</div>}</div>;
}

/** Options with the correct ones ticked, or accepted answers. */
function KeyView({ q }: { q: any }) {
  const t = useT();
  const key: string[] = q.answerKey ?? [];
  if (q.kind === 'short') return <div className="small" style={{ marginTop: 6 }}><span className="muted">{t('Accepted answers')}:</span> {key.join(' · ')}</div>;
  if (q.kind === 'long') return <div className="small muted" style={{ marginTop: 6 }}>{t('Marked by the teacher')}</div>;
  return (
    <ul style={{ margin: '6px 0 0', paddingInlineStart: 18 }}>
      {q.options.map((o: any) => <li key={o.id} style={{ color: key.includes(o.id) ? 'var(--success)' : undefined, fontWeight: key.includes(o.id) ? 600 : undefined }}>
        {t(o.text)}{key.includes(o.id) && <> <Icon name="i-check" size="sm" /></>}</li>)}
    </ul>
  );
}

// =================================================================== question editor
function QuestionModal({ quizId, question, onClose, onSaved }: { quizId: string; question?: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const [kind, setKind] = useState<Kind>(question?.kind ?? 'single');
  const [prompt, setPrompt] = useState(question?.prompt ?? '');
  const [marks, setMarks] = useState(String(question?.marks ?? 1));
  const [explanation, setExplanation] = useState(question?.explanation ?? '');
  const [opts, setOpts] = useState<string[]>(question && ['single', 'multiple'].includes(question.kind) ? question.options.map((o: any) => o.text) : ['', '', '', '']);
  const [correct, setCorrect] = useState<number[]>(question && ['single', 'multiple'].includes(question.kind)
    ? question.options.map((o: any, i: number) => (question.answerKey.includes(o.id) ? i : -1)).filter((i: number) => i >= 0) : []);
  const [tf, setTf] = useState<boolean | null>(question?.kind === 'true_false' ? question.answerKey[0] === 'true' : null);
  const [accepted, setAccepted] = useState<string>(question?.kind === 'short' ? question.answerKey.join('\n') : '');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const f = useForm({});
  const choice = kind === 'single' || kind === 'multiple';
  const mark = (i: number) => setCorrect(kind === 'single' ? [i] : correct.includes(i) ? correct.filter(x => x !== i) : [...correct, i]);
  const save = () => f.submit(async () => {
    // Send only filled options; remap the correct indexes to the filled list
    const filled = opts.map((text, i) => ({ text: text.trim(), i })).filter(o => o.text);
    const body: any = { kind, prompt, marks: Number(marks), explanation: explanation || null };
    if (choice) { body.options = filled.map(o => o.text); body.correct = filled.map((o, n) => (correct.includes(o.i) ? n : -1)).filter(n => n >= 0); }
    if (kind === 'true_false' && tf !== null) body.answer = tf;
    if (kind === 'short') body.accepted = accepted.split('\n').map(s => s.trim()).filter(Boolean);
    if (question) await api.patch(`/quizzes/${quizId}/questions/${question.id}`, body);
    else await api.post(`/quizzes/${quizId}/questions`, body);
    toast(t('Question saved')); onSaved();
  });
  return (
    <Modal wide title={question ? t('Edit question') : t('Add question')} onClose={onClose} footer={<>
      {question && <button className="btn ghost danger" style={{ marginInlineEnd: 'auto' }} onClick={() => setConfirmRemove(true)}>{t('Remove')}</button>}
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={save}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Question type')}><select className="input" value={kind} onChange={e => { setKind(e.target.value as Kind); setCorrect([]); }}>
          {KINDS.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</select></Field>
        <Field label={t('Marks')} required error={f.errors.marks}><input className="input" value={marks} onChange={e => setMarks(e.target.value)} inputMode="decimal" /></Field>
        <Field label={t('Question')} required full error={f.errors.prompt}><textarea className="input" rows={3} value={prompt} onChange={e => setPrompt(e.target.value)} maxLength={2000} /></Field>
        {choice && <Field label={kind === 'single' ? t('Options (tick the correct one)') : t('Options (tick every correct one)')} full error={f.errors.options || f.errors.correct}>
          <div className="stack" style={{ gap: 6 }}>
            {opts.map((o, i) => (
              <div key={i} className="row" style={{ gap: 8 }}>
                <input type={kind === 'single' ? 'radio' : 'checkbox'} name="correct" checked={correct.includes(i)} onChange={() => mark(i)} aria-label={t('Correct')} />
                <input className="input" style={{ flex: 1 }} value={o} maxLength={300} placeholder={`${t('Option')} ${String.fromCharCode(65 + i)}`}
                  onChange={e => setOpts(opts.map((x, n) => (n === i ? e.target.value : x)))} />
                {opts.length > 2 && <button className="icon-btn" aria-label={t('Remove')} onClick={() => { setOpts(opts.filter((_, n) => n !== i)); setCorrect(correct.filter(c => c !== i).map(c => (c > i ? c - 1 : c))); }}><Icon name="i-x" /></button>}
              </div>))}
            {opts.length < 8 && <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => setOpts([...opts, ''])}><Icon name="i-plus" size="sm" /> {t('Add option')}</button>}
          </div></Field>}
        {kind === 'true_false' && <Field label={t('Correct answer')} full error={f.errors.answer}>
          <div className="row" style={{ gap: 16 }}>
            <label className="row" style={{ gap: 6 }}><input type="radio" checked={tf === true} onChange={() => setTf(true)} /> {t('True')}</label>
            <label className="row" style={{ gap: 6 }}><input type="radio" checked={tf === false} onChange={() => setTf(false)} /> {t('False')}</label>
          </div></Field>}
        {kind === 'short' && <Field label={t('Accepted answers (one per line)')} full error={f.errors.accepted} hint={t('Capital letters and extra spaces are ignored.')}>
          <textarea className="input" rows={3} value={accepted} onChange={e => setAccepted(e.target.value)} /></Field>}
        {kind === 'long' && <div className="info full" style={{ gridColumn: '1 / -1' }}><Icon name="i-info" /><span>{t('Long answers are marked by you after the student submits. The result is final once every long answer is marked.')}</span></div>}
        <Field label={t('Explanation (shown with results)')} full error={f.errors.explanation}><textarea className="input" rows={2} value={explanation} onChange={e => setExplanation(e.target.value)} maxLength={1000} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      {confirmRemove && <Confirm title={t('Remove question')} text={t('Remove this question from the quiz?')} danger confirmLabel={t('Remove')}
        onConfirm={async () => { await api.post(`/quizzes/${quizId}/questions/${question.id}/remove`); toast(t('Question removed')); onSaved(); }} onClose={() => setConfirmRemove(false)} />}
    </Modal>
  );
}

// =================================================================== staff: results
function ResultsTab({ quizId }: { quizId: string }) {
  const t = useT();
  const nav = useNavigate();
  const r = useAsync<any>(() => api.get(`/quizzes/${quizId}/results`), [quizId]);
  const [filter, setFilter] = useState<'all' | 'mark' | 'none'>('all');
  if (r.loading && !r.data) return <Loading />;
  if (r.error) return <ErrorBox error={r.error} onRetry={r.reload} />;
  const { summary: s, students, questions } = r.data;
  const rows = students.filter((x: any) => filter === 'all' || (filter === 'mark' ? x.toMark : !x.attempts));
  const state = (x: any) => x.toMark ? 'to_mark' : x.inProgress && x.score == null ? 'in_progress' : x.score != null ? 'marked' : 'not_started';
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="grid g4">
        <Kpi label={t('Submitted')} value={`${s.submitted}/${s.enrolled}`} sub={`${s.notStarted} ${t('not started')}${s.inProgress ? ` · ${s.inProgress} ${t('in progress')}` : ''}`} />
        <Kpi label={t('Average')} value={s.averagePct == null ? '—' : `${s.averagePct}%`} sub={s.highestPct == null ? undefined : `${t('highest')} ${s.highestPct}% · ${t('lowest')} ${s.lowestPct}%`} />
        <Kpi label={t('To mark')} value={s.toMark} sub={s.toMark ? t('long answers waiting') : t('all marked')} />
      </div>
      <Card title={t('Students')} pad={false} right={<select className="input" style={{ width: 'auto' }} value={filter} onChange={e => setFilter(e.target.value as any)}>
        <option value="all">{t('All students')}</option><option value="mark">{t('To mark')}</option><option value="none">{t('Not started')}</option></select>}>
        {!rows.length ? <Empty text={t('No students here.')} /> :
          <div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Roll no')}</th><th>{t('Student')}</th><th>{t('Section')}</th><th>{t('Status')}</th><th>{t('Score')}</th><th>{t('Attempts')}</th><th>{t('Submitted')}</th></tr></thead>
            <tbody>{rows.map((x: any) => (
              <tr key={x.studentId} onClick={() => x.bestAttemptId && nav(`/quizzes/attempts/${x.bestAttemptId}`)} style={{ cursor: x.bestAttemptId ? 'pointer' : 'default' }}>
                <td>{x.rollNo ?? '—'}</td><td>{x.studentName}</td><td>{x.section}</td>
                <td><StatusChip status={state(x)} />{x.autoSubmitted && <span className="muted small"> · {t('time ran out')}</span>}</td>
                <td>{x.score == null ? '—' : <><b>{x.score}</b>/{x.maxScore} <span className="muted small">({pct(x.score, x.maxScore)}%)</span></>}</td>
                <td>{x.attempts || '—'}</td><td>{x.submittedAt ? fmtDateTime(x.submittedAt) : '—'}</td>
              </tr>))}</tbody>
          </table></div>}
      </Card>
      <Card title={t('Questions')} pad={false}>
        <div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>#</th><th>{t('Question')}</th><th>{t('Type')}</th><th>{t('Answered')}</th><th>{t('Correct')}</th><th>{t('Average marks')}</th></tr></thead>
          <tbody>{questions.map((x: any) => {
            const p = x.seen ? Math.round((100 * x.correct) / x.seen) : null;
            return (
              <tr key={x.id}>
                <td>{x.seq}</td><td style={{ maxWidth: 380 }}>{x.prompt}</td><td>{t(kindLabel(x.kind))}</td><td>{x.answered}/{x.seen}</td>
                <td>{p == null ? '—' : <span style={{ color: p < 40 ? 'var(--danger)' : p < 70 ? 'var(--warning)' : 'var(--success)', fontWeight: 600 }}>{p}%</span>}</td>
                <td>{x.avgMarks == null ? (x.toMark ? t('to mark') : '—') : `${Math.round(x.avgMarks * 100) / 100}/${x.marks}`}</td>
              </tr>);
          })}</tbody>
        </table></div>
      </Card>
    </div>
  );
}

// =================================================================== students and parents
function MyQuizzes() {
  const t = useT();
  const nav = useNavigate();
  const toast = useToast();
  const { me } = useAuth();
  const data = useAsync<any[]>(() => api.get('/quizzes/mine'), []);
  const [start, setStart] = useState<any | null>(null);
  const isStudent = me?.activeRole === 'student';
  if (data.loading && !data.data) return <div className="page"><Loading /></div>;
  if (data.error) return <div className="page"><ErrorBox error={data.error} onRetry={data.reload} /></div>;
  const groups = data.data!;
  return (
    <div className="page">
      <PageHead title={isStudent ? t('My quizzes') : t('Quizzes')} sub={isStudent ? t('Quizzes from your teachers. Answers are saved as you go.') : t("Your children's online quizzes and results")} />
      {!groups.length && <Empty text={t('No quizzes yet.')} icon="i-quiz" />}
      {groups.map(g => {
        const open = g.quizzes.filter((z: any) => z.state === 'open');
        const soon = g.quizzes.filter((z: any) => z.state === 'scheduled');
        const done = g.quizzes.filter((z: any) => z.state === 'closed');
        return (
          <div key={g.studentId} className="stack" style={{ gap: 14, marginBottom: 20 }}>
            {groups.length > 1 || !isStudent ? <h3 style={{ margin: 0 }}>{g.name}{g.classSection && <span className="muted small"> · {g.classSection}</span>}</h3> : null}
            {!g.quizzes.length && <Empty text={t('No quizzes yet.')} icon="i-quiz" />}
            {[[t('Open now'), open], [t('Coming up'), soon], [t('Finished'), done]].map(([label, list]: any) => !list.length ? null : (
              <Card key={label} title={`${label} (${list.length})`} pad={false}>
                <div className="tbl-wrap" tabIndex={0}><table className="tbl">
                  <thead><tr><th>{t('Quiz')}</th><th>{z0(list) ? t('Opens') : t('Closes')}</th><th>{t('Time limit')}</th><th>{t('Result')}</th><th /></tr></thead>
                  <tbody>{list.map((z: any) => (
                    <tr key={z.id}>
                      <td><b>{z.title}</b><div className="muted small">{z.subjectName} · {z.questionCount} {t('questions')} · {z.totalMarks} {t('marks')}</div></td>
                      <td>{fmtDateTime(z.state === 'scheduled' ? z.opensAt : z.closesAt)}</td>
                      <td>{z.timeLimitMin ? `${z.timeLimitMin} ${t('min')}` : t('None')}</td>
                      <td><ResultCell z={z} /></td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {z.canStart && <button className="btn primary sm" onClick={() => (z.inProgressId ? nav(`/quizzes/attempts/${z.inProgressId}`) : setStart(z))}>
                          {z.inProgressId ? t('Continue') : z.attempts.length ? t('Try again') : t('Start quiz')}</button>}
                        {z.best && <Link className="btn sm" style={{ marginInlineStart: 6 }} to={`/quizzes/attempts/${z.best.attemptId}`}>{t('View result')}</Link>}
                        {!z.best && z.attempts.some((a: any) => a.status !== 'in_progress') && <Link className="btn sm" style={{ marginInlineStart: 6 }} to={`/quizzes/attempts/${z.attempts.filter((a: any) => a.status !== 'in_progress').slice(-1)[0].id}`}>{t('My answers')}</Link>}
                      </td>
                    </tr>))}</tbody>
                </table></div>
              </Card>))}
          </div>);
      })}
      {start && <Confirm title={start.title} confirmLabel={t('Start now')} onClose={() => setStart(null)} onConfirm={async () => {
        try {
          const r = await api.post(`/quizzes/${start.id}/attempts`);
          nav(`/quizzes/attempts/${r.attempt.id}`);
        } catch (e) { toast(errorText(e)); data.reload(); throw e; }
      }}>
        <ul style={{ margin: 0, paddingInlineStart: 18 }}>
          <li>{start.questionCount} {t('questions')} · {start.totalMarks} {t('marks')}</li>
          <li>{start.timeLimitMin ? `${t('Time limit')}: ${start.timeLimitMin} ${t('min')}. ${t('The timer keeps running if you close the page.')}` : `${t('No time limit. Submit before')} ${fmtDateTime(start.closesAt)}.`}</li>
          <li>{t('Attempts left')}: {start.attemptsLeft}</li>
          <li>{start.releaseResults === 'after_submit' ? t('You will see your score when you submit.') : `${t('Results will be shown after')} ${fmtDateTime(start.closesAt)}.`}</li>
        </ul>
        {start.instructions && <div className="info" style={{ marginTop: 10 }}><Icon name="i-info" /><span>{start.instructions}</span></div>}
      </Confirm>}
    </div>
  );
}
const z0 = (list: any[]) => list[0]?.state === 'scheduled';

function ResultCell({ z }: { z: any }) {
  const t = useT();
  if (z.best) return <span><b>{z.best.score}</b>/{z.best.maxScore} <span className="muted small">({pct(z.best.score, z.best.maxScore)}%)</span>{z.awaitingMarking && <div className="muted small">{t('Long answers not marked yet')}</div>}</span>;
  if (z.inProgressId) return <StatusChip status="in_progress" />;
  if (z.attempts.length) return <span className="muted small">{t('Submitted')} · {t('results after')} {fmtDateTime(z.closesAt)}</span>;
  if (z.state === 'closed') return <span className="muted small">{t('Not attempted')}</span>;
  return <span className="muted">—</span>;
}

// =================================================================== attempt: take or review
export function AttemptPage() {
  const { attemptId } = useParams();
  const a = useAsync<any>(() => api.get(`/quizzes/attempts/${attemptId}`), [attemptId]);
  if (a.loading && !a.data) return <div className="page"><Loading /></div>;
  if (a.error) return <div className="page"><ErrorBox error={a.error} onRetry={a.reload} /></div>;
  return a.data.inProgress ? <TakeQuiz paper={a.data} onDone={d => a.setData(d)} /> : <Review r={a.data} reload={a.reload} />;
}

function TakeQuiz({ paper, onDone }: { paper: any; onDone: (review: any) => void }) {
  const t = useT();
  const toast = useToast();
  const offset = useRef(new Date(paper.attempt.serverNow).getTime() - Date.now());
  const deadline = new Date(paper.attempt.deadlineAt).getTime();
  const [now, setNow] = useState(Date.now() + offset.current);
  const [answers, setAnswers] = useState<Record<string, any>>(() => Object.fromEntries(paper.questions.map((q: any) => [q.id, q.response])));
  const dirty = useRef<Set<string>>(new Set());
  const [saved, setSaved] = useState<{ at?: Date; error?: string; busy?: boolean }>({});
  const [confirm, setConfirm] = useState(false);
  const submitting = useRef(false);
  const left = deadline - now;
  const timed = !!paper.quiz.timeLimitMin;

  const flush = async () => {
    if (!dirty.current.size) return;
    const ids = [...dirty.current];
    dirty.current.clear();
    setSaved(s => ({ ...s, busy: true }));
    try {
      await api.put(`/quizzes/attempts/${paper.attempt.id}/answers`, { answers: ids.map(id => ({ questionId: id, response: answers[id] ?? null })) });
      setSaved({ at: new Date() });
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'TIME_UP' || e.code === 'ATTEMPT_SUBMITTED')) { await finish(true); return; }
      ids.forEach(id => dirty.current.add(id));
      setSaved({ error: errorText(e) });
    }
  };
  const finish = async (auto = false) => {
    if (submitting.current) return;
    submitting.current = true;
    try {
      const body = { answers: Object.entries(answers).map(([questionId, response]) => ({ questionId, response: response ?? null })) };
      const r = await api.post(`/quizzes/attempts/${paper.attempt.id}/submit`, body).catch(async e => {
        if (e instanceof ApiError && e.code === 'ATTEMPT_SUBMITTED') return api.get(`/quizzes/attempts/${paper.attempt.id}`);
        throw e;
      });
      toast(auto ? t('Time is up. Your answers were submitted.') : t('Quiz submitted'));
      onDone(r);
    } catch (e) { submitting.current = false; toast(errorText(e)); }
  };

  // Tick the clock; submit when time runs out
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now() + offset.current), 500);
    return () => clearInterval(h);
  }, []);
  useEffect(() => { if (left <= 0) finish(true); }, [left <= 0]); // eslint-disable-line react-hooks/exhaustive-deps
  // Autosave a moment after each change, and before leaving
  useEffect(() => {
    if (!dirty.current.size) return;
    const h = setTimeout(flush, 1500);
    return () => clearTimeout(h);
  }, [answers]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current.size) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const set = (qid: string, v: any) => { dirty.current.add(qid); setAnswers(a => ({ ...a, [qid]: v })); };
  const answered = paper.questions.filter((q: any) => { const v = answers[q.id]; return Array.isArray(v) ? v.length : !!(v && String(v).trim()); }).length;
  const urgent = timed && left < 60_000;
  return (
    <div className="page" style={{ maxWidth: 860 }}>
      <PageHead title={paper.quiz.title} crumbs={<><Link to="/quizzes">{t('Quizzes')}</Link> / {paper.quiz.subjectName}</>}
        sub={`${paper.questions.length} ${t('questions')} · ${paper.quiz.totalMarks} ${t('marks')}${paper.attempt.attemptNo > 1 ? ` · ${t('Attempt')} ${paper.attempt.attemptNo}` : ''}`} />
      <div className="card" role="timer" aria-live={urgent ? 'assertive' : 'off'} style={{ position: 'sticky', top: 8, zIndex: 5, padding: '10px 14px', marginBottom: 14, display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
        borderColor: urgent ? 'var(--danger)' : undefined }}>
        <span className="row" style={{ gap: 6, fontSize: 20, fontWeight: 700, color: urgent ? 'var(--danger)' : left < 5 * 60_000 ? 'var(--warning)' : undefined, fontVariantNumeric: 'tabular-nums' }}>
          <Icon name="i-clock" /> {clock(left)}</span>
        <span className="muted small">{timed ? t('left') : `${t('until the quiz closes')}`}</span>
        <span className="muted small">{answered}/{paper.questions.length} {t('answered')}</span>
        <span className="small" style={{ marginInlineStart: 'auto', color: saved.error ? 'var(--danger)' : undefined }}>
          {saved.busy ? t('Saving…') : saved.error ? `${t('Not saved')}: ${saved.error}` : saved.at ? `${t('Saved')} ${saved.at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}` : ''}</span>
        <button className="btn primary" onClick={() => { flush(); setConfirm(true); }}>{t('Submit')}</button>
      </div>
      {paper.quiz.instructions && <div className="info" style={{ marginBottom: 14 }}><Icon name="i-info" /><span>{paper.quiz.instructions}</span></div>}
      <div className="stack" style={{ gap: 12 }}>
        {paper.questions.map((q: any) => (
          <fieldset key={q.id} className="card" style={{ padding: 14, margin: 0, border: '1px solid var(--border)' }}>
                        <div className="row" style={{ gap: 8, alignItems: 'flex-start', marginBottom: 10 }}>
              <b>Q{q.n}.</b><div style={{ flex: 1, whiteSpace: 'pre-wrap' }}>{q.prompt}</div>
              <span className="muted small" style={{ whiteSpace: 'nowrap' }}>{q.marks} {q.marks === 1 ? t('mark') : t('marks')}</span>
            </div>
            <AnswerInput q={q} value={answers[q.id]} onChange={v => set(q.id, v)} />
          </fieldset>))}
      </div>
      <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}><button className="btn primary" onClick={() => { flush(); setConfirm(true); }}>{t('Submit quiz')}</button></div>
      {confirm && <Confirm title={t('Submit quiz')} confirmLabel={t('Submit')} onClose={() => setConfirm(false)} onConfirm={() => finish()}
        text={answered < paper.questions.length ? `${paper.questions.length - answered} ${t('questions are not answered. Submit anyway? You cannot change answers after submitting.')}` : t('You cannot change answers after submitting.')} />}
    </div>
  );
}

function AnswerInput({ q, value, onChange }: { q: any; value: any; onChange: (v: any) => void }) {
  const t = useT();
  const picked: string[] = Array.isArray(value) ? value : [];
  if (q.kind === 'short') return <input className="input" value={value ?? ''} maxLength={300} onChange={e => onChange(e.target.value)} placeholder={t('Your answer')} aria-label={`Q${q.n}`} />;
  if (q.kind === 'long') return <textarea className="input" rows={5} value={value ?? ''} maxLength={5000} onChange={e => onChange(e.target.value)} placeholder={t('Your answer')} aria-label={`Q${q.n}`} />;
  const multi = q.kind === 'multiple';
  return (
    <div className="stack" style={{ gap: 6 }}>
      {multi && <span className="muted small">{t('Choose all that are correct.')}</span>}
      {q.options.map((o: any) => {
        const on = picked.includes(o.id);
        return (
          <label key={o.id} className="row" style={{ gap: 10, padding: '8px 10px', borderRadius: 8, cursor: 'pointer', border: `1px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent-50)' : undefined }}>
            <input type={multi ? 'checkbox' : 'radio'} name={`q-${q.id}`} checked={on}
              onChange={() => onChange(multi ? (on ? picked.filter(x => x !== o.id) : [...picked, o.id]) : [o.id])} />
            <span>{t(o.text)}</span>
          </label>);
      })}
    </div>
  );
}

function Review({ r, reload }: { r: any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const { can, me } = useAuth();
  const staff = !['student', 'parent'].includes(me?.activeRole ?? '');
  const canMark = staff && can('quizzes.manage');
  const [marks, setMarks] = useState<Record<string, { marks: string; feedback: string }>>(() =>
    Object.fromEntries(r.questions.map((q: any) => [q.id, { marks: q.marksAwarded == null ? '' : String(q.marksAwarded), feedback: q.feedback ?? '' }])));
  const [busy, setBusy] = useState(false);
  const at = r.attempt;
  const pending = r.questions.filter((q: any) => q.kind === 'long' && q.marksAwarded == null && q.response).length;
  const saveMarks = async () => {
    const changed = r.questions.filter((q: any) => {
      const m = marks[q.id];
      return m.marks !== '' && (Number(m.marks) !== q.marksAwarded || (m.feedback || null) !== (q.feedback ?? null));
    }).map((q: any) => ({ questionId: q.id, marks: Number(marks[q.id].marks), feedback: marks[q.id].feedback || null }));
    if (!changed.length) { toast(t('Nothing to save')); return; }
    setBusy(true);
    try { const res = await api.post(`/quizzes/attempts/${at.id}/mark`, { marks: changed }); toast(res.status === 'graded' ? t('Marks saved. The result is final.') : t('Marks saved')); reload(); }
    catch (e) { toast(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="page" style={{ maxWidth: 900 }}>
      <PageHead title={r.quiz.title} crumbs={<><Link to="/quizzes">{t('Quizzes')}</Link>{staff && <> / <Link to={`/quizzes/${at.quizId}`}>{r.quiz.subjectName}</Link></>}</>}
        sub={<>{staff || me?.activeRole === 'parent' ? `${at.studentName} · ` : ''}{t('Attempt')} {at.attemptNo} · {t('Submitted')} {fmtDateTime(at.submittedAt)}{at.autoSubmitted ? ` · ${t('time ran out')}` : ''}</>} />
      <div className="grid g4" style={{ marginBottom: 14 }}>
        <Kpi label={t('Score')} value={r.released ? <>{at.score}<span className="muted" style={{ fontSize: '0.6em' }}>/{at.maxScore}</span></> : '—'}
          sub={r.released ? `${pct(at.score, at.maxScore)}%` : `${t('Results after')} ${fmtDateTime(r.resultsAt)}`} />
        <Kpi label={t('Status')} value={<StatusChip status={at.status === 'submitted' ? 'to_mark' : at.status === 'graded' ? 'marked' : at.status} />} sub={at.status === 'submitted' ? t('Long answers not marked yet') : undefined} />
      </div>
      {!r.released && <div className="info" style={{ marginBottom: 14 }}><Icon name="i-info" /><span>{t('Your answers are saved. Your teacher will release the results after the quiz closes.')}</span></div>}
      {r.released && !r.answersShown && !staff && <div className="info" style={{ marginBottom: 14 }}><Icon name="i-info" /><span>{t('Correct answers will be shown when the quiz closes or when you have no attempts left.')}</span></div>}
      <div className="stack" style={{ gap: 12 }}>
        {r.questions.map((q: any) => {
          const key: string[] = q.answerKey ?? [];
          const picked: string[] = Array.isArray(q.response) ? q.response : [];
          const tone = q.isCorrect === true ? 'var(--success)' : q.isCorrect === false ? 'var(--danger)' : 'var(--warning)';
          return (
            <div key={q.id} className="card" style={{ padding: 14, borderInlineStart: r.released ? `4px solid ${tone}` : undefined }}>
              <div className="row" style={{ gap: 8, alignItems: 'flex-start', marginBottom: 8 }}>
                <b>Q{q.n}.</b><div style={{ flex: 1, whiteSpace: 'pre-wrap' }}>{q.prompt}</div>
                <span className="small" style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>
                  {r.released ? (q.marksAwarded == null ? <span style={{ color: 'var(--warning)' }}>{t('to mark')}</span> : `${q.marksAwarded}/${q.marks}`) : `${q.marks} ${t('marks')}`}</span>
              </div>
              {['single', 'multiple', 'true_false'].includes(q.kind) ? (
                <ul style={{ margin: 0, paddingInlineStart: 0, listStyle: 'none' }} className="stack">
                  {q.options.map((o: any) => {
                    const mine = picked.includes(o.id), right = key.includes(o.id);
                    return <li key={o.id} className="row" style={{ gap: 8, padding: '4px 8px', borderRadius: 6, background: mine ? 'var(--accent-50)' : undefined }}>
                      <span style={{ width: 16 }}>{mine ? '●' : '○'}</span><span style={{ flex: 1 }}>{t(o.text)}</span>
                      {r.answersShown && right && <span className="small" style={{ color: 'var(--success)', fontWeight: 600 }}><Icon name="i-check" size="sm" /> {t('Correct answer')}</span>}
                    </li>;
                  })}
                </ul>
              ) : (
                <div>
                  <div className="muted small">{t('Answer')}:</div>
                  <div style={{ whiteSpace: 'pre-wrap', padding: '6px 8px', background: 'var(--muted)', borderRadius: 6 }}>{q.response ?? <span className="muted">{t('Not answered')}</span>}</div>
                  {r.answersShown && q.kind === 'short' && <div className="small" style={{ marginTop: 6, color: 'var(--success)' }}>{t('Accepted answers')}: {key.join(' · ')}</div>}
                </div>
              )}
              {!picked.length && !q.response && ['single', 'multiple', 'true_false'].includes(q.kind) && <div className="muted small" style={{ marginTop: 4 }}>{t('Not answered')}</div>}
              {r.answersShown && q.explanation && <div className="small" style={{ marginTop: 8 }}><span className="muted">{t('Explanation')}:</span> {q.explanation}</div>}
              {!canMark && q.feedback && <div className="info" style={{ marginTop: 8 }}><Icon name="i-message" /><span>{t('Teacher')}: {q.feedback}</span></div>}
              {canMark ? (
                <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  <label className="small row" style={{ gap: 6 }}>{t('Marks')}
                    <input className="input" style={{ width: 70 }} inputMode="decimal" value={marks[q.id].marks} onChange={e => setMarks({ ...marks, [q.id]: { ...marks[q.id], marks: e.target.value } })} /> / {q.marks}</label>
                  <input className="input" style={{ flex: 1, minWidth: 200 }} placeholder={t('Feedback for the student (optional)')} value={marks[q.id].feedback} maxLength={1000}
                    onChange={e => setMarks({ ...marks, [q.id]: { ...marks[q.id], feedback: e.target.value } })} />
                </div>) : null}
            </div>);
        })}
      </div>
      {canMark && <div className="row" style={{ justifyContent: 'flex-end', gap: 10, marginTop: 16, position: 'sticky', bottom: 8 }}>
        {pending > 0 && <span className="muted small">{pending} {t('long answers to mark')}</span>}
        <button className="btn primary" disabled={busy} onClick={saveMarks}>{t('Save marks')}</button>
      </div>}
    </div>
  );
}
