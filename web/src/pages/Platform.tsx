import { useState } from 'react';
import { api } from '../api';
import { Field, fmtDate, Icon, Loading, Modal, PageHead, StatusChip, useAsync, useForm, useToast, ErrorBox } from '../ui';

export default function Platform() {
  const t = useAsync<any[]>(() => api.get('/platform/tenants'), []);
  const [adding, setAdding] = useState(false);
  const toast = useToast();
  if (t.loading) return <Loading />;
  if (t.error) return <ErrorBox error={t.error} />;
  return (
    <>
      <PageHead title="Schools" sub="Each school is a separate tenant; its data is isolated by row-level security."
        actions={<button className="btn primary" onClick={() => setAdding(true)}><Icon name="i-plus" size="sm" /> New school</button>} />
      <div className="card"><table className="tbl">
        <thead><tr><th>School</th><th>Code</th><th>Timezone</th><th>Created</th><th>Status</th><th /></tr></thead>
        <tbody>{t.data!.map(s => <tr key={s.id}><td><b>{s.name}</b></td><td><code>{s.code}</code></td><td>{s.timezone}</td><td>{fmtDate(s.createdAt)}</td><td><StatusChip status={s.status} /></td>
          <td><button className="btn sm" onClick={async () => { await api.patch(`/platform/tenants/${s.id}`, { status: s.status === 'active' ? 'suspended' : 'active' }); toast('Status updated'); t.reload(); }}>
            {s.status === 'active' ? 'Suspend' : 'Activate'}</button></td></tr>)}</tbody>
      </table></div>
      {adding && <NewSchool onClose={() => setAdding(false)} onDone={() => { setAdding(false); t.reload(); }} />}
    </>
  );
}

function NewSchool({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [link, setLink] = useState<string | null>(null);
  const f = useForm({ code: '', name: '', campusName: 'Main Campus', applicationPrefix: '', adminName: '', adminEmail: '', adminMobile: '' });
  if (link) return <Modal title="School created" onClose={onDone} footer={<button className="btn primary" onClick={onDone}>Done</button>}>
    <p>The school admin has been invited to set a password.</p><div className="dev-banner">Development mode — invitation: <a href={link}>{link}</a></div></Modal>;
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
