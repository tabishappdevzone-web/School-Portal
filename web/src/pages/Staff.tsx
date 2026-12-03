import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, qs } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import { useCampuses, useRoles } from '../lookups';
import { Card, Empty, ErrorBox, Field, fmtDate, Icon, Initials, Loading, Modal, PageHead, roleLabel, StatusChip, useAsync, useForm, usePaged, useToast } from '../ui';

export function StaffList() {
  const { can } = useAuth();
  const t = useT();
  const [q, setQ] = useState('');
  const [campusId, setCampusId] = useState('');
  const [status, setStatus] = useState('');
  const [adding, setAdding] = useState(false);
  const campuses = useCampuses();
  const list = usePaged(c => api.get(`/staff${qs({ q, campusId, status, cursor: c })}`), [q, campusId, status]);
  return (
    <>
      <PageHead title={t('Staff')} actions={can('staff.manage') && <button className="btn primary" onClick={() => setAdding(true)}><Icon name="i-plus" size="sm" /> Add staff</button>} />
      <div className="toolbar">
        <input className="input search-in" placeholder="Search name, employee no. or designation…" value={q} onChange={e => setQ(e.target.value)} aria-label="Search staff" />
        <select className="input" value={campusId} onChange={e => setCampusId(e.target.value)} aria-label="Campus"><option value="">All campuses</option>{campuses.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status"><option value="">Any status</option><option value="active">Active</option><option value="on_leave">On leave</option><option value="left">Left</option></select>
      </div>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : <div className="card"><div className="tbl-wrap" tabIndex={0}>
        <table className="tbl cardify">
          <thead><tr><th>{t('Name')}</th><th>Employee no.</th><th>Designation</th><th>{t('Campus')}</th><th>Login</th><th>{t('Status')}</th></tr></thead>
          <tbody>{list.rows.map((s: any) => (
            <tr key={s.id}><td data-l={t('Name')}><div className="person"><Initials name={s.fullName} /><div><Link to={`/staff/${s.id}`}>{s.fullName}</Link><div className="muted small">{s.email ?? s.mobile ?? ''}</div></div></div></td>
              <td data-l="Employee no.">{s.employeeNo}</td><td data-l="Designation">{s.designation}<div className="muted small">{s.department ?? ''}</div></td>
              <td data-l={t('Campus')}>{s.campusName}</td><td data-l="Login">{s.accountStatus ? <StatusChip status={s.accountStatus} /> : <span className="muted">none</span>}</td>
              <td data-l={t('Status')}><StatusChip status={s.status} /></td></tr>))}</tbody>
        </table>
        {list.loading && <Loading />}
        {!list.loading && !list.rows.length && <Empty text={t('No records')} icon="i-briefcase" />}
        {list.hasMore && <div className="tbl-foot"><button className="btn" onClick={list.loadMore}>{t('Load more')}</button></div>}
      </div></div>}
      {adding && <StaffForm onClose={() => setAdding(false)} onDone={() => { setAdding(false); list.reload(); }} />}
    </>
  );
}

