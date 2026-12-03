import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { api, qs } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { useCampuses, useRoles } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Initials, Loading, Modal, PageHead, roleLabel, StatusChip, useAsync, useForm, usePaged, useToast } from '../ui';

export function UsersList() {
  const { can } = useAuth();
  const t = useT();
  const [params] = useSearchParams();
  const [q, setQ] = useState('');
  const [role, setRole] = useState('');
  const [status, setStatus] = useState(params.get('status') || '');
  const [inviting, setInviting] = useState(false);
  const roles = useRoles();
  const list = usePaged(c => api.get(`/users${qs({ q, role, status, cursor: c })}`), [q, role, status]);
  return (
    <>
      <PageHead title={t('Users')} sub="One identity per person; a person can hold several roles (e.g. teacher and parent)."
        actions={can('users.manage') && <button className="btn primary" onClick={() => setInviting(true)}><Icon name="i-user-plus" size="sm" /> Invite user</button>} />
      <div className="toolbar">
        <input className="input search-in" placeholder="Search name, email or mobile…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search users" />
        <select className="input" value={role} onChange={e => setRole(e.target.value)} aria-label="Role"><option value="">Any role</option>{roles.data?.map(r => <option key={r.code} value={r.code}>{r.name}</option>)}</select>
        <select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status"><option value="">Any status</option>
          {['active', 'invited', 'suspended', 'deactivated'].map(s => <option key={s} value={s}>{t(s)}</option>)}</select>
      </div>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : <div className="card"><div className="tbl-wrap" tabIndex={0}>
        <table className="tbl cardify">
          <thead><tr><th>{t('Name')}</th><th>Sign-in</th><th>Roles</th><th>Last sign-in</th><th>{t('Status')}</th></tr></thead>
          <tbody>{list.rows.map((u: any) => (
            <tr key={u.id}><td data-l={t('Name')}><div className="person"><Initials name={u.fullName} /><Link to={`/users/${u.id}`}>{u.fullName}</Link></div></td>
              <td data-l="Sign-in">{u.email ?? u.mobile}{u.email && u.mobile && <div className="muted small">{u.mobile}</div>}</td>
              <td data-l="Roles">{u.roles.map((r: any) => roleLabel(r.code)).join(', ') || '—'}</td>
              <td data-l="Last sign-in">{fmtDateTime(u.lastLoginAt)}</td>
              <td data-l={t('Status')}><StatusChip status={u.status} />{u.lockedUntil && new Date(u.lockedUntil) > new Date() && <span className="chip bad" style={{ marginInlineStart: 4 }}>locked</span>}</td></tr>))}</tbody>
        </table>
        {list.loading && <Loading />}
        {!list.loading && !list.rows.length && <Empty text={t('No records')} icon="i-user" />}
        {list.hasMore && <div className="tbl-foot"><button className="btn" onClick={list.loadMore}>{t('Load more')}</button></div>}
      </div></div>}
      {inviting && <InviteModal onClose={() => setInviting(false)} onDone={() => { setInviting(false); list.reload(); }} />}
    </>
  );
}

function InviteModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const roles = useRoles();
  const toast = useToast();
  const [link, setLink] = useState<string | null>(null);
  const f = useForm({ fullName: '', email: '', mobile: '', role: '' });
  const save = () => f.submit(async () => {
    const r = await api.post('/users', { fullName: f.values.fullName, email: f.values.email, mobile: f.values.mobile, roles: f.values.role ? [{ role: f.values.role }] : [] });
    toast('Invitation sent');
    if (r.devInvitationUrl) setLink(r.devInvitationUrl); else onDone();
  });
  if (link) return <Modal title="Invitation sent" onClose={onDone} footer={<button className="btn primary" onClick={onDone}>Done</button>}>
    <p>The user receives a link to set their password (valid 7 days).</p><div className="dev-banner">Development mode — link: <a href={link}>{link}</a></div></Modal>;
  return (
    <Modal title="Invite user" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Send invitation</button></>}>
      <p className="muted">For staff, prefer <Link to="/staff">Staff → Add staff</Link> so the staff record and login are linked. Parents get logins automatically when a student is admitted.</p>
      <div className="form-grid">
        <Field label="Full name" required error={f.errors.fullName}><input {...f.bind('fullName')} /></Field>
        <Field label="Role" required error={f.errors.roles}><select {...f.bind('role')}><option value="">Choose…</option>{roles.data?.filter(r => !['parent', 'student'].includes(r.code)).map(r => <option key={r.code} value={r.code}>{r.name}</option>)}</select></Field>
        <Field label="Email" error={f.errors.email}><input {...f.bind('email')} type="email" /></Field>
        <Field label="Mobile" error={f.errors.mobile}><input {...f.bind('mobile')} placeholder="03XX XXXXXXX" /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function UserDetail() {
  const { id = '' } = useParams();
  const { can, me } = useAuth();
  const t = useT();
  const toast = useToast();
  const u = useAsync(() => api.get(`/users/${id}`), [id]);
  const [confirm, setConfirm] = useState<null | { status: string; label: string }>(null);
  const [editRoles, setEditRoles] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  if (u.loading && !u.data) return <Loading />;
  if (u.error) return <ErrorBox error={u.error} onRetry={u.reload} />;
  const usr = u.data;
  const manage = can('users.manage') && usr.id !== me!.id;
  const current = usr.roles.filter((r: any) => !r.validTo || r.validTo >= new Date().toISOString().slice(0, 10));
  const locked = usr.lockedUntil && new Date(usr.lockedUntil) > new Date();
  return (
    <>
      <PageHead title={usr.fullName} crumbs={<Link to="/users">{t('Users')}</Link>} sub={<>{usr.email ?? ''} {usr.mobile ?? ''} · <StatusChip status={usr.status} /></>}
        actions={manage && <>
          {locked && <button className="btn" onClick={async () => { await api.post(`/users/${id}/unlock`); toast('Account unlocked'); u.reload(); }}>Unlock</button>}
          {['active', 'invited'].includes(usr.status) && <button className="btn" onClick={async () => {
            try { const r = await api.post(`/users/${id}/reset-link`); toast(usr.status === 'invited' ? 'Invitation re-sent' : 'Password reset link sent'); if (r.devUrl) setLink(r.devUrl); } catch (e: any) { toast(e.message, 'bad'); }
          }}>{usr.status === 'invited' ? 'Resend invitation' : 'Send reset link'}</button>}
          {usr.status === 'active' && <button className="btn" onClick={() => setConfirm({ status: 'suspended', label: 'Suspend' })}>Suspend</button>}
          {['suspended', 'deactivated'].includes(usr.status) && <button className="btn primary" onClick={() => setConfirm({ status: 'active', label: 'Reactivate' })}>Reactivate</button>}
          {usr.status !== 'deactivated' && <button className="btn danger" onClick={() => setConfirm({ status: 'deactivated', label: 'Deactivate' })}>Deactivate</button>}
        </>} />
      {link && <div className="dev-banner" style={{ marginBottom: 12 }}>Development mode — link: <a href={link}>{link}</a></div>}
      <div className="grid g2">
        <Card title="Roles" right={manage && <button className="btn sm" onClick={() => setEditRoles(true)}><Icon name="i-pen" size="sm" /> Change roles</button>} pad={false}>
          <table className="tbl"><thead><tr><th>Role</th><th>{t('Campus')}</th><th>From</th><th>To</th></tr></thead>
            <tbody>{usr.roles.map((r: any) => <tr key={r.id} style={r.validTo && r.validTo < new Date().toISOString().slice(0, 10) ? { opacity: .55 } : undefined}>
              <td>{r.name}</td><td>{r.campusName ?? 'All'}</td><td>{fmtDate(r.validFrom)}</td><td>{r.validTo ? fmtDate(r.validTo) : 'current'}</td></tr>)}</tbody></table>
        </Card>
        <Card title="Account"><dl className="kv">
          <dt>Status</dt><dd><StatusChip status={usr.status} /></dd><dt>Second factor</dt><dd>{usr.mfaEnabled ? 'Authenticator app' : 'SMS code (privileged roles)'}</dd>
          <dt>Last sign-in</dt><dd>{fmtDateTime(usr.lastLoginAt)}</dd><dt>Created</dt><dd>{fmtDate(usr.createdAt)}</dd>
          {usr.staffId && <><dt>Staff record</dt><dd><Link to={`/staff/${usr.staffId}`}>Open</Link></dd></>}
          {locked && <><dt>Locked until</dt><dd>{fmtDateTime(usr.lockedUntil)}</dd></>}
          <dt>Active sessions</dt><dd>{usr.sessions.length}</dd>
        </dl></Card>
      </div>
      {confirm && <Confirm title={`${confirm.label} ${usr.fullName}?`} danger={confirm.status !== 'active'} confirmLabel={confirm.label} onClose={() => setConfirm(null)}
        text={confirm.status === 'active' ? 'The user can sign in again.' : 'The user is signed out of every device immediately.'}
        onConfirm={async () => { await api.post(`/users/${id}/status`, { status: confirm.status }); toast('Status updated'); u.reload(); }} />}
      {editRoles && <RoleEditor user={usr} current={current} onClose={() => setEditRoles(false)} onDone={() => { setEditRoles(false); toast('Roles updated'); u.reload(); }} />}
    </>
  );
}

