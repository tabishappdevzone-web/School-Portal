import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download } from '../api';
import { useAuth } from '../auth';
import { addDays, localToday } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';

const PL_CHIP: Record<string, string> = { draft: 'neutral', submitted: 'warn', reviewed: 'ok', returned: 'bad' };
const fmtDeadline = (d: string) => new Date(d).toLocaleString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

export function PlannersPage() {
  const { can } = useAuth();
  const nav = useNavigate();
  const reviewer = can('planner.review');
  const [view, setView] = useState<'mine' | 'review'>(reviewer ? 'review' : 'mine');
  const [week, setWeek] = useState(localToday());
  const monday = addDays(week, 1 - (((new Date(week + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1));
  const list = useAsync(() => api.get(`/planners?view=${view}&from=${view === 'review' ? monday : addDays(localToday(), -35)}&to=${view === 'review' ? addDays(monday, 5) : addDays(localToday(), 35)}`), [view, monday]);
  const [create, setCreate] = useState(false);
  const [tab, setTab] = useState<'submitted' | 'missing' | 'coverage'>('submitted');
  return (
    <>
      <PageHead title="Planners" sub="Deadlines: weekly by Saturday 12:00 for the next week, monthly by the 25th, daily by 07:30."
        actions={<>{can('planner.write') && reviewer && <Tabs value={view} onChange={setView} tabs={[['review', 'Review'], ['mine', 'Mine']]} />}
          {can('planner.write') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="i-plus" size="sm" /> New planner</button>}</>} />
      {view === 'review' && <div className="toolbar">
        <button className="btn" onClick={() => setWeek(addDays(monday, -7))} aria-label="Previous week"><Icon name="i-chev-l" size="sm" /></button>
        <b>Week of {fmtDate(monday)}</b>
        <button className="btn" onClick={() => setWeek(addDays(monday, 7))} aria-label="Next week"><Icon name="i-chev-r" size="sm" /></button>
      </div>}
      {list.loading ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : view === 'review' ? <>
        <Tabs value={tab} onChange={setTab} tabs={[['submitted', 'Submitted', list.data.rows.length], ['missing', 'Missing', list.data.missing.length], ['coverage', 'Coverage by teacher']]} />
        <div className="card" style={{ marginTop: 12 }}>
          {tab === 'submitted' && <table className="tbl"><thead><tr><th>Teacher</th><th>Section · subject</th><th>Type</th><th>Status</th><th className="num">Coverage</th></tr></thead>
            <tbody>{list.data.rows.map((p: any) => <tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => nav(`/planners/${p.id}`)}><td><Link to={`/planners/${p.id}`}>{p.teacherName}</Link></td>
              <td>{p.sectionLabel} · {p.subjectName}</td><td>{p.periodType} {fmtDate(p.startDate)}</td><td><span className={`chip ${PL_CHIP[p.status]}`}>{p.status}</span>{p.version > 1 && <span className="muted small"> v{p.version}</span>}</td>
              <td className="num">{p.coverage ?? 0}%</td></tr>)}</tbody></table>}
          {tab === 'missing' && <table className="tbl"><thead><tr><th>Teacher</th><th>Section · subject</th><th>Deadline</th></tr></thead>
            <tbody>{list.data.missing.map((m: any, i: number) => <tr key={i}><td>{m.teacherName}</td><td>{m.sectionLabel} · {m.subjectName}</td>
              <td style={m.overdue ? { color: 'var(--danger)' } : undefined}>{fmtDeadline(m.deadline)}{m.overdue ? ' · overdue' : ''}</td></tr>)}</tbody></table>}
          {tab === 'coverage' && <table className="tbl"><thead><tr><th>Teacher</th><th className="num">Planners</th><th className="num">Coverage</th></tr></thead>
            <tbody>{list.data.perTeacher.map((t: any) => <tr key={t.teacherName}><td>{t.teacherName}</td><td className="num">{t.planners}</td><td className="num">{t.coverage ?? '—'}%</td></tr>)}</tbody></table>}
          {((tab === 'submitted' && !list.data.rows.length) || (tab === 'missing' && !list.data.missing.length)) && <Empty text="Nothing here for this week." />}
        </div>
      </> : list.data.rows.length === 0 ? <Empty text="No planner yet. Create one or copy last week." icon="i-layers" /> : (
        <div className="card"><table className="tbl"><thead><tr><th>Period</th><th>Section · subject</th><th>Status</th><th>Deadline</th><th className="num">Items</th><th className="num">Coverage</th></tr></thead>
          <tbody>{list.data.rows.map((p: any) => <tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => nav(`/planners/${p.id}`)}>
            <td><Link to={`/planners/${p.id}`}>{p.periodType} · {fmtDate(p.startDate)}</Link></td><td>{p.sectionLabel} · {p.subjectName}</td>
            <td><span className={`chip ${PL_CHIP[p.status]}`}>{p.status}</span></td><td className="small" style={p.overdue ? { color: 'var(--danger)' } : undefined}>{fmtDeadline(p.deadline)}{p.overdue ? ' · overdue' : ''}</td>
            <td className="num">{p.items}</td><td className="num">{p.coverage ?? 0}%</td></tr>)}</tbody></table></div>
      )}
      {create && <CreatePlanner mine={list.data?.rows ?? []} onClose={() => setCreate(false)} onDone={id => nav(`/planners/${id}`)} />}
    </>
  );
}

function CreatePlanner({ mine, onClose, onDone }: { mine: any[]; onClose: () => void; onDone: (id: string) => void }) {
  const asg = useAsync(() => api.get('/teacher-assignments'), []);
  const { me } = useAuth();
  const f = useForm({ periodType: 'weekly', pair: '', date: addDays(localToday(), 7), copyFromId: '' });
  const own = (asg.data ?? []).filter((a: any) => a.staffId === me!.staffId);
  useEffect(() => { if (!f.values.pair && own[0]) f.set('pair', `${own[0].sectionId}|${own[0].subjectId}`); }, [own.length]); // eslint-disable-line
  return (
    <Modal title="New planner" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy || !f.values.pair} onClick={() => f.submit(async () => {
        const [sectionId, subjectId] = f.values.pair.split('|');
        const r = await api.post('/planners', { periodType: f.values.periodType, sectionId, subjectId, date: f.values.date, copyFromId: f.values.copyFromId || undefined });
        onDone(r.id);
      })}>Create</button></>}>
      <div className="form-grid">
        <Field label="Type" full><div className="seg">{['daily', 'weekly', 'monthly'].map(t => <button key={t} type="button" className={f.values.periodType === t ? 'P on' : ''} onClick={() => f.set('periodType', t)}>{t}</button>)}</div></Field>
        <Field label="Section and subject" required full error={f.errors.subjectId}><select {...f.bind('pair')}>{own.map((a: any) => <option key={a.id} value={`${a.sectionId}|${a.subjectId}`}>{a.sectionLabel} · {a.subjectName}</option>)}</select></Field>
        <Field label="Any date in the period" required hint="Week is set to Mon–Sat, month to the 1st–last"><input type="date" {...f.bind('date')} /></Field>
        <Field label="Copy from"><select {...f.bind('copyFromId')}><option value="">— start empty —</option>{mine.map(p => <option key={p.id} value={p.id}>{p.periodType} {fmtDate(p.startDate)} · {p.sectionLabel} {p.subjectName}</option>)}</select></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

const blankItem = () => ({ plannedDate: '', topic: '', objectives: '', activities: '', resources: '', assessment: '', homework: '', coverage: 'planned', coverageNote: '' });

export function PlannerDetail() {
  const { id = '' } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const p = useAsync(() => api.get(`/planners/${id}`), [id]);
  const [items, setItems] = useState<any[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [review, setReview] = useState<null | 'reviewed' | 'returned'>(null);
  const [submit, setSubmit] = useState(false);
  useEffect(() => { if (p.data) setItems(p.data.items.length ? p.data.items.map((i: any) => ({ ...i, plannedDate: i.plannedDate ?? '' })) : [blankItem()]); }, [p.data]);
  if (p.loading && !p.data) return <Loading />;
  if (p.error) return <ErrorBox error={p.error} />;
  const pl = p.data;
  const ro = pl.readOnly;
  const set = (i: number, k: string, v: string) => setItems(xs => xs.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  const save = async (quiet = false) => {
    setErrors({});
    try {
      await api.patch(`/planners/${id}`, { items: items.filter(x => x.topic.trim()).map(x => ({ ...x, plannedDate: x.plannedDate || null })) });
      if (!quiet) toast(pl.status === 'draft' || pl.status === 'returned' ? 'Saved' : 'Saved as a new version');
      p.reload(); return true;
    } catch (e: any) { setErrors(e?.fieldErrors?.() ?? {}); toast(errorText(e), 'bad'); return false; }
  };
  return (
    <>
      <PageHead title={`${pl.subjectName} · ${pl.sectionLabel}`} crumbs={<Link to="/planners">Planners</Link>}
        sub={<>{pl.periodType} {fmtDate(pl.startDate)} – {fmtDate(pl.endDate)} · {pl.teacherName} · <span className={`chip ${PL_CHIP[pl.status]}`}>{pl.status}</span> · coverage {pl.coverage ?? 0}%{pl.version > 1 ? ` · version ${pl.version}` : ''}</>}
        actions={<>
          <button className="btn" onClick={() => download(`/planners/${id}?format=pdf`, 'planner.pdf').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> PDF</button>
          {!ro && <button className="btn" onClick={() => save()}>Save</button>}
          {!ro && ['draft', 'returned'].includes(pl.status) && <button className="btn primary" onClick={() => setSubmit(true)}>Submit</button>}
          {ro && can('planner.review') && pl.status === 'submitted' && <>
            <button className="btn" onClick={() => setReview('returned')}>Return for changes</button>
            <button className="btn primary" onClick={() => setReview('reviewed')}>Mark reviewed</button></>}
        </>} />
      {pl.reviewComment && <div className={`info ${pl.status === 'returned' ? 'warn' : ''}`} style={{ marginBottom: 12 }}><Icon name="i-message" /><span><b>Review:</b> {pl.reviewComment} — {pl.reviewedBy}, {fmtDateTime(pl.reviewedAt)}</span></div>}
      {!ro && pl.status === 'draft' && <div className={`info ${new Date(pl.deadline) < new Date() ? 'warn' : ''}`} style={{ marginBottom: 12 }}><Icon name="i-clock" /><span>Due {fmtDeadline(pl.deadline)}{new Date(pl.deadline) < new Date() ? ' — overdue' : ''}</span></div>}
      <div className="stack">{items.map((it, i) => (
        <Card key={it.id ?? i} title={<>Item {i + 1}{it.diaryEntryId && <span className="chip ok" style={{ marginInlineStart: 8 }}>in diary</span>}</>}
          right={!ro && <div className="row">
            {it.id && !it.diaryEntryId && <button className="btn sm" onClick={async () => { try { await api.post(`/planner-items/${it.id}/publish-to-diary`, {}); toast('Published to the daily diary'); p.reload(); } catch (e) { toast(errorText(e), 'bad'); } }}>Publish to diary</button>}
            <button className="icon-btn" aria-label="Remove item" onClick={() => setItems(xs => xs.filter((_, j) => j !== i))}><Icon name="i-x" /></button></div>}>
          <div className="form-grid">
            <Field label="Date"><input type="date" className="input" value={it.plannedDate} disabled={ro} onChange={e => set(i, 'plannedDate', e.target.value)} min={pl.startDate} max={pl.endDate} /></Field>
            <Field label="Topic" required error={errors[`items[${i}].topic`]}><input className="input" value={it.topic} disabled={ro} maxLength={200} onChange={e => set(i, 'topic', e.target.value)} /></Field>
            {(['objectives', 'activities', 'resources', 'assessment', 'homework'] as const).map(k => (
              <Field key={k} label={k[0].toUpperCase() + k.slice(1)}><textarea className="input" rows={2} maxLength={1000} disabled={ro} value={it[k] ?? ''} onChange={e => set(i, k, e.target.value)} /></Field>))}
            <Field label="Coverage (after teaching)" error={errors[`items[${i}].coverageNote`]} full>
              <div className="row">
                <div className="seg">{[['planned', 'Planned'], ['done', 'Done'], ['partly', 'Partly'], ['not_done', 'Not done']].map(([v, l]) =>
                  <button key={v} type="button" disabled={ro} className={it.coverage === v ? (v === 'done' ? 'P on' : v === 'not_done' ? 'A on' : 'L on') : ''} onClick={() => set(i, 'coverage', v)}>{l}</button>)}</div>
                {['partly', 'not_done'].includes(it.coverage) && <input className="input" placeholder="Note (required)" value={it.coverageNote ?? ''} disabled={ro} maxLength={300} onChange={e => set(i, 'coverageNote', e.target.value)} style={{ flex: 1 }} />}
              </div></Field>
          </div>
        </Card>))}</div>
      {!ro && <button className="btn" style={{ marginTop: 12 }} onClick={() => setItems(xs => [...xs, blankItem()])}><Icon name="i-plus" size="sm" /> Add item</button>}
      {pl.revisions.length > 0 && <Card title="Version history"><ul className="timeline">{pl.revisions.map((r: any) => <li key={r.version}><div className="small">Version {r.version} replaced by {r.changedBy} · {fmtDateTime(r.changedAt)}</div></li>)}</ul></Card>}
      {submit && <Confirm title="Submit planner?" confirmLabel="Submit" onClose={() => setSubmit(false)} text="Changes after submission are saved as new versions that reviewers can see."
        onConfirm={async () => { if (await save(true)) { await api.post(`/planners/${id}/submit`); toast('Planner submitted'); p.reload(); } }} />}
      {review && <ReviewModal id={id} action={review} onClose={() => setReview(null)} onDone={() => { setReview(null); toast('Review saved; teacher notified'); p.reload(); }} />}
    </>
  );
}

function ReviewModal({ id, action, onClose, onDone }: { id: string; action: 'reviewed' | 'returned'; onClose: () => void; onDone: () => void }) {
  const [comment, setComment] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={action === 'returned' ? 'Return for changes' : 'Mark reviewed'} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => { try { await api.post(`/planners/${id}/review`, { action, comment: comment || undefined }); onDone(); } catch (e) { setErr(errorText(e)); } }}>Save</button></>}>
      <Field label={action === 'returned' ? 'What should change? (required)' : 'Comment (optional)'} full><textarea className="input" rows={3} value={comment} onChange={e => setComment(e.target.value)} maxLength={1000} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}
