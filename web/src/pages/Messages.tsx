import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, openFile, uploadFile } from '../api';
import { useAuth } from '../auth';
import { Card, Empty, ErrorBox, Field, fmtDateTime, Icon, Loading, Modal, PageHead, useAsync, useForm, useToast, errorText } from '../ui';

export function MessagesPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const list = useAsync(() => api.get('/conversations'), [id]);
  const [create, setCreate] = useState(false);
  return (
    <>
      <PageHead title="Messages" actions={<button className="btn primary" onClick={() => setCreate(true)}><Icon name="i-plus" size="sm" /> New message</button>} />
      <div className="grid" style={{ gridTemplateColumns: 'minmax(260px, 1fr) 2fr', gap: 16 }}>
        <div className="card" style={{ alignSelf: 'start' }}>
          {list.loading && !list.data ? <Loading /> : list.data?.length === 0 ? <Empty text="No conversations yet." icon="i-message" /> :
            list.data?.map((c: any) => (
              <button key={c.id} className="mi" style={{ width: '100%', padding: '10px 14px', borderBottom: '1px solid var(--border)', background: c.id === id ? 'var(--accent-50)' : undefined, borderRadius: 0 }}
                onClick={() => nav(`/messages/${c.id}`)}>
                <span style={{ display: 'grid', gap: 2, textAlign: 'start', flex: 1 }}>
                  <span className="row"><b>{c.with ?? c.subject}</b>{c.unread > 0 && <span className="badge right">{c.unread}</span>}</span>
                  <span className="small muted">{c.subject}{c.studentName ? ` · ${c.studentName}` : ''}</span>
                  <span className="small" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.lastMessage}</span>
                </span>
              </button>))}
        </div>
        <div>{id ? <Thread id={id} onSent={list.reload} /> : <Empty text="Choose a conversation" icon="i-message" />}</div>
      </div>
      {create && <NewConversation onClose={() => setCreate(false)} onDone={cid => { setCreate(false); nav(`/messages/${cid}`); }} />}
    </>
  );
}

function Thread({ id, onSent }: { id: string; onSent: () => void }) {
  const t = useAsync(() => api.get(`/conversations/${id}/messages`), [id]);
  const toast = useToast();
  const [body, setBody] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [t.data]);
  if (t.loading && !t.data) return <Loading />;
  if (t.error) return <ErrorBox error={t.error} />;
  const send = async () => {
    setBusy(true);
    try { const fileId = file ? await uploadFile(file) : undefined; await api.post(`/conversations/${id}/messages`, { body: body || undefined, fileId }); setBody(''); setFile(null); t.reload(); onSent(); }
    catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  return (
    <Card title={<>{t.data.subject}{t.data.studentName && <span className="muted small"> · {t.data.studentName}</span>}</>}>
      {t.data.access === 'safeguarding' && <div className="info warn"><Icon name="i-shield" /><span>Safeguarding view — read-only. This access is recorded in the audit log.</span></div>}
      <div style={{ display: 'grid', gap: 8, maxHeight: 460, overflow: 'auto', padding: '4px 0' }}>
        {t.data.messages.map((m: any) => (
          <div key={m.id} style={{ justifySelf: m.mine ? 'end' : 'start', maxWidth: '78%' }}>
            <div className={m.mine ? 'wa-bubble' : 'card'} style={{ padding: '8px 12px', borderRadius: 12, background: m.mine ? 'var(--accent-50)' : 'var(--muted)' }}>
              {!m.mine && <div className="small"><b>{m.senderName}</b></div>}
              {m.body && <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>}
              {m.fileId && <button className="btn sm" onClick={() => openFile(m.fileId)}><Icon name="i-paperclip" size="sm" /> {m.fileName}</button>}
              <div className="muted small">{fmtDateTime(m.sentAt)}</div>
            </div>
          </div>))}
        <div ref={end} />
      </div>
      {t.data.access === 'participant' && <div className="row" style={{ marginTop: 10, flexWrap: 'nowrap' }}>
        <textarea className="input" rows={2} value={body} onChange={e => setBody(e.target.value)} placeholder="Write a message" maxLength={4000} style={{ flex: 1 }}
          onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && (body.trim() || file)) send(); }} />
        <label className="icon-btn" title="Attach image or PDF"><Icon name="i-paperclip" /><input type="file" hidden accept="application/pdf,image/jpeg,image/png" onChange={e => setFile(e.target.files?.[0] ?? null)} /></label>
        <button className="btn primary" disabled={busy || (!body.trim() && !file)} onClick={send}><Icon name="i-send" size="sm" /> Send</button>
      </div>}
      {file && <p className="small">Attached: {file.name}</p>}
      <p className="muted small">{t.data.monitoringNotice}</p>
    </Card>
  );
}

