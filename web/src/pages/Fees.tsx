import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, download, openFile, qs, request, uploadFile } from '../api';
import { useAuth } from '../auth';
import { localToday } from '../lookups';
import { Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, Tabs, useAsync, useForm, useToast, errorText } from '../ui';

export const rs = (v: any) => {
  const n = Number(typeof v === 'object' && v ? v.amount : v ?? 0);
  return `Rs ${n.toLocaleString('en-PK', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
};
const INV_CHIP: Record<string, string> = { paid: 'ok', issued: '', partially_paid: 'warn', overdue: 'bad', cancelled: 'neutral', refunded: 'neutral', draft: 'neutral' };
export const invChip = (s: string) => <span className={`chip ${INV_CHIP[s] ?? 'neutral'}`} style={INV_CHIP[s] === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{s.replace(/_/g, ' ')}</span>;
const TX_CHIP: Record<string, string> = { succeeded: 'ok', pending: 'warn', failed: 'bad', reversed: 'bad', refunded: 'neutral' };
const txChip = (s: string) => <span className={`chip ${TX_CHIP[s] ?? 'neutral'}`} style={TX_CHIP[s] === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{s}</span>;
const monthLabel = (p: string) => new Date(p + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const dl = (path: string, name: string, toast: (m: string, k?: 'ok' | 'bad') => void) => download(path, name).catch(e => toast(errorText(e), 'bad'));
const METHODS: [string, string][] = [['card', 'Debit / credit card'], ['jazzcash', 'JazzCash'], ['easypaisa', 'Easypaisa'], ['raast', 'Raast'], ['bank_account', 'Bank account'], ['bank_challan', 'Bank challan (paid at branch)'], ['cash', 'Cash at school'], ['other', 'Other']];

// =================================================================== page
export function FeesPage() {
  const { me } = useAuth();
  const family = me!.activeRole === 'parent' || me!.activeRole === 'student';
  return family ? <FamilyFees /> : <StaffFees />;
}

// ----------------------------------------------------------- family view
function FamilyFees() {
  const { me, can } = useAuth();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const canPay = can('fees.pay');
  const list = useAsync<any[]>(() => api.get('/guardians/me/invoices'), []);
  const disputes = useAsync<any[]>(() => (canPay ? api.get('/payment-disputes') : Promise.resolve([])), []);
  const [child, setChild] = useState(sp.get('student') ?? '');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [detail, setDetail] = useState<string | null>(null);
  const [dispute, setDispute] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const kids = me!.linkedStudents ?? [];

  useEffect(() => {
    const inv = sp.get('invoice');
    if (inv && list.data) { const i = list.data.find(x => x.id === inv); if (i) setDispute(i); }
  }, [list.data, sp]);

  const rows = (list.data ?? []).filter(i => !child || i.studentId === child);
  const open = rows.filter(i => Number(i.balance) > 0 && !['cancelled', 'refunded'].includes(i.status));
  // Default selection: everything outstanding
  useEffect(() => { if (list.data) setSel(new Set(list.data.filter(i => Number(i.balance) > 0 && !['cancelled', 'refunded'].includes(i.status)).map(i => i.id))); }, [list.data]);
  const selected = open.filter(i => sel.has(i.id));
  const total = selected.reduce((n, i) => n + Number(i.balance), 0);
  const pending = (disputes.data ?? []).filter(d => ['open', 'in_review'].includes(d.status));

  const pay = async () => {
    setBusy(true);
    try {
      const r = await api.post('/payments/checkout', { invoiceIds: selected.map(i => i.id), returnUrl: `${location.origin}/fees/payment` }, { idempotent: true });
      location.assign(r.checkoutUrl);
    } catch (e) { toast(errorText(e), 'bad'); setBusy(false); }
  };

  return (
    <>
      <PageHead title="Fees" sub="Vouchers for your children. Pay online in one go, or download the bank challan and pay at any branch." />
      {kids.length > 1 && <div className="filterchips" style={{ marginBottom: 12 }}>
        <button className={`fchip ${!child ? 'on' : ''}`} onClick={() => setChild('')}>All children</button>
        {kids.map(k => <button key={k.id} className={`fchip ${child === k.id ? 'on' : ''}`} onClick={() => setChild(k.id)}>{k.fullName}</button>)}
      </div>}
      {pending.map(d => <div key={d.id} className="info" style={{ marginBottom: 10 }}><Icon name="i-clock" />
        <span>Ticket <b>{d.ticketNo}</b> for voucher {d.voucherNo} is {d.status === 'open' ? 'with the accounts office' : 'being checked'} — reply by {fmtDateTime(d.dueBy)}.</span></div>)}
      {list.loading ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : rows.length === 0 ? <Empty text="No fee vouchers yet." icon="i-wallet" /> : (
        <>
          {canPay && open.length > 0 && <div className="card" style={{ marginBottom: 14 }}><div className="card-b row">
            <div><div className="muted small">Selected to pay</div><b style={{ fontSize: 22 }}>{rs(total)}</b> <span className="muted small">· {selected.length} voucher(s)</span></div>
            <button className="btn primary right" disabled={!selected.length || busy} onClick={pay}><Icon name="i-card" size="sm" /> {busy ? 'Opening payment page…' : 'Pay online'}</button>
          </div></div>}
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr>{canPay && <th style={{ width: 32 }}></th>}<th>Voucher</th><th>Child</th><th>Month</th><th>Due</th><th>Status</th><th style={{ textAlign: 'right' }}>Balance</th><th></th></tr></thead>
            <tbody>{rows.map(i => {
              const payable = Number(i.balance) > 0 && !['cancelled', 'refunded'].includes(i.status);
              const openTicket = pending.find(d => d.invoiceId === i.id);
              return <tr key={i.id}>
                {canPay && <td>{payable && <input type="checkbox" aria-label={`Select ${i.voucherNo}`} checked={sel.has(i.id)} onChange={e => setSel(s => { const n = new Set(s); e.target.checked ? n.add(i.id) : n.delete(i.id); return n; })} />}</td>}
                <td><button className="link" onClick={() => setDetail(i.id)}>{i.voucherNo}</button></td>
                <td>{i.studentName}<div className="muted small">{i.classSection}</div></td>
                <td>{monthLabel(i.periodLabel)}</td><td>{fmtDate(i.dueDate)}</td><td>{invChip(i.status)}</td>
                <td style={{ textAlign: 'right' }}><b>{rs(i.balance)}</b>{Number(i.fine) > 0 && <div className="muted small">incl. fine {rs(i.fine)}</div>}</td>
                <td><div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm" onClick={() => dl(`/invoices/${i.id}/challan.pdf`, `${i.voucherNo}.pdf`, toast)}><Icon name="i-download" size="sm" /> Challan</button>
                  {canPay && payable && !openTicket && <button className="btn sm ghost" onClick={() => setDispute(i)}>Already paid?</button>}
                </div></td>
              </tr>;
            })}</tbody>
          </table></div></div>
          {canPay && <p className="muted small" style={{ marginTop: 10 }}>Paid at the bank or through an app and it still shows unpaid? Use <b>Already paid?</b> on the voucher and attach the slip — the accounts office replies within one working day.</p>}
        </>
      )}
      {(disputes.data ?? []).some(d => !['open', 'in_review'].includes(d.status)) && <Card title="My payment queries">
        <div className="stack">{disputes.data!.filter(d => !['open', 'in_review'].includes(d.status)).map(d => <div key={d.id} className="row small">
          <b>{d.ticketNo}</b><span>{d.voucherNo}</span><span className={`chip ${d.status === 'resolved_paid' ? 'ok' : 'bad'}`}>{d.status === 'resolved_paid' ? 'Payment confirmed' : 'Payment not found'}</span><span className="muted">{d.reply}</span></div>)}</div>
      </Card>}
      {detail && <InvoiceModal id={detail} onClose={() => setDetail(null)} />}
      {dispute && <DisputeModal invoice={dispute} onClose={() => { setDispute(null); if (sp.get('invoice')) setSp({}, { replace: true }); }}
        onDone={t => { setDispute(null); setSp({}, { replace: true }); toast(`Ticket ${t} sent to the accounts office`); disputes.reload(); }} />}
    </>
  );
}

function DisputeModal({ invoice, onClose, onDone }: { invoice: any; onClose: () => void; onDone: (ticket: string) => void }) {
  const f = useForm({ paidOn: localToday(), method: 'bank_challan', transactionRef: '', note: '' });
  const [file, setFile] = useState<File | null>(null);
  const online = ['card', 'jazzcash', 'easypaisa', 'bank_account', 'raast'].includes(f.values.method);
  const save = () => f.submit(async () => {
    if (!file) { f.setErrors({ evidenceFileId: 'Attach the receipt, bank slip or app screenshot' }); throw new Error('Attach the receipt, bank slip or app screenshot'); }
    const evidenceFileId = await uploadFile(file);
    const r = await api.post('/payment-disputes', { invoiceId: invoice.id, ...f.values, evidenceFileId });
    onDone(r.ticketNo);
  });
  return (
    <Modal title={`Fee already paid? — ${invoice.voucherNo}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Send to accounts</button></>}>
      <p className="muted small">{invoice.studentName} · {monthLabel(invoice.periodLabel)} · balance {rs(invoice.balance)}. If the payment is confirmed the voucher is marked paid and any held result is released straight away.</p>
      <div className="form-grid">
        <Field label="Paid on" required error={f.errors.paidOn}><input type="date" max={localToday()} {...f.bind('paidOn')} /></Field>
        <Field label="How did you pay?" required error={f.errors.method}><select {...f.bind('method')}>{METHODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
        <Field label="Transaction / slip reference" required={online} error={f.errors.transactionRef} full><input {...f.bind('transactionRef')} maxLength={100} placeholder={online ? 'e.g. TID 0123456789' : 'Optional'} /></Field>
        <Field label="Receipt, bank slip or screenshot" required error={f.errors.evidenceFileId} full hint="PDF, JPG or PNG, up to 10 MB">
          <input type="file" className="input" accept="application/pdf,image/jpeg,image/png" onChange={e => { setFile(e.target.files?.[0] ?? null); f.setErrors({}); }} /></Field>
        <Field label="Note (optional)" full><textarea {...f.bind('note')} rows={2} maxLength={300} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------ voucher details (shared)
function InvoiceModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged?: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const inv = useAsync<any>(() => api.get(`/invoices/${id}`), [id]);
  const [mode, setMode] = useState<'' | 'offline' | 'adjust' | 'cancel'>('');
  const d = inv.data;
  const changed = () => { setMode(''); inv.reload(); onChanged?.(); };
  return (
    <Modal wide title={d ? `Voucher ${d.voucherNo}` : 'Voucher'} onClose={onClose}
      footer={d && <>
        <button className="btn" onClick={() => dl(`/invoices/${id}/challan.pdf`, `${d.voucherNo}.pdf`, toast)}><Icon name="i-download" size="sm" /> Challan PDF</button>
        {can('fees.manage') && Number(d.balance) > 0 && d.status !== 'cancelled' && <button className="btn primary" onClick={() => setMode('offline')}>Record payment</button>}
        {can('fees.approve') && d.status !== 'cancelled' && <><button className="btn" onClick={() => setMode('adjust')}>Waive / adjust</button>
          {Number(d.paid) === 0 && <button className="btn danger" onClick={() => setMode('cancel')}>Cancel voucher</button>}</>}
      </>}>
      {inv.loading && !d ? <Loading /> : inv.error ? <ErrorBox error={inv.error} /> : d && <>
        <div className="row" style={{ marginBottom: 10 }}><b>{d.studentName}</b><span className="muted">{d.grNo} · {d.classSection}</span>{invChip(d.status)}
          <span className="right muted small">{monthLabel(d.periodLabel)} · due {fmtDate(d.dueDate)} · 1Bill/bank ref <b>{d.offlineRef}</b></span></div>
        <table className="tbl"><thead><tr><th>Fee head</th><th style={{ textAlign: 'right' }}>Amount</th><th style={{ textAlign: 'right' }}>Concession</th><th style={{ textAlign: 'right' }}>Net</th></tr></thead>
          <tbody>{d.items.map((it: any) => <tr key={it.id}><td>{it.name}</td><td style={{ textAlign: 'right' }}>{rs(it.amount)}</td><td style={{ textAlign: 'right' }}>{Number(it.discount) ? `− ${rs(it.discount)}` : '—'}</td><td style={{ textAlign: 'right' }}>{rs(it.net)}</td></tr>)}</tbody>
          <tfoot>
            <tr><td colSpan={3}>Billed</td><td style={{ textAlign: 'right' }}>{rs(d.billed)}</td></tr>
            <tr><td colSpan={3}>Paid</td><td style={{ textAlign: 'right' }}>{rs(d.paid)}</td></tr>
            {Number(d.adjusted) !== 0 && <tr><td colSpan={3}>Waived / adjusted</td><td style={{ textAlign: 'right' }}>{rs(d.adjusted)}</td></tr>}
            <tr><td colSpan={3}><b>Balance</b></td><td style={{ textAlign: 'right' }}><b>{rs(d.balance)}</b></td></tr>
          </tfoot></table>
        {d.payments.length > 0 && <><h4 style={{ margin: '14px 0 6px' }}>Payments</h4>
          <div className="stack">{d.payments.map((p: any) => <div key={p.id} className="row small">
            {txChip(p.status)}<b>{rs(p.amount)}</b><span>{p.method?.replace(/_/g, ' ')}</span><span className="muted">{fmtDate(p.paidOn ?? p.confirmedAt ?? p.createdAt)}</span>
            {p.receiptId && <button className="btn sm right" disabled={p.status === 'reversed'} onClick={() => dl(`/receipts/${p.receiptId}/pdf`, `${p.receiptNo}.pdf`, toast)}><Icon name="i-download" size="sm" /> {p.receiptNo}{p.status === 'reversed' ? ' (void)' : ''}</button>}
          </div>)}</div></>}
        {d.adjustments.length > 0 && <><h4 style={{ margin: '14px 0 6px' }}>Adjustments</h4>
          {d.adjustments.map((a: any, i: number) => <div key={i} className="small">{a.kind.replace(/_/g, ' ')} {rs(a.amount)} — {a.reason} <span className="muted">({a.approvedBy}, {fmtDate(a.createdAt)})</span></div>)}</>}
      </>}
      {mode === 'offline' && d && <OfflineModal invoices={[d]} onClose={() => setMode('')} onDone={() => { toast('Payment recorded; receipt sent to the guardian'); changed(); }} />}
      {mode === 'adjust' && d && <AdjustModal invoice={d} onClose={() => setMode('')} onDone={() => { toast('Adjustment saved'); changed(); }} />}
      {mode === 'cancel' && d && <ReasonConfirm title={`Cancel voucher ${d.voucherNo}?`} label="Cancel voucher" danger onClose={() => setMode('')}
        onConfirm={async reason => { await api.post(`/invoices/${id}/cancel`, { reason }); toast('Voucher cancelled'); changed(); }} />}
    </Modal>
  );
}

