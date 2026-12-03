import { useEffect, useState } from 'react';
import { api, download, openFile, uploadFile } from '../api';
import { useAuth } from '../auth';
import { addDays, localToday, useClasses, useSections } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';

type Audience = { all?: boolean; roles?: string[]; classIds?: string[]; sectionIds?: string[] };

function AudiencePicker({ value, onChange, forWhat }: { value: Audience; onChange: (a: Audience) => void; forWhat: 'notice' | 'announcement' }) {
  const { me } = useAuth();
  const school = me!.permissions[forWhat === 'notice' ? 'notices.create' : 'announcements.manage'] === 'school';
  const sections = useSections();
  const classes = useClasses();
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    const empty = !value.all && !value.roles?.length && !value.classIds?.length && !value.sectionIds?.length;
    if (empty) { setCount(null); return; }
    const h = setTimeout(() => api.post('/audience/preview', { audience: value, for: forWhat }).then(r => setCount(r.recipients)).catch(() => setCount(null)), 300);
    return () => clearTimeout(h);
  }, [JSON.stringify(value)]); // eslint-disable-line
  const toggle = (k: 'roles' | 'classIds' | 'sectionIds', v: string) => {
    const cur = value[k] ?? [];
    onChange({ ...value, [k]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] });
  };
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="choice">
        {school && <label><input type="checkbox" checked={!!value.all} onChange={e => onChange({ ...value, all: e.target.checked })} /> Everyone</label>}
        {(school ? ['parent', 'student', 'teacher', 'staff'] : ['parent', 'student']).map(r => <label key={r}><input type="checkbox" checked={!!value.roles?.includes(r)} onChange={() => toggle('roles', r)} />
          {' '}{school && !value.sectionIds?.length && !value.classIds?.length ? 'All ' : ''}{{ parent: 'parents', student: 'students', teacher: 'teachers', staff: 'staff' }[r]}</label>)}
      </div>
      {school && <details><summary className="small">Limit to classes</summary><div className="choice">{classes.data?.map((c: any) => <label key={c.id}><input type="checkbox" checked={!!value.classIds?.includes(c.id)} onChange={() => toggle('classIds', c.id)} /> {c.name}</label>)}</div></details>}
      <details open={!school}><summary className="small">{school ? 'Limit to sections' : 'Sections'}</summary><div className="choice">{sections.data?.map(s => <label key={s.id}><input type="checkbox" checked={!!value.sectionIds?.includes(s.id)} onChange={() => toggle('sectionIds', s.id)} /> {s.label}</label>)}</div></details>
      {count !== null && <div className="info"><Icon name="i-users" /><span>This will reach <b>{count.toLocaleString()}</b> user{count === 1 ? '' : 's'}.</span></div>}
    </div>
  );
}

export function NoticesPage() {
  const { can } = useAuth();
  const toast = useToast();
  const [tab, setTab] = useState<'board' | 'manage'>('board');
  const list = useAsync(() => api.get(`/notices${tab === 'manage' ? '?manage=true' : ''}`), [tab]);
  const [create, setCreate] = useState(false);
  const [openN, setOpenN] = useState<any>(null);
  return (
    <>
      <PageHead title="Notices" actions={can('notices.create') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="i-plus" size="sm" /> New notice</button>} />
      {can('notices.create') && <Tabs value={tab} onChange={setTab} tabs={[['board', 'Notice board'], ['manage', 'Sent by me / office']]} />}
      <div style={{ marginTop: 12 }}>
        {list.loading ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : list.data.length === 0 ? <Empty text="No notices." icon="i-megaphone" /> :
          <div className="stack">{list.data.map((n: any) => (
            <div key={n.id} className="card" style={{ cursor: 'pointer' }} onClick={async () => { setOpenN(n); if (!n.readAt && tab === 'board') { await api.post(`/notices/${n.id}/read`).catch(() => {}); } }}>
              <div className="card-b">
                <div className="row"><b style={{ fontWeight: n.readAt || tab === 'manage' ? 500 : 700 }}>{n.title}</b>
                  {n.category !== 'general' && <span className={`chip ${n.category === 'urgent' ? 'bad' : 'neutral'}`}>{n.category}</span>}
                  {tab === 'manage' && <span className="chip neutral">{n.status}</span>}
                  <span className="right muted small">{fmtDateTime(n.publishAt)}</span></div>
                <p className="muted small" style={{ margin: '4px 0 0' }}>{n.body.slice(0, 160)}{n.body.length > 160 ? '…' : ''}</p>
                {tab === 'manage' && <p className="small" style={{ margin: '4px 0 0' }}>To: {n.audienceLabel} · read by {n.readCount}</p>}
              </div></div>))}</div>}
      </div>
      {openN && <Modal title={openN.title} onClose={() => { setOpenN(null); list.reload(); }} footer={tab === 'manage' && <>
        {openN.status === 'scheduled' && <button className="btn danger" onClick={async () => { await api.patch(`/notices/${openN.id}`, { action: 'cancel' }); toast('Cancelled'); setOpenN(null); list.reload(); }}>Cancel</button>}
        {openN.status === 'published' && <button className="btn" onClick={async () => { await api.patch(`/notices/${openN.id}`, { action: 'archive' }); toast('Archived'); setOpenN(null); list.reload(); }}>Archive</button>}</>}>
        <p className="muted small">{openN.createdBy} · {fmtDateTime(openN.publishAt)} · {openN.audienceLabel}</p>
        <p style={{ whiteSpace: 'pre-wrap' }}>{openN.body}</p>
        {openN.attachmentId && <button className="btn sm" onClick={() => openFile(openN.attachmentId)}><Icon name="i-paperclip" size="sm" /> Attachment</button>}
      </Modal>}
      {create && <NoticeForm onClose={() => setCreate(false)} onDone={r => { setCreate(false); toast(r.status === 'scheduled' ? 'Notice scheduled' : `Published to ${r.recipients} users`); setTab('manage'); list.reload(); }} />}
    </>
  );
}