function NewConversation({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const { me } = useAuth();
  const contacts = useAsync(() => api.get('/conversations/contacts'), []);
  const isGuardian = me!.activeRole === 'parent';
  const f = useForm({ to: '', subject: '', body: '' });
  return (
    <Modal title="New message" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy || !f.values.to} onClick={() => f.submit(async () => {
        const [kind, studentId, otherUserId] = f.values.to.split('|');
        const r = await api.post('/conversations', { kind, studentId, otherUserId: otherUserId || undefined, subject: f.values.subject, body: f.values.body });
        onDone(r.id);
      })}>Send</button></>}>
      <div className="form-grid">
        <Field label="To" required full>{contacts.loading ? <Loading /> : <select {...f.bind('to')}><option value="">Choose…</option>
          {isGuardian && me!.linkedStudents.map(k => <option key={'o' + k.id} value={`guardian_office|${k.id}|`}>School office — about {k.fullName}</option>)}
          {contacts.data?.map((c: any, i: number) => <option key={i} value={`guardian_teacher|${c.studentId}|${c.userId}`}>{c.fullName} — {c.role}{isGuardian ? ` (${c.studentName})` : ` of ${c.studentName}, ${c.sectionLabel}`}</option>)}</select>}</Field>
        <Field label="Subject" required error={f.errors.subject} full><input {...f.bind('subject')} maxLength={120} /></Field>
        <Field label="Message" required error={f.errors.body} full><textarea {...f.bind('body')} rows={4} maxLength={4000} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function ComplaintsPage() {
  const { can, me } = useAuth();
  const toast = useToast();
  const manage = can('complaints.manage');
  const [status, setStatus] = useState('');
  const list = useAsync(() => api.get(`/complaints${status ? `?status=${status}` : ''}`), [status]);
  const staff = useAsync(() => (manage ? api.get('/users?limit=200&status=active') : Promise.resolve({ data: [] })), [manage]);
  const [raise, setRaise] = useState(false);
  const [upd, setUpd] = useState<any>(null);
  return (
    <>
      <PageHead title="Complaints & feedback" sub="First response within 2 working days." actions={can('complaints.raise') && <button className="btn primary" onClick={() => setRaise(true)}><Icon name="i-plus" size="sm" /> New complaint</button>} />
      <div className="toolbar"><select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status"><option value="">All</option>{['open', 'assigned', 'resolved', 'closed'].map(s => <option key={s} value={s}>{s}</option>)}</select></div>
      {list.loading ? <Loading /> : list.data.length === 0 ? <Empty text="No complaints." icon="i-alert" /> : <div className="stack">{list.data.map((t: any) => (
        <div key={t.id} className="card"><div className="card-b">
          <div className="row"><b>{t.ticketNo}</b><b>{t.subject}</b><span className={`chip ${t.status === 'resolved' || t.status === 'closed' ? 'ok' : t.overdue ? 'bad' : 'warn'}`}>{t.status}{t.overdue ? ' · overdue' : ''}</span>
            <span className="right muted small">{t.category} · {t.priority}</span></div>
          <p style={{ margin: '6px 0' }}>{t.description}</p>
          <p className="muted small">By {t.raisedBy}{t.studentName ? ` · about ${t.studentName}` : ''} · {fmtDateTime(t.createdAt)} · response due {fmtDateTime(t.dueBy)}{t.assignedTo ? ` · assigned to ${t.assignedTo}` : ''}</p>
          {t.resolution && <div className="info ok"><Icon name="i-check" /><span>{t.resolution}</span></div>}
          <details><summary className="small">History ({t.history.length})</summary><ul className="timeline">{t.history.map((h: any, i: number) => <li key={i}><div className="small"><b>{h.action}</b> · {h.by} · {fmtDateTime(h.at)}{h.note ? ` — ${h.note}` : ''}</div></li>)}</ul></details>
          {(manage || t.assignedToId === me!.id || (t.status !== 'closed')) && <button className="btn sm" onClick={() => setUpd(t)}>{manage || t.assignedToId === me!.id ? 'Update' : 'Add a note'}</button>}
        </div></div>))}</div>}
      {raise && <RaiseModal onClose={() => setRaise(false)} onDone={r => { setRaise(false); toast(`Complaint ${r.ticketNo} recorded`); list.reload(); }} />}
      {upd && <UpdateModal t={upd} staff={staff.data?.data ?? []} manage={manage || upd.assignedToId === me!.id} onClose={() => setUpd(null)} onDone={() => { setUpd(null); toast('Updated'); list.reload(); }} />}
    </>
  );
}

function RaiseModal({ onClose, onDone }: { onClose: () => void; onDone: (r: any) => void }) {
  const { me } = useAuth();
  const f = useForm({ category: 'academic', subject: '', description: '', priority: 'normal', studentId: me!.linkedStudents[0]?.id ?? '' });
  return (
    <Modal title="New complaint" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => onDone(await api.post('/complaints', { ...f.values, studentId: f.values.studentId || null })))}>Submit</button></>}>
      <div className="form-grid">
        <Field label="Category"><select {...f.bind('category')}>{['academic', 'transport', 'fees', 'facilities', 'behaviour', 'staff', 'other'].map(c => <option key={c} value={c}>{c}</option>)}</select></Field>
        <Field label="Priority"><select {...f.bind('priority')}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option></select></Field>
        {me!.linkedStudents.length > 0 && <Field label="About" full><select {...f.bind('studentId')}><option value="">General</option>{me!.linkedStudents.map(k => <option key={k.id} value={k.id}>{k.fullName}</option>)}</select></Field>}
        <Field label="Subject" required error={f.errors.subject} full><input {...f.bind('subject')} maxLength={120} /></Field>
        <Field label="Details" required error={f.errors.description} full><textarea {...f.bind('description')} rows={4} maxLength={2000} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function UpdateModal({ t, staff, manage, onClose, onDone }: { t: any; staff: any[]; manage: boolean; onClose: () => void; onDone: () => void }) {
  const f = useForm({ status: t.status, assignedTo: t.assignedToId ?? '', resolution: t.resolution ?? '', note: '' });
  return (
    <Modal title={`${t.ticketNo} — ${t.subject}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values;
        await api.patch(`/complaints/${t.id}`, manage ? { status: v.status !== t.status ? v.status : undefined, assignedTo: v.assignedTo !== (t.assignedToId ?? '') ? v.assignedTo || null : undefined,
          resolution: v.resolution || undefined, note: v.note || undefined } : { note: v.note });
        onDone();
      })}>Save</button></>}>
      <div className="form-grid">
        {manage && <>
          <Field label="Status"><select {...f.bind('status')}>{['open', 'assigned', 'resolved', 'closed'].map(s => <option key={s} value={s}>{s}</option>)}</select></Field>
          <Field label="Assigned to"><select {...f.bind('assignedTo')}><option value="">—</option>{staff.filter(u => u.roles.some((r: any) => !['parent', 'student'].includes(r.code))).map(u => <option key={u.id} value={u.id}>{u.fullName}</option>)}</select></Field>
          <Field label="Resolution" error={f.errors.resolution} full><textarea {...f.bind('resolution')} rows={3} /></Field>
        </>}
        <Field label="Note" full><input {...f.bind('note')} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}