function OfflineModal({ invoices, onClose, onDone }: { invoices: any[]; onClose: () => void; onDone: () => void }) {
  const due = invoices.reduce((n, i) => n + Number(i.balance), 0);
  const f = useForm({ amount: String(due), method: 'bank_challan', reference: '', paidOn: localToday() });
  const save = () => f.submit(async () => { await api.post('/payments/offline', { invoiceIds: invoices.map(i => i.id), ...f.values }, { idempotent: true }); onDone(); });
  return (
    <Modal title="Record payment received" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Save and issue receipt</button></>}>
      <p className="muted small">{invoices.map(i => i.voucherNo).join(', ')} · balance {rs(due)}. Partial amounts settle the oldest voucher first.</p>
      <div className="form-grid">
        <Field label="Amount (Rs)" required error={f.errors.amount}><input inputMode="decimal" {...f.bind('amount')} /></Field>
        <Field label="Paid on" required error={f.errors.paidOn}><input type="date" max={localToday()} {...f.bind('paidOn')} /></Field>
        <Field label="Method" required><select {...f.bind('method')}><option value="bank_challan">Bank challan</option><option value="cash">Cash</option><option value="other">Other</option></select></Field>
        <Field label="Bank / receipt reference" error={f.errors.reference}><input {...f.bind('reference')} maxLength={100} /></Field>
      </div>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function AdjustModal({ invoice, onClose, onDone }: { invoice: any; onClose: () => void; onDone: () => void }) {
  const f = useForm({ kind: Number(invoice.fine) > 0 ? 'fine_waiver' : 'waiver', amount: Number(invoice.fine) > 0 ? String(Number(invoice.fine)) : '', reason: '' });
  const save = () => f.submit(async () => { await api.post(`/invoices/${invoice.id}/adjustments`, f.values); onDone(); });
  return (
    <Modal title={`Waive or adjust — ${invoice.voucherNo}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Approve adjustment</button></>}>
      <div className="form-grid">
        <Field label="Type" required><select {...f.bind('kind')}><option value="fine_waiver">Late fine waiver</option><option value="waiver">Fee waiver</option><option value="correction">Correction</option></select></Field>
        <Field label="Amount (Rs)" required error={f.errors.amount} hint={`Balance ${rs(invoice.balance)}`}><input inputMode="decimal" {...f.bind('amount')} /></Field>
        <Field label="Reason" required error={f.errors.reason} full><textarea rows={2} maxLength={300} {...f.bind('reason')} /></Field>
      </div>
      <p className="muted small">Adjustments are recorded in the audit log with your name.</p>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function ReasonConfirm({ title, label, danger, extra, onConfirm, onClose }: { title: string; label: string; danger?: boolean; extra?: React.ReactNode; onConfirm: (reason: string) => Promise<void>; onClose: () => void }) {
  const [reason, setReason] = useState('');
  return (
    <Confirm title={title} danger={danger} confirmLabel={label} onClose={onClose} onConfirm={() => onConfirm(reason)}>
      {extra}
      <Field label="Reason" required full><textarea className="input" rows={2} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></Field>
    </Confirm>
  );
}

// ------------------------------------------------------------ payment result
export function PaymentResultPage() {
  const [sp] = useSearchParams();
  const tx = sp.get('tx');
  const toast = useToast();
  const nav = useNavigate();
  const [st, setSt] = useState<any>(null);
  const [err, setErr] = useState<unknown>(null);
  const [waited, setWaited] = useState(0);
  useEffect(() => {
    if (!tx) return;
    let stop = false, n = 0;
    const tick = async () => {
      try {
        const r = await api.get(`/payments/${tx}`);
        if (stop) return;
        setSt(r);
        if (r.status === 'pending' && n++ < 30) { setWaited(n); setTimeout(tick, 2000); }
      } catch (e) { if (!stop) setErr(e); }
    };
    tick();
    return () => { stop = true; };
  }, [tx]);
  if (!tx) return <Empty text="No payment to show." />;
  return (
    <>
      <PageHead title="Payment status" />
      {err ? <ErrorBox error={err} /> : !st ? <Loading /> : (
        <div className="card" style={{ maxWidth: 640 }}><div className="card-b">
          {st.status === 'succeeded' && <div className="info ok" style={{ marginBottom: 12 }}><Icon name="i-check" /><span><b>Payment received — {rs(st.amount)}</b>. Receipts have been sent by SMS/WhatsApp.</span></div>}
          {st.status === 'pending' && <div className="info" style={{ marginBottom: 12 }}><Icon name="i-clock" /><span><b>Waiting for the payment provider to confirm…</b> {waited >= 30 ? 'This is taking longer than usual. You can leave this page — we will send a receipt once confirmed.' : 'Do not pay again.'}</span></div>}
          {st.status === 'failed' && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span><b>The payment did not go through.</b> No money was taken. You can try again from the Fees page.</span></div>}
          {st.status === 'reversed' && <div className="info warn" style={{ marginBottom: 12 }}><Icon name="i-alert" /><span>This payment was reversed by the school.</span></div>}
          <div className="row small"><span className="muted">Vouchers:</span>{st.vouchers.map((v: any) => <span key={v.voucherNo} className="row" style={{ gap: 4 }}>{v.voucherNo} {invChip(v.status)}</span>)}</div>
          {st.receipts.length > 0 && <div className="stack" style={{ marginTop: 12 }}>{st.receipts.map((r: any) => <div key={r.id} className="row">
            <b>{r.receiptNo}</b><span>{r.studentName}</span><span>{rs(r.amount)}</span>
            <button className="btn sm right" onClick={() => dl(`/receipts/${r.id}/pdf`, `${r.receiptNo}.pdf`, toast)}><Icon name="i-download" size="sm" /> Receipt</button></div>)}</div>}
          <div className="row" style={{ marginTop: 16 }}><button className="btn" onClick={() => nav('/fees')}>Back to fees</button>
            {st.status === 'succeeded' && <button className="btn primary" onClick={() => nav('/results')}>View results</button>}</div>
        </div></div>
      )}
    </>
  );
}

// ------------------------------------------------- built-in test gateway (public)
export function SandboxPayPage() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const t = sp.get('t') ?? '', s = sp.get('s') ?? '', ret = sp.get('r') ?? '/fees/payment';
  const info = useAsync<any>(() => request('GET', `/payments/sandbox/${id}${qs({ t, s })}`, { auth: false }), [id]);
  const [method, setMethod] = useState('card');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const back = () => location.assign(`${ret}${ret.includes('?') ? '&' : '?'}tx=${id}`);
  const finish = async (outcome: 'succeeded' | 'failed') => {
    setBusy(true); setErr(null);
    try { await request('POST', `/payments/sandbox/${id}/complete`, { auth: false, body: { t, s, outcome, method } }); back(); }
    catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: 'var(--bg)', padding: 16 }}>
      <div className="card" style={{ width: 'min(420px, 100%)' }}><div className="card-b">
        <div className="info warn" style={{ marginBottom: 14 }}><Icon name="i-alert" /><span><b>Test payment gateway.</b> No real money moves. The school switches to its live provider in Fee settings.</span></div>
        {info.loading ? <Loading /> : info.error ? <ErrorBox error={info.error} /> : <>
          <div className="muted small">Pay to</div><h2 style={{ margin: '2px 0 10px' }}>{info.data.schoolName}</h2>
          <div className="row"><span className="muted">{info.data.vouchers} voucher(s)</span><b className="right" style={{ fontSize: 24 }}>{rs(info.data.amount)}</b></div>
          {info.data.status !== 'pending' ? <><p>This payment is already <b>{info.data.status}</b>.</p><button className="btn primary" onClick={back}>Return to the school portal</button></> : <>
            <Field label="Payment method" full><select className="input" value={method} onChange={e => setMethod(e.target.value)}>{METHODS.slice(0, 5).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Field>
            <div className="row" style={{ marginTop: 14 }}>
              <button className="btn primary" style={{ flex: 1 }} disabled={busy} onClick={() => finish('succeeded')}>Pay {rs(info.data.amount)}</button>
              <button className="btn" disabled={busy} onClick={() => finish('failed')}>Simulate failure</button>
            </div></>}
          {err && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{err}</span></div>}
        </>}
      </div></div>
    </div>
  );
}

// ============================================================ staff view
type StaffTab = 'vouchers' | 'payments' | 'concessions' | 'disputes' | 'reconciliation' | 'reports' | 'setup';
function StaffFees() {
  const { me, can } = useAuth();
  const { tab: urlTab } = useParams();
  const nav = useNavigate();
  const schoolView = me!.permissions['fees.view'] === 'school';
  const tabs: [StaffTab, string, boolean][] = [
    ['vouchers', 'Vouchers', can('fees.manage') || schoolView],
    ['payments', 'Payments', can('fees.manage', 'fees.approve')],
    ['concessions', 'Concessions', can('fees.manage', 'fees.approve')],
    ['disputes', 'Payment queries', can('fees.manage') || schoolView],
    ['reconciliation', 'Reconciliation', can('fees.manage')],
    ['reports', 'Reports', can('fees.manage', 'fees.approve')],
    ['setup', 'Fee setup', can('fees.configure')],
  ];
  const visible = tabs.filter(t => t[2]);
  const tab = (visible.find(t => t[0] === urlTab)?.[0] ?? visible[0]?.[0]) as StaffTab;
  if (!visible.length) return <Empty text="You do not have access to fees." />;
  return (
    <>
      <PageHead title="Fees & payments" sub="Vouchers, collections, concessions, payment queries and reconciliation." />
      <Tabs value={tab} onChange={k => nav(`/fees/${k}`)} tabs={visible.map(([k, l]) => [k, l])} />
      <div style={{ marginTop: 16 }}>
        {tab === 'vouchers' && <VouchersTab />}
        {tab === 'payments' && <PaymentsTab />}
        {tab === 'concessions' && <ConcessionsTab />}
        {tab === 'disputes' && <DisputesTab />}
        {tab === 'reconciliation' && <ReconciliationTab />}
        {tab === 'reports' && <ReportsTab />}
        {tab === 'setup' && <SetupTab />}
      </div>
    </>
  );
}

function VouchersTab() {
  const { can } = useAuth();
  const [f, setF] = useState({ status: '', periodLabel: '', q: '' });
  const [q, setQ] = useState('');
  useEffect(() => { const h = setTimeout(() => setF(x => ({ ...x, q })), 300); return () => clearTimeout(h); }, [q]);
  const list = useAsync<any[]>(() => api.get(`/invoices${qs(f)}`), [f.status, f.periodLabel, f.q]);
  const [detail, setDetail] = useState<string | null>(null);
  const [gen, setGen] = useState(false);
  const toast = useToast();
  const totals = useMemo(() => (list.data ?? []).reduce((t, i) => ({ billed: t.billed + Number(i.billed), paid: t.paid + Number(i.paid), balance: t.balance + Math.max(0, Number(i.balance)) }), { billed: 0, paid: 0, balance: 0 }), [list.data]);
  return (
    <>
      <div className="toolbar">
        <div className="search" style={{ minWidth: 240 }}><Icon name="i-search" /><input placeholder="Student, GR No. or voucher" value={q} onChange={e => setQ(e.target.value)} aria-label="Search vouchers" /></div>
        <select className="input" value={f.status} onChange={e => setF({ ...f, status: e.target.value })} aria-label="Status">
          <option value="">All statuses</option><option value="issued">Issued</option><option value="partially_paid">Partially paid</option><option value="overdue">Overdue</option><option value="paid">Paid</option><option value="cancelled">Cancelled</option></select>
        <input type="month" className="input" value={f.periodLabel} onChange={e => setF({ ...f, periodLabel: e.target.value })} aria-label="Month" />
        {can('fees.manage') && <button className="btn primary right" onClick={() => setGen(true)}><Icon name="i-plus" size="sm" /> Generate vouchers</button>}
      </div>
      {list.data && list.data.length > 0 && <div className="row small muted" style={{ margin: '8px 0' }}>{list.data.length} vouchers · billed {rs(totals.billed)} · collected {rs(totals.paid)} · outstanding <b>{rs(totals.balance)}</b></div>}
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No vouchers match." icon="i-wallet" /> : (
        <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Voucher</th><th>Student</th><th>Month</th><th>Due</th><th>Status</th><th style={{ textAlign: 'right' }}>Billed</th><th style={{ textAlign: 'right' }}>Balance</th></tr></thead>
          <tbody>{list.data.map(i => <tr key={i.id} className="clickable" onClick={() => setDetail(i.id)}>
            <td><b>{i.voucherNo}</b></td><td>{i.studentName}<div className="muted small">{i.grNo} · {i.classSection}</div></td><td>{i.periodLabel}</td><td>{fmtDate(i.dueDate)}</td>
            <td>{invChip(i.status)}</td><td style={{ textAlign: 'right' }}>{rs(i.billed)}</td><td style={{ textAlign: 'right' }}><b>{rs(i.balance)}</b></td></tr>)}</tbody>
        </table></div></div>
      )}
      {detail && <InvoiceModal id={detail} onClose={() => setDetail(null)} onChanged={list.reload} />}
      {gen && <GenerateModal onClose={() => setGen(false)} onDone={n => { setGen(false); toast(`${n} vouchers issued; guardians notified`); list.reload(); }} />}
    </>
  );
}

function GenerateModal({ onClose, onDone }: { onClose: () => void; onDone: (n: number) => void }) {
  const now = localToday();
  const nextMonth = new Date(now.slice(0, 7) + '-01T00:00:00'); nextMonth.setMonth(nextMonth.getMonth() + 1);
  const p = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, '0')}`;
  const f = useForm({ periodLabel: p, issueDate: now, dueDate: `${p}-10` });
  const [preview, setPreview] = useState<any>(null);
  const run = (dryRun: boolean) => f.submit(async () => {
    const r = await api.post('/fees/vouchers/generate', { ...f.values, dryRun });
    if (dryRun) setPreview(r); else onDone(r.created);
  });
  return (
    <Modal title="Generate fee vouchers" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn" disabled={f.busy} onClick={() => run(true)}>Preview</button>
      <button className="btn primary" disabled={f.busy || !preview} onClick={() => run(false)}>Issue {preview ? preview.created : ''} vouchers</button></>}>
      <div className="form-grid">
        <Field label="Month" required error={f.errors.periodLabel}><input type="month" {...f.bind('periodLabel')} onChange={e => { f.set('periodLabel', e.target.value); f.set('dueDate', `${e.target.value}-10`); setPreview(null); }} /></Field>
        <Field label="Issue date" required error={f.errors.issueDate}><input type="date" {...f.bind('issueDate')} /></Field>
        <Field label="Due date" required error={f.errors.dueDate}><input type="date" {...f.bind('dueDate')} /></Field>
      </div>
      <p className="muted small">Uses the fee structure of the active session and approved concessions. Students who already have a voucher for this month are skipped, so it is safe to run again.</p>
      {preview && <div className="info"><Icon name="i-info" /><span><b>{preview.created}</b> new vouchers · {preview.skipped} skipped · total {rs(preview.total)}</span></div>}
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function PaymentsTab() {
  const { can } = useAuth();
  const toast = useToast();
  const t = localToday();
  const [f, setF] = useState({ from: t.slice(0, 8) + '01', to: t, status: '', provider: '' });
  const list = useAsync<any[]>(() => api.get(`/payments${qs(f)}`), [f.from, f.to, f.status, f.provider]);
  const [act, setAct] = useState<{ p: any; kind: 'refund' | 'reverse' } | null>(null);
  const [view, setView] = useState<string | null>(null);
  const sum = (list.data ?? []).filter(p => p.status === 'succeeded').reduce((n, p) => n + Number(p.amount), 0);
  return (
    <>
      <div className="toolbar">
        <input type="date" className="input" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} aria-label="From" />
        <input type="date" className="input" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} aria-label="To" />
        <select className="input" value={f.status} onChange={e => setF({ ...f, status: e.target.value })} aria-label="Status"><option value="">All statuses</option><option>succeeded</option><option>pending</option><option>failed</option><option>reversed</option></select>
        <select className="input" value={f.provider} onChange={e => setF({ ...f, provider: e.target.value })} aria-label="Channel"><option value="">All channels</option><option value="offline">Offline (bank / cash)</option><option value="sandbox">Test gateway</option><option value="stripe">Stripe</option><option value="local_gateway">Local gateway</option></select>
        <span className="right small">Collected: <b>{rs(sum)}</b></span>
      </div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No payments in this period." icon="i-card" /> : (
        <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Date</th><th>Payer</th><th>Channel</th><th>Reference</th><th>Receipts</th><th>Status</th><th style={{ textAlign: 'right' }}>Amount</th><th></th></tr></thead>
          <tbody>{list.data.map(p => <tr key={p.id}>
            <td>{fmtDate(p.paidOn ?? p.createdAt)}</td><td>{p.payer ?? (p.recordedBy ? <span className="muted">by {p.recordedBy}</span> : '—')}</td>
            <td>{p.provider === 'offline' ? 'Offline' : p.provider === 'sandbox' ? 'Test gateway' : p.provider}<div className="muted small">{p.method?.replace(/_/g, ' ')}</div></td>
            <td className="small">{p.reference}</td><td className="small">{p.receipts}</td><td>{txChip(p.status)}{Number(p.refunded) > 0 && <div className="muted small">refunded {rs(p.refunded)}</div>}</td>
            <td style={{ textAlign: 'right' }}><b>{rs(p.amount)}</b></td>
            <td><div className="row" style={{ justifyContent: 'flex-end' }}>
              <button className="btn sm ghost" onClick={() => setView(p.id)}>Details</button>
              {can('fees.approve') && p.status === 'succeeded' && <><button className="btn sm" onClick={() => setAct({ p, kind: 'refund' })}>Refund</button><button className="btn sm danger" onClick={() => setAct({ p, kind: 'reverse' })}>Reverse</button></>}
            </div></td></tr>)}</tbody>
        </table></div></div>
      )}
      {view && <PaymentModal id={view} onClose={() => setView(null)} />}
      {act?.kind === 'refund' && <RefundModal p={act.p} onClose={() => setAct(null)} onDone={() => { setAct(null); toast('Refund recorded'); list.reload(); }} />}
      {act?.kind === 'reverse' && <ReasonConfirm title={`Reverse payment of ${rs(act.p.amount)}?`} label="Reverse payment" danger onClose={() => setAct(null)}
        extra={<p className="muted small">Use for bounced cheques or wrong entries. Receipts are voided and the vouchers become due again.</p>}
        onConfirm={async reason => { await api.post(`/payments/${act.p.id}/reverse`, { reason }); toast('Payment reversed'); list.reload(); }} />}
    </>
  );
}

