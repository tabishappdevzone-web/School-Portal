import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { errorText, Icon } from '../ui';

type Step = 'cred' | 'otp-request' | 'otp-verify' | 'mfa' | 'forgot' | 'forgot-verify';

export function AuthLayout({ children }: { children: ReactNode }) {
  const { t, lang, setLang, theme, toggleTheme } = useI18n();
  return (
    <div className="login" style={{ display: 'grid' }}>
      <svg className="lg-wave" viewBox="0 0 600 900" preserveAspectRatio="none" aria-hidden="true">
        <path d="M210 0 H600 V900 H250 C120 800 250 650 190 520 C130 390 60 250 210 0Z" className="w1" />
        <path d="M150 0 H222 C150 110 120 190 150 300 C110 210 105 100 150 0Z" className="w2" />
        <path d="M600 760 C500 820 420 860 330 900 H600Z" className="w3" />
      </svg>
      <section className="lg-left">
        <div className="lg-brand"><div className="lg-badge"><Icon name="i-school" /></div>
          <div><div className="lg-name">{t('School Portal')}</div><div className="lg-bsub">{t('School Management Portal')}</div></div></div>
        <h2 className="lg-hero" style={{ marginTop: 40 }}>{t('Complete School Management in One Portal')}</h2>
        <svg className="lg-hswoosh" viewBox="0 0 240 12" preserveAspectRatio="none"><path d="M4 9 Q120 0 236 6" /></svg>
        <div className="lg-feats">
          <div><Icon name="i-check-cal" /><span>{t('Attendance')}</span></div>
          <div><Icon name="i-school" /><span>{t('Academics')}</span></div>
          <div><Icon name="i-wallet" /><span>{t('Fees')}</span></div>
          <div><Icon name="i-chart" /><span>{t('Results')}</span></div>
          <div><Icon name="r-parent" className="fill" /><span>{t('Communication')}</span></div>
        </div>
      </section>
      <main className="login-main">
        <div className="lg-top">
          <div className="lg-mbrand"><div className="lg-badge"><Icon name="i-school" /></div><b>{t('School Portal')}</b></div>
          <div className="lg-lang" role="group" aria-label="Language">
            <button className={lang === 'en' ? 'on' : ''} onClick={() => setLang('en')}>EN</button>
            <button className={lang === 'ur' ? 'on' : ''} onClick={() => setLang('ur')}>اردو</button>
          </div><span className="lg-sep" />
          <button className="lg-theme" onClick={toggleTheme} aria-label="Toggle dark mode"><Icon name={theme === 'dark' ? 'i-sun' : 'i-moon'} /></button>
        </div>
        <div className="lg-wrap"><div>{children}<p className="lg-help">{t('Trouble signing in? Contact the school office')}</p></div></div>
      </main>
    </div>
  );
}

const Input = ({ icon, ...p }: { icon: string } & React.InputHTMLAttributes<HTMLInputElement>) => (
  <div className="lg-in"><Icon name={icon} /><input className="input" {...p} /></div>
);

