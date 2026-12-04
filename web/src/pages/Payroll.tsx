// Payroll (Release 2, separately approved). The accountant keeps salary structures and advances and prepares each month;
// the principal or school admin (not the person who prepared it) approves and marks it paid. Staff see their own payslips.
import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, download } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const R = { textAlign: 'right' as const, whiteSpace: 'nowrap' as const };
const rs = (n?: number | null) => (n == null ? '—' : `Rs ${Math.round(n).toLocaleString('en-PK')}`);
const pkToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
const monthName = (ym: string) => new Date(`${ym}-01T12:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const nextMonthStart = () => { const d = new Date(Date.now() + 5 * 3600_000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10); };

function Kpi({ label, value, sub }: { label: string; value: any; sub?: string }) {
  return <div className="kpi" style={{ cursor: 'default' }}><div className="top">{label}</div><div className="val">{value}</div>{sub && <div className="sub">{sub}</div>}</div>;
}

function Method({ m, last4 }: { m: string; last4?: string | null }) {
  const t = useT();
  return <span>{t(m === 'bank' ? 'Bank' : m === 'cash' ? 'Cash' : 'Cheque')}{m === 'bank' && last4 ? <span className="muted"> ••{last4}</span> : null}</span>;
}

// =================================================================== main page
export function PayrollPage() {
  const t = useT();
  const { can } = useAuth();
  const manager = can('payroll.manage');
  const [params, setParams] = useSearchParams();
  type Tab = 'months' | 'staff' | 'advances' | 'setup';
  const tabs: [Tab, string][] = [['months', t('Months')], ['staff', t('Staff salaries')], ['advances', t('Advances')], ['setup', t('Pay heads & settings')]];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? 'months') as Tab;
  return (
    <div className="page">
      <PageHead title={t('Payroll')} sub={manager ? t('Salaries, advances and the monthly payroll') : t('Check and approve the monthly payroll')} />
      <div className="info" style={{ marginBottom: 12 }}><Icon name="i-lock" /><span>{t('Salary information is confidential. Every bank sheet and register download is recorded in the audit log.')}</span></div>
      <Tabs tabs={tabs} value={tab} onChange={k => setParams(k === 'months' ? {} : { tab: k })} />
      <div style={{ marginTop: 14 }}>
        {tab === 'months' && <MonthsTab />}
        {tab === 'staff' && <StaffTab />}
        {tab === 'advances' && <AdvancesTab />}
        {tab === 'setup' && <SetupTab />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- months
function MonthsTab() {
  const t = useT();
  const { can } = useAuth();
  const nav = useNavigate();
  const runs = useAsync<any[]>(() => api.get('/payroll/runs'), []);
  const [prep, setPrep] = useState(false);
  if (runs.loading && !runs.data) return <Loading />;
  if (runs.error) return <ErrorBox error={runs.error} onRetry={runs.reload} />;
  const thisMonth = pkToday().slice(0, 7);
  const current = runs.data!.find(r => r.month === thisMonth && r.status !== 'cancelled');
  return (
    <Card title={t('Monthly payroll')} pad={false} right={can('payroll.manage') && <button className="btn primary sm" onClick={() => setPrep(true)}><Icon name="i-plus" size="sm" /> {t('Prepare payroll')}</button>}>
      {!current && can('payroll.manage') && <div className="info" style={{ margin: 12 }}><Icon name="i-info" /><span>{t('Payroll for this month has not been prepared yet.')} ({monthName(thisMonth)})</span></div>}
      {!runs.data!.length ? <Empty text={t('No payroll prepared yet.')} icon="i-wallet" /> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{t('Month')}</th><th>{t('Status')}</th><th style={R}>{t('Staff')}</th><th style={R}>{t('Gross')}</th>
            <th style={R}>{t('Net pay')}</th><th>{t('Prepared by')}</th><th>{t('Approved by')}</th><th>{t('Paid on')}</th></tr></thead>
          <tbody>{runs.data!.map(r => (
            <tr key={r.id} style={{ cursor: 'pointer', opacity: r.status === 'cancelled' ? 0.6 : 1 }} onClick={() => nav(`/payroll/${r.id}`)}>
              <td><Link to={`/payroll/${r.id}`}><b>{monthName(r.month)}</b></Link></td><td><StatusChip status={r.status} /></td>
              <td style={R}>{r.staff}</td><td style={R}>{rs(r.gross)}</td><td style={R}><b>{rs(r.net)}</b></td>
              <td>{r.preparedBy}</td><td>{r.approvedBy ?? '—'}</td><td>{fmtDate(r.paymentDate)}</td>
            </tr>))}</tbody>
        </table></div>)}
      {prep && <PrepareModal onClose={() => setPrep(false)} onDone={id => nav(`/payroll/${id}`)} />}
    </Card>
  );
}

function PrepareModal({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ month: pkToday().slice(0, 7) });
  return (
    <Modal title={t('Prepare payroll')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post('/payroll/runs', { month: f.values.month });
        toast(`${t('Payroll prepared')}: ${r.staff} ${t('staff')}`); onDone(r.id);
      })}>{f.busy ? '…' : t('Prepare')}</button></>}>
      <p className="muted small">{t('Payslips are worked out from each person’s salary, unpaid absences in staff attendance, joining date and advance instalments. You can add one-off adjustments before sending it for approval.')}</p>
      <Field label={t('Month')} required error={f.errors.month}><input type="month" {...f.bind('month')} max={pkToday().slice(0, 7)} /></Field>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------------------------- staff salaries
function StaffTab() {
  const t = useT();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const list = useAsync<any[]>(() => api.get(`/payroll/staff${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`), [q]);
  const missing = list.data?.filter(s => s.basic == null).length ?? 0;
  return (
    <Card title={t('Staff salaries')} pad={false} right={<input className="input" style={{ width: 220 }} placeholder={t('Search name or employee no.')} value={q} onChange={e => setQ(e.target.value)} />}>
      {missing > 0 && <div className="info warn" style={{ margin: 12 }}><Icon name="i-alert" /><span>{missing} {t('staff have no salary set and will be left out of payroll.')}</span></div>}
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No staff found.')} /> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{t('Employee no.')}</th><th>{t('Name')}</th><th>{t('Designation')}</th><th style={R}>{t('Basic')}</th>
            <th style={R}>{t('Gross')}</th><th style={R}>{t('Deductions')}</th><th style={R}>{t('Net pay')}</th><th>{t('Paid by')}</th><th>{t('Since')}</th></tr></thead>
          <tbody>{list.data!.map(s => (
            <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(s.id)}>
              <td className="muted">{s.employeeNo}</td><td><b>{s.name}</b>{s.status !== 'active' && <> <StatusChip status={s.status} /></>}{s.advances > 0 && <span className="chip warn" style={{ marginLeft: 6 }}>{t('Advance')}</span>}</td>
              <td>{s.designation}</td>
              {s.basic == null ? <td colSpan={6} className="muted">{t('No salary set')}</td> : <>
                <td style={R}>{rs(s.basic)}</td><td style={R}>{rs(s.gross)}</td><td style={R}>{rs(s.deductions)}</td>
                <td style={R}><b>{rs(s.net)}</b></td><td><Method m={s.paymentMethod} last4={s.accountLast4} /></td><td>{fmtDate(s.effectiveFrom)}</td></>}
            </tr>))}</tbody>
        </table></div>)}
      {open && <SalaryModal staffId={open} onClose={() => setOpen(null)} onSaved={list.reload} />}
    </Card>
  );
}

function SalaryModal({ staffId, onClose, onSaved }: { staffId: string; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const { can } = useAuth();
  const d = useAsync<any>(() => api.get(`/payroll/staff/${staffId}/salary`), [staffId]);
  const [edit, setEdit] = useState(false);
  return (
    <Modal title={d.data ? `${d.data.name} · ${d.data.employeeNo}` : t('Salary')} wide onClose={onClose}
      footer={!edit && can('payroll.manage') && d.data ? <button className="btn primary" onClick={() => setEdit(true)}><Icon name="i-pen" size="sm" /> {d.data.history.length ? t('Change salary') : t('Set salary')}</button> : undefined}>
      {d.loading && !d.data ? <Loading /> : d.error ? <ErrorBox error={d.error} onRetry={d.reload} /> : edit
        ? <StructureForm s={d.data} onCancel={() => setEdit(false)} onSaved={() => { setEdit(false); d.reload(); onSaved(); }} />
        : <>
          <div className="muted small" style={{ marginBottom: 10 }}>{d.data.designation} · {t('Joined')} {fmtDate(d.data.joiningDate)}</div>
          {!d.data.history.length && <Empty text={t('No salary set')} icon="i-wallet" />}
          {d.data.history.map((h: any, i: number) => (
            <div key={h.id} className="card" style={{ padding: 12, marginBottom: 10, opacity: i ? 0.75 : 1 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <b>{i === 0 ? t('Current salary') : t('Earlier')} · {t('from')} {fmtDate(h.effectiveFrom)}</b>
                <span className="muted small">{h.createdBy} · {fmtDateTime(h.createdAt)}</span>
              </div>
              <table className="tbl" style={{ marginTop: 6 }}><tbody>
                <tr><td>{t('Basic pay')}</td><td style={R}>{rs(h.basic)}</td></tr>
                {h.lines.map((l: any) => <tr key={l.headId}><td>{t(l.name)}{l.percent ? <span className="muted"> ({l.percent}% {t('of basic')})</span> : null}{l.kind === 'deduction' && <span className="muted"> · {t('deduction')}</span>}</td>
                  <td style={{ ...R, color: l.kind === 'deduction' ? 'var(--danger)' : undefined }}>{l.kind === 'deduction' ? '−' : ''}{rs(l.amount ?? (h.basic * l.percent) / 100)}</td></tr>)}
                <tr><td><b>{t('Net pay')}</b> <span className="muted small">({t('Gross')} {rs(h.gross)})</span></td><td style={R}><b>{rs(h.net)}</b></td></tr>
              </tbody></table>
              <div className="small" style={{ marginTop: 6 }}>{t('Paid by')}: <Method m={h.paymentMethod} last4={h.accountLast4} />{h.bankName ? ` · ${h.bankName}` : ''}{h.accountTitle ? ` · ${h.accountTitle}` : ''}{h.note ? <span className="muted"> · {h.note}</span> : null}</div>
            </div>))}
          {d.data.advances.length > 0 && <>
            <h4 style={{ margin: '14px 0 6px' }}>{t('Advances')}</h4>
            <table className="tbl"><tbody>{d.data.advances.map((a: any) => <tr key={a.id}><td>{fmtDate(a.givenOn)} · {a.reason}</td><td>{rs(a.recovered)} / {rs(a.amount)}</td><td><StatusChip status={a.status} /></td></tr>)}</tbody></table>
          </>}
        </>}
    </Modal>
  );
}

function StructureForm({ s, onCancel, onSaved }: { s: any; onCancel: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const heads = useAsync<any[]>(() => api.get('/payroll/heads'), []);
  const cur = s.history[0];
  const f = useForm({
    effectiveFrom: cur ? nextMonthStart() : (s.joiningDate && s.joiningDate > '2000-01-01' ? s.joiningDate : pkToday()),
    basic: cur ? String(cur.basic) : '', paymentMethod: cur?.paymentMethod ?? 'bank', bankName: cur?.bankName ?? '', accountTitle: cur?.accountTitle ?? s.name, accountNo: '', note: '',
  });
  const [lines, setLines] = useState<{ headId: string; mode: 'amount' | 'percent'; value: string }[]>(
    (cur?.lines ?? []).map((l: any) => ({ headId: l.headId, mode: l.percent ? 'percent' : 'amount', value: String(l.percent ?? l.amount) })));
  const usable = (heads.data ?? []).filter(h => !h.system && h.active);
  const setLine = (i: number, k: string, v: string) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const basic = Number(f.values.basic) || 0;
  const amt = (l: any) => (l.mode === 'percent' ? basic * Number(l.value || 0) / 100 : Number(l.value || 0));
  const kind = (id: string) => usable.find(h => h.id === id)?.kind;
  const gross = basic + lines.filter(l => kind(l.headId) === 'earning').reduce((n, l) => n + amt(l), 0);
  const ded = lines.filter(l => kind(l.headId) === 'deduction').reduce((n, l) => n + amt(l), 0);
  return (
    <div>
      {cur && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-info" /><span>{t('A change starts from the date you choose. Earlier months keep the old salary; approved months cannot be changed.')}</span></div>}
      <div className="form-grid">
        <Field label={t('Starts from')} required error={f.errors.effectiveFrom}><input type="date" {...f.bind('effectiveFrom')} /></Field>
        <Field label={t('Basic pay (Rs a month)')} required error={f.errors.basic}><input type="number" min={0} step={500} {...f.bind('basic')} /></Field>
        <Field label={t('Paid by')} error={f.errors.paymentMethod}><select {...f.bind('paymentMethod')}>
          <option value="bank">{t('Bank')}</option><option value="cash">{t('Cash')}</option><option value="cheque">{t('Cheque')}</option></select></Field>
        {f.values.paymentMethod === 'bank' && <>
          <Field label={t('Bank')} required error={f.errors.bankName}><input {...f.bind('bankName')} maxLength={80} placeholder="Meezan Bank" /></Field>
          <Field label={t('Account title')} error={f.errors.accountTitle}><input {...f.bind('accountTitle')} maxLength={120} /></Field>
          <Field label={t('Account no. / IBAN')} required={!cur?.accountLast4} error={f.errors.accountNo}
            hint={cur?.accountLast4 ? `${t('Leave empty to keep the account ending')} ${cur.accountLast4}` : t('Stored encrypted; only the last 4 digits are shown.')}>
            <input {...f.bind('accountNo')} maxLength={34} autoComplete="off" placeholder="PK36MEZN0000000000000000" /></Field>
        </>}
      </div>
      <h4 style={{ margin: '14px 0 6px' }}>{t('Allowances and deductions')}</h4>
      {f.errors.lines && <div className="hint" style={{ color: 'var(--danger)' }}>{f.errors.lines}</div>}
      <table className="tbl"><tbody>
        {lines.map((l, i) => (
          <tr key={i}>
            <td><select className="input" value={l.headId} onChange={e => setLine(i, 'headId', e.target.value)} aria-label={t('Pay head')}>
              <option value="">{t('Choose')}</option>
              {usable.map(h => <option key={h.id} value={h.id} disabled={lines.some((x, j) => j !== i && x.headId === h.id)}>{t(h.name)} ({t(h.kind)})</option>)}</select></td>
            <td><select className="input" value={l.mode} onChange={e => setLine(i, 'mode', e.target.value)} aria-label={t('Amount or percentage')}>
              <option value="amount">{t('Fixed Rs')}</option><option value="percent">{t('% of basic')}</option></select></td>
            <td><input className="input" type="number" min={0} value={l.value} onChange={e => setLine(i, 'value', e.target.value)} aria-label={t('Value')} style={{ width: 110 }} /></td>
            <td style={{ ...R, color: kind(l.headId) === 'deduction' ? 'var(--danger)' : undefined }}>{kind(l.headId) === 'deduction' ? '−' : ''}{rs(amt(l))}</td>
            <td><button className="btn ghost sm" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))} aria-label={t('Remove')}><Icon name="i-x" size="sm" /></button></td>
          </tr>))}
      </tbody></table>
      <button className="btn sm" style={{ marginTop: 6 }} onClick={() => setLines(ls => [...ls, { headId: '', mode: 'amount', value: '' }])}><Icon name="i-plus" size="sm" /> {t('Add line')}</button>
      <div className="row" style={{ gap: 18, marginTop: 12, flexWrap: 'wrap' }}>
        <span>{t('Gross')}: <b>{rs(gross)}</b></span><span>{t('Deductions')}: <b>{rs(ded)}</b></span><span>{t('Net pay')}: <b>{rs(gross - ded)}</b></span>
      </div>
      <Field label={t('Note')} full><input {...f.bind('note')} maxLength={300} placeholder={t('For example: Annual increment')} /></Field>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      <div className="row" style={{ gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
        <button className="btn" onClick={onCancel}>{t('Cancel')}</button>
        <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
          const v = f.values;
          await api.put(`/payroll/staff/${s.id}/salary`, {
            effectiveFrom: v.effectiveFrom, basic: Number(v.basic), paymentMethod: v.paymentMethod, bankName: v.bankName || null, accountTitle: v.accountTitle || null,
            accountNo: v.accountNo || null, note: v.note || null,
            lines: lines.filter(l => l.headId).map(l => (l.mode === 'percent' ? { headId: l.headId, percent: Number(l.value) } : { headId: l.headId, amount: Number(l.value) })),
          });
          toast(t('Salary saved')); onSaved();
        })}>{f.busy ? '…' : t('Save salary')}</button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- advances
function AdvancesTab() {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const [status, setStatus] = useState('active');
  const list = useAsync<any[]>(() => api.get(`/payroll/advances${status ? `?status=${status}` : ''}`), [status]);
  const [add, setAdd] = useState(false);
  const [cancel, setCancel] = useState<any>(null);
  const [reason, setReason] = useState('');
  return (
    <Card title={t('Salary advances')} pad={false} right={<div className="row" style={{ gap: 8 }}>
      <select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label={t('Status')}>
        <option value="active">{t('Being recovered')}</option><option value="recovered">{t('Recovered')}</option><option value="cancelled">{t('Cancelled')}</option><option value="">{t('All')}</option></select>
      {can('payroll.manage') && <button className="btn primary sm" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('Give advance')}</button>}</div>}>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No advances.')} icon="i-wallet" /> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{t('Staff')}</th><th>{t('Given on')}</th><th>{t('Reason')}</th><th style={R}>{t('Amount')}</th><th style={R}>{t('Monthly instalment')}</th>
            <th style={R}>{t('Recovered')}</th><th>{t('From')}</th><th>{t('Status')}</th><th></th></tr></thead>
          <tbody>{list.data!.map(a => (
            <tr key={a.id}><td><b>{a.staff}</b> <span className="muted small">{a.employeeNo}</span></td><td>{fmtDate(a.givenOn)}</td><td>{a.reason}</td>
              <td style={R}>{rs(a.amount)}</td><td style={R}>{rs(a.instalment)}</td><td style={R}>{rs(a.recovered)}</td>
              <td>{monthName(a.startMonth)}</td><td><StatusChip status={a.status} /></td>
              <td>{a.status === 'active' && can('payroll.manage') && <button className="btn ghost sm" onClick={() => { setReason(''); setCancel(a); }}>{t('Cancel')}</button>}</td></tr>))}</tbody>
        </table></div>)}
      {add && <AdvanceModal onClose={() => setAdd(false)} onSaved={() => { setAdd(false); list.reload(); }} />}
      {cancel && <Confirm title={t('Cancel advance')} danger confirmLabel={t('Cancel advance')} onClose={() => setCancel(null)}
        text={`${cancel.staff}: ${t('no further instalments will be deducted.')} ${t('Recovered so far')} ${rs(cancel.recovered)}.`}
        onConfirm={async () => { await api.post(`/payroll/advances/${cancel.id}/cancel`, { reason }); toast(t('Advance cancelled')); list.reload(); }}>
        <Field label={t('Reason')} required><input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
      </Confirm>}
    </Card>
  );
}

function AdvanceModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const staff = useAsync<any[]>(() => api.get('/payroll/staff'), []);
  const f = useForm({ staffId: '', amount: '', instalment: '', givenOn: pkToday(), startMonth: nextMonthStart().slice(0, 7), reason: '' });
  const months = Number(f.values.amount) && Number(f.values.instalment) ? Math.ceil(Number(f.values.amount) / Number(f.values.instalment)) : 0;
  return (
    <Modal title={t('Give advance')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values;
        await api.post('/payroll/advances', { ...v, amount: Number(v.amount), instalment: Number(v.instalment) });
        toast(t('Advance recorded')); onSaved();
      })}>{f.busy ? '…' : t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Staff')} required full error={f.errors.staffId}><select {...f.bind('staffId')}>
          <option value="">{t('Choose')}</option>{staff.data?.map(s => <option key={s.id} value={s.id}>{s.name} · {s.employeeNo}</option>)}</select></Field>
        <Field label={t('Amount (Rs)')} required error={f.errors.amount}><input type="number" min={1} {...f.bind('amount')} /></Field>
        <Field label={t('Monthly instalment (Rs)')} required error={f.errors.instalment} hint={months ? `${months} ${t('months')}` : undefined}><input type="number" min={1} {...f.bind('instalment')} /></Field>
        <Field label={t('Given on')} required error={f.errors.givenOn}><input type="date" {...f.bind('givenOn')} /></Field>
        <Field label={t('Recover from')} required error={f.errors.startMonth}><input type="month" {...f.bind('startMonth')} /></Field>
        <Field label={t('Reason')} required full error={f.errors.reason}><input {...f.bind('reason')} maxLength={300} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------------------------- heads & settings
function SetupTab() {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const manager = can('payroll.manage');
  const heads = useAsync<any[]>(() => api.get('/payroll/heads'), []);
  const settings = useAsync<any>(() => api.get('/payroll/settings'), []);
  const [add, setAdd] = useState(false);
  const toggle = async (h: any) => {
    try { await api.patch(`/payroll/heads/${h.id}`, { active: !h.active }); heads.reload(); } catch (e) { toast(errorText(e)); }
  };
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr)', gap: 16, alignItems: 'start' }}>
      <Card title={t('Pay heads')} pad={false} right={manager && <button className="btn sm" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('Add pay head')}</button>}>
        {heads.loading && !heads.data ? <Loading /> : heads.error ? <ErrorBox error={heads.error} onRetry={heads.reload} /> : (
          <table className="tbl"><thead><tr><th>{t('Code')}</th><th>{t('Name')}</th><th>{t('Type')}</th><th>{t('Status')}</th><th></th></tr></thead>
            <tbody>{heads.data!.map(h => (
              <tr key={h.id} style={{ opacity: h.active ? 1 : 0.6 }}><td className="muted">{h.code}</td><td>{t(h.name)}{h.system && <span className="muted small"> · {t('worked out by payroll')}</span>}</td>
                <td>{t(h.kind)}</td><td><StatusChip status={h.active ? 'active' : 'deactivated'} /></td>
                <td>{manager && !h.system && <button className="btn ghost sm" onClick={() => toggle(h)}>{h.active ? t('Deactivate') : t('Activate')}</button>}</td></tr>))}</tbody></table>)}
      </Card>
      <Card title={t('How pay is worked out')}>
        {settings.loading && !settings.data ? <Loading /> : settings.error ? <ErrorBox error={settings.error} /> : <SettingsForm s={settings.data} readOnly={!manager} onSaved={settings.reload} />}
      </Card>
      {add && <HeadModal onClose={() => setAdd(false)} onSaved={() => { setAdd(false); heads.reload(); }} />}
    </div>
  );
}

function SettingsForm({ s, readOnly, onSaved }: { s: any; readOnly: boolean; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ perDayDivisor: String(s.perDayDivisor), deductAbsence: s.deductAbsence, halfDayAsHalf: s.halfDayAsHalf });
  return (
    <div>
      <label className="row" style={{ gap: 8, marginBottom: 10 }}><input type="checkbox" checked={f.values.deductAbsence} disabled={readOnly} onChange={e => f.set('deductAbsence', e.target.checked)} />
        {t('Deduct pay for absences without approved leave')}</label>
      <label className="row" style={{ gap: 8, marginBottom: 10 }}><input type="checkbox" checked={f.values.halfDayAsHalf} disabled={readOnly || !f.values.deductAbsence} onChange={e => f.set('halfDayAsHalf', e.target.checked)} />
        {t('A half day counts as half an unpaid day')}</label>
      <Field label={t('Daily rate = monthly gross ÷')} error={f.errors.perDayDivisor} hint={t('30 is a calendar month; 26 counts working days only.')}>
        <select {...f.bind('perDayDivisor')} disabled={readOnly}>{[26, 30, 31].map(n => <option key={n} value={n}>{n}</option>)}</select></Field>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      {!readOnly && <button className="btn primary sm" style={{ marginTop: 10 }} disabled={f.busy} onClick={() => f.submit(async () => {
        await api.put('/payroll/settings', { ...f.values, perDayDivisor: Number(f.values.perDayDivisor) }); toast(t('Settings saved')); onSaved();
      })}>{t('Save')}</button>}
    </div>
  );
}

function HeadModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ code: '', name: '', kind: 'earning' });
  return (
    <Modal title={t('Add pay head')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => { await api.post('/payroll/heads', f.values); toast(t('Pay head added')); onSaved(); })}>{t('Add')}</button></>}>
      <div className="form-grid">
        <Field label={t('Name')} required error={f.errors.name}><input {...f.bind('name')} maxLength={60} placeholder={t('For example: Science lab allowance')} /></Field>
        <Field label={t('Code')} required error={f.errors.code} hint={t('Capital letters, digits and _')}><input {...f.bind('code')} maxLength={20} placeholder="LAB_ALLOW" /></Field>
        <Field label={t('Type')} error={f.errors.kind}><select {...f.bind('kind')}><option value="earning">{t('earning')}</option><option value="deduction">{t('deduction')}</option></select></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== one month
export function PayrollRunPage() {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const { id } = useParams();
  const d = useAsync<any>(() => api.get(`/payroll/runs/${id}`), [id]);
  const [slip, setSlip] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | 'submit' | 'approve' | 'reopen' | 'cancel' | 'pay' | 'recalc'>(null);
  const [reason, setReason] = useState('');
  const [pay, setPay] = useState({ paymentDate: pkToday(), reference: '' });
  if (d.loading && !d.data) return <div className="page"><Loading /></div>;
  if (d.error || !d.data) return <div className="page"><ErrorBox error={d.error} onRetry={d.reload} /></div>;
  const r = d.data;
  const manager = can('payroll.manage'), approver = can('payroll.approve');
  const act = async (path: string, body?: any, msg?: string) => { const x = await api.post(`/payroll/runs/${r.id}/${path}`, body); if (msg) toast(msg); d.reload(); return x; };
  const file = (kind: string) => download(`/payroll/runs/${r.id}/${kind}.csv`, `payroll-${kind}-${r.month}.csv`).catch(e => toast(errorText(e)));
  return (
    <div className="page">
      <PageHead title={`${t('Payroll')} · ${r.label}`} crumbs={<Link to="/payroll">{t('Payroll')}</Link>}
        sub={<><StatusChip status={r.status} /> {t('Prepared by')} {r.preparedBy} · {fmtDateTime(r.preparedAt)}{r.approvedBy ? ` · ${t('Approved by')} ${r.approvedBy}` : ''}{r.paymentDate ? ` · ${t('Paid on')} ${fmtDate(r.paymentDate)}${r.paymentRef ? ` (${r.paymentRef})` : ''}` : ''}</>}
        actions={<>
          {['approved', 'paid'].includes(r.status) && <><button className="btn" onClick={() => file('bank')}><Icon name="i-download" size="sm" /> {t('Bank sheet')}</button></>}
          <button className="btn" onClick={() => file('register')}><Icon name="i-download" size="sm" /> {t('Register')}</button>
          {r.status === 'draft' && manager && <>
            <button className="btn" onClick={() => setConfirm('recalc')}><Icon name="i-repeat" size="sm" /> {t('Recalculate')}</button>
            <button className="btn" onClick={() => { setReason(''); setConfirm('cancel'); }}>{t('Cancel')}</button>
            {r.mine && <button className="btn primary" onClick={() => setConfirm('submit')}><Icon name="i-send" size="sm" /> {t('Send for approval')}</button>}</>}
          {r.status === 'draft' && approver && !r.mine && <button className="btn primary" onClick={() => setConfirm('approve')}><Icon name="i-check" size="sm" /> {t('Approve')}</button>}
          {r.status === 'approved' && approver && <>
            <button className="btn" onClick={() => { setReason(''); setConfirm('reopen'); }}>{t('Send back')}</button>
            <button className="btn primary" onClick={() => setConfirm('pay')}><Icon name="i-wallet" size="sm" /> {t('Mark paid')}</button></>}
        </>} />
      {r.status === 'draft' && r.mine && approver && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-info" /><span>{t('You prepared this payroll, so someone else must approve it.')}</span></div>}
      {r.note && r.status === 'draft' && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span>{t('Sent back')}: {r.note}</span></div>}
      {r.missing.length > 0 && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span>{t('No salary set, left out')}: {r.missing.map((m: any) => m.name).join(', ')}</span></div>}
      {r.negative.length > 0 && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span>{t('Negative net pay — fix before approval')}: {r.negative.join(', ')}</span></div>}
      <div className="grid g4">
        <Kpi label={t('Staff')} value={r.totals.staff} sub={r.byMethod.map((m: any) => `${t(m.method === 'bank' ? 'Bank' : m.method === 'cash' ? 'Cash' : 'Cheque')} ${m.staff}`).join(' · ')} />
        <Kpi label={t('Gross')} value={rs(r.totals.gross)} />
        <Kpi label={t('Deductions')} value={rs(r.totals.deductions)} />
        <Kpi label={t('Net pay')} value={rs(r.totals.net)} sub={r.byMethod.map((m: any) => `${t(m.method === 'bank' ? 'Bank' : m.method === 'cash' ? 'Cash' : 'Cheque')} ${rs(m.net)}`).join(' · ')} />
      </div>
      <div style={{ marginTop: 14 }}><Card title={t('Payslips')} pad={false}>
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{t('Slip no.')}</th><th>{t('Name')}</th><th>{t('Designation')}</th><th style={R}>{t('Days')}</th><th style={R}>{t('Unpaid days')}</th>
            <th style={R}>{t('Gross')}</th><th style={R}>{t('Deductions')}</th><th style={R}>{t('Net pay')}</th><th>{t('Paid by')}</th></tr></thead>
          <tbody>{r.slips.map((s: any) => (
            <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => setSlip(s.id)}>
              <td className="muted" style={{ whiteSpace: 'nowrap' }}>{s.slipNo}</td><td><b>{s.name}</b>{s.adjusted && <span className="chip" style={{ marginLeft: 6 }}>{t('adjusted')}</span>}</td><td>{s.designation}</td>
              <td style={R}>{s.daysPayable < s.daysInMonth ? `${s.daysPayable} / ${s.daysInMonth}` : s.daysInMonth}</td>
              <td style={{ ...R, color: s.unpaidDays ? 'var(--danger)' : undefined }}>{s.unpaidDays || '—'}</td>
              <td style={R}>{rs(s.gross)}</td><td style={R}>{rs(s.deductions)}</td>
              <td style={{ ...R, color: s.net < 0 ? 'var(--danger)' : undefined }}><b>{rs(s.net)}</b></td><td><Method m={s.paymentMethod} last4={s.accountLast4} /></td>
            </tr>))}</tbody>
        </table></div>
      </Card></div>
      {slip && <SlipModal id={slip} editable={r.status === 'draft' && manager} onClose={() => setSlip(null)} onChanged={d.reload} />}
      {confirm === 'recalc' && <Confirm title={t('Recalculate payroll')} confirmLabel={t('Recalculate')} onClose={() => setConfirm(null)}
        text={t('Payslips are worked out again from current salaries, attendance and advances. Manual adjustments are kept. You become the preparer.')}
        onConfirm={async () => { const x = await act('recalculate'); toast(`${t('Recalculated')}: ${x.staff} ${t('staff')}`); }} />}
      {confirm === 'submit' && <Confirm title={t('Send for approval')} confirmLabel={t('Send')} onClose={() => setConfirm(null)}
        text={t('The principal and school admin are told that this payroll is ready to check.')}
        onConfirm={async () => { const x = await act('submit'); toast(`${t('Sent to')} ${x.told} ${t('approvers')}`); }} />}
      {confirm === 'approve' && <Confirm title={t('Approve payroll')} confirmLabel={t('Approve')} onClose={() => setConfirm(null)}
        text={`${r.label}: ${r.totals.staff} ${t('staff')}, ${t('net pay')} ${rs(r.totals.net)}. ${t('After approval the bank sheet can be downloaded and the payroll marked paid.')}`}
        onConfirm={() => act('approve', undefined, t('Payroll approved'))} />}
      {confirm === 'reopen' && <Confirm title={t('Send back')} confirmLabel={t('Send back')} onClose={() => setConfirm(null)}
        text={t('The payroll goes back to draft so it can be corrected and approved again.')}
        onConfirm={() => act('reopen', { reason }, t('Sent back to draft'))}>
        <Field label={t('What needs correcting')} required><textarea className="input" rows={2} value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
      </Confirm>}
      {confirm === 'cancel' && <Confirm title={t('Cancel payroll')} danger confirmLabel={t('Cancel payroll')} onClose={() => setConfirm(null)}
        text={t('The draft is cancelled and the month can be prepared again.')}
        onConfirm={() => act('cancel', { reason }, t('Payroll cancelled'))}>
        <Field label={t('Reason')} required><input className="input" value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
      </Confirm>}
      {confirm === 'pay' && <Confirm title={t('Mark paid')} confirmLabel={t('Mark paid')} onClose={() => setConfirm(null)}
        text={t('Advance instalments are recorded as recovered and staff can see their payslips. This cannot be undone.')}
        onConfirm={() => act('pay', { paymentDate: pay.paymentDate, reference: pay.reference || null }, t('Payroll marked paid'))}>
        <div className="form-grid">
          <Field label={t('Payment date')} required><input type="date" className="input" value={pay.paymentDate} onChange={e => setPay({ ...pay, paymentDate: e.target.value })} /></Field>
          <Field label={t('Bank reference')}><input className="input" value={pay.reference} onChange={e => setPay({ ...pay, reference: e.target.value })} maxLength={120} /></Field>
        </div>
      </Confirm>}
    </div>
  );
}

// ------------------------------------------------------------------- payslip
function SlipModal({ id, editable, onClose, onChanged }: { id: string; editable?: boolean; onClose: () => void; onChanged?: () => void }) {
  const t = useT();
  const toast = useToast();
  const d = useAsync<any>(() => api.get(`/payroll/slips/${id}`), [id]);
  const heads = useAsync<any[]>(() => (editable ? api.get('/payroll/heads') : Promise.resolve([])), [editable]);
  const f = useForm({ headId: '', amount: '', note: '' });
  const changed = () => { d.reload(); onChanged?.(); };
  const remove = async (lineId: string) => { try { await api.post(`/payroll/adjustments/${lineId}/remove`); changed(); } catch (e) { toast(errorText(e)); } };
  const s = d.data;
  const Lines = ({ kind }: { kind: string }) => (
    <table className="tbl"><tbody>
      {s.lines.filter((l: any) => l.kind === kind).map((l: any) => (
        <tr key={l.id}><td>{t(l.name)}{l.note && <div className="muted small">{l.note}{l.source === 'adjustment' && l.addedBy ? ` · ${l.addedBy}` : ''}</div>}</td>
          <td style={R}>{rs(l.amount)}{editable && l.source === 'adjustment' && <button className="btn ghost sm" onClick={() => remove(l.id)} aria-label={t('Remove')}><Icon name="i-x" size="sm" /></button>}</td></tr>))}
      <tr><td><b>{kind === 'earning' ? t('Total earnings') : t('Total deductions')}</b></td><td style={R}><b>{rs(kind === 'earning' ? s.gross : s.deductions)}</b></td></tr>
    </tbody></table>);
  return (
    <Modal title={s ? `${t('Payslip')} · ${s.label}` : t('Payslip')} wide onClose={onClose}
      footer={s && <button className="btn" onClick={() => download(`/payroll/slips/${id}/pdf`, `payslip-${s.slipNo}.pdf`).catch(e => toast(errorText(e)))}><Icon name="i-download" size="sm" /> PDF</button>}>
      {d.loading && !s ? <Loading /> : d.error || !s ? <ErrorBox error={d.error} /> : <>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
          <div><b>{s.name}</b> · {s.employeeNo}<div className="muted small">{s.designation}{s.department ? ` · ${s.department}` : ''} · {s.slipNo}</div></div>
          <div className="small" style={R}>{t('Days payable')} {s.daysPayable} / {s.daysInMonth}{s.unpaidDays ? <> · <span style={{ color: 'var(--danger)' }}>{t('Unpaid days')} {s.unpaidDays}</span></> : null}
            <div className="muted"><Method m={s.paymentMethod} last4={s.accountLast4} />{s.bankName ? ` · ${s.bankName}` : ''}{s.paymentDate ? ` · ${fmtDate(s.paymentDate)}` : ''}</div></div>
        </div>
        <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gap: 14 }}>
          <div><h4 style={{ margin: '0 0 6px' }}>{t('Earnings')}</h4><Lines kind="earning" /></div>
          <div><h4 style={{ margin: '0 0 6px' }}>{t('Deductions')}</h4><Lines kind="deduction" /></div>
        </div>
        <div className="kpi" style={{ marginTop: 12, cursor: 'default' }}><div className="top">{t('Net pay')}</div><div className="val">{rs(s.net)}</div></div>
        {editable && <div style={{ marginTop: 14 }}>
          <h4 style={{ margin: '0 0 6px' }}>{t('One-off adjustment')}</h4>
          <div className="form-grid">
            <Field label={t('Pay head')} required error={f.errors.headId}><select {...f.bind('headId')}><option value="">{t('Choose')}</option>
              {(heads.data ?? []).filter(h => !h.system && h.active).map(h => <option key={h.id} value={h.id}>{t(h.name)} ({t(h.kind)})</option>)}</select></Field>
            <Field label={t('Amount (Rs)')} required error={f.errors.amount}><input type="number" min={1} {...f.bind('amount')} /></Field>
            <Field label={t('Note')} required full error={f.errors.note}><input {...f.bind('note')} maxLength={200} placeholder={t('For example: Exam invigilation')} /></Field>
          </div>
          {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
          <button className="btn sm primary" disabled={f.busy} onClick={() => f.submit(async () => {
            await api.post(`/payroll/slips/${id}/adjustments`, { ...f.values, amount: Number(f.values.amount) });
            f.setValues({ headId: '', amount: '', note: '' }); toast(t('Adjustment added')); changed();
          })}>{t('Add adjustment')}</button>
        </div>}
      </>}
    </Modal>
  );
}

// =================================================================== staff: my payslips
export function MyPayslipsPage() {
  const t = useT();
  const list = useAsync<any[]>(() => api.get('/payroll/my'), []);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="page">
      <PageHead title={t('My payslips')} sub={t('Your payslips appear here once the month’s salary is paid')} />
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length
        ? <Empty text={t('No payslips yet.')} icon="i-wallet" /> : (
          <Card pad={false}><div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>{t('Month')}</th><th>{t('Paid on')}</th><th style={R}>{t('Gross')}</th><th style={R}>{t('Deductions')}</th>
              <th style={R}>{t('Net pay')}</th><th>{t('Paid by')}</th></tr></thead>
            <tbody>{list.data!.map(s => (
              <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(s.id)}>
                <td><b>{monthName(s.month)}</b> <span className="muted small">{s.slipNo}</span></td><td>{fmtDate(s.paymentDate)}</td>
                <td style={R}>{rs(s.gross)}</td><td style={R}>{rs(s.deductions)}</td><td style={R}><b>{rs(s.net)}</b></td>
                <td><Method m={s.paymentMethod} /></td></tr>))}</tbody>
          </table></div></Card>)}
      {open && <SlipModal id={open} onClose={() => setOpen(null)} />}
    </div>
  );
}
