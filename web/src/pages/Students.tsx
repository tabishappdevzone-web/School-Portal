import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, download, openFile, qs } from '../api';
import { CertificatesCard, ClearanceBox, CorrectionModal } from './Records';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { useSections } from '../lookups';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, Icon, Initials, Loading, Modal, PageHead, StatusChip, Tabs, today,
  useAsync, useForm, usePaged, useToast, errorText,
} from '../ui';

export function StudentsList() {
  const { me, can } = useAuth();
  const t = useT();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState(false);
  const sectionId = params.get('sectionId') || '';
  const status = params.get('status') || '';
  const sections = useSections();
  const list = usePaged(c => api.get(`/students${qs({ q, sectionId, status, cursor: c, limit: 50 })}`), [q, sectionId, status]);
  const isFamily = ['parent', 'student'].includes(me!.activeRole);
  const title = me!.activeRole === 'parent' ? t('My children') : me!.activeRole === 'student' ? t('My profile') : t('Students');
  const setParam = (k: string, v: string) => { const p = new URLSearchParams(params); v ? p.set(k, v) : p.delete(k); setParams(p, { replace: true }); };

  return (
    <>
      <PageHead title={title} sub={isFamily ? undefined : 'Search by name or GR number. Results are limited to the records your role may see.'}
        actions={<>
          {sectionId && can('certificates.issue') && <button className="btn" onClick={() => download(`/id-cards?sectionId=${sectionId}`, 'id-cards.pdf').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-card" size="sm" /> {t('ID cards')}</button>}
          {can('students.manage') && <button className="btn primary" onClick={() => setAdding(true)}><Icon name="i-plus" size="sm" /> Add student</button>}
        </>} />
      {!isFamily && <div className="toolbar">
        <input className="input search-in" placeholder={`${t('Search')}…`} value={q} onChange={e => setQ(e.target.value)} aria-label="Search students" />
        <select className="input" value={sectionId} onChange={e => setParam('sectionId', e.target.value)} aria-label="Section">
          <option value="">All sections</option>{sections.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select>
        <select className="input" value={status} onChange={e => setParam('status', e.target.value)} aria-label="Status">
          <option value="">Active</option><option value="withdrawn">Withdrawn</option><option value="graduated">Graduated</option><option value="all">All</option></select>
      </div>}
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : (
        <div className="card"><div className="tbl-wrap" tabIndex={0}>
          <table className="tbl cardify">
            <thead><tr><th>{t('Name')}</th><th>GR No.</th><th>{t('Class')}</th><th>Roll</th>{!isFamily && <th>{t('Guardian')}</th>}<th>{t('Status')}</th></tr></thead>
            <tbody>
              {list.rows.map((s: any) => (
                <tr key={s.id}>
                  <td data-l={t('Name')}><div className="person"><Initials name={s.fullName} /><Link to={`/students/${s.id}`}>{s.fullName}</Link></div></td>
                  <td data-l="GR No.">{s.grNo}</td><td data-l={t('Class')}>{s.classSection ?? '—'}</td><td data-l="Roll">{s.rollNo ?? '—'}</td>
                  {!isFamily && <td data-l={t('Guardian')}>{s.primaryGuardian ?? '—'}</td>}
                  <td data-l={t('Status')}><StatusChip status={s.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          {list.loading && <Loading />}
          {!list.loading && !list.rows.length && <Empty text={t('No records')} icon="i-users" />}
          {list.hasMore && <div className="tbl-foot"><button className="btn" onClick={list.loadMore}>{t('Load more')}</button></div>}
        </div></div>
      )}
      {adding && <AddStudent onClose={() => setAdding(false)} onDone={id => { setAdding(false); list.reload(); }} />}
    </>
  );
}

function GuardianFields({ f, prefix }: { f: ReturnType<typeof useForm<any>>; prefix: string }) {
  const t = useT();
  const e = (k: string) => f.errors[`${prefix}.${k}`];
  return (
    <>
      <Field label={t('Guardian name')} required error={e('fullName')}><input {...f.bind(`${prefix}.fullName`)} /></Field>
      <Field label={t('Relationship')} required error={e('relationship')}>
        <select {...f.bind(`${prefix}.relationship`)}>{['father', 'mother', 'guardian', 'other'].map(r => <option key={r} value={r}>{t(r)}</option>)}</select></Field>
      <Field label={t('Mobile')} required error={e('mobile')} hint="Used for parent sign-in by OTP"><input {...f.bind(`${prefix}.mobile`)} placeholder="03XX XXXXXXX" inputMode="tel" /></Field>
      <Field label={t('Email')} error={e('email')}><input {...f.bind(`${prefix}.email`)} type="email" /></Field>
      <Field label="WhatsApp/SMS updates" full><label className="row"><input type="checkbox" checked={!!f.values[prefix]?.messagingConsent} onChange={ev => f.set(`${prefix}.messagingConsent`, ev.target.checked)} /> Guardian agreed to receive messages (consent recorded)</label></Field>
    </>
  );
}

function AddStudent({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const t = useT();
  const { can } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const sections = useSections();
  const f = useForm<any>({ fullName: '', dateOfBirth: '', gender: 'male', sectionId: '', rollNo: '', grNo: '', bformNo: '', address: '', medicalNotes: '',
    g0: { fullName: '', relationship: 'father', mobile: '', email: '', messagingConsent: false } });
  const save = () => f.submit(async () => {
    const v = f.values;
    const r = await api.post('/students', {
      fullName: v.fullName, dateOfBirth: v.dateOfBirth, gender: v.gender, sectionId: v.sectionId, rollNo: v.rollNo, grNo: v.grNo,
      bformNo: v.bformNo, address: v.address, medicalNotes: v.medicalNotes, guardians: [v.g0],
    });
    toast(`Student added · ${r.grNo}`);
    onDone(r.id);
    nav(`/students/${r.id}`);
  });
  // Map server field names (guardians[0].x) onto the form's g0.x
  const errors = Object.fromEntries(Object.entries(f.errors).map(([k, v]) => [k.replace('guardians[0]', 'g0'), v]));
  const ff = { ...f, errors };
  return (
    <Modal title="Add student" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={save}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Student full name')} required error={errors.fullName}><input {...f.bind('fullName')} /></Field>
        <Field label={t('Date of birth')} required error={errors.dateOfBirth}><input type="date" {...f.bind('dateOfBirth')} /></Field>
        <Field label={t('Gender')} required><select {...f.bind('gender')}><option value="male">{t('Male')}</option><option value="female">{t('Female')}</option></select></Field>
        <Field label={t('Section')} required error={errors.sectionId}><select {...f.bind('sectionId')}><option value="">Choose…</option>
          {sections.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select></Field>
        <Field label="GR number" error={errors.grNo} hint="Leave empty to assign the next number"><input {...f.bind('grNo')} /></Field>
        <Field label="Roll number" error={errors.rollNo} hint="Leave empty to assign the next number"><input {...f.bind('rollNo')} /></Field>
        <Field label="Address" full error={errors.address}><input {...f.bind('address')} /></Field>
        {can('students.restricted') && <>
          <Field label={t('B-form number')} error={errors.bformNo} hint="Restricted · stored encrypted"><input {...f.bind('bformNo')} placeholder="00000-0000000-0" /></Field>
          <Field label="Medical notes" error={errors.medicalNotes} hint="Restricted · stored encrypted"><input {...f.bind('medicalNotes')} /></Field>
        </>}
        <div className="full"><h4 style={{ margin: '8px 0 0' }}>{t('Guardian')}</h4></div>
        <GuardianFields f={ff as any} prefix="g0" />
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function StudentProfile() {
  const { id = '' } = useParams();
  const { can, me } = useAuth();
  const t = useT();
  const toast = useToast();
  const s = useAsync(() => api.get(`/students/${id}`), [id]);
  const [tab, setTab] = useState<'overview' | 'guardians' | 'history' | 'documents' | 'certificates'>('overview');
  const [modal, setModal] = useState<null | 'edit' | 'guardian' | 'transfer' | 'withdraw' | 'reenrol' | 'correction'>(null);
  const [editGuardian, setEditGuardian] = useState<any>(null);
  if (s.loading && !s.data) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const st = s.data;
  const manage = can('students.manage');
  const certs = can('certificates.issue') || manage;
  const family = (!!me!.guardianId && me!.linkedStudents.some(x => x.id === st.id)) || me!.studentId === st.id;
  const done = (msg: string) => { setModal(null); setEditGuardian(null); toast(msg); s.reload(); };

  return (
    <>
      <PageHead title={st.fullName} crumbs={<Link to="/students">{me!.activeRole === 'parent' ? t('My children') : t('Students')}</Link>}
        sub={<>{st.grNo} · {st.enrolment?.classSection ?? 'Not enrolled'}{st.enrolment?.rollNo ? ` · Roll ${st.enrolment.rollNo}` : ''} · <StatusChip status={st.status} /></>}
        actions={family ? <button className="btn" onClick={() => setModal('correction')}><Icon name="i-pen" size="sm" /> {t('Request a correction')}</button> : manage && <>
          <button className="btn" onClick={() => setModal('edit')}><Icon name="i-pen" size="sm" /> {t('Edit')}</button>
          {st.status === 'active' ? <>
            <button className="btn" onClick={() => setModal('transfer')}><Icon name="i-repeat" size="sm" /> Transfer</button>
            <button className="btn danger" onClick={() => setModal('withdraw')}>Withdraw</button>
          </> : <button className="btn primary" onClick={() => setModal('reenrol')}>Re-enrol</button>}
        </>} />
      {st.view === 'basic' && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-shield" /><span>Basic view: your role sees name, GR number and class only.</span></div>}
      <Tabs value={tab} onChange={setTab} tabs={[['overview', t('Overview')], ...(st.view !== 'basic' ? [['guardians', t('Guardians'), st.guardians.length], ['documents', t('Documents'), st.documents.length]] as any : []), ['history', 'Enrolment history', st.enrolments.length], ...(certs && st.view !== 'basic' ? [['certificates', t('Certificates')]] as any : [])]} />
      <div style={{ marginTop: 16 }}>
        {tab === 'overview' && <div className="grid g2">
          <Card title="Student">
            <dl className="kv">
              <dt>GR number</dt><dd>{st.grNo}</dd>
              {st.dateOfBirth && <><dt>{t('Date of birth')}</dt><dd>{fmtDate(st.dateOfBirth)}</dd></>}
              <dt>{t('Gender')}</dt><dd>{t(st.gender === 'male' ? 'Male' : 'Female')}</dd>
              {st.address !== undefined && <><dt>Address</dt><dd>{st.address || '—'}</dd></>}
              {st.previousSchool !== undefined && <><dt>{t('Previous school')}</dt><dd>{st.previousSchool || '—'}</dd></>}
              <dt>{t('B-form number')}</dt><dd>{st.bformNo ?? st.bformNoMasked ?? '—'}{st.bformNo && <span className="chip neutral" style={{ marginInlineStart: 8 }}>restricted</span>}</dd>
              {st.leftOn && <><dt>Left on</dt><dd>{fmtDate(st.leftOn)}</dd></>}
            </dl>
          </Card>
          <Card title="Current enrolment">
            {st.enrolment ? <dl className="kv">
              <dt>Session</dt><dd>{st.enrolment.sessionName}</dd><dt>{t('Class')}</dt><dd>{st.enrolment.classSection}</dd>
              <dt>{t('Campus')}</dt><dd>{st.enrolment.campusName}</dd><dt>Roll number</dt><dd>{st.enrolment.rollNo ?? '—'}</dd>
              <dt>Since</dt><dd>{fmtDate(st.enrolment.validFrom)}</dd>
            </dl> : <p className="muted">No active enrolment.</p>}
          </Card>
          {st.view === 'full' && <Card title="Medical & emergency (restricted)">
            <dl className="kv"><dt>Medical notes</dt><dd>{st.medicalNotes || '—'}</dd>
              <dt>Emergency contacts</dt><dd>{st.emergencyContacts?.length ? st.emergencyContacts.map((c: any) => `${c.name} (${c.relationship ?? ''}) ${c.phone}`).join(', ') : '—'}</dd></dl>
            <p className="muted small">Viewing this card is recorded in the audit log.</p>
          </Card>}
        </div>}

        {tab === 'guardians' && <Card title={t('Guardians')} right={manage && <button className="btn sm primary" onClick={() => setModal('guardian')}><Icon name="i-plus" size="sm" /> {t('Add')}</button>} pad={false}>
          <table className="tbl"><thead><tr><th>{t('Name')}</th><th>{t('Relationship')}</th><th>{t('Mobile')}</th><th>WhatsApp consent</th><th>Account</th><th>Access</th>{manage && <th />}</tr></thead>
            <tbody>{st.guardians.map((g: any) => (
              <tr key={g.guardianId}><td><b>{g.fullName}</b>{g.contactPriority === 1 && <span className="chip neutral" style={{ marginInlineStart: 6 }}>primary</span>}</td>
                <td>{t(g.relationship)}</td><td>{g.mobile ?? '—'}</td><td>{g.whatsappConsent ? <StatusChip status={g.whatsappConsent} /> : '—'}</td>
                <td>{g.accountStatus ? <StatusChip status={g.accountStatus} /> : '—'}</td><td>{g.accessStatus ? <StatusChip status={g.accessStatus} /> : '—'}</td>
                {manage && <td><button className="btn sm ghost" onClick={() => setEditGuardian(g)}>{t('Edit')}</button></td>}</tr>))}</tbody></table>
        </Card>}

        {tab === 'documents' && <Card title={t('Documents')} pad={false}>
          {st.documents.length ? <table className="tbl"><tbody>{st.documents.map((d: any) => (
            <tr key={d.id}><td><Icon name="i-paperclip" size="sm" /> {d.fileName}</td><td>{d.docType.replace('_', ' ')}</td><td className="muted small">{Math.ceil(d.sizeBytes / 1024)} KB</td>
              <td><button className="btn sm" onClick={() => openFile(d.id).catch(e => toast(String(e.message), 'bad'))}>Open</button></td></tr>))}</tbody></table>
            : <Empty text="No documents" icon="i-file" />}
        </Card>}

        {tab === 'certificates' && <CertificatesCard st={st} />}
        {tab === 'history' && <Card title="Enrolment history" pad={false}>
          <table className="tbl"><thead><tr><th>Session</th><th>{t('Class')}</th><th>Roll</th><th>From</th><th>To</th><th>{t('Status')}</th><th>Reason</th></tr></thead>
            <tbody>{st.enrolments.map((e: any) => <tr key={e.id}><td>{e.sessionName}</td><td>{e.classSection}</td><td>{e.rollNo ?? '—'}</td>
              <td>{fmtDate(e.validFrom)}</td><td>{fmtDate(e.validTo)}</td><td><StatusChip status={e.status} /></td><td className="muted small">{e.changeReason ?? ''}</td></tr>)}</tbody></table>
        </Card>}
      </div>

      {modal === 'edit' && <EditStudent st={st} onClose={() => setModal(null)} onDone={() => done('Student updated')} />}
      {modal === 'guardian' && <GuardianModal studentId={id} onClose={() => setModal(null)} onDone={() => done('Guardian linked')} />}
      {editGuardian && <GuardianModal studentId={id} existing={editGuardian} onClose={() => setEditGuardian(null)} onDone={() => done('Guardian updated')} />}
      {modal === 'transfer' && <MoveModal kind="transfer" st={st} onClose={() => setModal(null)} onDone={() => done('Student transferred')} />}
      {modal === 'reenrol' && <MoveModal kind="re-enrol" st={st} onClose={() => setModal(null)} onDone={() => done('Student re-enrolled')} />}
      {modal === 'correction' && <CorrectionModal students={[{ id: st.id, fullName: st.fullName }]} studentId={st.id} onClose={() => setModal(null)}
        onDone={() => { setModal(null); toast(t('Request sent to the school office')); }} />}
      {modal === 'withdraw' && <WithdrawModal st={st} onClose={() => setModal(null)} onDone={() => done('Student withdrawn')} />}
    </>
  );
}

function EditStudent({ st, onClose, onDone }: { st: any; onClose: () => void; onDone: () => void }) {
  const { can } = useAuth();
  const t = useT();
  const f = useForm<any>({ fullName: st.fullName, dateOfBirth: st.dateOfBirth ?? '', gender: st.gender, grNo: st.grNo, address: st.address ?? '',
    previousSchool: st.previousSchool ?? '', bformNo: st.bformNo ?? '', medicalNotes: st.medicalNotes ?? '',
    ec: st.emergencyContacts?.[0] ?? { name: '', relationship: '', phone: '' } });
  const save = () => f.submit(async () => {
    const v = f.values;
    const body: any = { fullName: v.fullName, dateOfBirth: v.dateOfBirth, gender: v.gender, grNo: v.grNo, address: v.address, previousSchool: v.previousSchool,
      emergencyContacts: v.ec.name && v.ec.phone ? [v.ec] : [] };
    if (can('students.restricted')) { body.bformNo = v.bformNo; body.medicalNotes = v.medicalNotes; }
    await api.patch(`/students/${st.id}`, body);
    onDone();
  });
  return (
    <Modal title={`${t('Edit')} — ${st.fullName}`} wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={save}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Name')} required error={f.errors.fullName}><input {...f.bind('fullName')} /></Field>
        <Field label={t('Date of birth')} error={f.errors.dateOfBirth}><input type="date" {...f.bind('dateOfBirth')} /></Field>
        <Field label={t('Gender')}><select {...f.bind('gender')}><option value="male">{t('Male')}</option><option value="female">{t('Female')}</option></select></Field>
        <Field label="GR number" error={f.errors.grNo}><input {...f.bind('grNo')} /></Field>
        <Field label="Address" full error={f.errors.address}><input {...f.bind('address')} /></Field>
        <Field label={t('Previous school')} error={f.errors.previousSchool}><input {...f.bind('previousSchool')} /></Field>
        <Field label="Emergency contact name"><input {...f.bind('ec.name')} /></Field>
        <Field label="Emergency contact relationship"><input {...f.bind('ec.relationship')} /></Field>
        <Field label="Emergency contact phone"><input {...f.bind('ec.phone')} /></Field>
        {can('students.restricted') && <>
          <Field label={t('B-form number')} error={f.errors.bformNo} hint="Restricted"><input {...f.bind('bformNo')} placeholder="00000-0000000-0" /></Field>
          <Field label="Medical notes" error={f.errors.medicalNotes} hint="Restricted" full><textarea {...f.bind('medicalNotes')} rows={2} /></Field>
        </>}
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function GuardianModal({ studentId, existing, onClose, onDone }: { studentId: string; existing?: any; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const f = useForm<any>(existing
    ? { g: { fullName: existing.fullName, relationship: existing.relationship, contactPriority: String(existing.contactPriority ?? 1), receivesAlerts: existing.receivesAlerts, accessStatus: existing.accessStatus, email: existing.email ?? '', whatsappNo: existing.whatsappNo ?? '' } }
    : { g: { fullName: '', relationship: 'father', mobile: '', email: '', messagingConsent: false } });
  const save = () => f.submit(async () => {
    const g = f.values.g;
    if (existing) await api.patch(`/students/${studentId}/guardians/${existing.guardianId}`, { ...g, contactPriority: Number(g.contactPriority) });
    else await api.post(`/students/${studentId}/guardians`, g);
    onDone();
  });
  const errors = Object.fromEntries(Object.entries(f.errors).map(([k, v]) => [`g.${k}`, v]));
  return (
    <Modal title={existing ? `${t('Edit')} — ${existing.fullName}` : `${t('Add')} ${t('Guardian')}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={save}>{t('Save')}</button></>}>
      <div className="form-grid">
        {existing ? <>
          <Field label={t('Name')} error={errors['g.fullName']}><input {...f.bind('g.fullName')} /></Field>
          <Field label={t('Relationship')}><select {...f.bind('g.relationship')}>{['father', 'mother', 'guardian', 'other'].map(r => <option key={r} value={r}>{t(r)}</option>)}</select></Field>
          <Field label="Contact priority"><select {...f.bind('g.contactPriority')}>{[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}</select></Field>
          <Field label="WhatsApp number" error={errors['g.whatsappNo']}><input {...f.bind('g.whatsappNo')} /></Field>
          <Field label={t('Email')} error={errors['g.email']}><input {...f.bind('g.email')} /></Field>
          <Field label="Access to this student" hint="Revoking keeps history but blocks future access">
            <select {...f.bind('g.accessStatus')}><option value="active">Active</option><option value="revoked">Revoked</option></select></Field>
          <Field label="Alerts" full><label className="row"><input type="checkbox" checked={!!f.values.g.receivesAlerts} onChange={e => f.set('g.receivesAlerts', e.target.checked)} /> Receives absence and school alerts</label></Field>
        </> : <GuardianFields f={{ ...f, errors } as any} prefix="g" />}
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function MoveModal({ kind, st, onClose, onDone }: { kind: 'transfer' | 're-enrol'; st: any; onClose: () => void; onDone: () => void }) {
  const sections = useSections();
  const f = useForm({ sectionId: '', effectiveDate: today(), reason: '' });
  const save = () => f.submit(async () => { await api.post(`/students/${st.id}/${kind}`, f.values); onDone(); });
  return (
    <Modal title={kind === 'transfer' ? `Transfer ${st.fullName}` : `Re-enrol ${st.fullName}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Confirm</button></>}>
      <p className="muted">{kind === 'transfer' ? 'Moves the student to another section or campus in the same session. The current enrolment is closed and kept in history.' : 'Creates a new active enrolment.'}</p>
      <div className="form-grid">
        <Field label="New section" required error={f.errors.sectionId} full><select {...f.bind('sectionId')}><option value="">Choose…</option>
          {sections.data?.filter(s => s.id !== st.enrolment?.sectionId).map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select></Field>
        <Field label="Effective date" required error={f.errors.effectiveDate}><input type="date" {...f.bind('effectiveDate')} /></Field>
        <Field label="Reason" required error={f.errors.reason} full><input {...f.bind('reason')} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function WithdrawModal({ st, onClose, onDone }: { st: any; onClose: () => void; onDone: () => void }) {
  const [leftOn, setLeftOn] = useState(today());
  const [reason, setReason] = useState('');
  return (
    <Confirm title={`Withdraw ${st.fullName}`} danger confirmLabel="Withdraw" onClose={onClose}
      onConfirm={async () => { await api.post(`/students/${st.id}/withdraw`, { leftOn, reason }); onDone(); }}
      text="The enrolment is closed and the student's own login (if any) is deactivated. Records stay available. The School Leaving Certificate is issued afterwards from the Certificates tab.">
      <ClearanceBox studentId={st.id} />
      <div className="form-grid">
        <Field label="Leaving date" required><input type="date" className="input" value={leftOn} onChange={e => setLeftOn(e.target.value)} /></Field>
        <Field label="Reason" required><input className="input" value={reason} onChange={e => setReason(e.target.value)} /></Field>
      </div>
    </Confirm>
  );
}