function StaffForm({ existing, onClose, onDone }: { existing?: any; onClose: () => void; onDone: (r?: any) => void }) {
  const t = useT();
  const toast = useToast();
  const campuses = useCampuses();
  const roles = useRoles();
  const [invite, setInvite] = useState<string | null>(null);
  const f = useForm<any>(existing ? {
    campusId: existing.campusId, fullName: existing.fullName, designation: existing.designation, department: existing.department ?? '',
    qualification: existing.qualification ?? '', gender: existing.gender ?? '', joiningDate: existing.joiningDate ?? '', cnicNo: existing.cnicNo ?? '',
    maxPeriodsDay: String(existing.maxPeriodsDay ?? 7), status: existing.status,
  } : { campusId: '', fullName: '', designation: '', department: '', qualification: '', gender: '', joiningDate: '', cnicNo: '', email: '', mobile: '', createLogin: true, role: 'teacher' });
  const save = () => f.submit(async () => {
    const v = f.values;
    if (existing) {
      const body: any = { ...v, maxPeriodsDay: Number(v.maxPeriodsDay) };
      if (!('cnicNo' in existing)) delete body.cnicNo; // no restricted permission: do not overwrite
      await api.patch(`/staff/${existing.id}`, body);
      toast('Staff record updated'); onDone();
    } else {
      const r = await api.post('/staff', { ...v, roles: v.createLogin ? [v.role] : undefined, role: undefined });
      toast(`Staff added · ${r.employeeNo}`);
      if (r.devInvitationUrl) setInvite(r.devInvitationUrl); else onDone(r);
    }
  });
  if (invite) return (
    <Modal title="Invitation sent" onClose={() => onDone()} footer={<button className="btn primary" onClick={() => onDone()}>Done</button>}>
      <p>An invitation was sent by {f.values.email ? 'email' : 'SMS'}. It is valid for 7 days.</p>
      <div className="dev-banner">Development mode — invitation link: <a href={invite}>{invite}</a></div>
    </Modal>
  );
  return (
    <Modal title={existing ? `${t('Edit')} — ${existing.fullName}` : 'Add staff'} wide onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={f.busy} onClick={save}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Name')} required error={f.errors.fullName}><input {...f.bind('fullName')} /></Field>
        <Field label={t('Campus')} required error={f.errors.campusId}><select {...f.bind('campusId')}><option value="">Choose…</option>{campuses.data?.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Designation" required error={f.errors.designation}><input {...f.bind('designation')} placeholder="Subject Teacher" /></Field>
        <Field label="Department" error={f.errors.department}><input {...f.bind('department')} placeholder="Teaching" /></Field>
        <Field label="Qualification" error={f.errors.qualification}><input {...f.bind('qualification')} /></Field>
        <Field label={t('Gender')}><select {...f.bind('gender')}><option value="">—</option><option value="male">{t('Male')}</option><option value="female">{t('Female')}</option></select></Field>
        <Field label="Joining date" error={f.errors.joiningDate}><input type="date" {...f.bind('joiningDate')} /></Field>
        {(!existing || 'cnicNo' in existing) && <Field label="CNIC" error={f.errors.cnicNo} hint="Restricted · stored encrypted"><input {...f.bind('cnicNo')} placeholder="00000-0000000-0" /></Field>}
        {existing && <>
          <Field label="Max periods per day"><input type="number" min={1} max={12} {...f.bind('maxPeriodsDay')} /></Field>
          <Field label={t('Status')} hint="Marking as left ends assignments and deactivates the login">
            <select {...f.bind('status')}><option value="active">Active</option><option value="on_leave">On leave</option><option value="left">Left</option></select></Field>
        </>}
        {!existing && <>
          <Field label={t('Email')} error={f.errors.email}><input {...f.bind('email')} type="email" /></Field>
          <Field label={t('Mobile')} error={f.errors.mobile}><input {...f.bind('mobile')} placeholder="03XX XXXXXXX" /></Field>
          <Field label="Portal login" full><label className="row"><input type="checkbox" checked={f.values.createLogin} onChange={e => f.set('createLogin', e.target.checked)} /> Create a login and send an invitation</label></Field>
          {f.values.createLogin && <Field label="Role"><select {...f.bind('role')}>{roles.data?.filter(r => !['parent', 'student'].includes(r.code)).map(r => <option key={r.code} value={r.code}>{r.name}</option>)}</select></Field>}
        </>}
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function StaffProfile() {
  const { id = '' } = useParams();
  const { can } = useAuth();
  const t = useT();
  const s = useAsync(() => api.get(`/staff/${id}`), [id]);
  const [edit, setEdit] = useState(false);
  if (s.loading && !s.data) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const st = s.data;
  return (
    <>
      <PageHead title={st.fullName} crumbs={<Link to="/staff">{t('Staff')}</Link>} sub={<>{st.employeeNo} · {st.designation} · {st.campusName} · <StatusChip status={st.status} /></>}
        actions={<>{can('staff.manage') && <button className="btn" onClick={() => setEdit(true)}><Icon name="i-pen" size="sm" /> {t('Edit')}</button>}
          {st.userId && can('users.view') && <Link className="btn" to={`/users/${st.userId}`}>Login & roles</Link>}</>} />
      <div className="grid g2">
        <Card title="Profile"><dl className="kv">
          <dt>Employee no.</dt><dd>{st.employeeNo}</dd><dt>Department</dt><dd>{st.department ?? '—'}</dd><dt>Qualification</dt><dd>{st.qualification ?? '—'}</dd>
          <dt>{t('Gender')}</dt><dd>{st.gender ?? '—'}</dd><dt>Joining date</dt><dd>{fmtDate(st.joiningDate)}</dd>
          <dt>CNIC</dt><dd>{st.cnicNo ?? st.cnicNoMasked ?? '—'}</dd><dt>Max periods / day</dt><dd>{st.maxPeriodsDay}</dd>
          <dt>Login</dt><dd>{st.accountStatus ? <><StatusChip status={st.accountStatus} /> {st.email ?? st.mobile} · {st.roles.map((r: any) => roleLabel(r.code)).join(', ')}</> : 'No login'}</dd>
        </dl></Card>
        <Card title="Teaching assignments" pad={false}>
          {st.classTeacherOf.length > 0 && <p style={{ padding: '10px 16px 0' }}>Class teacher of <b>{st.classTeacherOf.map((c: any) => c.label).join(', ')}</b></p>}
          {st.assignments.length ? <table className="tbl"><thead><tr><th>{t('Section')}</th><th>Subject</th><th>From</th><th>To</th></tr></thead>
            <tbody>{st.assignments.map((a: any) => <tr key={a.id} style={a.validTo ? { opacity: .6 } : undefined}><td>{a.sectionLabel}</td><td>{a.subjectName}</td><td>{fmtDate(a.validFrom)}</td><td>{a.validTo ? fmtDate(a.validTo) : 'current'}</td></tr>)}</tbody></table>
            : <Empty text="No subject assignments" />}
        </Card>
      </div>
      {edit && <StaffForm existing={st} onClose={() => setEdit(false)} onDone={() => { setEdit(false); s.reload(); }} />}
    </>
  );
}
