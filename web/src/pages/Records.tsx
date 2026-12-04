import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, download, openFile, uploadFile } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs, today,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const FIELD_LABEL: Record<string, string> = {
  full_name: 'Full name', date_of_birth: 'Date of birth', gender: 'Gender', email: 'Email', whatsapp_no: 'WhatsApp number',
};
const FIELDS = { student: ['full_name', 'date_of_birth', 'gender'], guardian: ['full_name', 'email', 'whatsapp_no'] } as const;
const CERT_LABEL: Record<string, string> = { leaving: 'School Leaving Certificate', character: 'Character certificate', bonafide: 'Bonafide certificate' };
const rs = (n: number) => `Rs ${Math.round(n).toLocaleString('en-PK')}`;

// =================================================================== mobile change (FR-AUTH-06)
export function MobileChangeCard() {
  const t = useT();
  const { me, refreshMe } = useAuth();
  const toast = useToast();
  const [step, setStep] = useState<'idle' | 'request' | 'verify'>('idle');
  const [devCode, setDevCode] = useState<string | null>(null);
  const f = useForm({ mobile: '', currentPassword: '', code: '' });
  return (
    <Card title={t('Mobile number')}>
      <dl className="kv"><dt>{t('Registered mobile')}</dt><dd>{me!.mobile ?? '—'}</dd></dl>
      {step === 'idle' && <>
        <p className="muted small">{t('A new number replaces the current one only after you enter the code we send to it.')}</p>
        <button className="btn" onClick={() => setStep('request')}><Icon name="i-phone" size="sm" /> {t('Change mobile number')}</button>
      </>}
      {step === 'request' && <>
        <div className="form-grid">
          <Field label={t('New mobile number')} error={f.errors.mobile} required><input {...f.bind('mobile')} inputMode="tel" placeholder="03XX XXXXXXX" autoComplete="tel" /></Field>
          <Field label={t('Current password')} error={f.errors.currentPassword} required><input type="password" {...f.bind('currentPassword')} autoComplete="current-password" /></Field>
        </div>
        {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
        <div className="row">
          <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
            const r = await api.post('/me/mobile/request', { mobile: f.values.mobile, currentPassword: f.values.currentPassword });
            setDevCode(r.devCode ?? null); setStep('verify');
          })}><Icon name="i-send" size="sm" /> {t('Send code')}</button>
          <button className="btn ghost" onClick={() => { setStep('idle'); f.setValues({ mobile: '', currentPassword: '', code: '' }); }}>{t('Cancel')}</button>
        </div>
      </>}
      {step === 'verify' && <>
        <p className="small">{t('Enter the 6-digit code sent by SMS to')} <b>{f.values.mobile}</b>.</p>
        <Field label={t('Verification code')} error={f.errors.code}>
          <input {...f.bind('code')} inputMode="numeric" autoComplete="one-time-code" maxLength={6} style={{ maxWidth: 160 }} /></Field>
        {devCode && <div className="hint">Development mode — code: <b>{devCode}</b></div>}
        {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
        <div className="row">
          <button className="btn primary" disabled={f.busy || f.values.code.length !== 6} onClick={() => f.submit(async () => {
            await api.post('/me/mobile/verify', { mobile: f.values.mobile, code: f.values.code });
            await refreshMe(); setStep('idle'); f.setValues({ mobile: '', currentPassword: '', code: '' });
            toast(t('Mobile number changed'));
          })}><Icon name="i-check" size="sm" /> {t('Verify')}</button>
          <button className="btn ghost" onClick={() => setStep('request')}>{t('Back')}</button>
        </div>
      </>}
    </Card>
  );
}

