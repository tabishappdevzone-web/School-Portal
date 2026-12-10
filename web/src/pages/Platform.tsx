import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from '../api';
import { Card, Confirm, Empty, ErrorBox, errorText, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, useAsync, useForm, useToast } from '../ui';

const n = (v: number | null | undefined) => (v ?? 0).toLocaleString();
const ROLE_NAME: Record<string, string> = { school_admin: 'School Admin' };

function Kpi({ label, value, sub, icon }: { label: string; value: number; sub?: string; icon: string }) {
  return <div className="kpi" style={{ cursor: 'default' }}>
    <div className="top"><span>{label}</span><Icon name={icon} /></div>
    <div className="val">{n(value)}</div>{sub && <div className="sub">{sub}</div>}
  </div>;
}

function DevLink({ url, label = 'Development mode — link' }: { url?: string | null; label?: string }) {
  return url ? <div className="dev-banner" style={{ marginTop: 10, wordBreak: 'break-all' }}>{label}: <a href={url}>{url}</a></div> : null;
}

/** Super Admin: every school on the platform with its numbers; open one to manage it. */
export default function Platform() {
  const o = useAsync<any>(() => api.get('/platform/tenants/overview'), []);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const rows = useMemo(() => (o.data?.schools ?? []).filter((s: any) =>
    (!status || s.status === status) && (!q.trim() || `${s.name} ${s.code} ${s.city ?? ''}`.toLowerCase().includes(q.trim().toLowerCase()))), [o.data, q, status]);
  const csv = () => {
    const head = ['School', 'Code', 'City', 'Status', 'Students', 'Teachers', 'Staff', 'Parents', 'Campuses', 'Classes', 'Active users', 'School admin', 'Admin email', 'Admin mobile', 'Last sign-in', 'Joined'];
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = (o.data?.schools ?? []).map((s: any) => [s.name, s.code, s.city, s.status, s.students, s.teachers, s.staff, s.parents, s.campuses, s.classes, s.activeUsers,
      s.admins[0]?.fullName, s.admins[0]?.email, s.admins[0]?.mobile, s.lastSignInAt ? fmtDateTime(s.lastSignInAt) : '', fmtDate(s.createdAt)].map(esc).join(','));
    const url = URL.createObjectURL(new Blob(['﻿' + [head.map(esc).join(','), ...lines].join('\r\n')], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `schools-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  if (o.loading && !o.data) return <Loading />;
  if (o.error) return <ErrorBox error={o.error} onRetry={o.reload} />;
  const tt = o.data.totals;
  return (
    <>
      <PageHead title="Schools" sub="Every school on the platform. Each school's data is kept apart from the others; here you see its numbers and manage the school account."
        actions={<><button className="btn" onClick={csv}><Icon name="i-download" size="sm" /> Download list (CSV)</button>
          <button className="btn primary" onClick={() => setAdding(true)}><Icon name="i-plus" size="sm" /> New school</button></>} />
      <div className="grid g4">
        <Kpi label="Schools" value={tt.schools} icon="i-building" sub={`${tt.active} active · ${tt.suspended} suspended${tt.closed ? ` · ${tt.closed} closed` : ''}`} />
        <Kpi label="Students" value={tt.students} icon="i-users" sub="Current students in all schools" />
        <Kpi label="Teachers" value={tt.teachers} icon="i-book" sub={`${n(tt.staff)} staff in all`} />
        <Kpi label="Parents" value={tt.parents} icon="i-user" sub={`${n(tt.campuses)} campuses · ${n(tt.activeUsers)} active logins`} />
      </div>
      <div className="toolbar" style={{ marginTop: 16 }}>
        <input className="input search-in" placeholder="Search school, code or city…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search schools" />
        <select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status"><option value="">Any status</option>
          <option value="active">Active</option><option value="suspended">Suspended</option><option value="closed">Closed</option></select>
      </div>
      <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl cardify">
        <thead><tr><th>School</th><th className="num">Students</th><th className="num">Teachers</th><th className="num">Staff</th><th className="num">Parents</th><th className="num">Campuses</th><th>School admin</th><th>Last sign-in</th><th>Status</th><th aria-label="Actions" /></tr></thead>
        <tbody>{rows.map((s: any) => <tr key={s.id}>
          <td data-l="School"><Link to={`/platform/schools/${s.id}`}><b>{s.name}</b></Link><div className="muted small"><code>{s.code}</code>{s.city ? ` · ${s.city}` : ''} · since {fmtDate(s.createdAt)}</div></td>
          <td data-l="Students" className="num">{n(s.students)}</td><td data-l="Teachers" className="num">{n(s.teachers)}</td><td data-l="Staff" className="num">{n(s.staff)}</td>
          <td data-l="Parents" className="num">{n(s.parents)}</td><td data-l="Campuses" className="num">{n(s.campuses)}</td>
          <td data-l="School admin">{s.admins[0] ? <>{s.admins[0].fullName}{s.admins.length > 1 && <span className="muted small"> +{s.admins.length - 1}</span>}<div className="muted small">{s.admins[0].email ?? s.admins[0].mobile}</div></> : <span className="muted">none</span>}</td>
          <td data-l="Last sign-in">{s.lastSignInAt ? fmtDateTime(s.lastSignInAt) : <span className="muted">never</span>}</td>
          <td data-l="Status"><StatusChip status={s.status} />{s.statusReason && <div className="muted small" style={{ maxWidth: 220 }}>{s.statusReason}</div>}</td>
          <td><Link className="btn sm" to={`/platform/schools/${s.id}`}>Manage</Link></td>
        </tr>)}</tbody>
      </table>
        {!rows.length && <Empty text={q || status ? 'No school matches.' : 'No schools yet.'} icon="i-building" />}
      </div></div>
      {adding && <NewSchool onClose={() => setAdding(false)} onDone={() => { setAdding(false); o.reload(); }} />}
    </>
  );
}

function NewSchool({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [link, setLink] = useState<string | null>(null);
  const f = useForm({ code: '', name: '', campusName: 'Main Campus', applicationPrefix: '', adminName: '', adminEmail: '', adminMobile: '' });
  if (link) return <Modal title="School created" onClose={onDone} footer={<button className="btn primary" onClick={onDone}>Done</button>}>
    <p>The school admin has been invited to set a password.</p><DevLink url={link} label="Development mode — invitation" /></Modal>;
  return (
    <Modal title="New school" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post('/platform/tenants', { ...f.values, applicationPrefix: f.values.applicationPrefix || undefined });
        if (r.devInvitationUrl) setLink(r.devInvitationUrl); else onDone();
      })}>Create</button></>}>
      <div className="form-grid">
        <Field label="School name" required error={f.errors.name}><input {...f.bind('name')} /></Field>
        <Field label="School code" required error={f.errors.code} hint="lowercase, used at sign-in"><input {...f.bind('code')} /></Field>
        <Field label="First campus" error={f.errors.campusName}><input {...f.bind('campusName')} /></Field>
        <Field label="Application prefix" error={f.errors.applicationPrefix} hint="e.g. GV"><input {...f.bind('applicationPrefix')} /></Field>
        <Field label="Admin name" required error={f.errors.adminName}><input {...f.bind('adminName')} /></Field>
        <Field label="Admin email" error={f.errors.adminEmail}><input {...f.bind('adminEmail')} /></Field>
        <Field label="Admin mobile" error={f.errors.adminMobile} hint="Needed for the SMS second factor"><input {...f.bind('adminMobile')} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------------------------ one school
const TABS = [['overview', 'Overview'], ['profile', 'Profile'], ['campuses', 'Campuses'], ['admins', 'School admins'], ['history', 'History']] as const;

export function SchoolDetailPage() {
  const { id } = useParams();
  const d = useAsync<any>(() => api.get(`/platform/tenants/${id}`), [id]);
  const [tab, setTab] = useState<string>('overview');
  const [statusTo, setStatusTo] = useState<string | null>(null);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} onRetry={d.reload} />;
  const s = d.data;
  return (
    <>
      <PageHead title={s.name} crumbs={<Link to="/platform/schools">Schools</Link>}
        sub={<><code>{s.code}</code>{s.profile.city ? ` · ${s.profile.city}` : ''} · on the platform since {fmtDate(s.createdAt)} · <StatusChip status={s.status} /></>}
        actions={s.status === 'active'
          ? <><button className="btn" onClick={() => setStatusTo('suspended')}><Icon name="i-lock" size="sm" /> Suspend school</button>
              <button className="btn danger" onClick={() => setStatusTo('closed')}>Close school</button></>
          : s.status === 'suspended' ? <><button className="btn primary" onClick={() => setStatusTo('active')}><Icon name="i-check" size="sm" /> Reactivate school</button>
              <button className="btn danger" onClick={() => setStatusTo('closed')}>Close school</button></> : null} />
      {s.status !== 'active' && <div className="info warn" style={{ marginBottom: 16 }}><Icon name="i-alert" /><span>
        <b>{s.status === 'suspended' ? 'Suspended' : 'Closed'}:</b> nobody from this school can sign in.{s.statusReason ? ` Reason: ${s.statusReason}` : ''}</span></div>}
      <div className="tabs" role="tablist">{TABS.map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} className={`tab ${tab === k ? 'on' : ''}`} onClick={() => setTab(k)}>{label}</button>)}</div>
      {tab === 'overview' && <SchoolOverview s={s} />}
      {tab === 'profile' && <SchoolProfile s={s} onSaved={d.reload} />}
      {tab === 'campuses' && <SchoolCampuses s={s} onChanged={d.reload} />}
      {tab === 'admins' && <SchoolAdmins s={s} onChanged={d.reload} />}
      {tab === 'history' && <SchoolHistory s={s} />}
      {statusTo && <StatusModal s={s} to={statusTo} onClose={() => setStatusTo(null)} onDone={() => { setStatusTo(null); d.reload(); }} />}
    </>
  );
}

function SchoolOverview({ s }: { s: any }) {
  const c = s.counts;
  return (
    <>
      <div className="grid g4">
        <Kpi label="Students" value={c.students} icon="i-users" sub={c.pastStudents ? `${n(c.pastStudents)} left or graduated` : 'Current students'} />
        <Kpi label="Teachers" value={c.teachers} icon="i-book" sub={`${n(c.staff)} staff in all`} />
        <Kpi label="Parents" value={c.parents} icon="i-user" sub={`${n(c.activeUsers)} active logins`} />
        <Kpi label="Classes" value={c.classes} icon="i-layers" sub={`${n(c.sections)} sections${c.session ? ` in ${c.session}` : ''}`} />
      </div>
      <div className="grid g2" style={{ marginTop: 16 }}>
        <Card title="Campuses" pad={false}><div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Campus</th><th className="num">Students</th><th className="num">Staff</th><th className="num">Classes</th></tr></thead>
          <tbody>{s.campuses.map((x: any) => <tr key={x.id}><td><b>{x.name}</b>{x.archivedAt && <span className="muted small"> (archived)</span>}<div className="muted small">{x.address ?? ''}</div></td>
            <td className="num">{n(x.students)}</td><td className="num">{n(x.staff)}</td><td className="num">{n(x.classes)}</td></tr>)}</tbody>
        </table></div></Card>
        <Card title="Accounts by role" pad={false}><div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>Role</th><th className="num">People</th></tr></thead>
          <tbody>{s.usersByRole.map((r: any) => <tr key={r.code}><td>{ROLE_NAME[r.code] ?? r.name}</td><td className="num">{n(r.n)}</td></tr>)}</tbody>
        </table></div>
          <div className="card-b muted small">Last sign-in: {s.counts.lastSignInAt ? fmtDateTime(s.counts.lastSignInAt) : 'never'}. Only totals are shown here; pupils' and staff records stay inside the school.</div>
        </Card>
      </div>
    </>
  );
}

const ZONES = ['Asia/Karachi', 'Asia/Dubai', 'Asia/Riyadh', 'Asia/Kolkata', 'Europe/London', 'UTC'];

function SchoolProfile({ s, onSaved }: { s: any; onSaved: () => void }) {
  const toast = useToast();
  const f = useForm({ name: s.name, timezone: s.timezone, currency: s.currency, profile: { ...s.profile }, numbering: { applicationPrefix: s.numbering.applicationPrefix, grPrefix: s.numbering.grPrefix, employeePrefix: s.numbering.employeePrefix } });
  const save = () => f.submit(async () => {
    const v = f.values;
    await api.patch(`/platform/tenants/${s.id}`, { name: v.name, timezone: v.timezone, currency: v.currency.toUpperCase(),
      profile: { address: v.profile.address, city: v.profile.city, phone: v.profile.phone, email: v.profile.email, website: v.profile.website }, numbering: v.numbering });
    toast('School profile saved'); onSaved();
  });
  return (
    <Card title="School profile" right={<button className="btn primary" disabled={f.busy} onClick={save}>{f.busy ? 'Saving…' : 'Save changes'}</button>}>
      <p className="muted small" style={{ marginTop: 0 }}>The school code (<code>{s.code}</code>) is used at sign-in and cannot be changed. The school admin can also change the profile from School setup.</p>
      <div className="form-grid">
        <Field label="School name" required error={f.errors.name}><input {...f.bind('name')} maxLength={120} /></Field>
        <Field label="City" error={f.errors['profile.city']}><input {...f.bind('profile.city')} maxLength={80} /></Field>
        <Field label="Address" full error={f.errors['profile.address']}><input {...f.bind('profile.address')} maxLength={300} /></Field>
        <Field label="Phone" error={f.errors['profile.phone']}><input {...f.bind('profile.phone')} maxLength={30} /></Field>
        <Field label="Email" error={f.errors['profile.email']}><input {...f.bind('profile.email')} type="email" /></Field>
        <Field label="Website" error={f.errors['profile.website']}><input {...f.bind('profile.website')} maxLength={200} /></Field>
        <Field label="Time zone" error={f.errors.timezone}><select {...f.bind('timezone')}>{[...new Set([s.timezone, ...ZONES])].map(z => <option key={z}>{z}</option>)}</select></Field>
        <Field label="Currency" error={f.errors.currency} hint="Three letters, e.g. PKR"><input {...f.bind('currency')} maxLength={3} /></Field>
        <Field label="Application no. prefix" error={f.errors['numbering.applicationPrefix']}><input {...f.bind('numbering.applicationPrefix')} maxLength={6} /></Field>
        <Field label="GR no. prefix" error={f.errors['numbering.grPrefix']}><input {...f.bind('numbering.grPrefix')} maxLength={6} /></Field>
        <Field label="Employee no. prefix" error={f.errors['numbering.employeePrefix']}><input {...f.bind('numbering.employeePrefix')} maxLength={6} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Card>
  );
}

function SchoolCampuses({ s, onChanged }: { s: any; onChanged: () => void }) {
  const [edit, setEdit] = useState<any>(null);
  return (
    <Card title="Campuses" pad={false} right={<button className="btn sm primary" onClick={() => setEdit({})}><Icon name="i-plus" size="sm" /> Add campus</button>}>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>Campus</th><th>Address</th><th className="num">Students</th><th className="num">Staff</th><th aria-label="Actions" /></tr></thead>
        <tbody>{s.campuses.map((x: any) => <tr key={x.id}><td><b>{x.name}</b>{x.archivedAt && <span className="muted small"> (archived)</span>}</td><td>{x.address ?? <span className="muted">—</span>}</td>
          <td className="num">{n(x.students)}</td><td className="num">{n(x.staff)}</td>
          <td><button className="btn sm" onClick={() => setEdit(x)}><Icon name="i-pen" size="sm" /> Edit</button></td></tr>)}</tbody>
      </table></div>
      {edit && <CampusModal s={s} campus={edit.id ? edit : null} onClose={() => setEdit(null)} onDone={() => { setEdit(null); onChanged(); }} />}
    </Card>
  );
}

function CampusModal({ s, campus, onClose, onDone }: { s: any; campus: any; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const f = useForm({ name: campus?.name ?? '', address: campus?.address ?? '' });
  return (
    <Modal title={campus ? 'Edit campus' : 'Add campus'} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy || f.values.name.trim().length < 2} onClick={() => f.submit(async () => {
        if (campus) await api.patch(`/platform/tenants/${s.id}/campuses/${campus.id}`, f.values);
        else await api.post(`/platform/tenants/${s.id}/campuses`, f.values);
        toast(campus ? 'Campus saved' : 'Campus added'); onDone();
      })}>{campus ? 'Save' : 'Add'}</button></>}>
      <div className="form-grid">
        <Field label="Campus name" required error={f.errors.name}><input {...f.bind('name')} maxLength={80} /></Field>
        <Field label="Address" error={f.errors.address}><input {...f.bind('address')} maxLength={300} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function SchoolAdmins({ s, onChanged }: { s: any; onChanged: () => void }) {
  const toast = useToast();
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ u: any; action: string } | null>(null);
  const act = async (u: any, action: string) => {
    const r = await api.post(`/platform/tenants/${s.id}/admins/${u.id}/${action}`);
    toast(action === 'reset' ? (r.purpose === 'invite' ? 'Invitation sent again' : 'Password reset link sent') : action === 'unlock' ? 'Account unlocked' : action === 'suspend' ? 'Account suspended' : 'Account reactivated');
    setLink(r.devUrl ?? null); onChanged();
  };
  return (
    <Card title="School admins" pad={false} right={<button className="btn sm primary" onClick={() => setAdding(true)}><Icon name="i-user-plus" size="sm" /> Add school admin</button>}>
      <div className="card-b muted small" style={{ paddingBottom: 0 }}>School Admins run the school's portal. Add another one when the current admin leaves, send a new password link when one is locked out, or suspend an account.</div>
      <div className="tbl-wrap"><table className="tbl cardify">
        <thead><tr><th>Name</th><th>Login</th><th>Last sign-in</th><th>Status</th><th aria-label="Actions" /></tr></thead>
        <tbody>{s.admins.map((u: any) => <tr key={u.id}>
          <td data-l="Name"><b>{u.fullName}</b></td>
          <td data-l="Login">{u.email ?? '—'}<div className="muted small">{u.mobile ?? ''}</div></td>
          <td data-l="Last sign-in">{u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : <span className="muted">never</span>}</td>
          <td data-l="Status"><StatusChip status={u.status} />{u.locked && <span className="chip warn" style={{ marginInlineStart: 6 }}>locked</span>}</td>
          <td><div className="row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {u.locked && <button className="btn sm" onClick={() => act(u, 'unlock').catch(e => toast(errorText(e), 'bad'))}>Unlock</button>}
            {['active', 'invited'].includes(u.status) && <button className="btn sm" onClick={() => setConfirm({ u, action: 'reset' })}>{u.status === 'invited' ? 'Resend invitation' : 'Send password reset'}</button>}
            {['active', 'invited'].includes(u.status) ? <button className="btn sm" onClick={() => setConfirm({ u, action: 'suspend' })}>Suspend</button>
              : <button className="btn sm" onClick={() => setConfirm({ u, action: 'activate' })}>Reactivate</button>}
          </div></td></tr>)}</tbody>
      </table>{!s.admins.length && <Empty text="This school has no School Admin. Add one." icon="i-user" />}</div>
      {link && <div className="card-b"><DevLink url={link} /></div>}
      {adding && <AddAdminModal s={s} onClose={() => setAdding(false)} onDone={url => { setAdding(false); setLink(url ?? null); onChanged(); }} />}
      {confirm && <Confirm title={confirm.action === 'suspend' ? `Suspend ${confirm.u.fullName}?` : confirm.action === 'activate' ? `Reactivate ${confirm.u.fullName}?` : `Send a link to ${confirm.u.fullName}?`}
        danger={confirm.action === 'suspend'} confirmLabel={confirm.action === 'suspend' ? 'Suspend' : confirm.action === 'activate' ? 'Reactivate' : 'Send link'}
        text={confirm.action === 'suspend' ? 'They are signed out at once and cannot sign in until reactivated. A school must keep at least one School Admin.'
          : confirm.action === 'activate' ? 'They can sign in again (or set a password if they never did).'
          : `A ${confirm.u.status === 'invited' ? 'new invitation' : 'password reset link'} goes to ${confirm.u.email ?? confirm.u.mobile}.`}
        onClose={() => setConfirm(null)} onConfirm={() => act(confirm.u, confirm.action)} />}
    </Card>
  );
}

function AddAdminModal({ s, onClose, onDone }: { s: any; onClose: () => void; onDone: (url?: string) => void }) {
  const toast = useToast();
  const f = useForm({ fullName: '', email: '', mobile: '' });
  return (
    <Modal title={`Add a School Admin — ${s.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post(`/platform/tenants/${s.id}/admins`, { fullName: f.values.fullName, email: f.values.email || undefined, mobile: f.values.mobile || undefined });
        toast(r.existing ? 'This account is now a School Admin as well' : 'School Admin invited to set a password'); onDone(r.devInvitationUrl);
      })}>Add</button></>}>
      <p className="muted small" style={{ marginTop: 0 }}>If the email or mobile already belongs to someone in this school (say the Principal), that account becomes a School Admin too.</p>
      <div className="form-grid">
        <Field label="Full name" required error={f.errors.fullName}><input {...f.bind('fullName')} /></Field>
        <Field label="Email" error={f.errors.email}><input {...f.bind('email')} type="email" /></Field>
        <Field label="Mobile" error={f.errors.mobile} hint="Needed for the SMS second factor"><input {...f.bind('mobile')} placeholder="03xx xxxxxxx" /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

const ACTION_LABEL: Record<string, string> = {
  'tenant.created': 'School created', 'tenant.updated': 'School details changed', 'tenant.suspended': 'School suspended', 'tenant.closed': 'School closed',
  'tenant.reactivated': 'School reactivated', 'platform.campus_added': 'Campus added', 'platform.campus_updated': 'Campus changed',
  'platform.admin_added': 'School Admin added', 'platform.admin_suspend': 'School Admin suspended', 'platform.admin_activate': 'School Admin reactivated',
  'platform.admin_unlock': 'School Admin unlocked', 'platform.admin_reset': 'Password link sent to School Admin',
};
const FIELD: Record<string, string> = {
  name: 'Name', timezone: 'Time zone', currency: 'Currency', status: 'Status', 'profile.address': 'Address', 'profile.city': 'City', 'profile.phone': 'Phone',
  'profile.email': 'Email', 'profile.website': 'Website', 'numbering.applicationPrefix': 'Application prefix', 'numbering.grPrefix': 'GR prefix', 'numbering.employeePrefix': 'Employee prefix',
};

function SchoolHistory({ s }: { s: any }) {
  const detail = (h: any) => {
    const v = h.newValue ?? {};
    const parts: string[] = [];
    for (const [k, c] of Object.entries<any>(v.changes ?? {})) if (k !== 'status') parts.push(`${FIELD[k] ?? k}: ${c.from || '—'} → ${c.to || '—'}`);
    if (v.statusReason) parts.push(`Reason: ${v.statusReason}`);
    if (v.signedOut) parts.push(`${v.signedOut} people signed out`);
    if (h.action.startsWith('platform.campus')) parts.push(v.name + (v.address ? ` (${v.address})` : ''));
    if (h.action === 'platform.admin_added') parts.push(`${v.fullName}${v.email ? ` · ${v.email}` : ''}${v.mobile ? ` · ${v.mobile}` : ''}${v.existing ? ' (existing account)' : ''}`);
    if (h.action === 'tenant.created') parts.push(`School admin: ${v.adminName ?? ''}`);
    return parts.join(' · ');
  };
  return (
    <Card title="Changes made from the platform" pad={false}>
      <div className="tbl-wrap"><table className="tbl">
        <thead><tr><th>When</th><th>Change</th><th>By</th><th>Details</th></tr></thead>
        <tbody>{s.history.map((h: any) => <tr key={h.id}><td>{fmtDateTime(h.at)}</td><td>{ACTION_LABEL[h.action] ?? h.action}</td><td>{h.by ?? <span className="muted">Platform</span>}</td>
          <td className="small">{detail(h)}</td></tr>)}</tbody>
      </table>{!s.history.length && <Empty text="No changes from the platform yet." icon="i-history" />}</div>
    </Card>
  );
}

function StatusModal({ s, to, onClose, onDone }: { s: any; to: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const f = useForm({ statusReason: '', confirmCode: '' });
  const closing = to === 'closed';
  const ok = to === 'active' || (f.values.statusReason.trim().length >= 5 && (!closing || f.values.confirmCode.trim() === s.code));
  return (
    <Modal title={to === 'active' ? `Reactivate ${s.name}?` : closing ? `Close ${s.name}?` : `Suspend ${s.name}?`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className={`btn ${to === 'active' ? 'primary' : 'danger'}`} disabled={f.busy || !ok} onClick={() => f.submit(async () => {
        const r = await api.patch(`/platform/tenants/${s.id}`, { status: to, statusReason: to === 'active' ? undefined : f.values.statusReason });
        toast(to === 'active' ? 'School reactivated' : `School ${to}${r.signedOut ? ` — ${r.signedOut} people signed out` : ''}`); onDone();
      })}>{to === 'active' ? 'Reactivate' : closing ? 'Close school' : 'Suspend school'}</button></>}>
      {to === 'active' ? <p>Everyone at {s.name} can sign in again.</p> : <>
        <p>{closing ? 'Closing ends the school\'s use of the portal. Nobody can sign in and only platform support can restore it. The data is kept.'
          : 'While suspended nobody from the school can sign in; everyone signed in now is signed out. Their data is kept and nothing is deleted.'}</p>
        <div className="form-grid">
          <Field label="Reason" required full error={f.errors.statusReason} hint="Kept in the school's history"><textarea {...f.bind('statusReason')} rows={3} maxLength={300} placeholder="e.g. Platform subscription not renewed" /></Field>
          {closing && <Field label={`Type the school code (${s.code}) to confirm`} required full><input {...f.bind('confirmCode')} autoComplete="off" /></Field>}
        </div></>}
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}