function PaymentModal({ id, onClose }: { id: string; onClose: () => void }) {
  const toast = useToast();
  const p = useAsync<any>(() => api.get(`/payments/${id}`), [id]);
  return (
    <Modal title="Payment" onClose={onClose}>
      {p.loading ? <Loading /> : p.error ? <ErrorBox error={p.error} /> : <>
        <div className="row">{txChip(p.data.status)}<b>{rs(p.data.amount)}</b><span className="muted">{p.data.provider} · {p.data.method}</span><span className="right muted small">{fmtDateTime(p.data.confirmedAt ?? p.data.createdAt)}</span></div>
        {p.data.failureReason && <p className="muted small">{p.data.failureReason}</p>}
        <div className="row small" style={{ marginTop: 8 }}>Vouchers: {p.data.vouchers.map((v: any) => <span key={v.voucherNo}>{v.voucherNo} {invChip(v.status)}</span>)}</div>
        <div className="stack" style={{ marginTop: 10 }}>{p.data.receipts.map((r: any) => <div key={r.id} className="row small"><b>{r.receiptNo}</b>{r.studentName}<span>{rs(r.amount)}</span>{r.voidedAt && <span className="chip bad">void</span>}
          <button className="btn sm right" onClick={() => dl(`/receipts/${r.id}/pdf`, `${r.receiptNo}.pdf`, toast)}><Icon name="i-download" size="sm" /> PDF</button></div>)}</div>
      </>}
    </Modal>
  );
}