export default function Login() {
  const { t } = useI18n();
  const { acceptTokens } = useAuth();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const [step, setStep] = useState<Step>('cred');
  const [school, setSchool] = useState(params.get('school') || localStorage.getItem('sp.school') || 'bfschool');
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [mobile, setMobile] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [challenge, setChallenge] = useState<{ id: string; method: string } | null>(null);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(sessionStorage.getItem('sp.idle') ? 'You were signed out after 30 minutes without activity.' : null);
  const [busy, setBusy] = useState(false);

  const run = (fn: () => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setBusy(true); sessionStorage.removeItem('sp.idle');
    try { await fn(); } catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
  };
  const done = async (tk: any) => { await acceptTokens(tk, school.trim().toLowerCase()); nav(params.get('next') || '/', { replace: true }); };

  const signIn = run(async () => {
    const r = await api.post('/auth/sign-in', { tenantCode: school, identifier, password }, { auth: false });
    if (r.challengeId) { setChallenge({ id: r.challengeId, method: r.methods[0] }); setDevCode(r.devCode ?? null); setCode(''); setStep('mfa'); }
    else await done(r);
  });
  const verifyMfa = run(async () => done(await api.post('/auth/mfa/verify', { tenantCode: school, challengeId: challenge!.id, code }, { auth: false })));
  const requestOtp = (purpose: 'sign_in' | 'password_reset', next: Step) => run(async () => {
    const r = await api.post('/auth/otp/request', { tenantCode: school, mobile, purpose }, { auth: false });
    setDevCode(r?.devCode ?? null); setCode(''); setStep(next);
    setInfo('If this number is registered, a 6-digit code has been sent by SMS.');
  });
  const verifyOtp = run(async () => done(await api.post('/auth/otp/verify', { tenantCode: school, mobile, code }, { auth: false })));
  const reset = run(async () => {
    await api.post('/auth/password/reset', { tenantCode: school, mobile, code, newPassword }, { auth: false });
    setStep('cred'); setPassword(''); setInfo('Password changed. Sign in with your new password.');
  });

  const schoolField = (
    <div className="field"><label htmlFor="lg-school">{t('School code')}</label>
      <Input icon="i-building" id="lg-school" value={school} onChange={e => setSchool(e.target.value)} autoComplete="organization" required /></div>
  );
  const codeField = (
    <div className="field"><label htmlFor="lg-code">{t('Verification code')}</label>
      <Input icon="i-lock" id="lg-code" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" autoFocus required />
      {devCode && <div className="hint">Development mode — code sent by SMS: <b>{devCode}</b></div>}</div>
  );
  const msg = <>{info && <div className="lg-note"><Icon name="i-check" /><span>{info}</span></div>}{err && <div className="errmsg" role="alert" style={{ color: 'var(--danger)', margin: '8px 0' }}>{err}</div>}</>;

  return (
    <AuthLayout>
      <div className="lg-card">
        <h1 className="lg-title">{t('Sign in')}</h1>
        <svg className="lg-swoosh" viewBox="0 0 240 12" preserveAspectRatio="none"><path d="M4 9 Q120 0 236 6" /></svg>

        {step === 'cred' && <form onSubmit={signIn} noValidate>
          {schoolField}
          <div className="field"><label htmlFor="lg-id">{t('Email or mobile')}</label>
            <Input icon="i-mail" id="lg-id" value={identifier} onChange={e => setIdentifier(e.target.value)} autoComplete="username" placeholder="name@school.edu.pk or 03XX XXXXXXX" required /></div>
          <div className="field">
            <div className="flex"><label htmlFor="lg-pw">{t('Password')}</label>
              <a href="#" className="right lg-link" onClick={e => { e.preventDefault(); setErr(null); setStep('forgot'); }}>{t('Forgot password?')}</a></div>
            <div className="lg-in"><Icon name="i-lock" /><input className="input" id="lg-pw" type={showPw ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" required />
              <button type="button" className="lg-end lg-eye" aria-label="Show password" onClick={() => setShowPw(s => !s)}><Icon name={showPw ? 'i-eye-off' : 'i-eye'} /></button></div>
          </div>
          <div className="lg-note"><Icon name="i-shield" /><span>Admins, principals and accountants confirm sign-in with a second code.</span></div>
          {msg}
          <button className="lg-go" type="submit" disabled={busy}><Icon name="i-login" /> {busy ? '…' : t('Sign in')}</button>
          <button type="button" className="btn ghost lg-alt" onClick={() => { setErr(null); setStep('otp-request'); }}><Icon name="i-phone" size="sm" /> {t('Sign in with mobile code')}</button>
        </form>}

        {step === 'otp-request' && <form onSubmit={requestOtp('sign_in', 'otp-verify')} noValidate>
          {schoolField}
          <div className="field"><label htmlFor="lg-m">{t('Mobile')}</label>
            <Input icon="i-phone" id="lg-m" value={mobile} onChange={e => setMobile(e.target.value)} inputMode="tel" autoComplete="tel" placeholder="03XX XXXXXXX" required /></div>
          <div className="lg-note"><Icon name="r-parent" /><span>Parents and students sign in with the mobile number registered at the school.</span></div>
          {msg}
          <button className="lg-go" type="submit" disabled={busy}><Icon name="i-send" /> {t('Send code')}</button>
          <button type="button" className="btn ghost lg-alt" onClick={() => setStep('cred')}>{t('Sign in with password')}</button>
        </form>}

        {step === 'otp-verify' && <form onSubmit={verifyOtp} noValidate>
          <p className="muted">Code sent to {mobile}.</p>{codeField}{msg}
          <button className="lg-go" type="submit" disabled={busy || code.length !== 6}><Icon name="i-check" /> {t('Verify')}</button>
          <button type="button" className="btn ghost lg-alt" onClick={() => setStep('otp-request')}>{t('Back')}</button>
        </form>}

        {step === 'mfa' && <form onSubmit={verifyMfa} noValidate>
          <p className="muted">{challenge?.method === 'totp' ? 'Enter the 6-digit code from your authenticator app.' : 'We sent a 6-digit code to your registered mobile.'}</p>
          {codeField}{msg}
          <button className="lg-go" type="submit" disabled={busy || code.length !== 6}><Icon name="i-shield" /> {t('Verify')}</button>
          <button type="button" className="btn ghost lg-alt" onClick={() => setStep('cred')}>{t('Back')}</button>
        </form>}

        {step === 'forgot' && <form onSubmit={requestOtp('password_reset', 'forgot-verify')} noValidate>
          <p className="muted">Enter your registered mobile number. We will send a code to reset your password.</p>
          {schoolField}
          <div className="field"><label htmlFor="lg-fm">{t('Mobile')}</label>
            <Input icon="i-phone" id="lg-fm" value={mobile} onChange={e => setMobile(e.target.value)} inputMode="tel" placeholder="03XX XXXXXXX" required /></div>
          {msg}
          <button className="lg-go" type="submit" disabled={busy}><Icon name="i-send" /> {t('Send code')}</button>
          <button type="button" className="btn ghost lg-alt" onClick={() => setStep('cred')}>{t('Back')}</button>
        </form>}

        {step === 'forgot-verify' && <form onSubmit={reset} noValidate>
          {codeField}
          <div className="field"><label htmlFor="lg-np">New password</label>
            <Input icon="i-lock" id="lg-np" type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)} autoComplete="new-password" required />
            <div className="hint">At least 8 characters with a letter and a number.</div></div>
          {msg}
          <button className="lg-go" type="submit" disabled={busy}><Icon name="i-check" /> Reset password</button>
          <button type="button" className="btn ghost lg-alt" onClick={() => setStep('cred')}>{t('Back')}</button>
        </form>}

        <div className="lg-demo" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Link to={`/admissions/${school || 'bfschool'}`}><Icon name="i-file" size="sm" /> {t('Apply for admission')}</Link>
          <Link to={`/admissions/${school || 'bfschool'}/track`}><Icon name="i-search" size="sm" /> {t('Track application')}</Link>
        </div>
        {import.meta.env.DEV && <DemoAccounts onPick={(s, id) => { setSchool(s); setIdentifier(id); setPassword('Portal@2026'); setStep('cred'); }} />}
      </div>
    </AuthLayout>
  );
}

