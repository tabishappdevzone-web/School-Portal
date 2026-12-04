import { FormEvent, ReactNode, useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';
import { errorText, Icon } from '../ui';

type Step = 'cred' | 'otp-request' | 'otp-verify' | 'mfa' | 'forgot' | 'forgot-verify';
export type PortalRole = 'admin' | 'teacher' | 'student' | 'parent';

const ROLE_CARDS: { id: PortalRole; icon: string; title: string; text: string }[] = [
  { id: 'admin', icon: 'r-admin', title: 'Admin / Staff', text: 'Manage the school, users and operations' },
  { id: 'teacher', icon: 'r-teacher', title: 'Teacher', text: 'Mark attendance, manage classes, enter marks' },
  { id: 'student', icon: 'r-student', title: 'Student', text: 'View timetable, homework, results and more' },
  { id: 'parent', icon: 'r-parent', title: 'Parent', text: "Track your child's attendance, progress and fees" },
];
/** Which signed-in roles each tile prefers, so a teacher who is also a parent lands in the right view. */
const ROLE_CODES: Record<PortalRole, string[]> = {
  admin: ['super_admin', 'school_admin', 'principal', 'accountant', 'receptionist', 'librarian', 'transport_manager', 'store_keeper'],
  teacher: ['teacher'], student: ['student'], parent: ['parent'],
};

/** Laptop dashboard with floating module icons (left of the sign-in page). */
function PortalIllustration() {
  const tile = (x: number, y: number, cls: string, glyph: ReactNode) => (
    <g transform={`translate(${x} ${y})`} className="tile">
      <rect width="64" height="64" rx="16" className={`tbg ${cls}`} /><g className="glyph">{glyph}</g>
    </g>
  );
  return (
    <svg className="lg-illus" viewBox="0 0 600 430" aria-hidden="true">
      <defs>
        <linearGradient id="lgT1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#4FB3E8" /><stop offset="1" stopColor="#2A86C8" /></linearGradient>
        <linearGradient id="lgT2" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#3CCBC0" /><stop offset="1" stopColor="#1FA39C" /></linearGradient>
        <linearGradient id="lgT3" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#6FA8FF" /><stop offset="1" stopColor="#3E7BEA" /></linearGradient>
        <linearGradient id="lgT4" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#FFC85A" /><stop offset="1" stopColor="#F5A524" /></linearGradient>
        <linearGradient id="lgT5" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#A78BFA" /><stop offset="1" stopColor="#7C4DEB" /></linearGradient>
      </defs>
      <ellipse cx="300" cy="405" rx="270" ry="16" className="shadow" />
      <path d="M80 215 C120 120 190 70 300 60 C410 70 480 120 522 215" className="arc" />
      {/* laptop */}
      <rect x="150" y="168" width="300" height="196" rx="12" className="lap" />
      <rect x="161" y="179" width="278" height="172" rx="4" className="scr" />
      <rect x="161" y="179" width="50" height="172" className="side" />
      {[200, 214, 228, 242, 256, 270].map(y => <rect key={y} x="170" y={y} width="30" height="5" rx="2.5" className="sidel" />)}
      <circle cx="176" cy="189" r="5" className="dot" />
      <rect x="222" y="188" width="90" height="7" rx="3.5" className="ln" /><rect x="380" y="188" width="48" height="7" rx="3.5" className="ln2" />
      <rect x="222" y="204" width="126" height="76" rx="5" className="panel" />
      {[0, 1, 2, 3, 4, 5, 6].map(i => { const h = [22, 34, 28, 44, 36, 52, 40][i]; return <rect key={i} x={232 + i * 15} y={272 - h} width="9" height={h} rx="1.5" className={i % 2 ? 'bar2' : 'bar'} />; })}
      <rect x="356" y="204" width="72" height="76" rx="5" className="panel" />
      <circle cx="392" cy="242" r="22" className="donut-bg" /><path d="M392 220 A22 22 0 1 1 371 249" className="donut" />
      <rect x="222" y="290" width="206" height="50" rx="5" className="panel" />
      {[300, 312, 324].map(y => <g key={y}><rect x="232" y={y} width="70" height="5" rx="2.5" className="ln2" /><rect x="320" y={y} width="96" height="5" rx="2.5" className="ln2" /></g>)}
      <path d="M118 364 H482 L508 384 Q508 390 500 390 H100 Q92 390 92 384Z" className="base" /><rect x="266" y="364" width="68" height="7" rx="3.5" className="notch" />
      {/* books and pencils */}
      <rect x="22" y="352" width="176" height="34" rx="8" className="book1" /><rect x="32" y="358" width="150" height="22" rx="3" className="pages" />
      <rect x="44" y="318" width="160" height="34" rx="8" className="book2" /><rect x="54" y="324" width="136" height="22" rx="3" className="pages" />
      <g className="pencils"><path d="M78 268 l-8 -46 6 -1 8 46z" className="p1" /><path d="M92 268 l2 -52 6 0 -2 52z" className="p2" /><path d="M104 268 l10 -46 6 1 -10 46z" className="p3" /><path d="M86 268 l-2 -40 6 0 2 40z" className="p4" /></g>
      <rect x="64" y="262" width="62" height="56" rx="8" className="cup" />
      {/* plant */}
      <path d="M492 300 C470 270 466 236 478 210 C496 236 500 268 492 300Z" className="leaf" />
      <path d="M500 300 C506 262 528 236 560 226 C556 262 532 290 500 300Z" className="leaf2" />
      <path d="M496 300 C480 286 456 280 434 284 C450 302 474 308 496 300Z" className="leaf2" />
      <path d="M498 300 C496 266 504 236 526 214 C530 246 520 276 498 300Z" className="leaf" />
      <path d="M470 300 H530 L522 352 H478Z" className="pot" />
      {/* floating module tiles */}
      {tile(48, 182, 't1', <><rect x="16" y="19" width="32" height="28" rx="4" /><path d="M16 28h32M24 15v8M40 15v8" /><path d="M22 34h4M30 34h4M38 34h4M22 40h4M30 40h4" /></>)}
      {tile(130, 80, 't2', <><circle cx="32" cy="24" r="6" className="f" /><circle cx="20" cy="28" r="4.5" className="f" /><circle cx="44" cy="28" r="4.5" className="f" /><path d="M21 46c0-7 5-11 11-11s11 4 11 11z" className="f" /><path d="M11 45c0-5 3-8 8-8M53 45c0-5-3-8-8-8" /></>)}
      {tile(268, 22, 't3', <><path d="M32 18 12 27l20 9 20-9z" className="f" /><path d="M20 31v8c0 3 5 6 12 6s12-3 12-6v-8" /><path d="M50 28v10" /></>)}
      {tile(406, 80, 't4', <><path d="M14 22c6-2 12-2 17 1v22c-5-3-11-3-17-1z" className="f" /><path d="M50 22c-6-2-12-2-17 1v22c5-3 11-3 17-1z" className="f" /></>)}
      {tile(488, 182, 't5', <><rect x="16" y="32" width="8" height="16" rx="2" className="f" /><rect x="28" y="24" width="8" height="24" rx="2" className="f" /><rect x="40" y="16" width="8" height="32" rx="2" className="f" /></>)}
    </svg>
  );
}

/** Outline school building drawn on the navy wave. */
const BuildingOutline = () => (
  <svg className="lg-bldg" viewBox="0 0 320 300" aria-hidden="true">
    <g fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" strokeLinecap="round">
      <path d="M160 6v34M160 8l26 8-26 8" />
      <path d="M60 110 160 40l100 70" /><path d="M80 110h160" />
      <circle cx="160" cy="82" r="17" /><path d="M160 72v10l7 5" />
      <path d="M80 110v170M240 110v170M10 150h70M240 150h70M10 150v130M310 150v130M0 280h320" />
      <path d="M10 150 30 132h50M310 150l-20-18h-50" />
      {[100, 128, 192, 220].map(x => <path key={x} d={`M${x} 124v156`} />)}
      <path d="M140 280v-62h40v62M160 218v62" /><path d="M134 218h52" />
      {[[24, 166], [52, 166], [24, 220], [52, 220], [254, 166], [282, 166], [254, 220], [282, 220]].map(([x, y]) => (
        <g key={`${x}-${y}`}><rect x={x} y={y} width="22" height="32" /><path d={`M${x + 11} ${y}v32M${x} ${y + 16}h22`} /></g>))}
      {[[140, 136], [160, 136]].map(([x, y]) => <rect key={x} x={x} y={y} width="16" height="22" />)}
      <path d="M90 280v-14h140v14" />
    </g>
  </svg>
);

export function AuthLayout({ children, schoolName }: { children: ReactNode; schoolName?: string }) {
  const { t, lang, setLang, theme, toggleTheme } = useI18n();
  const name = schoolName || t('School Portal');
  return (
    <div className="login" style={{ display: 'grid' }}>
      <svg className="lg-wave" viewBox="0 0 600 900" preserveAspectRatio="none" aria-hidden="true">
        <path d="M210 0 H600 V900 H250 C120 800 250 650 190 520 C130 390 60 250 210 0Z" className="w1" />
        <path d="M150 0 H222 C150 110 120 190 150 300 C110 210 105 100 150 0Z" className="w2" />
        <path d="M600 760 C500 820 420 860 330 900 H600Z" className="w3" />
      </svg>
      <svg className="lg-soft" viewBox="0 0 800 900" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 140 C180 90 300 200 520 150 C640 122 720 160 800 140 V0 H0Z" />
        <path d="M0 900 V700 C160 760 320 690 470 760 C600 820 700 800 800 860 V900Z" />
      </svg>
      <BuildingOutline />
      <section className="lg-left">
        <div className="lg-brand"><div className="lg-badge"><Icon name="i-school" /></div>
          <div><div className="lg-name" lang="en">{name}</div><div className="lg-bsub">{t('School Management Portal')}</div></div></div>
        <PortalIllustration />
        <h2 className="lg-hero">{t('Complete School Management in One Portal')}</h2>
        <svg className="lg-hswoosh" viewBox="0 0 240 12" preserveAspectRatio="none" aria-hidden="true"><path d="M4 9 Q120 0 236 6" /></svg>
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
          <div className="lg-mbrand"><div className="lg-badge"><Icon name="i-school" /></div><b lang="en">{name}</b></div>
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
  const { acceptTokens, switchRole } = useAuth();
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
  const [role, setRoleState] = useState<PortalRole>(() => (localStorage.getItem('sp.role') as PortalRole) || 'admin');
  const [remember, setRemember] = useState(localStorage.getItem('sp.remember') !== '0');
  // School code check: name shown on the badge and the brand panel; 'missing' when the code is unknown.
  const [schoolName, setSchoolName] = useState<string | null>(localStorage.getItem('sp.schoolName'));
  const [schoolState, setSchoolState] = useState<'ok' | 'missing' | 'checking'>(schoolName ? 'ok' : 'checking');
  const setRole = (r: PortalRole) => { setRoleState(r); localStorage.setItem('sp.role', r); };

  useEffect(() => {
    const code = school.trim().toLowerCase();
    if (!/^[a-z0-9-]{3,32}$/.test(code)) { setSchoolState('missing'); return; }
    setSchoolState('checking');
    let live = true;
    const h = setTimeout(() => {
      api.get<{ code: string; name: string }>(`/public/schools/${code}`, { auth: false }).then(r => {
        if (!live) return;
        setSchoolName(r.name); setSchoolState('ok'); localStorage.setItem('sp.schoolName', r.name);
      }, () => { if (live) { setSchoolName(null); setSchoolState('missing'); } });
    }, 350);
    return () => { live = false; clearTimeout(h); };
  }, [school]);

  const run = (fn: () => Promise<void>) => async (e: FormEvent) => {
    e.preventDefault(); setErr(null); setBusy(true); sessionStorage.removeItem('sp.idle');
    try { await fn(); } catch (x) { setErr(errorText(x)); } finally { setBusy(false); }
  };
  const done = async (tk: any) => {
    localStorage.setItem('sp.remember', remember ? '1' : '0');
    await acceptTokens(tk, school.trim().toLowerCase(), remember);
    // Open the view that matches the chosen tile when the account has that role too (e.g. teacher who is also a parent).
    const wanted = ROLE_CODES[role];
    if (!wanted.includes(tk.activeRole)) {
      const match = (tk.roles as string[] | undefined)?.find(r => wanted.includes(r));
      if (match) await switchRole(match).catch(() => undefined);
    }
    nav(params.get('next') || '/', { replace: true });
  };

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
      <div className="lg-in"><Icon name="i-building" /><input className="input" id="lg-school" value={school} onChange={e => setSchool(e.target.value)}
        autoComplete="organization" required aria-describedby="lg-school-st" aria-invalid={schoolState === 'missing'} />
        <span className="lg-end" id="lg-school-st" aria-live="polite">
          {schoolState === 'ok' && schoolName && <span className="lg-ok"><Icon name="i-check" size="sm" /> {schoolName}</span>}
          {schoolState === 'missing' && school.trim().length >= 3 && <span className="lg-bad">{t('School code not found')}</span>}
        </span></div></div>
  );
  const codeField = (
    <div className="field"><label htmlFor="lg-code">{t('Verification code')}</label>
      <Input icon="i-lock" id="lg-code" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" autoFocus required />
      {devCode && <div className="hint">Development mode — code sent by SMS: <b>{devCode}</b></div>}</div>
  );
  const msg = <>{info && <div className="lg-note"><Icon name="i-check" /><span>{info}</span></div>}{err && <div className="errmsg" role="alert" style={{ color: 'var(--danger)', margin: '8px 0' }}>{err}</div>}</>;

  return (
    <AuthLayout schoolName={schoolState === 'ok' ? schoolName ?? undefined : undefined}>
      <div className="lg-card">
        <h1 className="lg-title">{t('Sign in')}</h1>
        <svg className="lg-swoosh" viewBox="0 0 240 12" preserveAspectRatio="none" aria-hidden="true"><path d="M4 9 Q120 0 236 6" /></svg>
        {step === 'cred' && <>
          <p className="lg-choose">{t('Choose how you use the portal')}</p>
          <div className="lg-roles" role="radiogroup" aria-label={t('Choose how you use the portal')}>
            {ROLE_CARDS.map(c => (
              <button key={c.id} type="button" role="radio" aria-checked={role === c.id} className={role === c.id ? 'on' : ''} onClick={() => setRole(c.id)}>
                <Icon name={c.icon} className="rl fill" /><span>{t(c.title)}</span>
              </button>))}
          </div>
        </>}

        {step === 'cred' && <form onSubmit={signIn} noValidate>
          {schoolField}
          <div className="field"><label htmlFor="lg-id">{t('Email or mobile')}</label>
            <Input icon={role === 'parent' || role === 'student' ? 'i-phone' : 'i-mail'} id="lg-id" value={identifier} onChange={e => setIdentifier(e.target.value)} autoComplete="username"
              placeholder={role === 'parent' ? '03XX XXXXXXX or name@email.com' : role === 'student' ? 'name@students.school.edu.pk' : 'name@school.edu.pk'} required /></div>
          <div className="field">
            <div className="flex"><label htmlFor="lg-pw">{t('Password')}</label>
              <a href="#" className="right lg-link" onClick={e => { e.preventDefault(); setErr(null); setStep('forgot'); }}>{t('Forgot password?')}</a></div>
            <div className="lg-in"><Icon name="i-lock" /><input className="input" id="lg-pw" type={showPw ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)}
              autoComplete="current-password" placeholder={t('Enter your password')} required />
              <button type="button" className="lg-end lg-eye" aria-label="Show password" onClick={() => setShowPw(s => !s)}><Icon name={showPw ? 'i-eye-off' : 'i-eye'} /></button></div>
          </div>
          <label className="lg-check"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> {t('Remember this device for 30 days')}</label>
          <div className="lg-note"><Icon name="i-shield" /><span>{t(role === 'admin'
            ? 'Admin, principal and accountant accounts use two-step verification (MFA) for extra security.'
            : role === 'teacher' ? 'Use the email address or mobile number the school registered for you.'
              : 'Parents and students can also sign in with a code sent to their registered mobile.')}</span></div>
          {msg}
          <button className="lg-go" type="submit" disabled={busy}><Icon name="i-login" /> {busy ? '…' : t('Sign in')}</button>
          <button type="button" className={`btn ghost lg-alt${role === 'parent' || role === 'student' ? ' lg-alt-hi' : ''}`} onClick={() => { setErr(null); setStep('otp-request'); }}><Icon name="i-phone" size="sm" /> {t('Sign in with mobile code')}</button>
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
        {import.meta.env.DEV && <DemoAccounts role={role} onPick={(s, id) => { setSchool(s); setIdentifier(id); setPassword('Portal@2026'); setStep('cred'); }} />}
      </div>
    </AuthLayout>
  );
}

const DEMO_FOR_ROLE: Record<PortalRole, string> = {
  admin: 'admin@brightfuture.edu.pk', teacher: 'usman@brightfuture.edu.pk',
  student: 'hamza@students.brightfuture.edu.pk', parent: 'parent@example.pk',
};

function DemoAccounts({ role, onPick }: { role: PortalRole; onPick: (school: string, id: string) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const accounts: [string, string, string][] = [
    ['School Admin', 'bfschool', 'admin@brightfuture.edu.pk'], ['Principal', 'bfschool', 'principal@brightfuture.edu.pk'],
    ['Admissions officer', 'bfschool', 'admissions@brightfuture.edu.pk'], ['Accountant', 'bfschool', 'accounts@brightfuture.edu.pk'],
    ['Teacher', 'bfschool', 'usman@brightfuture.edu.pk'], ['Teacher + Parent', 'bfschool', 'sana@brightfuture.edu.pk'],
    ['Student', 'bfschool', 'hamza@students.brightfuture.edu.pk'],
    ['Parent (2 children)', 'bfschool', 'parent@example.pk'], ['Other school admin', 'gvschool', 'admin@greenvalley.edu.pk'],
    ['Super Admin', 'platform', 'superadmin@schoolportal.pk'],
  ];
  const id = DEMO_FOR_ROLE[role];
  return (
    <div className="lg-demo">
      <b>{t('Demo sign-in')}:</b> {id} · <code>Portal@2026</code>{' '}
      <a href="#" onClick={e => { e.preventDefault(); onPick('bfschool', id); }}>{t('Fill')}</a>{' · '}
      <a href="#" onClick={e => { e.preventDefault(); setOpen(o => !o); }} aria-expanded={open}>{t('All demo accounts')}</a>
      {open && <div style={{ display: 'grid', gap: 4, marginTop: 6 }}>
        {accounts.map(([label, s, a]) => (
          <a key={a} href="#" onClick={e => { e.preventDefault(); onPick(s, a); }}>{label}: <span className="muted">{a}</span></a>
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