function RefundModal({ p, onClose, onDone }: { p: any; onClose: () => void; onDone: () => void }) {
  const f = useForm({ amount: '', reason: '' });
  const save = () => f.submit(async () => { await api.post(`/payments/${p.id}/refunds`, f.values); onDone(); });
  return (
    <Modal title={`Refund — ${rs(p.amount)} payment`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Approve refund</button></>}>
      <div className="form-grid">
        <Field label="Amount to refund (Rs)" required error={f.errors.amount} hint={Number(p.refunded) ? `Already refunded ${rs(p.refunded)}` : undefined}><input inputMode="decimal" {...f.bind('amount')} /></Field>
        <Field label="Reason" required error={f.errors.reason} full><textarea rows={2} maxLength={300} {...f.bind('reason')} /></Field>
      </div>
      <p className="muted small">{p.provider === 'stripe' ? 'The refund is sent to Stripe immediately.' : p.provider === 'local_gateway' ? 'Complete the refund in the provider\'s merchant portal; it is recorded here as requested.' : 'Return the money in cash or by bank transfer; this records it.'}</p>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function ConcessionsTab() {
  const { can, me } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const list = useAsync<any[]>(() => api.get(`/fees/concessions${qs({ status })}`), [status]);
  const [add, setAdd] = useState(false);
  const decide = async (id: string, decision: string) => {
    try { await api.post(`/fees/concessions/${id}/decision`, { decision }); toast(`Concession ${decision}`); list.reload(); } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <>
      <div className="toolbar">
        <select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status"><option value="">All</option><option value="pending">Pending approval</option><option value="approved">Approved</option><option value="rejected">Rejected</option><option value="ended">Ended</option></select>
        <button className="btn primary right" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> New concession</button>
      </div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No concessions." icon="i-tag" /> : (
        <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr><th>Student</th><th>Fee head</th><th>Concession</th><th>Valid</th><th>Reason</th><th>Status</th><th></th></tr></thead>
          <tbody>{list.data.map(c => <tr key={c.id}>
            <td>{c.studentName}<div className="muted small">{c.grNo}</div></td><td>{c.feeHead ?? 'All heads'}</td>
            <td><b>{c.kind === 'percent' ? `${Number(c.value)}%` : rs(c.value)}</b></td><td className="small">{fmtDate(c.validFrom)} – {c.validTo ? fmtDate(c.validTo) : 'open'}</td>
            <td className="small">{c.reason}<div className="muted">by {c.requestedBy}{c.approvedBy ? ` · approved by ${c.approvedBy}` : ''}</div></td>
            <td><span className={`chip ${c.status === 'approved' ? 'ok' : c.status === 'pending' ? 'warn' : 'neutral'}`}>{c.status}</span></td>
            <td><div className="row" style={{ justifyContent: 'flex-end' }}>
              {can('fees.approve') && c.status === 'pending' && c.requestedBy !== me!.fullName && <><button className="btn sm primary" onClick={() => decide(c.id, 'approved')}>Approve</button><button className="btn sm danger" onClick={() => decide(c.id, 'rejected')}>Reject</button></>}
              {can('fees.approve') && c.status === 'approved' && <button className="btn sm ghost" onClick={() => decide(c.id, 'ended')}>End</button>}
            </div></td></tr>)}</tbody>
        </table></div></div>
      )}
      {add && <ConcessionModal onClose={() => setAdd(false)} onDone={st => { setAdd(false); toast(st === 'approved' ? 'Concession approved' : 'Sent for approval'); list.reload(); }} />}
    </>
  );
}