function RoleEditor({ user, current, onClose, onDone }: { user: any; current: any[]; onClose: () => void; onDone: () => void }) {
  const roles = useRoles();
  const campuses = useCampuses();
  const [rows, setRows] = useState<{ role: string; campusId: string }[]>(current.map(r => ({ role: r.code, campusId: r.campusId ?? '' })));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Roles — ${user.fullName}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy} onClick={async () => {
        setBusy(true); setErr(null);
        try { await api.put(`/users/${user.id}/roles`, { roles: rows.filter(r => r.role).map(r => ({ role: r.role, campusId: r.campusId || null })) }); onDone(); }
        catch (e: any) { setErr(e.message); } finally { setBusy(false); }
      }}>Save</button></>}>
      <p className="muted small">Removed roles are end-dated, not deleted, so history is kept. Changes apply to the user's next request.</p>
      {rows.map((r, i) => (
        <div key={i} className="row" style={{ marginBottom: 8, flexWrap: 'nowrap' }}>
          <select className="input" value={r.role} onChange={e => setRows(rs => rs.map((x, j) => (j === i ? { ...x, role: e.target.value } : x)))} aria-label="Role">
            <option value="">Choose role…</option>{roles.data?.map(ro => <option key={ro.code} value={ro.code}>{ro.name}</option>)}</select>
          <select className="input" value={r.campusId} onChange={e => setRows(rs => rs.map((x, j) => (j === i ? { ...x, campusId: e.target.value } : x)))} aria-label="Campus">
            <option value="">All campuses</option>{campuses.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <button className="icon-btn" aria-label="Remove role" onClick={() => setRows(rs => rs.filter((_, j) => j !== i))}><Icon name="i-x" /></button>
        </div>
      ))}
      <button className="btn sm" onClick={() => setRows(rs => [...rs, { role: '', campusId: '' }])}><Icon name="i-plus" size="sm" /> Add role</button>
      {err && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

export function RolesPage() {
  const roles = useRoles();
  const perms = useAsync<any[]>(() => api.get('/permissions'), []);
  const [edit, setEdit] = useState<any | null>(null);
  const toast = useToast();
  if (roles.loading || perms.loading) return <Loading />;
  if (roles.error) return <ErrorBox error={roles.error} />;
  return (
    <>
      <PageHead title="Roles & permissions" sub="Built-in roles follow the SRS permission matrix. Custom roles can never exceed your own permissions."
        actions={<button className="btn primary" onClick={() => setEdit({})}><Icon name="i-plus" size="sm" /> Custom role</button>} />
      <div className="card"><table className="tbl">
        <thead><tr><th>Role</th><th>Permissions</th><th className="num">Users</th><th /></tr></thead>
        <tbody>{roles.data!.map(r => (
          <tr key={r.id}><td><b>{r.name}</b><div className="muted small">{r.code} · {r.builtIn ? 'built-in' : 'custom'}</div></td>
            <td className="small">{r.permissions.map((p: any) => `${p.code} (${p.scope})`).join(', ')}</td>
            <td className="num">{r.userCount}</td>
            <td>{!r.builtIn && <button className="btn sm" onClick={() => setEdit(r)}>Edit</button>}</td></tr>))}</tbody>
      </table></div>
      {edit && <RoleForm role={edit} catalog={perms.data!} onClose={() => setEdit(null)} onDone={() => { setEdit(null); toast('Role saved'); roles.reload(); }} />}
    </>
  );
}

function RoleForm({ role, catalog, onClose, onDone }: { role: any; catalog: any[]; onClose: () => void; onDone: () => void }) {
  const { me } = useAuth();
  const isNew = !role.id;
  const f = useForm({ code: role.code ?? '', name: role.name ?? '' });
  const [sel, setSel] = useState<Record<string, string>>(() => Object.fromEntries((role.permissions ?? []).map((p: any) => [p.code, p.scope])));
  const mine = me!.permissions;
  const save = () => f.submit(async () => {
    const permissions = Object.entries(sel).map(([code, scope]) => ({ code, scope }));
    if (isNew) await api.post('/roles', { ...f.values, permissions });
    else await api.patch(`/roles/${role.id}`, { name: f.values.name, permissions });
    onDone();
  });
  return (
    <Modal title={isNew ? 'New custom role' : `Edit ${role.name}`} wide onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Save</button></>}>
      <div className="form-grid">
        <Field label="Name" required error={f.errors.name}><input {...f.bind('name')} placeholder="Vice Principal" /></Field>
        <Field label="Code" required error={f.errors.code} hint="lowercase, e.g. vice_principal"><input {...f.bind('code')} disabled={!isNew} /></Field>
      </div>
      <h4>Permissions</h4>
      <div className="perm-grid">{catalog.map(p => {
        const allowed = !!mine[p.code];
        return (
          <label key={p.code} title={allowed ? p.description : 'Your own role does not have this permission'} style={allowed ? undefined : { opacity: .45 }}>
            <input type="checkbox" disabled={!allowed} checked={!!sel[p.code]} onChange={e => setSel(s => { const n = { ...s }; if (e.target.checked) n[p.code] = mine[p.code]; else delete n[p.code]; return n; })} />
            <span><b className="small">{p.code}</b><br /><span className="muted small">{p.description}</span></span>
          </label>);
      })}</div>
      {f.formError && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}