// =================================================================== correction requests (FR-STU-06)
export function CorrectionModal({ students, studentId, onClose, onDone }: {
  students: { id: string; fullName: string }[]; studentId?: string; onClose: () => void; onDone: () => void;
}) {
  const t = useT();
  const { me } = useAuth();
  const isGuardian = !!me!.guardianId;
  const f = useForm({ studentId: studentId ?? students[0]?.id ?? '', target: 'student' as 'student' | 'guardian', field: 'full_name', newValue: '', reason: '' });
  const [file, setFile] = useState<File | null>(null);
  const fields = FIELDS[f.values.target];
  const save = () => f.submit(async () => {
    const evidenceFileId = file ? await uploadFile(file) : undefined;
    await api.post(`/students/${f.values.studentId}/corrections`, {
      target: f.values.target, field: f.values.field, newValue: f.values.newValue, reason: f.values.reason, evidenceFileId,
    });
    onDone();
  });
  const input = f.values.field === 'date_of_birth' ? <input type="date" {...f.bind('newValue')} />
    : f.values.field === 'gender' ? <select {...f.bind('newValue')}><option value="">{t('Choose…')}</option><option value="male">{t('Male')}</option><option value="female">{t('Female')}</option></select>
      : <input {...f.bind('newValue')} inputMode={f.values.field === 'whatsapp_no' ? 'tel' : f.values.field === 'email' ? 'email' : 'text'} />;
  return (
    <Modal title={t('Request a correction')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy || !f.values.newValue || f.values.reason.length < 5} onClick={save}>{t('Send to school')}</button></>}>
      <p className="muted small">{t('The school office checks the request. The record changes only after approval, and the old value is kept.')}</p>
      <div className="form-grid">
        {students.length > 1 && <Field label={t('Child')} full><select {...f.bind('studentId')}>{students.map(s => <option key={s.id} value={s.id}>{s.fullName}</option>)}</select></Field>}
        {isGuardian && <Field label={t('Whose details')}>
          <select className="input" value={f.values.target} onChange={e => { f.set('target', e.target.value); f.set('field', FIELDS[e.target.value as 'student'][0]); f.set('newValue', ''); }}>
            <option value="student">{t('Child')}</option><option value="guardian">{t('Mine (guardian)')}</option></select></Field>}
        <Field label={t('Detail')}>
          <select className="input" value={f.values.field} onChange={e => { f.set('field', e.target.value); f.set('newValue', ''); }}>
            {fields.map(k => <option key={k} value={k}>{t(FIELD_LABEL[k])}</option>)}</select></Field>
        <Field label={t('Correct value')} error={f.errors.newValue} required full>{input}</Field>
        <Field label={t('Reason')} error={f.errors.reason} required full hint={t('For example: the date on the B-form is different')}>
          <textarea className="input" rows={2} value={f.values.reason} onChange={e => f.set('reason', e.target.value)} /></Field>
        <Field label={t('Proof (optional)')} full hint={t('Photo or PDF of the B-form, CNIC or other document')}>
          <input type="file" accept="image/jpeg,image/png,application/pdf" onChange={e => setFile(e.target.files?.[0] ?? null)} /></Field>
      </div>
      <p className="muted small">{t('Mobile numbers are changed under My account with a verification code.')}</p>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

/** Family side: their requests with status, and a button to make a new one. */
export function MyCorrectionsCard() {
  const t = useT();
  const { me } = useAuth();
  const toast = useToast();
  const list = useAsync<any[]>(() => api.get('/corrections'), []);
  const [open, setOpen] = useState(false);
  const students = me!.studentId ? [{ id: me!.studentId, fullName: me!.fullName }] : me!.linkedStudents.map(s => ({ id: s.id, fullName: s.fullName }));
  if (!students.length) return null;
  return (
    <Card title={t('Correct a detail')} right={<button className="btn sm primary" onClick={() => setOpen(true)}><Icon name="i-plus" size="sm" /> {t('New request')}</button>}>
      <p className="muted small">{t('Ask the school office to correct a name, date of birth or contact detail.')}</p>
      {list.loading ? <Loading /> : !list.data?.length ? <p className="muted small">{t('No requests yet.')}</p> : list.data.map(c => (
        <div key={c.id} className="setrow">
          <div><b>{c.studentName}</b> · {t(FIELD_LABEL[c.field])}{c.target === 'guardian' ? ` (${t('guardian')})` : ''}
            <div className="muted small">{c.oldValue ?? '—'} → <b>{c.newValue}</b> · {fmtDateTime(c.createdAt)}</div>
            {c.decisionNote && <div className="small">{t('School')}: {c.decisionNote}</div>}</div>
          <div className="row"><StatusChip status={c.status} />
            {c.status === 'pending' && <button className="btn sm ghost" onClick={async () => {
              try { await api.post(`/corrections/${c.id}/withdraw`); list.reload(); } catch (e) { toast(errorText(e), 'bad'); }
            }}>{t('Withdraw')}</button>}</div>
        </div>))}
      {open && <CorrectionModal students={students} onClose={() => setOpen(false)} onDone={() => { setOpen(false); toast(t('Request sent to the school office')); list.reload(); }} />}
    </Card>
  );
}

/** Office side: review queue. */
export function CorrectionsPage() {
  const t = useT();
  const toast = useToast();
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected' | ''>('pending');
  const list = useAsync<any[]>(() => api.get(`/corrections${status ? `?status=${status}` : ''}`), [status]);
  const [deciding, setDeciding] = useState<{ c: any; decision: 'approve' | 'reject' } | null>(null);
  const [note, setNote] = useState('');
  return (
    <>
      <PageHead title={t('Correction requests')} sub={t('Families ask for corrections; the record changes only when you approve. Old and new values are kept.')} />
      <Tabs value={status} onChange={setStatus} tabs={[['pending', t('pending')], ['approved', t('approved')], ['rejected', t('rejected')], ['', t('All')]]} />
      <div className="card" style={{ marginTop: 12 }}>
        {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : list.loading ? <Loading /> : !list.data?.length ? <Empty text={t('No requests')} icon="i-check" /> : (
          <div className="tbl-wrap" tabIndex={0}><table className="tbl cardify">
            <thead><tr><th>{t('Student')}</th><th>{t('Detail')}</th><th>{t('Current')}</th><th>{t('Requested')}</th><th>{t('Reason')}</th><th>{t('Requested by')}</th><th>{t('Status')}</th><th /></tr></thead>
            <tbody>{list.data.map(c => (
              <tr key={c.id}>
                <td data-l={t('Student')}><Link to={`/students/${c.studentId}`}>{c.studentName}</Link><div className="muted small">{c.grNo}</div></td>
                <td data-l={t('Detail')}>{t(FIELD_LABEL[c.field])}{c.target === 'guardian' && <div className="muted small">{t('guardian')}: {c.guardianName}</div>}</td>
                <td data-l={t('Current')}>{c.oldValue ?? '—'}</td><td data-l={t('Requested')}><b>{c.newValue}</b></td>
                <td data-l={t('Reason')} className="small">{c.reason}{c.evidenceFileId && <div><button className="btn sm ghost" onClick={() => openFile(c.evidenceFileId).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-paperclip" size="sm" /> {t('Proof')}</button></div>}</td>
                <td data-l={t('Requested by')} className="small">{c.requestedBy}<div className="muted">{fmtDateTime(c.createdAt)}</div></td>
                <td data-l={t('Status')}><StatusChip status={c.status} />{c.decidedBy && <div className="muted small">{c.decidedBy}{c.decisionNote ? ` · ${c.decisionNote}` : ''}</div>}</td>
                <td>{c.status === 'pending' && <div className="row">
                  <button className="btn sm primary" onClick={() => { setNote(''); setDeciding({ c, decision: 'approve' }); }}>{t('Approve')}</button>
                  <button className="btn sm" onClick={() => { setNote(''); setDeciding({ c, decision: 'reject' }); }}>{t('Reject')}</button></div>}</td>
              </tr>))}</tbody></table></div>)}
      </div>
      {deciding && <Confirm title={deciding.decision === 'approve' ? t('Approve correction') : t('Reject correction')} danger={deciding.decision === 'reject'}
        confirmLabel={deciding.decision === 'approve' ? t('Approve and update record') : t('Reject')} onClose={() => setDeciding(null)}
        onConfirm={async () => { await api.post(`/corrections/${deciding.c.id}/decision`, { decision: deciding.decision, note }); toast(t('Decision saved')); list.reload(); }}
        text={`${deciding.c.studentName}: ${t(FIELD_LABEL[deciding.c.field])} — ${deciding.c.oldValue ?? '—'} → ${deciding.c.newValue}`}>
        <Field label={deciding.decision === 'reject' ? t('Reason for the family') : t('Note (optional)')} required={deciding.decision === 'reject'}>
          <input className="input" value={note} onChange={e => setNote(e.target.value)} /></Field>
      </Confirm>}
    </>
  );
}

// =================================================================== fee clearance + certificates (FR-STU-05/09)
export function ClearanceBox({ studentId }: { studentId: string }) {
  const t = useT();
  const c = useAsync<any>(() => api.get(`/students/${studentId}/clearance`), [studentId]);
  if (c.loading) return <Loading />;
  if (c.error) return null;
  const d = c.data;
  return d.cleared
    ? <div className="info ok"><Icon name="i-check" /><span>{t('Fee clearance: no dues outstanding. The School Leaving Certificate can be issued.')}</span></div>
    : <div className="info warn"><Icon name="i-alert" /><span><b>{t('Fee dues outstanding')}: {rs(d.balance)}</b> ({d.vouchers.map((v: any) => v.voucherNo).join(', ')}). {t('The School Leaving Certificate stays blocked until the dues are paid or the Principal records a waiver.')}</span></div>;
}

export function CertificatesCard({ st }: { st: any }) {
  const t = useT();
  const { can } = useAuth();
  const toast = useToast();
  const list = useAsync<any[]>(() => api.get(`/students/${st.id}/certificates`), [st.id]);
  const [issuing, setIssuing] = useState(false);
  const [cancelling, setCancelling] = useState<any>(null);
  const [reason, setReason] = useState('');
  const issue = can('certificates.issue');
  return (
    <Card title={t('Certificates')} pad={false} right={issue && <div className="row">
      {st.status === 'active' && <button className="btn sm" onClick={() => download(`/id-cards?studentId=${st.id}`, `id-card-${st.grNo}.pdf`).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> {t('ID card')}</button>}
      <button className="btn sm primary" onClick={() => setIssuing(true)}><Icon name="i-plus" size="sm" /> {t('Issue certificate')}</button></div>}>
      <div style={{ padding: '12px 16px 0' }}><ClearanceBox studentId={st.id} /></div>
      {list.loading ? <Loading /> : !list.data?.length ? <Empty text={t('No certificates issued')} icon="i-award" /> : (
        <table className="tbl"><thead><tr><th>{t('Certificate')}</th><th>{t('Serial')}</th><th>{t('Issued')}</th><th>{t('Status')}</th><th /></tr></thead>
          <tbody>{list.data.map(c => (
            <tr key={c.id}><td><b>{t(CERT_LABEL[c.kind])}</b>{c.waiverReason && <div className="muted small">{t('Dues waived')}: {rs(c.duesAtIssue)} — {c.waiverReason}</div>}</td>
              <td>{c.serialNo}</td><td className="small">{fmtDate(c.issuedOn)}<div className="muted">{c.issuedBy}</div></td>
              <td><StatusChip status={c.status} />{c.printCount > 0 && <div className="muted small">{t('printed')} {c.printCount}×</div>}</td>
              <td>{issue && <div className="row">
                <button className="btn sm" onClick={() => download(`/certificates/${c.id}/pdf`, `${c.serialNo}.pdf`).then(list.reload).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> PDF</button>
                {c.status === 'issued' && <button className="btn sm ghost" onClick={() => { setReason(''); setCancelling(c); }}>{t('Cancel')}</button>}</div>}</td></tr>))}</tbody></table>)}
      {issuing && <IssueCertificateModal st={st} onClose={() => setIssuing(false)} onDone={r => { setIssuing(false); toast(`${t('Issued')} ${r.serialNo}`); list.reload(); }} />}
      {cancelling && <Confirm title={`${t('Cancel')} ${cancelling.serialNo}`} danger confirmLabel={t('Cancel certificate')} onClose={() => setCancelling(null)}
        onConfirm={async () => { await api.post(`/certificates/${cancelling.id}/cancel`, { reason }); list.reload(); }}
        text={t('The certificate stays on record marked as cancelled. A new one can then be issued.')}>
        <Field label={t('Reason')} required><input className="input" value={reason} onChange={e => setReason(e.target.value)} /></Field>
      </Confirm>}
    </Card>
  );
}

function IssueCertificateModal({ st, onClose, onDone }: { st: any; onClose: () => void; onDone: (r: any) => void }) {
  const t = useT();
  const { can } = useAuth();
  const kinds = st.status === 'active' ? ['bonafide', 'character'] : ['leaving', 'character'];
  const f = useForm({ kind: kinds[0], issuedOn: today(), purpose: '', conduct: 'good', reasonForLeaving: '', remarks: '', waiverReason: '' });
  const clearance = useAsync<any>(() => api.get(`/students/${st.id}/clearance`), [st.id]);
  const owes = f.values.kind === 'leaving' && clearance.data && !clearance.data.cleared;
  const save = () => f.submit(async () => {
    const v = f.values;
    const r = await api.post(`/students/${st.id}/certificates`, {
      kind: v.kind, issuedOn: v.issuedOn, purpose: v.purpose, conduct: v.conduct, reasonForLeaving: v.reasonForLeaving, remarks: v.remarks,
      waiverReason: owes ? v.waiverReason : undefined,
    });
    onDone(r);
  });
  return (
    <Modal title={`${t('Issue certificate')} · ${st.fullName}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy || (owes && !can('certificates.waive'))} onClick={save}>{t('Issue')}</button></>}>
      <div className="form-grid">
        <Field label={t('Certificate')} full><select {...f.bind('kind')}>{kinds.map(k => <option key={k} value={k}>{t(CERT_LABEL[k])}</option>)}</select></Field>
        {st.status === 'active' && <p className="muted small full">{t('The School Leaving Certificate is issued after the student is withdrawn.')}</p>}
        <Field label={t('Date of issue')} error={f.errors.issuedOn}><input type="date" {...f.bind('issuedOn')} /></Field>
        {f.values.kind !== 'bonafide' && <Field label={t('Conduct')}><select {...f.bind('conduct')}>{['excellent', 'very good', 'good', 'satisfactory'].map(c => <option key={c} value={c}>{t(c)}</option>)}</select></Field>}
        {f.values.kind === 'bonafide' && <Field label={t('Purpose')} required error={f.errors.purpose} hint={t('e.g. bank account, passport, scholarship')}><input {...f.bind('purpose')} /></Field>}
        {f.values.kind === 'leaving' && <Field label={t('Reason for leaving')} full><input {...f.bind('reasonForLeaving')} /></Field>}
        <Field label={t('Remarks (optional)')} full><input {...f.bind('remarks')} /></Field>
      </div>
      {f.values.kind === 'leaving' && <ClearanceBox studentId={st.id} />}
      {owes && (can('certificates.waive')
        ? <Field label={t('Waiver reason (authorised)')} required error={f.errors.waiverReason} hint={t('Recorded with your name on the certificate and in the audit log')}>
          <input className="input" value={f.values.waiverReason} onChange={e => f.set('waiverReason', e.target.value)} /></Field>
        : <p className="small">{t('Ask the Principal or School Admin to record a waiver, or collect the dues first.')}</p>)}
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

/** Certificate templates and signatories (FR-STU-05). */
export function CertificateSettingsPage() {
  const t = useT();
  const toast = useToast();
  const s = useAsync<any>(() => api.get('/certificates/settings'), []);
  const [v, setV] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { if (s.data) setV(s.data); }, [s.data]);
  if (s.loading || !v) return s.error ? <ErrorBox error={s.error} /> : <Loading />;
  const sig = v.signatories as { title: string; name: string }[];
  return (
    <>
      <PageHead title={t('Certificate settings')} sub={t('Wording and signatures used on new certificates. Certificates already issued keep their text.')} />
      <div className="grid g2">
        <Card title={t('Signatories')}>
          {sig.map((x, i) => <div key={i} className="form-grid">
            <Field label={`${t('Title')} ${i + 1}`}><input className="input" value={x.title} onChange={e => setV({ ...v, signatories: sig.map((y, j) => j === i ? { ...y, title: e.target.value } : y) })} /></Field>
            <Field label={t('Name (optional)')}><input className="input" value={x.name} onChange={e => setV({ ...v, signatories: sig.map((y, j) => j === i ? { ...y, name: e.target.value } : y) })} /></Field>
          </div>)}
          <div className="row">
            {sig.length < 3 && <button className="btn sm" onClick={() => setV({ ...v, signatories: [...sig, { title: '', name: '' }] })}><Icon name="i-plus" size="sm" /> {t('Add')}</button>}
            {sig.length > 1 && <button className="btn sm ghost" onClick={() => setV({ ...v, signatories: sig.slice(0, -1) })}>{t('Remove last')}</button>}
          </div>
        </Card>
        <Card title={t('Placeholders')}>
          <p className="small muted">{t('Use these in the wording; they are filled from the student record:')}</p>
          <p className="small"><code>{'{studentName} {fatherName} {sonDaughter} {grNo} {dob} {className} {sessionName} {admissionDate} {leftOn} {conduct} {purpose} {schoolName} {heShe} {hisHer} {HisHer} {himHer}'}</code></p>
        </Card>
        {(['bonafide', 'character', 'leaving'] as const).map(k => (
          <Card key={k} title={t(CERT_LABEL[k])}>
            <textarea className="input" rows={6} value={v.templates[k]} aria-label={t(CERT_LABEL[k])}
              onChange={e => setV({ ...v, templates: { ...v.templates, [k]: e.target.value } })} />
            {k === 'leaving' && <p className="muted small">{t('Shown under the particulars table of the leaving certificate.')}</p>}
          </Card>))}
      </div>
      {err && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{err}</span></div>}
      <div className="row" style={{ marginTop: 12 }}>
        <button className="btn primary" onClick={async () => {
          setErr(null);
          try { setV(await api.put('/certificates/settings', { templates: v.templates, signatories: sig.filter(x => x.title.trim()) })); toast(t('Settings saved')); }
          catch (e) { setErr(errorText(e)); }
        }}>{t('Save')}</button>
      </div>
    </>
  );
}

/** Target of the ID-card QR: opens the student for a signed-in, authorised user (FR-STU-04). */
export function IdScanPage() {
  const t = useT();
  const { token = '' } = useParams();
  const nav = useNavigate();
  const [err, setErr] = useState<unknown>(null);
  useEffect(() => {
    api.get(`/id/${token}`).then(s => nav(`/students/${s.id}`, { replace: true }), setErr);
  }, [token, nav]);
  return err ? <><PageHead title={t('Student ID card')} /><ErrorBox error={err} /></> : <Loading />;
}