function ConcessionModal({ onClose, onDone }: { onClose: () => void; onDone: (status: string) => void }) {
  const heads = useAsync<any[]>(() => api.get('/fee-heads'), []);
  const f = useForm({ studentId: '', feeHeadId: '', kind: 'percent', value: '', validFrom: localToday(), validTo: '', reason: '' });
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<any[]>([]);
  const [student, setStudent] = useState<any>(null);
  useEffect(() => {
    if (q.trim().length < 2 || student) { setHits([]); return; }
    const h = setTimeout(() => api.get(`/students${qs({ q, limit: 6 })}`).then(r => setHits(r.data)).catch(() => setHits([])), 250);
    return () => clearTimeout(h);
  }, [q, student]);
  const save = () => f.submit(async () => { const r = await api.post('/fees/concessions', f.values); onDone(r.status); });
  return (
    <Modal title="New concession" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={f.busy} onClick={save}>Save</button></>}>
      <div className="form-grid">
        <Field label="Student" required error={f.errors.studentId} full>
          {student ? <div className="row"><b>{student.fullName}</b><span className="muted">{student.grNo} · {student.classSection}</span><button className="btn sm ghost right" onClick={() => { setStudent(null); f.set('studentId', ''); }}>Change</button></div> : <>
            <input className="input" placeholder="Name or GR No." value={q} onChange={e => setQ(e.target.value)} />
            {hits.length > 0 && <div className="stack" style={{ marginTop: 6 }}>{hits.map(s => <button key={s.id} className="btn sm ghost" style={{ justifyContent: 'flex-start' }} onClick={() => { setStudent(s); f.set('studentId', s.id); }}>{s.fullName} · {s.grNo} · {s.classSection}</button>)}</div>}</>}
        </Field>
        <Field label="Fee head"><select {...f.bind('feeHeadId')}><option value="">All fee heads</option>{(heads.data ?? []).filter(h => h.code !== 'LATE').map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</select></Field>
        <Field label="Type" required><select {...f.bind('kind')}><option value="percent">Percentage</option><option value="fixed">Fixed amount (Rs)</option></select></Field>
        <Field label={f.values.kind === 'percent' ? 'Percent' : 'Amount (Rs)'} required error={f.errors.value}><input inputMode="decimal" {...f.bind('value')} /></Field>
        <Field label="Valid from" required error={f.errors.validFrom}><input type="date" {...f.bind('validFrom')} /></Field>
        <Field label="Valid to" error={f.errors.validTo} hint="Leave empty for no end"><input type="date" {...f.bind('validTo')} /></Field>
        <Field label="Reason" required error={f.errors.reason} full><input {...f.bind('reason')} maxLength={300} placeholder="e.g. Sibling discount, staff child, merit scholarship" /></Field>
      </div>
      <p className="muted small">Concessions you create are approved automatically only if you have approval rights; otherwise the Principal or Admin approves them. They apply to vouchers generated afterwards.</p>
      {f.formError && <div className="info warn"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function DisputesTab() {
  const { can } = useAuth();
  const toast = useToast();
  const [status, setStatus] = useState('');
  const list = useAsync<any[]>(() => api.get(`/payment-disputes${qs({ status })}`), [status]);
  const [act, setAct] = useState<any>(null);
  return (
    <>
      <div className="toolbar"><select className="input" value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
        <option value="">All</option><option value="open">Open</option><option value="in_review">In review</option><option value="resolved_paid">Payment confirmed</option><option value="resolved_not_found">Not found</option></select>
        <span className="muted small right">Reply within one working day; overdue tickets escalate to the Principal.</span></div>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} /> : !list.data?.length ? <Empty text="No payment queries." icon="i-check" /> : (
        <div className="stack">{list.data.map(d => <div key={d.id} className="card"><div className="card-b">
          <div className="row"><b>{d.ticketNo}</b><span>{d.studentName}</span><span className="muted">{d.voucherNo} · balance {rs(d.balance)}</span>
            <span className={`chip ${d.status === 'resolved_paid' ? 'ok' : d.status === 'resolved_not_found' ? 'bad' : 'warn'}`}>{d.status.replace(/_/g, ' ')}</span>
            {d.resultHeld && <span className="chip bad">result on hold</span>}{d.overdue && <span className="chip bad">overdue</span>}
            <span className="right muted small">reply by {fmtDateTime(d.dueBy)}</span></div>
          <p className="small" style={{ margin: '6px 0' }}>{d.guardianName} ({d.mobile}) says it was paid on <b>{fmtDate(d.paidOn)}</b> by {d.method.replace(/_/g, ' ')}{d.transactionRef ? `, ref ${d.transactionRef}` : ''}.{d.note ? ` “${d.note}”` : ''}</p>
          {d.reply && <p className="small muted">Reply: {d.reply} {d.resolvedBy ? `— ${d.resolvedBy}` : ''}</p>}
          <div className="row">
            <button className="btn sm" onClick={() => openFile(d.evidenceFileId).catch(e => toast(errorText(e), 'bad'))}><Icon name="i-paperclip" size="sm" /> Evidence</button>
            {can('fees.manage') && ['open', 'in_review'].includes(d.status) && <>
              {d.status === 'open' && <button className="btn sm ghost" onClick={async () => { await api.patch(`/payment-disputes/${d.id}`, { outcome: 'in_review' }); list.reload(); }}>Mark in review</button>}
              <button className="btn sm primary" onClick={() => setAct({ d, outcome: 'resolved_paid' })}>Payment found</button>
              <button className="btn sm danger" onClick={() => setAct({ d, outcome: 'resolved_not_found' })}>Not found</button></>}
          </div>
        </div></div>)}</div>
      )}
      {act && <ResolveModal {...act} onClose={() => setAct(null)} onDone={() => { setAct(null); toast('Guardian notified'); list.reload(); }} />}
    </>
  );
}

function ResolveModal({ d, outcome, onClose, onDone }: { d: any; outcome: string; onClose: () => void; onDone: () => void }) {
  const [reply, setReply] = useState(outcome === 'resolved_paid' ? 'Your payment has been found and the voucher is marked paid. Thank you.' : '');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={outcome === 'resolved_paid' ? `Confirm payment — ${d.ticketNo}` : `Payment not found — ${d.ticketNo}`} onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Cancel</button><button className={`btn ${outcome === 'resolved_paid' ? 'primary' : 'danger'}`} onClick={async () => { try { await api.patch(`/payment-disputes/${d.id}`, { outcome, reply }); onDone(); } catch (e) { setErr(errorText(e)); } }}>Send reply</button></>}>
      {outcome === 'resolved_paid' && Number(d.balance) > 0 && <div className="info"><Icon name="i-info" /><span>A payment of <b>{rs(d.balance)}</b> ({d.method.replace(/_/g, ' ')}, {fmtDate(d.paidOn)}) will be recorded, a receipt issued{d.resultHeld ? ' and the held result released' : ''}.</span></div>}
      <Field label="Reply to the guardian" required full><textarea className="input" rows={3} maxLength={500} value={reply} onChange={e => setReply(e.target.value)} /></Field>
      {err && <div className="info warn"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

function ReconciliationTab() {
  const t = localToday();
  const [r, setR] = useState({ from: t.slice(0, 8) + '01', to: t });
  const rec = useAsync<any>(() => api.get(`/fees/reconciliation${qs(r)}`), [r.from, r.to]);
  const d = rec.data;
  const Section = ({ title, rows, render, empty }: { title: string; rows: any[]; render: (x: any) => React.ReactNode; empty: string }) => (
    <Card title={<>{title} <span className="badge soft">{rows.length}</span></>}>{rows.length ? <div className="stack small">{rows.map((x, i) => <div key={x.id ?? i} className="row">{render(x)}</div>)}</div> : <span className="muted small">{empty}</span>}</Card>);
  return (
    <>
      <div className="toolbar">
        <input type="date" className="input" value={r.from} onChange={e => setR({ ...r, from: e.target.value })} aria-label="From" />
        <input type="date" className="input" value={r.to} onChange={e => setR({ ...r, to: e.target.value })} aria-label="To" />
        <button className="btn" onClick={rec.reload}><Icon name="i-repeat" size="sm" /> Refresh</button>
      </div>
      {rec.loading && !d ? <Loading /> : rec.error ? <ErrorBox error={rec.error} /> : d && <div className="grid g2" style={{ marginTop: 12 }}>
        <Card title="Totals by channel">{d.totals.length ? <table className="tbl"><thead><tr><th>Channel</th><th>Method</th><th>Count</th><th style={{ textAlign: 'right' }}>Amount</th></tr></thead>
          <tbody>{d.totals.map((x: any, i: number) => <tr key={i}><td>{x.provider}</td><td>{x.method.replace(/_/g, ' ')}</td><td>{x.count}</td><td style={{ textAlign: 'right' }}>{rs(x.amount)}</td></tr>)}</tbody></table> : <span className="muted small">No payments.</span>}</Card>
        <Section title="Pending over 30 minutes" rows={d.pending} empty="Nothing stuck." render={x => <><b>{rs(x.amount)}</b><span>{x.provider}</span><span className="muted">{fmtDateTime(x.createdAt)}</span><span className="muted small">{x.reference}</span></>} />
        <Section title="Failed" rows={d.failed} empty="No failed payments." render={x => <><b>{rs(x.amount)}</b><span>{x.provider}</span><span className="muted">{x.reason}</span><span className="muted">{fmtDateTime(x.createdAt)}</span></>} />
        <Section title="Unallocated money" rows={d.unallocated} empty="All money is allocated." render={x => <><b>{rs(x.amount)}</b><span>{x.provider}</span><span className="muted">{x.reason}</span></>} />
        <Section title="Webhook problems" rows={d.webhookProblems} empty="All provider callbacks matched." render={x => <><b>{x.provider}</b><span className="muted">{x.eventType}</span><span>{x.error}</span><span className="muted">{fmtDateTime(x.receivedAt)}</span></>} />
        <Section title="Possible duplicates" rows={d.possibleDuplicates} empty="No duplicates found." render={x => <><b>{rs(x.amount)}</b><span>{x.payer}</span><span className="muted">{fmtDateTime(x.firstAt)} and {fmtDateTime(x.secondAt)}</span></>} />
      </div>}
    </>
  );
}

function ReportsTab() {
  const toast = useToast();
  const t = localToday();
  const [f, setF] = useState({ type: 'collections', from: t.slice(0, 8) + '01', to: t });
  const r = useAsync<any>(() => api.get(`/fees/reports${qs(f)}`), [f.type, f.from, f.to]);
  const isMoney = (c: string) => /amount|billed|collected|outstanding/i.test(c);
  return (
    <>
      <div className="toolbar">
        <select className="input" value={f.type} onChange={e => setF({ ...f, type: e.target.value })} aria-label="Report">
          <option value="collections">Daily collections</option><option value="heads">By fee head</option><option value="classes">By class</option><option value="defaulters">Defaulters</option></select>
        {f.type !== 'defaulters' && <><input type="date" className="input" value={f.from} onChange={e => setF({ ...f, from: e.target.value })} aria-label="From" />
          <input type="date" className="input" value={f.to} onChange={e => setF({ ...f, to: e.target.value })} aria-label="To" /></>}
        <div className="row right">
          <button className="btn" onClick={() => dl(`/fees/reports${qs({ ...f, format: 'pdf' })}`, `fees-${f.type}.pdf`, toast)}><Icon name="i-download" size="sm" /> PDF</button>
          <button className="btn" onClick={() => dl(`/fees/reports${qs({ ...f, format: 'csv' })}`, `fees-${f.type}.csv`, toast)}><Icon name="i-download" size="sm" /> Excel (CSV)</button>
        </div>
      </div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} /> : !r.data.rows.length ? <Empty text="Nothing to report for this period." icon="i-chart" /> : (
        <div className="card" style={{ marginTop: 12 }}><div className="tbl-wrap" tabIndex={0}><table className="tbl">
          <thead><tr>{r.data.columns.map((c: string) => <th key={c} style={isMoney(c) ? { textAlign: 'right' } : undefined}>{c}</th>)}</tr></thead>
          <tbody>{r.data.rows.map((row: any[], i: number) => <tr key={i}>{row.map((v, j) => <td key={j} style={isMoney(r.data.columns[j]) ? { textAlign: 'right' } : undefined}>{isMoney(r.data.columns[j]) ? rs(v) : /^\d{4}-\d{2}-\d{2}/.test(String(v)) ? fmtDate(String(v).slice(0, 10)) : String(v ?? '—')}</td>)}</tr>)}</tbody>
        </table></div></div>
      )}
    </>
  );
}

