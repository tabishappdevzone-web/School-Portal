import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, qs } from '../api';
import { useAuth } from '../auth';
import { Card, Empty, ErrorBox, Field, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useToast, errorText } from '../ui';

const KIND_LABEL: Record<string, string> = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email', push: 'Mobile push', video: 'Online lectures (video)' };
const PROVIDER_LABEL: Record<string, string> = {
  dev: 'Development (outbox only)', meta_cloud: 'WhatsApp Cloud API (Meta / BSP)', twilio: 'Twilio', generic_http: 'HTTP SMS gateway (API key)',
  smtp: 'SMTP server', postmark: 'Postmark', expo: 'Expo push (FCM / APNs)', fcm: 'Firebase Cloud Messaging', bigbluebutton: 'BigBlueButton', jaas: 'Jitsi as a Service (8x8)',
};
const FIELD_LABEL: Record<string, string> = {
  phoneNumberId: 'Phone number ID', wabaId: 'WhatsApp Business account ID', verifyToken: 'Webhook verify token', apiVersion: 'Graph API version', displayName: 'Display name',
  accessToken: 'Access token', appSecret: 'App secret (signs webhooks)', accountSid: 'Account SID', from: 'From (number / address)', messagingServiceSid: 'Messaging service SID',
  authToken: 'Auth token', url: 'URL', senderId: 'Sender ID / mask', apiKey: 'API key', authHeader: 'Auth header name', idField: 'Message ID field', host: 'Host', port: 'Port',
  user: 'User', secure: 'TLS (true/false)', password: 'Password', serverToken: 'Server token', webhookPassword: 'Webhook password', messageStream: 'Message stream',
  projectId: 'Firebase project ID', clientEmail: 'Service account email', privateKey: 'Service account private key', sharedSecret: 'Shared secret',
  checksumAlgorithm: 'Checksum (sha256/sha1)', appId: 'App ID', kid: 'API key ID (kid)',
};
const CH_ALL = ['whatsapp', 'sms', 'email', 'push'] as const;
const rs = (v: any) => `Rs ${Number(v ?? 0).toLocaleString('en-PK', { maximumFractionDigits: 2 })}`;

type Tab = 'providers' | 'events' | 'templates' | 'log' | 'report' | 'alerts';
export function IntegrationsPage() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = (sp.get('tab') as Tab) || (can('integrations.configure') ? 'providers' : 'report');
  const tabs: [Tab, string][] = [
    ...(can('integrations.configure') ? [['providers', 'Providers'], ['events', 'Message routing'], ['templates', 'WhatsApp templates']] as [Tab, string][] : []),
    ['log', 'Delivery log'], ['report', 'Cost report'], ['alerts', 'Alerts']];
  return (
    <>
      <PageHead title="Messaging & integrations" sub="WhatsApp, SMS, email, mobile push and the online-lecture video provider. Providers can be changed without changing how the portal works." />
      <Tabs value={tab} onChange={k => setSp({ tab: k })} tabs={tabs} />
      <div style={{ marginTop: 16 }}>
        {tab === 'providers' && <ProvidersTab />}
        {tab === 'events' && <EventsTab />}
        {tab === 'templates' && <TemplatesTab />}
        {tab === 'log' && <LogTab />}
        {tab === 'report' && <ReportTab />}
        {tab === 'alerts' && <AlertsTab />}
      </div>
    </>
  );
}

