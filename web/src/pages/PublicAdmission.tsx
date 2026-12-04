import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, download, qs, uploadFile } from '../api';
import { useI18n } from '../i18n';
import { errorText, Field, fmtDate, fmtDateTime, Icon, Loading, StatusChip, useAsync, useForm } from '../ui';

function PublicFrame({ school, children }: { school?: string; children: ReactNode }) {
  const { t, lang, setLang, theme, toggleTheme } = useI18n();
  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)' }}>
      <div className="public-wrap">
        <div className="public-head">
          <div className="brand-logo" style={{ width: 42, height: 42, borderRadius: 10, background: 'var(--primary)', color: '#fff', display: 'grid', placeItems: 'center' }}><Icon name="i-school" /></div>
          <div><b style={{ fontSize: 18 }}>{school || t('School Portal')}</b><div className="muted small">{t('Admission form')}</div></div>
          <div className="right row">
            <button className="pill-btn" onClick={() => setLang(lang === 'en' ? 'ur' : 'en')}>EN / اردو</button>
            <button className="icon-btn" onClick={toggleTheme} aria-label="Toggle dark mode"><Icon name={theme === 'dark' ? 'i-sun' : 'i-moon'} /></button>
          </div>
        </div>
        {children}
      </div>
    </div>
  );
}

type Doc = { fileId: string; docType: string; name: string };