// ------------------------------------------------------------- fee setup
function SetupTab() {
  return <div className="stack"><StructureCard /><div className="grid g2"><SettingsCard /><GatewayCard /></div><HeadsCard /></div>;
}

function StructureCard() {
  const toast = useToast();
  const s = useAsync<any>(() => api.get('/fees/structure'), []);
  const [cells, setCells] = useState<Record<string, string>>({});
  const [freq, setFreq] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!s.data) return;
    const c: Record<string, string> = {}, fq: Record<string, string> = {};
    for (const it of s.data.items) { c[`${it.classId}:${it.feeHeadId}`] = String(Number(it.amount)); fq[it.feeHeadId] ??= it.frequency; }
    setCells(c); setFreq(fq);
  }, [s.data]);
  if (s.loading && !s.data) return <Card title="Fee structure"><Loading /></Card>;
  if (s.error) return <Card title="Fee structure"><ErrorBox error={s.error} /></Card>;
  const d = s.data;
  const save = async () => {
    setBusy(true);
    try {
      const items = d.classes.flatMap((c: any) => d.heads.map((h: any) => ({ classId: c.id, feeHeadId: h.id, amount: cells[`${c.id}:${h.id}`] ?? null, frequency: freq[h.id] ?? 'monthly' })));
      const r = await api.put('/fees/structure', { sessionId: d.sessionId, items });
      toast(`Fee structure saved (${r.changed} change${r.changed === 1 ? '' : 's'})`); s.reload();
    } catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
  };
  return (
    <Card title={`Fee structure — ${d.sessionName}`} right={<button className="btn primary sm" disabled={busy} onClick={save}>Save structure</button>} pad={false}>
      <div className="tbl-wrap" tabIndex={0}><table className="tbl">
        <thead><tr><th>Class</th>{d.heads.map((h: any) => <th key={h.id}>{h.name}<div><select className="input" style={{ padding: '2px 4px', fontSize: 12 }} value={freq[h.id] ?? 'monthly'} onChange={e => setFreq({ ...freq, [h.id]: e.target.value })} aria-label={`${h.name} frequency`}>
          <option value="monthly">Monthly</option><option value="quarterly">Quarterly</option><option value="annual">Annual</option><option value="once">Once</option></select></div></th>)}</tr></thead>
        <tbody>{d.classes.map((c: any) => <tr key={c.id}><td><b>{c.name}</b><div className="muted small">{c.campusName}</div></td>
          {d.heads.map((h: any) => <td key={h.id}><input className="input" inputMode="decimal" style={{ width: 96 }} aria-label={`${c.name} ${h.name}`} placeholder="—" value={cells[`${c.id}:${h.id}`] ?? ''}
            onChange={e => setCells({ ...cells, [`${c.id}:${h.id}`]: e.target.value })} /></td>)}</tr>)}</tbody>
      </table></div>
      <div className="card-b muted small">Leave a cell empty if the fee does not apply to that class. Changes apply to vouchers generated afterwards; issued vouchers are not changed.</div>
    </Card>
  );
}