function NoticeForm({ onClose, onDone }: { onClose: () => void; onDone: (r: any) => void }) {
  const { me } = useAuth();
  const f = useForm<any>({ title: '', body: '', category: 'general', publishAt: '', audience: me!.permissions['notices.create'] === 'school' ? { roles: ['parent'] } : { roles: ['parent'], sectionIds: [] } });
  const [file, setFile] = useState<File | null>(null);
  return (
    <Modal title="New notice" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const attachmentId = file ? await uploadFile(file) : null;
        onDone(await api.post('/notices', { ...f.values, attachmentId, publishAt: f.values.publishAt ? new Date(f.values.publishAt).toISOString() : null }));
      })}>{f.values.publishAt ? 'Schedule' : 'Publish'}</button></>}>
      <div className="form-grid">
        <Field label="Title" required error={f.errors.title} full><input {...f.bind('title')} maxLength={120} /></Field>
        <Field label="Message" required error={f.errors.body} full><textarea {...f.bind('body')} rows={5} maxLength={5000} /></Field>
        <Field label="Category"><select {...f.bind('category')}><option value="general">General</option><option value="event">Event</option><option value="exam">Exam</option><option value="holiday">Holiday</option>
          {me!.permissions['notices.create'] === 'school' && <option value="urgent">Urgent (also WhatsApp/SMS)</option>}</select></Field>
        <Field label="Publish at" hint="Leave empty to publish now"><input type="datetime-local" {...f.bind('publishAt')} /></Field>
        <Field label="Audience" required error={f.errors.audience} full><AudiencePicker value={f.values.audience} onChange={a => f.set('audience', a)} forWhat="notice" /></Field>
        <Field label="Attachment" full><input type="file" className="input" accept="application/pdf,image/jpeg,image/png" onChange={e => setFile(e.target.files?.[0] ?? null)} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function AnnouncementsPage() {
  const toast = useToast();
  const list = useAsync(() => api.get('/announcements'), []);
  const [create, setCreate] = useState(false);
  const [report, setReport] = useState<any>(null);
  return (
    <>
      <PageHead title="Popup alerts" sub="Urgent alerts show as a popup at every sign-in until the user taps “I have read this”." actions={<button className="btn primary" onClick={() => setCreate(true)}><Icon name="i-plus" size="sm" /> New alert</button>} />
      {list.loading ? <Loading /> : <div className="card"><table className="tbl">
        <thead><tr><th>Title</th><th>Priority</th><th>Window</th><th>State</th><th className="num">Read</th><th /></tr></thead>
        <tbody>{list.data.map((a: any) => <tr key={a.id}><td><b>{a.title}</b><div className="muted small">{a.createdBy}</div></td>
          <td><span className={`chip ${a.priority === 'urgent' ? 'bad' : 'warn'}`}>{a.priority}</span></td>
          <td className="small">{fmtDateTime(a.startsAt)} – {fmtDateTime(a.endsAt)}</td><td>{a.state}</td><td className="num">{a.read} / {a.recipients}</td>
          <td><div className="row"><button className="btn sm" onClick={() => setReport(a)}>Report</button>
            {['active', 'scheduled'].includes(a.state) && <button className="btn sm ghost" onClick={async () => { await api.post(`/announcements/${a.id}/withdraw`); toast('Withdrawn'); list.reload(); }}>Withdraw</button>}</div></td></tr>)}</tbody></table>
        {!list.data.length && <Empty text="No alerts yet." />}</div>}
      {create && <AnnouncementForm onClose={() => setCreate(false)} onDone={r => { setCreate(false); toast(`Sent to ${r.recipients} users`); list.reload(); }} />}
      {report && <AckReport a={report} onClose={() => { setReport(null); list.reload(); }} />}
    </>
  );
}

