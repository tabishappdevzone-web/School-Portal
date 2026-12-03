import { useState } from 'react';
import { api, download, qs } from '../api';
import { useAuth } from '../auth';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useToast, errorText } from '../ui';

const KIND_LABEL: Record<string, string> = {
  auth_failed: 'Failed sign-in', lockout: 'Account locked', mfa_failed: 'Wrong verification code', rate_limited: 'Too many requests', forbidden: 'Access refused',
  malware: 'Infected upload blocked', webhook_rejected: 'Webhook rejected', cross_tenant: 'Cross-school attempt', ops_alert: 'System alert', session_revoked: 'Session revoked', export: 'Data export',
};
const SEV: Record<string, string> = { info: 'neutral', warning: 'warn', critical: 'bad' };
const sevChip = (s: string) => <span className={`chip ${SEV[s]}`} style={SEV[s] === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{s}</span>;
const mb = (b: number) => `${(Number(b) / 1048576).toFixed(1)} MB`;
const describe = (e: any) => {
  const d = e.detail ?? {};
  if (e.kind === 'forbidden') return `${d.method ?? ''} ${d.path ?? ''}${d.role ? ` as ${d.role}` : ''}`;
  if (e.kind === 'malware') return `${d.fileName} — ${d.signature}`;
  if (e.kind === 'webhook_rejected') return `${d.source} / ${d.provider}: ${d.reason}`;
  if (e.kind === 'ops_alert') return d.message;
  if (e.kind === 'export') return `Student record exported${d.restricted ? ' (with restricted fields)' : ''}`;
  if (e.kind === 'auth_failed') return d.reason === 'unknown_account' ? 'Unknown account' : `Wrong password (${d.failures ?? 1} in a row)`;
  if (e.kind === 'lockout') return `Locked after ${d.failures ?? 5} failures`;
  if (e.kind === 'rate_limited') return `Limit: ${d.scope}`;
  return JSON.stringify(d);
};

// ====================================================== school: security events
export function SecurityPage() {
  const [kind, setKind] = useState('');
  const ev = useAsync<any[]>(() => api.get(`/security-events${qs({ kind })}`), [kind]);
  return (
    <>
      <PageHead title="Security events" sub="Failed and locked sign-ins, refused requests, blocked uploads, data exports and system alerts for this school (NFR-SEC-08). Kept for 1 year." />
      <div className="toolbar">
        <select className="input" value={kind} onChange={e => setKind(e.target.value)} aria-label="Event type"><option value="">All events</option>{Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        <button className="btn" onClick={ev.reload}><Icon name="i-repeat" size="sm" /> Refresh</button>
      </div>
      {ev.loading && !ev.data ? <Loading /> : ev.error ? <ErrorBox error={ev.error} /> : !ev.data?.length ? <Empty text="No security events." icon="i-shield" /> : (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>When</th><th>Event</th><th>Severity</th><th>User</th><th>Details</th><th>IP / request</th></tr></thead>
          <tbody>{ev.data.map(e => <tr key={e.id} style={{ cursor: 'default' }}>
            <td className="small">{fmtDateTime(e.at)}</td><td><b>{KIND_LABEL[e.kind] ?? e.kind}</b></td><td>{sevChip(e.severity)}</td><td className="small">{e.userName ?? '—'}</td>
            <td className="small">{describe(e)}</td><td className="small muted">{e.ip ?? '—'}<div>{e.requestId}</div></td></tr>)}</tbody>
        </table></div></div>
      )}
    </>
  );
}

// ====================================================== school: retention
export function RetentionPage() {
  const toast = useToast();
  const d = useAsync<any>(() => api.get('/retention'), []);
  const [preview, setPreview] = useState<any>(null);
  const [run, setRun] = useState(false);
  const [hold, setHold] = useState(false);
  const [exp, setExp] = useState(false);
  const doPreview = async () => { try { setPreview(await api.post('/retention/run', { dryRun: true })); d.reload(); } catch (e) { toast(errorText(e), 'bad'); } };
  return (
    <>
      <PageHead title="Data retention" sub="SRS 8.5 retention schedule. The monthly job deletes or anonymises expired data automatically; a legal hold stops deletion for the records it covers."
        actions={<><button className="btn" onClick={() => setExp(true)}><Icon name="i-download" size="sm" /> Export a student's data</button>
          <button className="btn" onClick={() => setHold(true)}><Icon name="i-lock" size="sm" /> Legal hold</button>
          <button className="btn primary" onClick={doPreview}>Preview what would be deleted</button></>} />
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : <>
        <Card title="Schedule" pad={false}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Data</th><th>Kept for</th><th>At the end</th>{preview && <><th style={{ textAlign: 'right' }}>Due now</th><th>Hold</th></>}</tr></thead>
          <tbody>{d.data.rules.map((r: any) => { const p = preview?.results.find((x: any) => x.code === r.code); return <tr key={r.code} style={{ cursor: 'default' }}>
            <td><b>{r.label}</b>{r.mode === 'manual' && <div className="muted small">reported here; deleted by the DBA procedure</div>}</td><td className="small">{r.period}</td><td className="small">{r.action}</td>
            {preview && <><td style={{ textAlign: 'right' }}>{p?.error ? <span className="chip bad">error</span> : r.mode === 'keep' ? '—' : p?.eligible ?? 0}</td><td>{p?.held ? <span className="chip warn" style={{ background: 'var(--warning-50)', color: 'var(--warning)' }}>held</span> : ''}</td></>}</tr>; })}</tbody>
        </table></div>{preview && <div className="card-b row"><span className="muted small">Preview only — nothing was changed.</span>
          <button className="btn danger right" onClick={() => setRun(true)}>Run retention now</button></div>}</Card>
        <div className="grid g2" style={{ marginTop: 14 }}>
          <Card title="Legal holds">{!d.data.holds.length ? <span className="muted small">No legal holds.</span> : <div className="stack">{d.data.holds.map((h: any) => <div key={h.id} className="row small">
            <b>{h.category === 'all' ? 'All categories' : d.data.rules.find((r: any) => r.code === h.category)?.label ?? h.category}</b>{h.entity && <span className="chip neutral">{h.entity}</span>}
            <span>{h.reason}</span><span className="muted">— {h.setBy}, {fmtDateTime(h.setAt)}</span>
            {h.releasedAt ? <span className="chip neutral right">released</span> : <button className="btn sm right" onClick={async () => { await api.post(`/legal-holds/${h.id}/release`); toast('Hold released'); d.reload(); }}>Release</button>}</div>)}</div>}</Card>
          <Card title="Recent runs">{!d.data.runs.length ? <span className="muted small">No runs yet.</span> : <div className="stack small">{d.data.runs.map((r: any) => {
            const processed = (r.summary ?? []).filter((x: any) => x.processed).map((x: any) => `${x.code}: ${x.processed}`);
            const errors = (r.summary ?? []).filter((x: any) => x.error).length;
            return <div key={r.id} className="row"><b>{fmtDateTime(r.startedAt)}</b><span className="chip neutral">{r.dryRun ? 'preview' : 'run'}</span><span className="muted">{r.actor ?? 'monthly job'}</span>
              <span>{processed.length ? processed.join(', ') : 'nothing due'}</span>{errors > 0 && <span className="chip bad">{errors} error(s)</span>}</div>;
          })}</div>}</Card>
        </div>
      </>}
      {run && <Confirm title="Run retention now?" danger confirmLabel="Delete expired data" text="Expired data is deleted or anonymised as the schedule says. Records under a legal hold are kept. This cannot be undone."
        onClose={() => setRun(false)} onConfirm={async () => { const r = await api.post('/retention/run', { dryRun: false }); const n = r.results.reduce((s: number, x: any) => s + (x.processed ?? 0), 0); toast(`Retention finished — ${n} record(s) processed`); setPreview(null); d.reload(); }} />}
      {hold && <HoldModal rules={d.data?.rules ?? []} onClose={() => setHold(false)} onDone={() => { setHold(false); toast('Legal hold set'); d.reload(); }} />}
      {exp && <ExportModal onClose={() => setExp(false)} />}
    </>
  );
}

function HoldModal({ rules, onClose, onDone }: { rules: any[]; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState({ category: 'all', entity: '', entityId: '', reason: '' });
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<any[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const find = async () => { if (q.trim().length >= 2) setHits((await api.get(`/students${qs({ q, limit: 6 })}`)).data); };
  return (
    <Modal title="Set a legal hold" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" onClick={async () => { setErr(null); try { await api.post('/legal-holds', { ...v, entity: v.entity || undefined, entityId: v.entityId || undefined }); onDone(); } catch (e) { setErr(errorText(e)); } }}>Set hold</button></>}>
      <Field label="Data category" full><select className="input" value={v.category} onChange={e => setV({ ...v, category: e.target.value })}>
        <option value="all">All categories</option>{rules.filter(r => r.mode !== 'keep').map(r => <option key={r.code} value={r.code}>{r.label}</option>)}</select></Field>
      <Field label="Limit to one student (optional)" full>
        <div className="row"><input className="input" style={{ flex: 1 }} placeholder="Name or GR No." value={q} onChange={e => setQ(e.target.value)} /><button className="btn" onClick={find}>Find</button></div>
        {hits.map(s => <label key={s.id} className="small" style={{ display: 'block' }}><input type="radio" checked={v.entityId === s.id} onChange={() => setV({ ...v, entity: 'student', entityId: s.id })} /> {s.fullName} · {s.grNo} · {s.classSection}</label>)}
      </Field>
      <Field label="Reason (court order, safeguarding case, investigation…)" required full><textarea className="input" rows={2} value={v.reason} onChange={e => setV({ ...v, reason: e.target.value })} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function ExportModal({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<any[]>([]);
  return (
    <Modal title="Export a student's data" onClose={onClose}>
      <p className="muted small">For a guardian's data request or a transfer (NFR-PRV-03): profile, guardians, enrolments, attendance, results, progress reports, fees and documents as JSON. The export is recorded in the audit and security logs.</p>
      <div className="row"><input className="input" style={{ flex: 1 }} placeholder="Name or GR No." value={q} onChange={e => setQ(e.target.value)} aria-label="Student" />
        <button className="btn" onClick={async () => setHits((await api.get(`/students${qs({ q, limit: 8 })}`)).data)}>Find</button></div>
      <div className="stack" style={{ marginTop: 10 }}>{hits.map(s => <div key={s.id} className="row small"><b>{s.fullName}</b><span className="muted">{s.grNo} · {s.classSection}</span>
        <button className="btn sm primary right" onClick={() => download(`/students/${s.id}/export`, `student-${s.grNo}.json`).then(() => toast('Export downloaded')).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-download" size="sm" /> Export</button></div>)}</div>
    </Modal>
  );
}

// ====================================================== platform operations
export function PlatformOpsPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'overview' | 'security'>('overview');
  const d = useAsync<any>(() => api.get('/platform/ops'), []);
  const ev = useAsync<any[]>(() => (tab === 'security' ? api.get('/platform/security-events?limit=200') : Promise.resolve([])), [tab]);
  if (!can('platform.ops')) return <Empty text="Platform operators only." />;
  return (
    <>
      <PageHead title="Platform operations" sub="Health, traffic, schools, background work, backups and alerts (NFR-OBS-01, SRS 12.3). Prometheus scrapes /api/v1/metrics."
        actions={<button className="btn" onClick={d.reload}><Icon name="i-repeat" size="sm" /> Refresh</button>} />
      <Tabs value={tab} onChange={setTab} tabs={[['overview', 'Overview'], ['security', 'Security events']]} />
      <div style={{ marginTop: 14 }}>
        {tab === 'security' ? (ev.loading ? <Loading /> : ev.error ? <ErrorBox error={ev.error} /> : <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>When</th><th>School</th><th>Event</th><th>Severity</th><th>Details</th></tr></thead>
          <tbody>{ev.data!.map(e => <tr key={e.id} style={{ cursor: 'default' }}><td className="small">{fmtDateTime(e.at)}</td><td>{e.tenantCode ?? 'platform'}</td><td>{KIND_LABEL[e.kind] ?? e.kind}</td><td>{sevChip(e.severity)}</td><td className="small">{describe(e)}</td></tr>)}</tbody>
        </table></div></div>) : d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} /> : <>
          <div className="grid g4" style={{ marginBottom: 14 }}>
            <div className="kpi" style={{ cursor: 'default' }}><div className="top">Readiness</div><div className="val" style={{ color: d.data.readiness.status === 'ready' ? 'var(--success)' : 'var(--danger)' }}>{d.data.readiness.status === 'ready' ? 'Ready' : 'Not ready'}</div><div className="sub">up {Math.round(d.data.readiness.uptimeSeconds / 60)} min · {d.data.readiness.role}</div></div>
            <div className="kpi" style={{ cursor: 'default' }}><div className="top">Requests</div><div className="val">{d.data.http.requests}</div><div className="sub">{d.data.http.errors5xx} server errors ({d.data.http.errorRate}%)</div></div>
            <div className="kpi" style={{ cursor: 'default' }}><div className="top">Latency p95</div><div className="val">{d.data.http.p95Seconds != null ? `${Math.round(d.data.http.p95Seconds * 1000)} ms` : '—'}</div><div className="sub">target &lt; 2 s</div></div>
            <div className="kpi" style={{ cursor: 'default' }}><div className="top">Database</div><div className="val">{mb(d.data.dbSizeBytes)}</div><div className="sub">memory {mb(d.data.memoryBytes)}</div></div>
          </div>
          <div className="grid g2">
            <Card title="Health checks">{Object.entries(d.data.readiness.checks).map(([k, c]: any) => <div key={k} className="row small"><span className={`chip ${c.ok ? 'ok' : 'bad'}`}>{c.ok ? 'OK' : 'FAIL'}</span><b>{k}</b><span className="muted">{c.detail}</span></div>)}
              {d.data.heartbeats.map((h: any) => <div key={h.component} className="row small muted">{h.component} · last run {fmtDateTime(h.lastSeen)}</div>)}</Card>
            <Card title="Alerts">{!d.data.alerts.length ? <span className="muted small">No alerts.</span> : d.data.alerts.map((a: any) => <div key={a.id} className="row small">{sevChip(a.severity)}<span>{a.detail.message}</span><span className="muted right">{fmtDateTime(a.at)}</span></div>)}</Card>
          </div>
          <div style={{ marginTop: 14 }}><Card title="Schools" pad={false}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>School</th><th>Students</th><th>Active users</th><th>Message backlog</th><th>Failed msgs (1 h)</th><th>Pending payments</th><th>Webhook errors (1 h)</th><th>Failed sign-ins (15 min)</th><th>Storage</th></tr></thead>
            <tbody>{d.data.tenants.map((t: any) => <tr key={t.tenantId} style={{ cursor: 'default' }}><td><b>{t.name}</b><div className="muted small">{t.code} · {t.status}</div></td><td>{t.students}</td><td>{t.users}</td>
              <td style={t.notificationBacklog ? { color: 'var(--danger)' } : undefined}>{t.notificationBacklog}</td><td>{t.notificationsFailed1h}</td><td>{t.pendingPayments30m}</td>
              <td style={t.webhookErrors1h ? { color: 'var(--danger)' } : undefined}>{t.webhookErrors1h}</td><td style={t.authFailed15m >= 30 ? { color: 'var(--danger)' } : undefined}>{t.authFailed15m}</td><td>{mb(t.storageBytes)}</td></tr>)}</tbody>
          </table></div></Card></div>
          <div style={{ marginTop: 14 }}><Card title="Backups and restore tests" pad={false}>{!d.data.backups.length ? <div className="card-b muted small">No backups recorded. Schedule <code>node scripts/backup.mjs</code> nightly and <code>node scripts/restore.mjs --test</code> at least twice a year.</div> : <div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>Started</th><th>Type</th><th>Status</th><th>Size</th><th>Details</th></tr></thead>
            <tbody>{d.data.backups.map((b: any) => <tr key={b.id} style={{ cursor: 'default' }}><td className="small">{fmtDateTime(b.startedAt)}</td><td>{b.kind === 'backup' ? 'Backup' : 'Restore test'}</td>
              <td><span className={`chip ${b.status === 'ok' ? 'ok' : b.status === 'failed' ? 'bad' : 'neutral'}`}>{b.status}</span></td><td>{b.sizeBytes ? mb(b.sizeBytes) : '—'}</td>
              <td className="small">{b.detail?.rows != null ? `${b.detail.tables} tables, ${b.detail.rows} rows, ${b.detail.files} files` : ''}{b.detail?.seconds != null ? ` · ${b.detail.seconds} s` : ''}{b.detail?.problems?.length ? ` · ${b.detail.problems.length} problem(s)` : ''}{b.detail?.error ?? ''}</td></tr>)}</tbody>
          </table></div>}</Card></div>
        </>}
      </div>
    </>
  );
}