function ProvidersTab() {
  const toast = useToast();
  const d = useAsync<any>(() => api.get('/integrations'), []);
  const [edit, setEdit] = useState<any>(null);
  const [test, setTest] = useState<any>(null);
  const [budget, setBudget] = useState('');
  useEffect(() => { if (d.data) setBudget(d.data.budget.budget == null ? '' : String(d.data.budget.budget)); }, [d.data]);
  if (d.loading && !d.data) return <Loading />;
  if (d.error) return <ErrorBox error={d.error} />;
  const b = d.data.budget;
  return (
    <>
      <div className="grid g2">
        {d.data.integrations.map((i: any) => <Card key={i.kind} title={KIND_LABEL[i.kind]} right={<div className="row">
          {i.kind !== 'video' && <button className="btn sm" onClick={() => setTest(i)}>Send test</button>}
          <button className="btn sm primary" onClick={() => setEdit(i)}>Configure</button></div>}>
          <div className="row"><b>{PROVIDER_LABEL[i.provider] ?? i.provider}</b>{i.enabled ? <span className="chip ok">on</span> : <span className="chip neutral">off</span>}</div>
          {i.provider === 'dev' && <p className="muted small">Messages are kept in the development outbox. Configure the school's provider before go-live.</p>}
          {Object.entries(i.publicConfig).map(([k, v]) => <div key={k} className="small"><span className="muted">{FIELD_LABEL[k] ?? k}:</span> {String(v)}</div>)}
          {Object.entries(i.secretsSet).map(([k, v]) => <div key={k} className="small"><span className="muted">{FIELD_LABEL[k] ?? k}:</span> {v ? '•••••• saved' : <span style={{ color: 'var(--danger)' }}>missing</span>}</div>)}
          {i.webhookUrl && <p className="small" style={{ marginTop: 8 }}><span className="muted">Webhook URL for the provider:</span><br /><code style={{ wordBreak: 'break-all' }}>{i.webhookUrl}</code></p>}
        </Card>)}
        <Card title="Monthly messaging budget" right={<button className="btn sm primary" onClick={async () => {
          try { await api.put('/integrations-settings/messaging', { monthlyBudget: budget === '' ? null : Number(budget) }); toast('Budget saved'); d.reload(); } catch (e) { toast(errorText(e), 'bad'); }
        }}>Save</button>}>
          <Field label="Budget (Rs per month)" hint="At 80% the Admin is alerted; at 100% only critical messages (absence, receipts, result hold, OTP) are sent. Empty = no limit.">
            <input className="input" inputMode="decimal" value={budget} onChange={e => setBudget(e.target.value)} /></Field>
          <div className="bar" style={{ marginTop: 8 }}><span style={{ width: `${Math.min(100, Math.round(b.ratio * 100))}%`, background: b.ratio >= 0.8 ? 'var(--danger)' : undefined }} /></div>
          <div className="muted small" style={{ marginTop: 4 }}>{rs(b.spent)} spent this month{b.budget ? ` of ${rs(b.budget)}` : ''} (provider-reported)</div>
        </Card>
      </div>
      {edit && <ProviderModal i={edit} onClose={() => setEdit(null)} onDone={() => { setEdit(null); toast('Provider saved'); d.reload(); }} />}
      {test && <TestModal i={test} onClose={() => setTest(null)} />}
    </>
  );
}

function ProviderModal({ i, onClose, onDone }: { i: any; onClose: () => void; onDone: () => void }) {
  const [provider, setProvider] = useState(i.provider);
  const [enabled, setEnabled] = useState(i.enabled);
  const [pub, setPub] = useState<Record<string, string>>(i.publicConfig);
  const [sec, setSec] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string | null>(null);
  const spec = i.providers.find((p: any) => p.provider === provider) ?? { public: [], optionalPublic: [], secret: [] };
  const save = async () => {
    setErr(null);
    try { await api.put(`/integrations/${i.kind}`, { provider, enabled, publicConfig: pub, secret: Object.fromEntries(Object.entries(sec).filter(([, v]) => v)) }); onDone(); }
    catch (e) { setErr(errorText(e)); }
  };
  return (
    <Modal title={`${KIND_LABEL[i.kind]} provider`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save}>Save</button></>}>
      <Field label="Provider" full><select className="input" value={provider} onChange={e => setProvider(e.target.value)}>
        {i.providers.map((p: any) => <option key={p.provider} value={p.provider}>{PROVIDER_LABEL[p.provider] ?? p.provider}</option>)}</select></Field>
      <label className="small"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} /> Enabled</label>
      <div className="form-grid" style={{ marginTop: 10 }}>
        {[...spec.public, ...spec.optionalPublic].map((k: string) => <Field key={k} label={FIELD_LABEL[k] ?? k} required={spec.public.includes(k)}>
          <input className="input" value={pub[k] ?? ''} onChange={e => setPub({ ...pub, [k]: e.target.value })} /></Field>)}
        {spec.secret.map((k: string) => <Field key={k} label={FIELD_LABEL[k] ?? k} required full hint={i.provider === provider && i.secretsSet[k] ? 'Saved — leave empty to keep it' : 'Stored encrypted; never shown again'}>
          {k === 'privateKey' ? <textarea className="input" rows={3} value={sec[k] ?? ''} onChange={e => setSec({ ...sec, [k]: e.target.value })} />
            : <input className="input" type="password" autoComplete="off" value={sec[k] ?? ''} onChange={e => setSec({ ...sec, [k]: e.target.value })} />}</Field>)}
      </div>
      {i.kind === 'whatsapp' && provider === 'meta_cloud' && <p className="muted small">Use the school's verified WhatsApp Business number (not one used in the WhatsApp app). Business-initiated messages use the approved templates in the next tab.</p>}
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function TestModal({ i, onClose }: { i: any; onClose: () => void }) {
  const [to, setTo] = useState('');
  const [res, setRes] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`Send a test ${KIND_LABEL[i.kind]} message`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button>
      <button className="btn primary" onClick={async () => { setErr(null); try { setRes(await api.post(`/integrations/${i.kind}/test`, { to })); } catch (e) { setErr(errorText(e)); } }}>Send</button></>}>
      <Field label={i.kind === 'email' ? 'Email address' : i.kind === 'push' ? 'Push token' : 'Mobile (+92…)'} full><input className="input" value={to} onChange={e => setTo(e.target.value)} /></Field>
      {res && <div className={`info ${res.status === 'failed' ? 'warn' : 'ok'}`}><Icon name={res.status === 'failed' ? 'i-alert' : 'i-check'} />
        <span>{res.provider}: <b>{res.status}</b>{res.errorCode ? ` — ${res.errorCode} ${res.errorDetail ?? ''}` : ''}<br /><span className="small">ID {res.providerMessageId}</span></span></div>}
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function EventsTab() {
  const toast = useToast();
  const ev = useAsync<any[]>(() => api.get('/notification-events'), []);
  const set = async (code: string, channels: string[] | null) => {
    try { await api.put(`/notification-events/${code}`, { channels }); ev.reload(); } catch (e) { toast(errorText(e), 'bad'); }
  };
  if (ev.loading && !ev.data) return <Loading />;
  if (ev.error) return <ErrorBox error={ev.error} />;
  const groups = [...new Set(ev.data!.map(e => e.group))];
  return (
    <>
      <p className="muted small">Default channels follow SRS 6.7. WhatsApp falls back to SMS when a guardian has not opted in or delivery fails; critical messages also get SMS if not delivered in 15 minutes. Push is free — use it instead of WhatsApp for routine messages to control cost.</p>
      {groups.map(g => <Card key={g} title={g} pad={false}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Message</th>{CH_ALL.map(c => <th key={c} style={{ textAlign: 'center' }}>{KIND_LABEL[c]}</th>)}<th></th></tr></thead>
        <tbody>{ev.data!.filter(e => e.group === g).map(e => <tr key={e.code} style={{ cursor: 'default' }}>
          <td><b>{e.label}</b> {e.critical && <span className="chip bad">critical</span>} {e.mutable && <span className="chip neutral">guardians can mute</span>}<div className="muted small"><code>{e.code}</code></div></td>
          {CH_ALL.map(c => <td key={c} style={{ textAlign: 'center' }}><input type="checkbox" aria-label={`${e.label} by ${c}`} checked={e.channels.includes(c)}
            onChange={ev2 => { const next = ev2.target.checked ? [...e.channels, c] : e.channels.filter((x: string) => x !== c); if (next.length) set(e.code, next); }} /></td>)}
          <td>{e.customised && <button className="btn sm ghost" onClick={() => set(e.code, null)}>Reset</button>}</td></tr>)}</tbody></table></div></Card>)}
    </>
  );
}

function TemplatesTab() {
  const toast = useToast();
  const t = useAsync<any[]>(() => api.get('/message-templates'), []);
  const [edit, setEdit] = useState<any>(null);
  const [body, setBody] = useState('');
  const STATUS: Record<string, string> = { approved: 'ok', submitted: 'warn', draft: 'neutral', rejected: 'bad', paused: 'bad', disabled: 'neutral' };
  if (t.loading && !t.data) return <Loading />;
  if (t.error) return <ErrorBox error={t.error} />;
  const rows = t.data!.filter(x => x.channel === 'whatsapp');
  return (
    <>
      <p className="muted small">English and Urdu versions of each Meta-approved template (SRS 7.5.2). Editing sends the text for approval again; until then the last approved version is used, and paused or rejected templates fall back to SMS.</p>
      <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Event</th><th>Lang</th><th>Template</th><th>Text</th><th>Status</th><th></th></tr></thead>
        <tbody>{rows.map(r => <tr key={r.id} style={{ cursor: 'default' }}>
          <td className="small"><code>{r.eventCode}</code></td><td>{r.language.toUpperCase()}</td><td className="small">{r.providerTemplateName}<div className="muted">v{r.version}{r.platform ? ' · platform' : ''}</div></td>
          <td className="small" dir={r.language === 'ur' ? 'rtl' : 'ltr'} style={{ maxWidth: 420 }}>{r.body}</td>
          <td><span className={`chip ${STATUS[r.approvalStatus]}`} style={STATUS[r.approvalStatus] === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{r.approvalStatus}</span>
            {r.rejectionReason && <div className="muted small">{r.rejectionReason}</div>}</td>
          <td><button className="btn sm" onClick={() => { setEdit(r); setBody(r.body); }}>Edit</button></td></tr>)}</tbody></table></div></div>
      {edit && <Modal title={`${edit.eventCode} (${edit.language.toUpperCase()})`} onClose={() => setEdit(null)} footer={<><button className="btn" onClick={() => setEdit(null)}>Cancel</button>
        <button className="btn primary" onClick={async () => {
          try { const r = await api.put('/message-templates', { eventCode: edit.eventCode, channel: 'whatsapp', language: edit.language, body }); toast(r.approvalStatus === 'approved' ? 'Template saved' : 'Saved and sent for approval'); setEdit(null); t.reload(); }
          catch (e) { toast(errorText(e), 'bad'); }
        }}>Save</button></>}>
        <Field label="Text" full hint={`Keep every variable: ${edit.variables.map((v: string) => `{${v}}`).join(', ')}`}>
          <textarea className="input" rows={4} dir={edit.language === 'ur' ? 'rtl' : 'ltr'} value={body} onChange={e => setBody(e.target.value)} /></Field>
      </Modal>}
    </>
  );
}

function LogTab() {
  const [event, setEvent] = useState('');
  const l = useAsync<any[]>(() => api.get(`/admin/notification-log${qs({ event })}`), [event]);
  const ATT: Record<string, string> = { submitted: 'neutral', sent: '', delivered: 'ok', read: 'ok', failed: 'bad' };
  return (
    <>
      <div className="toolbar"><input className="input" placeholder="Event code, e.g. ATTENDANCE_ABSENT" value={event} onChange={e => setEvent(e.target.value.toUpperCase())} aria-label="Event" />
        <button className="btn" onClick={l.reload}><Icon name="i-repeat" size="sm" /> Refresh</button></div>
      {l.loading && !l.data ? <Loading /> : l.error ? <ErrorBox error={l.error} /> : !l.data?.length ? <Empty text="No messages to guardians yet." icon="i-message" /> : (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>When</th><th>Guardian</th><th>Event</th><th>Job</th><th>Attempts (channel · provider · status)</th></tr></thead>
          <tbody>{l.data.map(j => <tr key={j.id} style={{ cursor: 'default' }}>
            <td className="small">{fmtDateTime(j.createdAt)}</td><td>{j.guardianName}<div className="muted small">{j.language.toUpperCase()}</div></td><td className="small"><code>{j.event}</code><div className="muted">{j.title}</div></td>
            <td className="small">{j.status.replace(/_/g, ' ')}</td>
            <td className="small">{(j.attempts ?? []).map((a: any, i: number) => <div key={i}>{a.channel} · {a.provider} · <span className={`chip ${ATT[a.status]}`}>{a.status}</span>{a.error ? ` ${a.error}` : ''}{a.cost ? ` · Rs ${a.cost}` : ''}{a.attemptNo > 1 ? ' (fallback)' : ''}</div>)}</td></tr>)}</tbody>
        </table></div></div>
      )}
    </>
  );
}

function ReportTab() {
  const [month, setMonth] = useState(new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 7));
  const r = useAsync<any>(() => api.get(`/admin/messaging/report?month=${month}`), [month]);
  return (
    <>
      <div className="toolbar"><input type="month" className="input" value={month} onChange={e => setMonth(e.target.value)} aria-label="Month" /></div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} /> : <>
        <div className="grid g4" style={{ margin: '12px 0' }}>{['whatsapp', 'sms', 'email', 'push'].map(c => {
          const x = r.data.byChannel.find((y: any) => y.channel === c) ?? { sent: 0, failed: 0, cost: 0 };
          return <div key={c} className="kpi" style={{ cursor: 'default' }}><div className="top">{KIND_LABEL[c]}</div><div className="val">{x.sent}</div><div className="sub">{x.failed} failed · {rs(x.cost)}</div></div>;
        })}</div>
        {!r.data.rows.length ? <Empty text="No messages this month." icon="i-chart" /> : <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Channel</th><th>Event</th><th style={{ textAlign: 'right' }}>Sent</th><th style={{ textAlign: 'right' }}>Delivered</th><th style={{ textAlign: 'right' }}>Read</th><th style={{ textAlign: 'right' }}>Failed</th><th style={{ textAlign: 'right' }}>Cost</th></tr></thead>
          <tbody>{r.data.rows.map((x: any, i: number) => <tr key={i} style={{ cursor: 'default' }}><td>{KIND_LABEL[x.channel]}</td><td className="small"><code>{x.event}</code></td>
            <td style={{ textAlign: 'right' }}>{x.sent}</td><td style={{ textAlign: 'right' }}>{x.delivered}</td><td style={{ textAlign: 'right' }}>{x.read}</td><td style={{ textAlign: 'right' }}>{x.failed}</td><td style={{ textAlign: 'right' }}>{rs(x.cost)}</td></tr>)}</tbody>
        </table></div></div>}
        <p className="muted small" style={{ marginTop: 8 }}>Costs are as reported by the providers (WhatsApp pricing category per message). Push is free.</p>
      </>}
    </>
  );
}

function AlertsTab() {
  const toast = useToast();
  const a = useAsync<any[]>(() => api.get('/admin/messaging/alerts'), []);
  if (a.loading && !a.data) return <Loading />;
  if (a.error) return <ErrorBox error={a.error} />;
  if (!a.data!.length) return <Empty text="No messaging alerts." icon="i-check" />;
  return (
    <div className="stack">{a.data!.map(x => <div key={x.id} className={`info ${x.acknowledgedAt ? '' : 'warn'}`}><Icon name={x.acknowledgedAt ? 'i-check' : 'i-alert'} />
      <span><b>{x.kind.replace('_', ' ')}</b> · {fmtDateTime(x.createdAt)}<br />{x.message}{x.acknowledgedAt && <span className="muted small"> — seen by {x.acknowledgedBy}</span>}</span>
      {!x.acknowledgedAt && <button className="btn sm right" onClick={async () => { await api.post(`/admin/messaging/alerts/${x.id}/ack`); toast('Marked as seen'); a.reload(); }}>Mark seen</button>}
    </div>)}</div>
  );
}