function AnnouncementForm({ onClose, onDone }: { onClose: () => void; onDone: (r: any) => void }) {
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const f = useForm<any>({ title: '', message: '', priority: 'urgent', startsAt: now, endsAt: addDays(localToday(), 3) + 'T18:00', linkUrl: '', audience: { roles: ['parent'] } });
  return (
    <Modal title="New popup alert" wide onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => onDone(await api.post('/announcements', {
        ...f.values, linkUrl: f.values.linkUrl || null, startsAt: new Date(f.values.startsAt).toISOString(), endsAt: new Date(f.values.endsAt).toISOString(),
      })))}>Publish</button></>}>
      <div className="form-grid">
        <Field label="Title" required error={f.errors.title} full><input {...f.bind('title')} maxLength={80} /></Field>
        <Field label="Message" required error={f.errors.message} full><textarea {...f.bind('message')} rows={4} maxLength={1000} /></Field>
        <Field label="Priority" full><div className="choice">
          <label><input type="radio" checked={f.values.priority === 'urgent'} onChange={() => f.set('priority', 'urgent')} /> Urgent — needs “I have read this”</label>
          <label><input type="radio" checked={f.values.priority === 'important'} onChange={() => f.set('priority', 'important')} /> Important — closes with one tap</label></div></Field>
        <Field label="Start" required error={f.errors.startsAt}><input type="datetime-local" {...f.bind('startsAt')} /></Field>
        <Field label="End" required error={f.errors.endsAt} hint="Up to 30 days"><input type="datetime-local" {...f.bind('endsAt')} /></Field>
        <Field label="Link (https)" error={f.errors.linkUrl} full><input {...f.bind('linkUrl')} placeholder="https://" /></Field>
        <Field label="Audience" required error={f.errors.audience} full><AudiencePicker value={f.values.audience} onChange={a => f.set('audience', a)} forWhat="announcement" /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function AckReport({ a, onClose }: { a: any; onClose: () => void }) {
  const toast = useToast();
  const r = useAsync(() => api.get(`/announcements/${a.id}/acknowledgements`), [a.id]);
  const [filter, setFilter] = useState<'all' | 'read' | 'not'>('not');
  return (
    <Modal title={`Read report — ${a.title}`} wide onClose={onClose} footer={<>
      <button className="btn" onClick={() => download(`/announcements/${a.id}/acknowledgements?format=csv`, 'acknowledgements.csv').catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> Export</button>
      <button className="btn primary" onClick={async () => { const x = await api.post(`/announcements/${a.id}/remind`); toast(`Reminded ${x.reminded} users`); r.reload(); }}>Remind non-readers</button></>}>
      {r.loading ? <Loading /> : <>
        <div className="row" style={{ marginBottom: 8 }}><span className="chip ok">{r.data.read} read</span><span className="chip bad">{r.data.notRead} not read</span>
          <select className="input right" value={filter} onChange={e => setFilter(e.target.value as any)} aria-label="Filter"><option value="not">Not read</option><option value="read">Read</option><option value="all">All</option></select></div>
        <table className="tbl"><tbody>{r.data.rows.filter((x: any) => filter === 'all' || (filter === 'read') === !!x.acknowledgedAt).slice(0, 300).map((x: any, i: number) => (
          <tr key={i}><td>{x.name}</td><td className="small">{x.contact}</td><td className="small">{x.roles}</td><td className="small">{x.acknowledgedAt ? fmtDateTime(x.acknowledgedAt) : x.firstShownAt ? `seen ${x.timesShown}×` : 'not opened'}</td></tr>))}</tbody></table>
      </>}
    </Modal>
  );
}

export function CalendarPage() {
  const { can, me } = useAuth();
  const toast = useToast();
  const [month, setMonth] = useState(localToday().slice(0, 7));
  const from = `${month}-01`;
  const to = addDays(addDays(from, 32).slice(0, 8) + '01', -1);
  const c = useAsync(() => api.get(`/calendar?from=${from}&to=${to}`), [month]);
  const [add, setAdd] = useState(false);
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const lead = (((new Date(from + 'T12:00:00Z').getUTCDay() + 6) % 7));
  const itemsOn = (d: string) => (c.data?.items ?? []).filter((x: any) => (x.startsOn ? x.startsOn <= d && x.endsOn >= d : new Date(x.startsAt).toISOString().slice(0, 10) === d));
  const shift = (n: number) => { const x = new Date(from + 'T12:00:00Z'); x.setUTCMonth(x.getUTCMonth() + n); setMonth(x.toISOString().slice(0, 7)); };
  return (
    <>
      <PageHead title="Calendar" sub="Holidays, school events, PTMs, exams, and your meetings and appointments."
        actions={<>
          <button className="btn" onClick={() => shift(-1)} aria-label="Previous month"><Icon name="i-chev-l" size="sm" /></button>
          <b>{new Date(from + 'T12:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</b>
          <button className="btn" onClick={() => shift(1)} aria-label="Next month"><Icon name="i-chev-r" size="sm" /></button>
          {can('notices.create') && me!.permissions['notices.create'] === 'school' && <button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> Add event</button>}
        </>} />
      {c.loading && !c.data ? <Loading /> : <div className="card"><div className="card-b"><div className="cal">
        {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => <div key={d} className="dh">{d}</div>)}
        {Array.from({ length: lead }, (_, i) => <div key={'x' + i} className="day out" />)}
        {days.map(d => {
          const items = itemsOn(d);
          return <div key={d} className={`day ${items.some((x: any) => x.kind === 'holiday') ? 'hol' : ''}`} style={d === localToday() ? { outline: '2px solid var(--accent)' } : undefined}>
            <small>{Number(d.slice(8))}</small>
            {items.map((x: any, i: number) => <div key={i} className={`ev ${x.kind === 'holiday' ? 'holiday' : ''}`} title={x.details ?? x.title}>
              {x.startsAt ? new Date(x.startsAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) + ' ' : ''}{x.title}</div>)}
          </div>;
        })}
      </div></div></div>}
      {add && <EventForm onClose={() => setAdd(false)} onDone={() => { setAdd(false); toast('Event added'); c.reload(); }} />}
    </>
  );
}

function EventForm({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const f = useForm({ title: '', kind: 'event', startsOn: localToday(), endsOn: localToday(), details: '', notify: true });
  return (
    <Modal title="Add calendar event" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => { await api.post('/calendar-events', { ...f.values, details: f.values.details || null }); onDone(); })}>Save</button></>}>
      <div className="form-grid">
        <Field label="Title" required error={f.errors.title} full><input {...f.bind('title')} /></Field>
        <Field label="Kind"><select {...f.bind('kind')}><option value="event">Event</option><option value="ptm">Parent-teacher meeting</option><option value="exam">Exam</option><option value="other">Other</option></select></Field>
        <Field label="From" required><input type="date" {...f.bind('startsOn')} /></Field>
        <Field label="To" required error={f.errors.endsOn}><input type="date" {...f.bind('endsOn')} /></Field>
        <Field label="Details" full><input {...f.bind('details')} /></Field>
        <Field label="Notify" full><label className="row"><input type="checkbox" checked={f.values.notify} onChange={e => f.set('notify', e.target.checked)} /> Notify everyone in the portal</label></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function NotificationsPage() {
  const n = useAsync(() => api.get('/notifications?limit=200'), []);
  return (
    <>
      <PageHead title="Notifications" actions={<button className="btn" onClick={async () => { await api.post('/notifications/read', {}); n.reload(); }}>Mark all read</button>} />
      {n.loading ? <Loading /> : n.data.data.length === 0 ? <Empty text="No notifications yet." icon="i-bell" /> : <div className="card"><table className="tbl"><tbody>
        {n.data.data.map((x: any) => <tr key={x.id} style={{ fontWeight: x.readAt ? 400 : 600 }}>
          <td>{x.link ? <a href={x.link}>{x.title}</a> : x.title}<div className="muted small" style={{ fontWeight: 400 }}>{x.body}</div></td>
          <td className="small muted">{fmtDateTime(x.createdAt)}</td></tr>)}</tbody></table></div>}
    </>
  );
}
