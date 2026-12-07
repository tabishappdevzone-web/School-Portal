import { Fragment, useState } from 'react';
import { api, qs, tokens } from '../api';
import { useSections, useSessions } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDateTime, Icon, Loading, PageHead, Tabs, useAsync, usePaged, useToast, errorText } from '../ui';

export function ImportPage() {
  const [kind, setKind] = useState<'students' | 'staff' | 'opening_balances'>('students');
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const run = async (commit: boolean) => {
    setBusy(true); setErr(null);
    try {
      const r = await api.post(`/imports/${kind}`, { csv, commit });
      setResult(r);
      if (r.committed) toast(`${r.created} ${kind} imported`);
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const template = async () => {
    const r = await fetch(`/api/v1/imports/${kind}/template`, { headers: { Authorization: `Bearer ${tokens.get()?.accessToken}` } });
    const blob = await r.blob();
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${kind}-import-template.csv`; a.click();
  };
  return (
    <>
      <PageHead title="Import" sub="Move records from the previous system: students (with guardians), staff, and outstanding fees. Preview first: nothing is saved until the file has no errors." />
      <Tabs value={kind} onChange={k => { setKind(k); setResult(null); setCsv(''); setFileName(''); }} tabs={[['students', 'Students'], ['staff', 'Staff'], ['opening_balances', 'Fee arrears (opening balances)']]} />
      <div className="grid g2" style={{ marginTop: 16 }}>
        <Card title="1. Prepare the file">
          <p>Download the template, fill one row per {kind === 'staff' ? 'staff member' : 'student'} in Excel, and save as CSV (UTF-8).</p>
          {kind === 'opening_balances' && <p className="muted small">One total per student (GR number). Each becomes an “Arrears” voucher that guardians can pay online or at the bank; it counts for the result hold once overdue. Import students first.</p>}
          <button className="btn" onClick={template}><Icon name="i-download" size="sm" /> Download template</button>
          {kind === 'students' && <p className="muted small">Class and section must exist in the active session. Guardians are matched by mobile, so siblings share one parent login.</p>}
        </Card>
        <Card title="2. Upload and check">
          <input type="file" accept=".csv,text/csv" className="input" onChange={async e => {
            const f = e.target.files?.[0]; if (!f) return;
            setFileName(f.name); setCsv(await f.text()); setResult(null);
          }} />
          {fileName && <p className="muted small">{fileName} · {csv.split(/\r?\n/).filter(Boolean).length - 1} rows</p>}
          <div className="row">
            <button className="btn" disabled={!csv || busy} onClick={() => run(false)}>Preview</button>
            <button className="btn primary" disabled={!csv || busy || !result || result.errors.length > 0 || result.committed} onClick={() => run(true)}>Import</button>
          </div>
          {err && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{err}</span></div>}
        </Card>
      </div>
      {result && <Card title={result.committed ? `Imported ${result.created} of ${result.rows} rows` : `Preview: ${result.valid} of ${result.rows} rows valid`}>
        {result.errors.length > 0 && <><h4 style={{ color: 'var(--danger)' }}>Errors — fix these and upload again</h4>
          <table className="tbl"><thead><tr><th>Row</th><th>Column</th><th>Problem</th></tr></thead>
            <tbody>{result.errors.map((e: any, i: number) => <tr key={i}><td>{e.row}</td><td>{e.field}</td><td>{e.message}</td></tr>)}</tbody></table></>}
        {result.duplicates.length > 0 && <><h4 style={{ color: 'var(--warning)' }}>Possible duplicates (will still be imported)</h4>
          <ul>{result.duplicates.map((d: any, i: number) => <li key={i}>Row {d.row}: {d.message}</li>)}</ul></>}
        {!result.errors.length && !result.committed && <div className="info ok"><Icon name="i-check" /><span>No errors. Press Import to save all rows.</span></div>}
      </Card>}
    </>
  );
}

export function PromotionPage() {
  const sessions = useSessions();
  const current = useSections();
  const [toSession, setToSession] = useState('');
  const next = useSections(toSession || undefined);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [graduate, setGraduate] = useState(false);
  const [plan, setPlan] = useState<any>(null);
  const [exclude, setExclude] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toast = useToast();
  const preview = async () => {
    setErr(null);
    try { setPlan(await api.post('/promotions/preview', { fromSectionId: from, toSectionId: graduate ? null : to, graduate })); setExclude(new Set()); }
    catch (e) { setErr(errorText(e)); }
  };
  const later = sessions.data?.filter((s: any) => !s.isActive) ?? [];
  return (
    <>
      <PageHead title="Promote to next session" sub="Moves a section's students into a section of the next session. Old enrolments are kept as history; nothing is overwritten." />
      <Card><div className="form-grid">
        <Field label="From section (active session)" required><select className="input" value={from} onChange={e => { setFrom(e.target.value); setPlan(null); }}>
          <option value="">Choose…</option>{current.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName} ({s.studentCount})</option>)}</select></Field>
        <Field label="Final class?"><label className="row"><input type="checkbox" checked={graduate} onChange={e => { setGraduate(e.target.checked); setPlan(null); }} /> Students graduate (leave the school)</label></Field>
        {!graduate && <>
          <Field label="To session" required><select className="input" value={toSession} onChange={e => { setToSession(e.target.value); setTo(''); setPlan(null); }}>
            <option value="">Choose…</option>{later.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
          <Field label="To section" required><select className="input" value={to} onChange={e => { setTo(e.target.value); setPlan(null); }} disabled={!toSession}>
            <option value="">Choose…</option>{toSession && next.data?.map(s => <option key={s.id} value={s.id}>{s.label} · {s.campusName}</option>)}</select></Field>
        </>}
      </div>
        <button className="btn primary" disabled={!from || (!graduate && !to)} onClick={preview}>Preview</button>
        {err && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{err}</span></div>}
      </Card>
      {plan && <div style={{ marginTop: 16 }}><Card title={`${plan.from.label} → ${plan.graduate ? 'Graduated' : `${plan.to.label} (${plan.to.sessionName})`}`}
        right={<button className="btn primary" disabled={!plan.students.some((s: any) => s.action !== 'skip' && !exclude.has(s.studentId))} onClick={() => setConfirm(true)}>Promote {plan.students.filter((s: any) => s.action !== 'skip' && !exclude.has(s.studentId)).length}</button>} pad={false}>
        <table className="tbl"><thead><tr><th>Include</th><th>Roll</th><th>Student</th><th>GR</th><th>Action</th></tr></thead>
          <tbody>{plan.students.map((s: any) => <tr key={s.studentId}>
            <td><input type="checkbox" disabled={s.action === 'skip'} checked={s.action !== 'skip' && !exclude.has(s.studentId)} aria-label={`Include ${s.fullName}`}
              onChange={e => setExclude(x => { const n = new Set(x); e.target.checked ? n.delete(s.studentId) : n.add(s.studentId); return n; })} /></td>
            <td>{s.rollNo}</td><td>{s.fullName}</td><td>{s.grNo}</td><td>{s.action === 'skip' ? <span className="chip warn">skip — {s.reason}</span> : exclude.has(s.studentId) ? <span className="chip neutral">kept back</span> : s.action}</td></tr>)}
            {!plan.students.length && <tr><td colSpan={5}><Empty text="No active students in this section" /></td></tr>}</tbody></table>
      </Card></div>}
      {confirm && <Confirm title="Confirm promotion" onClose={() => setConfirm(false)} confirmLabel="Promote"
        text="Each included student's current enrolment is closed and a new enrolment is created in the target session. This is recorded in the audit log."
        onConfirm={async () => {
          const r = await api.post('/promotions/commit', { fromSectionId: from, toSectionId: graduate ? null : to, graduate, excludeStudentIds: [...exclude] });
          toast(`Promoted ${r.promoted}, graduated ${r.graduated}, skipped ${r.skipped}`); setPlan(null);
        }} />}
    </>
  );
}

export function AuditPage() {
  const [action, setAction] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const list = usePaged(c => api.get(`/audit${qs({ action, cursor: c })}`), [action]);
  return (
    <>
      <PageHead title="Audit log" sub="Append-only record of sign-ins, changes and restricted-data access. Restricted values are redacted." />
      <div className="toolbar">
        <select className="input" value={action} onChange={e => setAction(e.target.value)} aria-label="Filter by action">
          <option value="">All events</option>
          {['auth.', 'auth.sign_in_failed', 'user.', 'student.', 'student.restricted_viewed', 'staff.', 'admission.', 'school.', 'session.', 'teacher_assignment.', 'import.', 'role.'].map(a => <option key={a} value={a}>{a.endsWith('.') ? `${a}*` : a}</option>)}
        </select>
      </div>
      {list.error ? <ErrorBox error={list.error} /> : <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>IP</th></tr></thead>
        <tbody>{list.rows.map((r: any) => <Fragment key={r.id}>
          <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(open === r.id ? null : r.id)}>
            <td className="small">{fmtDateTime(r.at)}</td><td>{r.actorName ?? <span className="muted">system / public</span>}</td><td><code>{r.action}</code></td>
            <td className="small">{r.entity}{r.entityId ? ` · ${r.entityId.slice(0, 8)}` : ''}</td><td className="small muted">{r.ip ?? ''}</td></tr>
          {open === r.id && <tr key={r.id + 'd'}><td colSpan={5}>
            <div className="grid g2"><div><b className="small">Before</b><pre className="json">{JSON.stringify(r.oldValue, null, 1) ?? '—'}</pre></div>
              <div><b className="small">After</b><pre className="json">{JSON.stringify(r.newValue, null, 1) ?? '—'}</pre></div></div>
            <div className="muted small">Request ID {r.requestId}</div></td></tr>}
        </Fragment>)}</tbody></table>
        {list.loading && <Loading />}
        {list.hasMore && <div className="tbl-foot"><button className="btn" onClick={list.loadMore}>Load more</button></div>}
      </div></div>}
    </>
  );
}

export function OutboxPage() {
  const o = useAsync(() => api.get('/dev/outbox'), []);
  return (
    <>
      <PageHead title="Message outbox (development)" sub="No SMS, WhatsApp or email provider is connected in Phase 1. These are the messages the portal would have sent."
        actions={<button className="btn" onClick={o.reload}><Icon name="i-repeat" size="sm" /> Refresh</button>} />
      {o.loading ? <Loading /> : o.error ? <ErrorBox error={o.error} /> : <div className="card"><table className="tbl">
        <thead><tr><th>When</th><th>Channel</th><th>To</th><th>Event</th><th>Message</th></tr></thead>
        <tbody>{o.data.map((m: any, i: number) => <tr key={i}><td className="small">{fmtDateTime(m.at)}</td><td>{m.channel}</td><td>{m.to}</td><td><code>{m.event}</code></td><td className="small">{m.text}</td></tr>)}</tbody>
      </table>{!o.data.length && <Empty text="No messages yet" icon="i-message" />}</div>}
    </>
  );
}