function DemoAccounts({ onPick }: { onPick: (school: string, id: string) => void }) {
  const [open, setOpen] = useState(false);
  const accounts: [string, string, string][] = [
    ['School Admin', 'bfschool', 'admin@brightfuture.edu.pk'], ['Principal', 'bfschool', 'principal@brightfuture.edu.pk'],
    ['Admissions officer', 'bfschool', 'admissions@brightfuture.edu.pk'], ['Accountant', 'bfschool', 'accounts@brightfuture.edu.pk'],
    ['Teacher', 'bfschool', 'usman@brightfuture.edu.pk'], ['Teacher + Parent', 'bfschool', 'sana@brightfuture.edu.pk'],
    ['Parent (2 children)', 'bfschool', 'parent@example.pk'], ['Other school admin', 'gvschool', 'admin@greenvalley.edu.pk'],
    ['Super Admin', 'platform', 'superadmin@schoolportal.pk'],
  ];
  return (
    <div className="lg-demo">
      <b>Development demo accounts</b> · password <code>Portal@2026</code>{' '}
      <a href="#" onClick={e => { e.preventDefault(); setOpen(o => !o); }}>{open ? 'hide' : 'show'}</a>
      {open && <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
        {accounts.map(([label, s, id]) => (
          <a key={id} href="#" onClick={e => { e.preventDefault(); onPick(s, id); }}>{label}: <span className="muted">{id}</span></a>
        ))}
      </div>}
    </div>
  );
}

export function TokenPage({ mode }: { mode: 'invite' | 'reset' }) {
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const nav = useNavigate();
  const [info, setInfo] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get(`/auth/tokens/${encodeURIComponent(token)}`, { auth: false }).then(setInfo, e => setErr(errorText(e)));
  }, [token]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (pw !== pw2) { setErr('The two passwords do not match.'); return; }
    setBusy(true); setErr(null);
    try {
      await api.post('/auth/tokens/accept', { token, password: pw }, { auth: false });
      localStorage.setItem('sp.school', info.tenantCode);
      nav(`/sign-in?school=${info.tenantCode}`, { replace: true });
    } catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
  };
  return (
    <AuthLayout>
      <div className="lg-card">
        <h1 className="lg-title">{mode === 'invite' ? 'Set up your account' : 'Choose a new password'}</h1>
        {info && <p className="muted">{info.fullName} · {info.schoolName}<br />Sign-in: <b>{info.identifier}</b></p>}
        {info ? <form onSubmit={submit} noValidate>
          <div className="field"><label htmlFor="p1">New password</label><Input icon="i-lock" id="p1" type="password" value={pw} onChange={e => setPw(e.target.value)} autoComplete="new-password" required />
            <div className="hint">At least 8 characters with a letter and a number.</div></div>
          <div className="field"><label htmlFor="p2">Repeat password</label><Input icon="i-lock" id="p2" type="password" value={pw2} onChange={e => setPw2(e.target.value)} autoComplete="new-password" required /></div>
          {err && <div className="errmsg" role="alert" style={{ color: 'var(--danger)' }}>{err}</div>}
          <button className="lg-go" type="submit" disabled={busy}><Icon name="i-check" /> Save password</button>
        </form> : err ? <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div> : <p className="muted">Checking link…</p>}
        <p><Link to="/sign-in">Back to sign in</Link></p>
      </div>
    </AuthLayout>
  );
}