function HeadsCard() {
  const toast = useToast();
  const heads = useAsync<any[]>(() => api.get('/fee-heads'), []);
  const f = useForm({ code: '', name: '', countsForHold: true });
  return (
    <Card title="Fee heads">
      <div className="stack small">{(heads.data ?? []).map(h => <div key={h.id} className="row"><b style={{ width: 90 }}>{h.code}</b><span>{h.name}</span>
        <label className="right"><input type="checkbox" checked={h.countsForHold} onChange={async e => { try { await api.patch(`/fee-heads/${h.id}`, { name: h.name, countsForHold: e.target.checked }); heads.reload(); } catch (er) { toast(errorText(er), 'bad'); } }} /> counts for result hold</label></div>)}</div>
      <div className="row" style={{ marginTop: 12, alignItems: 'flex-end' }}>
        <Field label="Code" error={f.errors.code}><input {...f.bind('code')} maxLength={12} placeholder="TRANSPORT" /></Field>
        <Field label="Name" error={f.errors.name}><input {...f.bind('name')} maxLength={60} placeholder="Transport fee" /></Field>
        <button className="btn" disabled={f.busy} onClick={() => f.submit(async () => { await api.post('/fee-heads', f.values); f.setValues({ code: '', name: '', countsForHold: true }); toast('Fee head added'); heads.reload(); })}>Add head</button>
      </div>
    </Card>
  );
}

