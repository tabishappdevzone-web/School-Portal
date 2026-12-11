import { Suspense, useEffect, useRef, useState } from 'react';
import { LogoMark, Wordmark, TAGLINE } from './Brand';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { api, qs } from './api';
import { useAuth } from './auth';
import { useI18n } from './i18n';
import { Icon, Loading, roleLabel, useToast, errorText } from './ui';
import { AnnouncementPopups, NotificationBell } from './Popups';

type Item = { to: string; label: string; icon: string; show: boolean };

export default function Shell() {
  const { me, can, switchRole, signOut } = useAuth();
  const { t, lang, setLang, theme, toggleTheme } = useI18n();
  const toast = useToast();
  const loc = useLocation();
  const nav = useNavigate();
  const [menu, setMenu] = useState(false);
  const [side, setSide] = useState(false);
  useEffect(() => { setSide(false); setMenu(false); }, [loc.pathname]);
  if (!me) return null;

  const studentsLabel = me.activeRole === 'parent' ? t('My children') : me.activeRole === 'student' ? t('My profile') : t('Students');
  const groups: [string, Item[]][] = [
    ['', [{ to: '/', label: t('Dashboard'), icon: 'i-dashboard', show: can('dashboard.view') }]],
    [t('People'), [
      { to: '/students', label: studentsLabel, icon: 'i-users', show: can('students.view') },
      { to: '/admissions', label: t('Admissions'), icon: 'i-user-plus', show: can('admissions.view') },
      { to: '/staff', label: t('Staff'), icon: 'i-briefcase', show: can('staff.view', 'staff.manage') },
      { to: '/corrections', label: t('Correction requests'), icon: 'i-pen', show: can('corrections.review') },
    ]],
    [t('Daily work'), [
      { to: '/timetable', label: t('Timetable'), icon: 'i-calendar', show: can('timetable.view') },
      { to: '/attendance', label: t('Attendance'), icon: 'i-check-cal', show: can('attendance.mark', 'attendance.view', 'staff_attendance.manage', 'staff_attendance.self') },
      { to: '/diary', label: t('Daily diary'), icon: 'i-book', show: can('diary.write', 'diary.view') },
      { to: '/homework', label: t('Homework'), icon: 'i-clipboard', show: can('homework.submit') },
      { to: '/lectures', label: t('Online lectures'), icon: 'i-video', show: can('lectures.view', 'lectures.schedule') },
      { to: '/quizzes', label: t('Quizzes'), icon: 'i-quiz', show: can('quizzes.manage', 'quizzes.view', 'quizzes.take') },
      { to: '/books-notes', label: t('Books & notes'), icon: 'i-book', show: can('resources.view') },
      { to: '/planners', label: t('Planners'), icon: 'i-layers', show: can('planner.write', 'planner.review') },
      { to: '/leave', label: t('Leave'), icon: 'i-file', show: can('leave.apply', 'leave.review') },
      { to: '/substitutions', label: t('Substitutions'), icon: 'i-repeat', show: can('substitutions.manage') },
    ]],
    [t('Communication'), [
      { to: '/notices', label: t('Notices'), icon: 'i-megaphone', show: can('notices.view', 'notices.create') },
      { to: '/announcements', label: t('Popup alerts'), icon: 'i-alert', show: can('announcements.manage') },
      { to: '/calendar', label: t('Calendar'), icon: 'i-calendar', show: can('notices.view', 'notices.create') },
      { to: '/gallery', label: t('Photo gallery'), icon: 'i-image', show: can('gallery.view', 'gallery.manage', 'gallery.approve') },
      { to: '/meetings', label: t('Meetings'), icon: 'i-handshake', show: can('meetings.manage', 'meetings.view') },
      { to: '/ptm', label: t('PTM days'), icon: 'i-users', show: can('ptm.manage', 'ptm.conduct', 'ptm.book') },
      { to: '/appointments', label: t('Appointments'), icon: 'i-clock', show: can('appointments.book', 'appointments.manage') },
      { to: '/messages', label: t('Messages'), icon: 'i-message', show: can('messages.use') },
      { to: '/complaints', label: t('Complaints'), icon: 'i-alert', show: can('complaints.raise', 'complaints.manage') },
    ]],
    [t('Finance & results'), [
      { to: '/fees', label: t('Fees'), icon: 'i-wallet', show: can('fees.view', 'fees.manage', 'fees.approve', 'fees.configure', 'fees.pay') },
      { to: '/marks', label: t('Marks entry'), icon: 'i-pen', show: can('marks.enter') && !can('exams.manage') },
      { to: '/exams', label: t('Exams & results'), icon: 'i-award', show: can('exams.manage', 'results.publish') || (can('results.view') && !['parent', 'student'].includes(me.activeRole)) },
      { to: '/results', label: t('Results'), icon: 'i-award', show: can('results.view') && ['parent', 'student'].includes(me.activeRole) },
      { to: '/progress', label: t('Progress reports'), icon: 'i-chart', show: can('progress.view', 'progress.write', 'progress.review') },
      { to: '/library', label: t('Library'), icon: 'i-book', show: can('library.manage', 'library.view') || ['parent', 'student', 'teacher'].includes(me.activeRole) },
      { to: '/transport', label: t('Transport'), icon: 'i-bus', show: can('transport.manage', 'transport.view') || ['parent', 'student'].includes(me.activeRole) },
      { to: '/payroll', label: t('Payroll'), icon: 'i-card', show: can('payroll.manage', 'payroll.approve') },
      { to: '/inventory', label: can('inventory.manage', 'inventory.view', 'inventory.approve') ? t('Inventory') : t('Store requests'), icon: 'i-tag', show: can('inventory.manage', 'inventory.view', 'inventory.approve', 'inventory.request') },
      { to: '/payslips', label: t('My payslips'), icon: 'i-file', show: can('payroll.payslips') },
      { to: '/results/holds', label: t('Held results'), icon: 'i-lock', show: can('results.release', 'fees.manage') && !can('exams.manage', 'results.publish') },
    ]],
    [t('Academics'), [
      { to: '/setup', label: t('School setup'), icon: 'i-school', show: can('school.configure') || (can('school.view') && me.activeRole !== 'teacher') },
      { to: '/timetable/edit', label: t('Timetable editor'), icon: 'i-grid', show: can('timetable.manage') },
      { to: '/promotion', label: t('Promotion'), icon: 'i-repeat', show: can('promotions.run') },
      { to: '/import', label: t('Import'), icon: 'i-upload', show: can('imports.run') },
    ]],
    [t('Administration'), [
      { to: '/users', label: t('Users'), icon: 'i-user', show: can('users.view', 'users.manage') },
      { to: '/roles', label: t('Roles'), icon: 'i-shield', show: can('roles.manage') },
      { to: '/certificates/settings', label: t('Certificates'), icon: 'i-award', show: can('school.configure') },
      { to: '/integrations', label: t('Messaging & integrations'), icon: 'i-send', show: can('integrations.configure', 'messaging.reports') },
      { to: '/security', label: t('Security events'), icon: 'i-shield', show: can('security.view') && me.activeRole !== 'super_admin' },
      { to: '/retention', label: t('Data retention'), icon: 'i-history', show: can('retention.manage') },
      { to: '/audit', label: t('Audit log'), icon: 'i-history', show: can('audit.view') && me.activeRole !== 'super_admin' },
      { to: '/outbox', label: t('Dev outbox'), icon: 'i-message', show: import.meta.env.DEV && can('school.configure', 'users.manage', 'admissions.manage') },
    ]],
    [t('Platform'), [{ to: '/platform/schools', label: t('Schools'), icon: 'i-building', show: can('platform.tenants.manage') },
      { to: '/platform/ops', label: t('Operations'), icon: 'i-chart', show: can('platform.ops') }]],
  ];
  const current = groups.flatMap(g => g[1]).filter(i => i.show).sort((a, b) => b.to.length - a.to.length)
    .find(i => (i.to === '/' ? loc.pathname === '/' : loc.pathname.startsWith(i.to)));

  return (
    <div className="app" style={{ display: 'grid' }}>
      <aside className={`sidebar ${side ? 'open' : ''}`} aria-label="Main navigation">
        <div className="brand">
          <LogoMark size={38} title="CampusFlow" />
          <div><b>{me.tenant.name}</b><small>{roleLabel(me.activeRole)}</small></div>
        </div>
        <nav className="nav">
          {groups.map(([label, items]) => {
            const visible = items.filter(i => i.show);
            if (!visible.length) return null;
            return (
              <div className="nav-group" key={label || 'main'}>
                {label && <div>{label}</div>}
                {visible.map(i => (
                  <NavLink key={i.to} to={i.to} end={i.to === '/' || i.to === '/timetable' || i.to === '/results'} className={({ isActive }) => (isActive ? 'active' : '')}>
                    <Icon name={i.icon} /> <span>{i.label}</span>
                  </NavLink>
                ))}
              </div>
            );
          })}
          <div className="nav-group">
            <NavLink to="/account" className={({ isActive }) => (isActive ? 'active' : '')}><Icon name="i-settings" /> <span>{t('My account')}</span></NavLink>
          </div>
        </nav>
        <div className="side-foot"><Wordmark className="sm" /> · v1.0 · {t(TAGLINE)}</div>
      </aside>

      <div className="main">
        <header className="topbar">
          <button className="icon-btn burger" onClick={() => setSide(s => !s)} aria-label="Menu"><Icon name="i-menu" /></button>
          <div className="tb-title"><b>{me.tenant.name}</b><span>{roleLabel(me.activeRole)} / {current?.label ?? ''}</span></div>
          <div className="top-actions">
            {can('students.view') && !['parent', 'student'].includes(me.activeRole) && <GlobalSearch />}
            <button className="pill-btn" onClick={() => setLang(lang === 'en' ? 'ur' : 'en')} aria-label="EN / اردو — switch language">EN / اردو</button>
            <button className="icon-btn" onClick={toggleTheme} aria-label="Toggle dark mode"><Icon name={theme === 'dark' ? 'i-sun' : 'i-moon'} /></button>
            {me.activeRole !== 'super_admin' && <NotificationBell />}
            <div className="rowmenu" style={{ position: 'relative' }}>
              <button className="user-chip" onClick={() => setMenu(m => !m)} aria-expanded={menu} aria-haspopup="menu">
                <span className="avatar" style={{ display: 'grid' }}>{me.fullName.split(' ').map(p => p[0]).slice(0, 2).join('')}</span>
                <span><b>{me.fullName}</b><small>{roleLabel(me.activeRole)} ▾</small></span>
              </button>
              <div className={`menu ${menu ? 'open' : ''}`}>
                <div style={{ padding: '8px 10px' }}><b>{me.fullName}</b><div className="muted small">{me.email || me.mobile}</div></div>
                {me.roles.length > 1 && <><hr /><div className="label">{t('Switch role')}</div>
                  {me.roles.map(r => (
                    <button key={r} className="mi" onClick={async () => {
                      if (r === me.activeRole) return;
                      try { await switchRole(r); nav('/'); toast(`Now working as ${roleLabel(r)}`); }
                      catch (e: any) { toast(e?.code === 'MFA_REQUIRED' ? 'Sign in with password and second factor to use this role.' : errorText(e), 'bad'); }
                    }}>
                      {r === me.activeRole ? <Icon name="i-check" size="sm" /> : <span style={{ width: 16 }} />} {roleLabel(r)}
                    </button>
                  ))}</>}
                <hr />
                <button className="mi" onClick={toggleTheme}><Icon name="i-moon" size="sm" /> {theme === 'dark' ? t('Light mode') : t('Dark mode')}</button>
                <button className="mi" onClick={() => nav('/account')}><Icon name="i-settings" size="sm" /> {t('My account')}</button>
                <hr />
                <button className="mi" onClick={async () => { await signOut(); nav('/sign-in'); }}><Icon name="i-logout" size="sm" /> {t('Sign out')}</button>
              </div>
            </div>
          </div>
        </header>
        <main className="content" id="content"><Suspense fallback={<Loading />}><Outlet /></Suspense></main>
      </div>
      {me.activeRole !== 'super_admin' && <AnnouncementPopups />}
    </div>
  );
}

function GlobalSearch() {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [open, setOpen] = useState(false);
  const nav = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (q.trim().length < 2) { setRows([]); return; }
    const h = setTimeout(() => api.get(`/students${qs({ q, limit: 8 })}`).then(r => { setRows(r.data); setOpen(true); }).catch(() => setRows([])), 250);
    return () => clearTimeout(h);
  }, [q]);
  useEffect(() => {
    const h = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  return (
    <div className="search" ref={box}>
      <Icon name="i-search" />
      <input placeholder="Search student / GR No." value={q} onChange={e => setQ(e.target.value)} onFocus={() => rows.length && setOpen(true)} aria-label="Search students" />
      <div className={`search-results ${open && rows.length ? 'open' : ''}`}>
        {rows.map(s => (
          <a key={s.id} href={`/students/${s.id}`} onClick={e => { e.preventDefault(); setOpen(false); setQ(''); nav(`/students/${s.id}`); }}>
            <Icon name="r-student" /><span><b>{s.fullName}</b><br /><small className="muted">{s.grNo} · {s.classSection ?? '—'}</small></span>
          </a>
        ))}
      </div>
    </div>
  );
}