export function PublicAdmission() {
  const { school = '' } = useParams();
  const { t } = useI18n();
  const form = useAsync(() => api.get(`/public/schools/${school}/admission-form`, { auth: false }), [school]);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [otpToken, setOtpToken] = useState<string | null>(null);
  const [otpSent, setOtpSent] = useState<string | null>(null);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [docs, setDocs] = useState<Doc[]>([]);
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [idemKey] = useState(() => crypto.randomUUID());
  const f = useForm({
    classId: '', student: { fullName: '', dateOfBirth: '', gender: '', bformNo: '', previousSchool: '' },
    guardian: { fullName: '', relationship: 'father', mobile: '', email: '', messagingConsent: '' as '' | 'yes' | 'no' }, agree: false,
  });
  // Server-side errors on step-1 fields send the user back to step 1.
  useEffect(() => {
    const firstStep = ['classId', 'student.fullName', 'student.dateOfBirth', 'student.gender', 'student.bformNo'];
    if (Object.keys(f.errors).some(k => firstStep.includes(k))) setStep(1);
  }, [f.errors]);

  if (form.loading) return <PublicFrame><Loading /></PublicFrame>;
  if (form.error) return <PublicFrame><div className="info warn"><Icon name="i-alert" /><span>{errorText(form.error)}</span></div></PublicFrame>;
  const d = form.data;
  if (!d.open) return <PublicFrame school={d.school.name}><div className="card"><div className="card-b"><h2>Admissions are closed</h2><p>Please contact the school office{d.school.phone ? ` on ${d.school.phone}` : ''}.</p></div></div></PublicFrame>;

  const v = f.values;
  const sendOtp = () => f.submit(async () => {
    if (!v.guardian.mobile) { f.setErrors({ 'guardian.mobile': 'Enter the mobile number' }); return; }
    const r = await api.post('/auth/otp/request', { tenantCode: school, mobile: v.guardian.mobile, purpose: 'admission' }, { auth: false });
    setOtpSent(v.guardian.mobile); setDevCode(r?.devCode ?? null); setCode('');
  });
  const verifyOtp = () => f.submit(async () => {
    const r = await api.post('/auth/otp/verify', { tenantCode: school, mobile: v.guardian.mobile, code, purpose: 'admission' }, { auth: false });
    setOtpToken(r.otpToken);
  });
  const addDoc = async (file: File | undefined, docType: string) => {
    if (!file || !otpToken) return;
    if (file.size > 10 * 1024 * 1024) { f.setFormError('Each file must be 10 MB or smaller.'); return; }
    setUploading(true); f.setFormError(null);
    try {
      const fileId = await uploadFile(file, { 'X-Otp-Token': otpToken });
      setDocs(ds => [...ds.filter(x => x.docType !== docType || docType === 'other'), { fileId, docType, name: file.name }]);
    } catch (e) { f.setFormError(errorText(e)); } finally { setUploading(false); }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    f.submit(async () => {
      if (!v.agree) { f.setErrors({ agree: 'Please confirm the declaration' }); return; }
      if (!v.guardian.messagingConsent) { f.setErrors({ 'guardian.messagingConsent': 'Please choose yes or no' }); return; }
      const r = await api.post('/admissions/applications', {
        classId: v.classId,
        student: { ...v.student, bformNo: v.student.bformNo || undefined, previousSchool: v.student.previousSchool || undefined },
        guardian: { fullName: v.guardian.fullName, relationship: v.guardian.relationship, mobile: v.guardian.mobile, email: v.guardian.email || undefined, messagingConsent: v.guardian.messagingConsent === 'yes' },
        documents: docs.map(x => ({ fileId: x.fileId, docType: x.docType })),
      }, { auth: false, headers: { 'X-Otp-Token': otpToken!, 'Idempotency-Key': idemKey } });
      setResult(r); setStep(3); window.scrollTo(0, 0);
    });
  };
  const cls = d.classes.find((c: any) => c.id === v.classId);

  if (step === 3 && result) return (
    <PublicFrame school={d.school.name}>
      <div className="card"><div className="card-b" style={{ textAlign: 'center', padding: 32 }}>
        <Icon name="i-check" size="lg" /><h2>{t('Application received')}</h2>
        <p className="muted">{t('Application number')}</p><div className="bigno">{result.applicationNo}</div>
        <p>{result.studentName} · {result.className} · {result.sessionName}<br /><span className="muted">{fmtDateTime(result.submittedAt)}</span></p>
        <p>We have sent this number by SMS to {v.guardian.mobile}. Keep it to track your application.</p>
        <div className="row" style={{ justifyContent: 'center' }}>
          <button className="btn" onClick={() => download(`/admissions/acknowledgement${qs({ school, applicationNo: result.applicationNo, mobile: v.guardian.mobile })}`, `${result.applicationNo}.pdf`, { auth: false }).catch(() => window.print())}><Icon name="i-download" size="sm" /> {t('Download acknowledgement (PDF)')}</button>
          <Link className="btn primary" to={`/admissions/${school}/track`}>{t('Track application')}</Link>
        </div>
      </div></div>
    </PublicFrame>
  );

  return (
    <PublicFrame school={d.school.name}>
      <h1 style={{ margin: '0 0 6px' }}>{t('Apply for admission')} — {d.session.name}</h1>
      <p className="muted">Takes about 5 minutes. Fields marked * are required. You can apply at any hour.</p>
      <div className="steps"><span className={step === 1 ? 'on' : ''}>1. {t('Student details')}</span><span className={step === 2 ? 'on' : ''}>2. {t('Guardian details')} &amp; {t('Documents')}</span></div>
      <form onSubmit={submit} noValidate>
        {step === 1 && <div className="card"><div className="card-b"><div className="form-grid">
          <Field label={t('Class applied')} required error={f.errors.classId} full>
            <select {...f.bind('classId')}><option value="">Choose a class</option>
              {d.classes.map((c: any) => <option key={c.id} value={c.id}>{c.name} — {c.campusName}{c.minAge ? ` (age ${c.minAge}–${c.maxAge})` : ''}</option>)}</select>
          </Field>
          <Field label={t('Student full name')} required error={f.errors['student.fullName']} hint="Letters, spaces, . and ' only; Urdu allowed">
            <input {...f.bind('student.fullName')} maxLength={80} autoComplete="off" /></Field>
          <Field label={t('Date of birth')} required error={f.errors['student.dateOfBirth']} hint={cls?.minAge ? `Age on ${fmtDate(d.session.startsOn)} must be ${cls.minAge}–${cls.maxAge}` : undefined}>
            <input type="date" {...f.bind('student.dateOfBirth')} /></Field>
          <Field label={t('Gender')} required error={f.errors['student.gender']}>
            <div className="choice">{['male', 'female'].map(g => <label key={g}><input type="radio" name="gender" checked={v.student.gender === g} onChange={() => f.set('student.gender', g)} /> {t(g === 'male' ? 'Male' : 'Female')}</label>)}</div></Field>
          <Field label={t('B-form number')} required={d.requireBform} error={f.errors['student.bformNo']} hint="Format 00000-0000000-0 · stored encrypted">
            <input {...f.bind('student.bformNo')} placeholder="00000-0000000-0" inputMode="numeric" /></Field>
          <Field label={t('Previous school')} error={f.errors['student.previousSchool']} full><input {...f.bind('student.previousSchool')} maxLength={120} /></Field>
        </div>
          <div className="form-foot"><button type="button" className="btn primary" onClick={() => {
            const errs: Record<string, string> = {};
            if (!v.classId) errs.classId = 'Choose a class';
            if (v.student.fullName.trim().length < 3) errs['student.fullName'] = 'At least 3 characters';
            if (!v.student.dateOfBirth) errs['student.dateOfBirth'] = 'Enter the date of birth';
            if (!v.student.gender) errs['student.gender'] = 'Choose one';
            if (d.requireBform && !v.student.bformNo) errs['student.bformNo'] = 'Required';
            f.setErrors(errs);
            if (!Object.keys(errs).length) setStep(2);
          }}>{t('Next')} <Icon name="i-chev-r" size="sm" /></button></div>
        </div></div>}

        {step === 2 && <div className="stack">
          <div className="card"><div className="card-h"><h3>{t('Guardian details')}</h3></div><div className="card-b"><div className="form-grid">
            <Field label={t('Guardian name')} required error={f.errors['guardian.fullName']}><input {...f.bind('guardian.fullName')} maxLength={80} /></Field>
            <Field label={t('Relationship')} required error={f.errors['guardian.relationship']}>
              <select {...f.bind('guardian.relationship')}>{['father', 'mother', 'guardian', 'other'].map(r => <option key={r} value={r}>{t(r)}</option>)}</select></Field>
            <Field label={t('Guardian mobile')} required error={f.errors['guardian.mobile']} hint={otpToken ? <span style={{ color: 'var(--success)' }}>✓ {t('Mobile verified')}</span> : 'Pakistani mobile, verified by a one-time code'}>
              <div className="row" style={{ flexWrap: 'nowrap' }}>
                <input {...f.bind('guardian.mobile')} placeholder="03XX XXXXXXX" inputMode="tel" disabled={!!otpToken} style={{ flex: 1 }} />
                {!otpToken && <button type="button" className="btn" onClick={sendOtp} disabled={f.busy}>{otpSent ? 'Resend' : t('Verify mobile')}</button>}
              </div>
              {otpSent && !otpToken && <div className="row" style={{ marginTop: 8, flexWrap: 'nowrap' }}>
                <input className="input" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="6-digit code" inputMode="numeric" style={{ flex: 1 }} aria-label="Verification code" />
                <button type="button" className="btn primary" onClick={verifyOtp} disabled={code.length !== 6 || f.busy}>{t('Verify')}</button>
              </div>}
              {devCode && !otpToken && <div className="hint">Development mode — SMS code: <b>{devCode}</b></div>}
            </Field>
            <Field label={t('Email')} error={f.errors['guardian.email']}><input type="email" {...f.bind('guardian.email')} /></Field>
            <Field label={t('Messaging consent')} required error={f.errors['guardian.messagingConsent']} full hint={d.consentText}>
              <div className="choice">
                <label><input type="radio" name="mc" checked={v.guardian.messagingConsent === 'yes'} onChange={() => f.set('guardian.messagingConsent', 'yes')} /> Yes, send me school updates on WhatsApp/SMS</label>
                <label><input type="radio" name="mc" checked={v.guardian.messagingConsent === 'no'} onChange={() => f.set('guardian.messagingConsent', 'no')} /> No</label>
              </div></Field>
          </div></div></div>

          <div className="card"><div className="card-h"><h3>{t('Documents')}</h3><span className="right muted small">PDF, JPG or PNG · 10 MB each</span></div><div className="card-b">
            {!otpToken ? <p className="muted">Verify the mobile number first to upload documents.</p> : <div className="form-grid">
              {[['photo', 'Student photo'], ['bform', 'B-form copy'], ['last_result', 'Last result card'], ['other', 'Other document']].map(([type, label]) => (
                <Field key={type} label={label}>
                  <input type="file" accept="application/pdf,image/jpeg,image/png" className="input" disabled={uploading} onChange={e => { addDoc(e.target.files?.[0], type); e.target.value = ''; }} />
                  {docs.filter(x => x.docType === type).map(x => <div key={x.fileId} className="hint">✓ {x.name} <a href="#" onClick={ev => { ev.preventDefault(); setDocs(ds => ds.filter(y => y.fileId !== x.fileId)); }}>remove</a></div>)}
                </Field>
              ))}
            </div>}
            {uploading && <p className="muted">Uploading…</p>}
          </div></div>

          <label className="row" style={{ alignItems: 'flex-start' }}><input type="checkbox" checked={v.agree} onChange={e => f.set('agree', e.target.checked)} />
            <span>I confirm the information is correct and agree that the school processes it for admission.{f.errors.agree && <span style={{ color: 'var(--danger)' }}> — {f.errors.agree}</span>}</span></label>
          {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
          <div className="form-foot">
            <button type="button" className="btn" onClick={() => setStep(1)}><Icon name="i-chev-l" size="sm" /> {t('Back')}</button>
            <button type="submit" className="btn primary" disabled={!otpToken || f.busy || uploading}>{f.busy ? '…' : t('Submit')}</button>
          </div>
        </div>}
      </form>
    </PublicFrame>
  );
}

export function TrackApplication() {
  const { school = '' } = useParams();
  const { t } = useI18n();
  const [no, setNo] = useState('');
  const [mobile, setMobile] = useState('');
  const [res, setRes] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const STEPS = ['submitted', 'under_review', 'test_scheduled', 'approved'];
  return (
    <PublicFrame school={res?.schoolName}>
      <h1>{t('Track application')}</h1>
      <div className="card"><div className="card-b">
        <form className="form-grid" onSubmit={async e => {
          e.preventDefault(); setBusy(true); setErr(null); setRes(null);
          try { setRes(await api.get(`/admissions/track${qs({ school, applicationNo: no, mobile })}`, { auth: false })); } catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
        }}>
          <Field label={t('Application number')} required><input className="input" value={no} onChange={e => setNo(e.target.value)} placeholder="BFS-2028-0001" /></Field>
          <Field label={t('Guardian mobile')} required hint="The mobile number given on the form"><input className="input" value={mobile} onChange={e => setMobile(e.target.value)} placeholder="03XX XXXXXXX" inputMode="tel" /></Field>
          <div className="full"><button className="btn primary" disabled={busy || !no || !mobile}>{busy ? '…' : t('Search')}</button></div>
        </form>
        {err && <div className="info warn" role="alert" style={{ marginTop: 12 }}><Icon name="i-alert" /><span>{err}</span></div>}
        {res && <div style={{ marginTop: 18 }}>
          <div className="row"><div className="bigno" style={{ fontSize: 20 }}>{res.applicationNo}</div><StatusChip status={res.status} /></div>
          <p>{res.studentFirstName} · {res.className} · {res.sessionName} · submitted {fmtDate(res.submittedAt)}</p>
          <button className="btn sm" onClick={() => download(`/admissions/acknowledgement${qs({ school, applicationNo: res.applicationNo, mobile })}`, `${res.applicationNo}.pdf`, { auth: false }).catch(x => setErr(errorText(x)))}><Icon name="i-download" size="sm" /> {t('Download acknowledgement (PDF)')}</button>
          {res.testAt && <div className="info"><Icon name="i-calendar" /><span>Entrance test / interview: <b>{fmtDateTime(res.testAt)}</b></span></div>}
          {!['rejected', 'withdrawn', 'waitlisted', 'info_requested'].includes(res.status) && <div className="steps" style={{ marginTop: 12 }}>
            {STEPS.map(s => <span key={s} className={STEPS.indexOf(s) <= STEPS.indexOf(res.status) ? 'on' : ''}>{t(s)}</span>)}</div>}
          {res.status === 'info_requested' && <div className="info warn"><Icon name="i-alert" /><span>The school needs more information. Please contact the admissions office.</span></div>}
        </div>}
      </div></div>
      <p><Link to={`/admissions/${school}`}>{t('Apply for admission')}</Link> · <Link to="/sign-in">{t('Sign in')}</Link></p>
    </PublicFrame>
  );
}