function SettingsCard() {
  const toast = useToast();
  const s = useAsync<any>(() => api.get('/fees/settings'), []);
  const [v, setV] = useState<any>(null);
  useEffect(() => { if (s.data) setV(s.data); }, [s.data]);
  if (!v) return <Card title="Fines, reminders & result hold">{s.error ? <ErrorBox error={s.error} /> : <Loading />}</Card>;
  const num = (path: string[], label: string, hint?: string) => (
    <Field label={label} hint={hint}><input className="input" type="number" min={0} value={v[path[0]][path[1]]} onChange={e => setV({ ...v, [path[0]]: { ...v[path[0]], [path[1]]: Number(e.target.value) } })} /></Field>);
  const save = async () => {
    try { await api.put('/fees/settings', { fine: v.fine, reminders: { enabled: v.reminders.enabled }, bank: v.bank, resultHold: v.resultHold }); toast('Settings saved'); s.reload(); }
    catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Card title="Fines, reminders & result hold" right={<button className="btn primary sm" onClick={save}>Save</button>}>
      <h4 style={{ margin: '0 0 6px' }}>Late fine</h4>
      <div className="form-grid">{num(['fine', 'graceDays'], 'Grace days after due date')}{num(['fine', 'fixed'], 'Fixed fine (Rs)')}{num(['fine', 'perDay'], 'Per day after that (Rs)')}{num(['fine', 'max'], 'Maximum fine (Rs)')}</div>
      <label className="small"><input type="checkbox" checked={v.reminders.enabled} onChange={e => setV({ ...v, reminders: { ...v.reminders, enabled: e.target.checked } })} /> Send fee reminders (7 and 1 days before, on the due date, then every 3 days)</label>
      <h4 style={{ margin: '14px 0 6px' }}>Result hold for unpaid fees</h4>
      <label className="small"><input type="checkbox" checked={v.resultHold.enabled} onChange={e => setV({ ...v, resultHold: { ...v.resultHold, enabled: e.target.checked } })} /> Hold published results while fees are overdue</label>
      <div className="form-grid">{num(['resultHold', 'graceDays'], 'Days overdue before holding')}{num(['resultHold', 'minAmount'], 'Ignore dues below (Rs)')}</div>
      <h4 style={{ margin: '14px 0 6px' }}>Bank printed on the challan</h4>
      <div className="form-grid">{(['name', 'accountTitle', 'accountNo'] as const).map(k => <Field key={k} label={{ name: 'Bank', accountTitle: 'Account title', accountNo: 'Account number' }[k]}>
        <input className="input" value={v.bank[k] ?? ''} onChange={e => setV({ ...v, bank: { ...v.bank, [k]: e.target.value } })} /></Field>)}</div>
    </Card>
  );
}

function GatewayCard() {
  const toast = useToast();
  const g = useAsync<any>(() => api.get('/fees/gateway'), []);
  const [v, setV] = useState<any>(null);
  const [secret, setSecret] = useState<Record<string, string>>({});
  useEffect(() => { if (g.data) { setV({ provider: g.data.provider, providerName: g.data.providerName ?? '', publicConfig: g.data.publicConfig ?? {} }); setSecret({}); } }, [g.data]);
  if (!v) return <Card title="Online payment provider">{g.error ? <ErrorBox error={g.error} /> : <Loading />}</Card>;
  const secretFields: Record<string, [string, string][]> = { stripe: [['secretKey', 'Secret key (sk_…)'], ['webhookSecret', 'Webhook signing secret (whsec_…)']], local_gateway: [['secretKey', 'Merchant secret / hash key']], sandbox: [] };
  const publicFields: Record<string, [string, string][]> = { local_gateway: [['checkoutUrl', 'Hosted checkout URL'], ['merchantId', 'Merchant ID']], stripe: [], sandbox: [] };
  const save = async () => {
    try {
      const s = Object.fromEntries(Object.entries(secret).filter(([, x]) => x.trim()));
      await api.put('/fees/gateway', { provider: v.provider, providerName: v.providerName, publicConfig: v.publicConfig, ...(Object.keys(s).length ? { secret: s } : {}) });
      toast('Payment provider saved'); g.reload();
    } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Card title="Online payment provider" right={<button className="btn primary sm" onClick={save}>Save</button>}>
      <Field label="Provider" full><select className="input" value={v.provider} onChange={e => setV({ ...v, provider: e.target.value })}>
        <option value="sandbox">Test gateway (no real money)</option><option value="stripe">Stripe Checkout</option><option value="local_gateway">Local gateway (JazzCash / Easypaisa / bank)</option></select></Field>
      {v.provider === 'local_gateway' && <Field label="Display name" full><input className="input" value={v.providerName} onChange={e => setV({ ...v, providerName: e.target.value })} placeholder="e.g. JazzCash" /></Field>}
      {publicFields[v.provider].map(([k, l]) => <Field key={k} label={l} full><input className="input" value={v.publicConfig[k] ?? ''} onChange={e => setV({ ...v, publicConfig: { ...v.publicConfig, [k]: e.target.value } })} /></Field>)}
      {secretFields[v.provider].map(([k, l]) => <Field key={k} label={l} full hint={g.data.secretsSet?.[k] ? 'Saved — leave empty to keep it' : 'Stored encrypted; never shown again'}>
        <input className="input" type="password" autoComplete="off" value={secret[k] ?? ''} onChange={e => setSecret({ ...secret, [k]: e.target.value })} /></Field>)}
      <p className="muted small">Webhook URL for the provider: <code>{g.data.webhookUrl?.replace('/sandbox', `/${v.provider}`)}</code></p>
    </Card>
  );
}
