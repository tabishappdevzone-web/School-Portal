import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, download, openFile, qs } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { useClasses, useSections } from '../lookups';
import {
  Card, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs, useAsync, useForm, usePaged, useToast, errorText,
} from '../ui';

const OPEN = 'submitted,under_review,info_requested,test_scheduled,waitlisted';

export function AdmissionsList() {
  const { can, me } = useAuth();
  const t = useT();
  const [params, setParams] = useSearchParams();
  const view = params.get('status') || 'open';
  const [q, setQ] = useState('');
  const [newApp, setNewApp] = useState(false);
  const [newInq, setNewInq] = useState(false);
  const status = view === 'open' ? OPEN : view === 'all' || view === 'inquiries' ? '' : view;
  const list = usePaged(c => api.get(`/admissions/applications${qs({ status, q, cursor: c, duplicates: view === 'duplicates' ? 'true' : '' })}`), [status, q, view]);
  const inquiries = useAsync(() => (view === 'inquiries' ? api.get('/admissions/inquiries') : Promise.resolve([])), [view]);
  const counts: Record<string, number> = list.extra.counts ?? {};
  const openCount = OPEN.split(',').reduce((n, s) => n + (counts[s] ?? 0), 0);
  const nav = useNavigate();

  return (
    <>
      <PageHead title={t('Admissions')} sub={<>Online form: <a href={`/admissions/${me!.tenant.code}`} target="_blank" rel="noreferrer">/admissions/{me!.tenant.code}</a></>}
        actions={can('admissions.manage') && <>
          <button className="btn" onClick={() => setNewInq(true)}><Icon name="i-phone" size="sm" /> Record inquiry</button>
          <button className="btn primary" onClick={() => setNewApp(true)}><Icon name="i-plus" size="sm" /> Walk-in application</button></>} />
      <Tabs value={view} onChange={v => setParams(v === 'open' ? {} : { status: v }, { replace: true })} tabs={[
        ['open', 'Open', openCount], ['approved', t('approved'), counts.approved ?? 0], ['rejected', t('rejected'), counts.rejected ?? 0],
        ['duplicates', 'Possible duplicates'], ['all', t('All')], ['inquiries', 'Inquiries'],
      ]} />
      {view === 'inquiries' ? (
        <div className="card" style={{ marginTop: 12 }}>{inquiries.loading ? <Loading /> : (
          <table className="tbl"><thead><tr><th>Date</th><th>Source</th><th>{t('Guardian')}</th><th>{t('Mobile')}</th><th>{t('Class')}</th><th>Notes</th><th>Application</th></tr></thead>
            <tbody>{inquiries.data!.map((i: any) => <tr key={i.id}><td>{fmtDate(i.createdAt)}</td><td>{i.source.replace('_', ' ')}</td><td>{i.guardianName}</td>
              <td>{i.mobile}</td><td>{i.classWanted ?? '—'}</td><td className="muted small">{i.notes ?? ''}</td><td>{i.applicationNo ?? '—'}</td></tr>)}
              {!inquiries.data!.length && <tr><td colSpan={7}><Empty text="No inquiries yet" /></td></tr>}</tbody></table>)}
        </div>
      ) : <>
        <div className="toolbar" style={{ marginTop: 12 }}>
          <input className="input search-in" placeholder="Search name, application no. or mobile…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search applications" />
        </div>
        {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : <div className="card"><div className="tbl-wrap" tabIndex={0}>
          <table className="tbl cardify">
            <thead><tr><th>Application</th><th>Student</th><th>{t('Class')}</th><th>{t('Guardian')}</th><th>Submitted</th><th>{t('Status')}</th></tr></thead>
            <tbody>{list.rows.map((a: any) => (
              <tr key={a.id} style={{ cursor: 'pointer' }} onClick={() => nav(`/admissions/applications/${a.id}`)}>
                <td data-l="Application"><Link to={`/admissions/applications/${a.id}`} onClick={e => e.stopPropagation()}>{a.applicationNo}</Link>
                  {a.possibleDuplicate && <span className="chip warn" style={{ marginInlineStart: 6 }}>duplicate?</span>}<div className="muted small">{a.source === 'office' ? 'Office' : 'Online'}</div></td>
                <td data-l="Student">{a.studentName}<div className="muted small">{fmtDate(a.dateOfBirth)} · {a.gender}</div></td>
                <td data-l={t('Class')}>{a.className}<div className="muted small">{a.campusName} · {a.sessionName}</div></td>
                <td data-l={t('Guardian')}>{a.guardianName}<div className="muted small">{a.guardianMobile}</div></td>
                <td data-l="Submitted">{fmtDateTime(a.submittedAt)}{a.testAt && <div className="muted small">Test {fmtDateTime(a.testAt)}</div>}</td>
                <td data-l={t('Status')}><StatusChip status={a.status} /></td>
              </tr>))}</tbody>
          </table>
          {list.loading && <Loading />}
          {!list.loading && !list.rows.length && <Empty text="No applications here" icon="i-user-plus" />}
          {list.hasMore && <div className="tbl-foot"><button className="btn" onClick={list.loadMore}>{t('Load more')}</button></div>}
        </div></div>}
      </>}
      {newApp && <WalkInApplication onClose={() => setNewApp(false)} />}
      {newInq && <InquiryModal onClose={() => setNewInq(false)} onDone={() => { setNewInq(false); setParams({ status: 'inquiries' }); inquiries.reload(); }} />}
    </>
  );
}

function InquiryModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const f = useForm({ source: 'walk_in', guardianName: '', mobile: '', classWanted: '', notes: '' });
  return (
    <Modal title="Record inquiry" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => { await api.post('/admissions/inquiries', f.values); onDone(); })}>Save</button></>}>
      <div className="form-grid">
        <Field label="Source"><select {...f.bind('source')}><option value="walk_in">Walk-in</option><option value="phone">Phone</option><option value="web">Web</option></select></Field>
        <Field label="Guardian name" required error={f.errors.guardianName}><input {...f.bind('guardianName')} /></Field>
        <Field label="Mobile" required error={f.errors.mobile}><input {...f.bind('mobile')} placeholder="03XX XXXXXXX" /></Field>
        <Field label="Class wanted"><input {...f.bind('classWanted')} /></Field>
        <Field label="Notes" full><input {...f.bind('notes')} /></Field>
      </div>
    </Modal>
  );
}

function WalkInApplication({ onClose }: { onClose: () => void }) {
  const t = useT();
  const toast = useToast();
  const nav = useNavigate();
  const classes = useClasses();
  const [key] = useState(() => crypto.randomUUID());
  const f = useForm<any>({ classId: '', student: { fullName: '', dateOfBirth: '', gender: 'male', bformNo: '', previousSchool: '' },
    guardian: { fullName: '', relationship: 'father', mobile: '', email: '', messagingConsent: false } });
  const save = () => f.submit(async () => {
    const v = f.values;
    const r = await api.post('/admissions/applications', {
      classId: v.classId, student: v.student, guardian: { ...v.guardian, email: v.guardian.email || undefined },
    }, { headers: { 'Idempotency-Key': key } });
    toast(`Application ${r.applicationNo} created`);
    nav(`/admissions/applications/${r.id}`);
  });
  return (
    <Modal title="Walk-in application" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={save}>{t('Submit')}</button></>}>
      <p className="muted">For guardians applying at the office. The guardian's mobile is not OTP-verified here; the office has confirmed it in person.</p>
      <div className="form-grid">
        <Field label={t('Class applied')} required error={f.errors.classId} full><select {...f.bind('classId')}><option value="">Choose…</option>
          {classes.data?.map((c: any) => <option key={c.id} value={c.id}>{c.name} — {c.campusName}{c.admissionOpen ? '' : ' (closed online)'}</option>)}</select></Field>
        <Field label={t('Student full name')} required error={f.errors['student.fullName']}><input {...f.bind('student.fullName')} /></Field>
        <Field label={t('Date of birth')} required error={f.errors['student.dateOfBirth']}><input type="date" {...f.bind('student.dateOfBirth')} /></Field>
        <Field label={t('Gender')}><select {...f.bind('student.gender')}><option value="male">{t('Male')}</option><option value="female">{t('Female')}</option></select></Field>
        <Field label={t('B-form number')} error={f.errors['student.bformNo']}><input {...f.bind('student.bformNo')} placeholder="00000-0000000-0" /></Field>
        <Field label={t('Previous school')} full><input {...f.bind('student.previousSchool')} /></Field>
        <Field label={t('Guardian name')} required error={f.errors['guardian.fullName']}><input {...f.bind('guardian.fullName')} /></Field>
        <Field label={t('Relationship')}><select {...f.bind('guardian.relationship')}>{['father', 'mother', 'guardian', 'other'].map(r => <option key={r} value={r}>{t(r)}</option>)}</select></Field>
        <Field label={t('Guardian mobile')} required error={f.errors['guardian.mobile']}><input {...f.bind('guardian.mobile')} placeholder="03XX XXXXXXX" /></Field>
        <Field label={t('Email')} error={f.errors['guardian.email']}><input {...f.bind('guardian.email')} /></Field>
        <Field label={t('Messaging consent')} full><label className="row"><input type="checkbox" checked={f.values.guardian.messagingConsent} onChange={e => f.set('guardian.messagingConsent', e.target.checked)} /> Guardian agreed to WhatsApp/SMS updates</label></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

type Action = { decision: string; label: string; perm: 'manage' | 'decide'; cls?: string };
const ACTIONS: Action[] = [
  { decision: 'under_review', label: 'Start review', perm: 'manage' },
  { decision: 'request_info', label: 'Request info', perm: 'manage' },
  { decision: 'schedule_test', label: 'Schedule test / interview', perm: 'manage' },
  { decision: 'waitlist', label: 'Waitlist', perm: 'decide' },
  { decision: 'reject', label: 'Reject', perm: 'decide', cls: 'danger' },
  { decision: 'approve', label: 'Approve & admit', perm: 'decide', cls: 'primary' },
];
const ALLOWED: Record<string, string[]> = {
  submitted: ['under_review', 'request_info', 'schedule_test', 'waitlist', 'approve', 'reject'],
  under_review: ['request_info', 'schedule_test', 'waitlist', 'approve', 'reject'],
  info_requested: ['under_review', 'schedule_test', 'waitlist', 'approve', 'reject'],
  test_scheduled: ['under_review', 'schedule_test', 'waitlist', 'approve', 'reject'],
  waitlisted: ['under_review', 'schedule_test', 'approve', 'reject'],
};

export function ApplicationDetail() {
  const { id = '' } = useParams();
  const { can } = useAuth();
  const t = useT();
  const app = useAsync(() => api.get(`/admissions/applications/${id}`), [id]);
  const [action, setAction] = useState<Action | null>(null);
  const toast = useToast();
  if (app.loading && !app.data) return <Loading />;
  if (app.error) return <ErrorBox error={app.error} onRetry={app.reload} />;
  const a = app.data;
  const fd = a.formData;
  const actions = ACTIONS.filter(x => (ALLOWED[a.status] ?? []).includes(x.decision) &&
    (x.perm === 'decide' ? can('admissions.decide') : can('admissions.manage', 'admissions.decide')));

  return (
    <>
      <PageHead title={fd.student.fullName} crumbs={<Link to="/admissions">{t('Admissions')}</Link>}
        sub={<>{a.applicationNo} · {a.className} ({a.campusName}) · {a.sessionName} · <StatusChip status={a.status} /></>}
        actions={<>{actions.map(x => <button key={x.decision} className={`btn ${x.cls ?? ''}`} onClick={() => setAction(x)}>{x.label}</button>)}
          <button className="btn" onClick={() => download(`/admissions/applications/${a.id}/acknowledgement`, `${a.applicationNo}.pdf`).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> {t('Acknowledgement')}</button>
          {a.studentId && <Link className="btn primary" to={`/students/${a.studentId}`}>Open student record</Link>}</>} />
      {a.possibleDuplicate && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" />
        <span>Possible duplicate of {a.duplicates.map((d: any) => <Link key={d.id} to={`/admissions/applications/${d.id}`} style={{ marginInlineEnd: 8 }}>{d.applicationNo} ({d.status})</Link>)}— review before deciding. Duplicates are never merged automatically.</span></div>}
      <div className="grid g2">
        <Card title={t('Student details')}><dl className="kv">
          <dt>{t('Name')}</dt><dd>{fd.student.fullName}</dd><dt>{t('Date of birth')}</dt><dd>{fmtDate(fd.student.dateOfBirth)}</dd>
          <dt>{t('Gender')}</dt><dd>{fd.student.gender}</dd><dt>{t('B-form number')}</dt><dd>{fd.student.bformNo ?? fd.student.bformMasked ?? '—'}</dd>
          <dt>{t('Previous school')}</dt><dd>{fd.student.previousSchool ?? '—'}</dd></dl></Card>
        <Card title={t('Guardian details')}><dl className="kv">
          <dt>{t('Name')}</dt><dd>{fd.guardian.fullName}</dd><dt>{t('Relationship')}</dt><dd>{t(fd.guardian.relationship)}</dd>
          <dt>{t('Mobile')}</dt><dd>{fd.guardian.mobile} {fd.consent?.mobileVerified && <span className="chip ok">verified</span>}</dd>
          <dt>{t('Email')}</dt><dd>{fd.guardian.email ?? '—'}</dd>
          <dt>WhatsApp/SMS</dt><dd>{fd.consent?.messagingConsent ? 'Opted in' : 'Not opted in'} <span className="muted small">({fd.consent?.textVersion})</span></dd></dl></Card>
        <Card title={t('Documents')} pad={false}>{a.documents.length ? <table className="tbl"><tbody>{a.documents.map((d: any) => (
          <tr key={d.id}><td><Icon name="i-paperclip" size="sm" /> {d.fileName}</td><td>{d.docType.replace('_', ' ')}</td>
            <td><button className="btn sm" onClick={() => openFile(d.id).catch(e => toast(e.message, 'bad'))}>Open</button></td></tr>))}</tbody></table>
          : <Empty text="No documents uploaded" icon="i-file" />}</Card>
        <Card title="History">
          <ul className="timeline">{a.history.map((h: any, i: number) => (
            <li key={i}><div><b>{t(h.toStatus).replace(/_/g, ' ')}</b> <span className="muted small">· {fmtDateTime(h.changedAt)}{h.actorName ? ` · ${h.actorName}` : ''}</span>
              {h.reason && <div className="small">{h.reason}</div>}</div></li>))}</ul>
          {a.testAt && <p className="small"><Icon name="i-calendar" size="sm" /> Test / interview: <b>{fmtDateTime(a.testAt)}</b></p>}
        </Card>
      </div>
      {action && <DecisionModal app={a} action={action} onClose={() => setAction(null)} onDone={msg => { setAction(null); toast(msg); app.reload(); }} />}
    </>
  );
}

function DecisionModal({ app, action, onClose, onDone }: { app: any; action: Action; onClose: () => void; onDone: (msg: string) => void }) {
  const sections = useSections(app.sessionId);
  const [key] = useState(() => crypto.randomUUID());
  const f = useForm({ reason: '', testAt: '', sectionId: '', grNo: '' });
  const d = action.decision;
  const save = () => f.submit(async () => {
    const v = f.values;
    const r = await api.post(`/admissions/applications/${app.id}/decision`, {
      decision: d, reason: v.reason || undefined, sectionId: v.sectionId || undefined, grNo: v.grNo || undefined,
      testAt: v.testAt ? new Date(v.testAt).toISOString() : undefined,
    }, { headers: { 'Idempotency-Key': key } });
    onDone(d === 'approve' ? `Admitted · GR ${r.grNo}, roll ${r.rollNo}. Guardian notified by SMS.` : 'Status updated. Guardian notified by SMS.');
  });
  const classSections = sections.data?.filter(s => s.classId === app.classId) ?? [];
  return (
    <Modal title={`${action.label} — ${app.applicationNo}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className={`btn ${action.cls ?? 'primary'}`} disabled={f.busy} onClick={save}>{action.label}</button></>}>
      <div className="form-grid">
        {d === 'approve' && <>
          <Field label="Admit into section" required error={f.errors.sectionId} full hint={`${app.className} sections in ${app.sessionName}`}>
            <select {...f.bind('sectionId')}><option value="">Choose…</option>{classSections.map(s => <option key={s.id} value={s.id}>{s.label} ({s.studentCount} students)</option>)}</select>
            {sections.data && !classSections.length && <div className="hint" style={{ color: 'var(--danger)' }}>No section of {app.className} exists in {app.sessionName}. Create one under School setup first.</div>}
          </Field>
          <Field label="GR number" error={f.errors.grNo} hint="Leave empty to assign the next number" full><input {...f.bind('grNo')} /></Field>
          <p className="muted small full">Approval creates the student record, enrolment, guardian link and a parent login (activated when the guardian signs in with an SMS code).</p>
        </>}
        {d === 'schedule_test' && <Field label="Date and time" required error={f.errors.testAt} full><input type="datetime-local" {...f.bind('testAt')} /></Field>}
        <Field label={d === 'reject' ? 'Reason (shown in history)' : d === 'request_info' ? 'What information is needed?' : 'Note'} required={d === 'reject' || d === 'request_info'} error={f.errors.reason} full>
          <textarea {...f.bind('reason')} rows={3} maxLength={500} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}
