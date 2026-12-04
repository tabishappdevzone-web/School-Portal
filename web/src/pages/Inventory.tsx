// Inventory (Release 2, separately approved): the school store. The store keeper keeps items, receives goods from
// suppliers, issues, takes returns, adjusts after a count and transfers between stores; staff request items; requests
// above the school's limit are approved by the Principal or School Admin. Reports: stock on hand and consumption.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, download } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, fmtDateTime, Icon, Loading, Modal, PageHead, StatusChip, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const R = { textAlign: 'right' as const, whiteSpace: 'nowrap' as const };
const rs = (n?: number | null) => (n == null ? '—' : `Rs ${Math.round(n).toLocaleString('en-PK')}`);
const num = (n?: number | null) => (n == null ? '—' : Number(n).toLocaleString('en-PK', { maximumFractionDigits: 2 }));
const pkToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
const KIND: Record<string, string> = { receive: 'Received', issue: 'Issued', return: 'Returned', adjust: 'Adjusted', transfer: 'Transfer' };

function Kpi({ label, value, sub }: { label: string; value: any; sub?: string }) {
  return <div className="kpi" style={{ cursor: 'default' }}><div className="top">{label}</div><div className="val">{value}</div>{sub && <div className="sub">{sub}</div>}</div>;
}

function useOptions() { return useAsync<any>(() => api.get('/inventory/options'), []); }

// =================================================================== page
export function InventoryPage() {
  const t = useT();
  const { can } = useAuth();
  const staffView = can('inventory.manage', 'inventory.view', 'inventory.approve');
  const [params, setParams] = useSearchParams();
  const opts = useOptions();
  if (!staffView) return <RequesterPage />;
  type Tab = 'stock' | 'requisitions' | 'receipts' | 'suppliers' | 'reports' | 'settings';
  const tabs: [Tab, string][] = [['stock', t('Stock')], ['requisitions', t('Requests')], ['receipts', t('Goods received')], ['suppliers', t('Suppliers')], ['reports', t('Reports')], ['settings', t('Stores & settings')]];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? 'stock') as Tab;
  return (
    <div className="page">
      <PageHead title={t('Inventory')} sub={can('inventory.manage') ? t('Items, stock, goods received, issues and staff requests') : t('Stock, staff requests and store reports')} />
      <Tabs tabs={tabs} value={tab} onChange={k => setParams(k === 'stock' ? {} : { tab: k })} />
      <div style={{ marginTop: 14 }}>
        {opts.loading && !opts.data ? <Loading /> : opts.error ? <ErrorBox error={opts.error} onRetry={opts.reload} /> : <>
          {tab === 'stock' && <StockTab opts={opts.data} lowFirst={params.get('low') === '1'} />}
          {tab === 'requisitions' && <RequisitionsTab opts={opts.data} openId={params.get('id')} />}
          {tab === 'receipts' && <ReceiptsTab opts={opts.data} />}
          {tab === 'suppliers' && <SuppliersTab />}
          {tab === 'reports' && <ReportsTab />}
          {tab === 'settings' && <SettingsTab opts={opts.data} reload={opts.reload} />}
        </>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- stock
function StockTab({ opts, lowFirst }: { opts: any; lowFirst: boolean }) {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const manager = can('inventory.manage');
  const [f, setF] = useState({ q: '', category: '', location: '', low: lowFirst });
  const qs = new URLSearchParams({ ...(f.q.trim() ? { q: f.q.trim() } : {}), ...(f.category ? { category: f.category } : {}), ...(f.location ? { location: f.location } : {}), ...(f.low ? { low: '1' } : {}) }).toString();
  const list = useAsync<any[]>(() => api.get(`/inventory/items${qs ? `?${qs}` : ''}`), [qs]);
  const [open, setOpen] = useState<string | null>(null);
  const [modal, setModal] = useState<null | 'receive' | 'issue' | 'item'>(null);
  const locName = (id: string) => opts.locations.find((l: any) => l.id === id)?.name ?? '';
  const rows = list.data ?? [];
  const value = rows.reduce((n, r) => n + r.value, 0);
  return (
    <>
      <div className="grid g4" style={{ marginBottom: 14 }}>
        <Kpi label={t('Items')} value={rows.length} />
        <Kpi label={t('Stock value')} value={rs(value)} sub={t('at average cost')} />
        <Kpi label={t('Low in stock')} value={rows.filter(r => r.low).length} sub={t('at or below reorder level')} />
        <Kpi label={t('Stores')} value={opts.locations.filter((l: any) => l.active).length} />
      </div>
      <Card title={t('Stock on hand')} pad={false} right={<div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="btn sm" onClick={() => download('/inventory/reports/stock.csv', `stock-on-hand-${pkToday()}.csv`).catch(e => toast(errorText(e)))}><Icon name="i-download" size="sm" /> CSV</button>
        {manager && <>
          <button className="btn sm" onClick={() => setModal('item')}><Icon name="i-plus" size="sm" /> {t('Add item')}</button>
          <button className="btn sm" onClick={() => setModal('issue')}>{t('Issue items')}</button>
          <button className="btn sm primary" onClick={() => setModal('receive')}><Icon name="i-download" size="sm" /> {t('Receive goods')}</button></>}
      </div>}>
        <div className="row" style={{ gap: 8, padding: 12, flexWrap: 'wrap' }}>
          <input className="input" style={{ width: 220 }} placeholder={t('Search item or code')} value={f.q} onChange={e => setF({ ...f, q: e.target.value })} />
          <select className="input" style={{ width: 'auto' }} value={f.category} onChange={e => setF({ ...f, category: e.target.value })} aria-label={t('Category')}>
            <option value="">{t('All categories')}</option>{opts.categories.map((c: string) => <option key={c} value={c}>{t(c)}</option>)}</select>
          <select className="input" style={{ width: 'auto' }} value={f.location} onChange={e => setF({ ...f, location: e.target.value })} aria-label={t('Store')}>
            <option value="">{t('All stores')}</option>{opts.locations.filter((l: any) => l.active).map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
          <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.low} onChange={e => setF({ ...f, low: e.target.checked })} /> {t('Low in stock only')}</label>
        </div>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !rows.length ? <Empty text={t('No items found.')} icon="i-tag" /> : (
          <div className="tbl-wrap"><table className="tbl">
            <thead><tr><th>{t('Code')}</th><th>{t('Item')}</th><th>{t('Category')}</th><th style={R}>{t('In stock')}</th><th>{t('Stores')}</th>
              <th style={R}>{t('Reorder level')}</th><th style={R}>{t('Average cost')}</th><th style={R}>{t('Value')}</th></tr></thead>
            <tbody>{rows.map(i => (
              <tr key={i.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(i.id)}>
                <td className="muted" style={{ whiteSpace: 'nowrap' }}>{i.code}</td>
                <td><b>{i.name}</b>{i.low && <span className="chip bad" style={{ marginLeft: 6 }}>{t('Low')}</span>}</td>
                <td>{t(i.category)}</td>
                <td style={{ ...R, color: i.low ? 'var(--danger)' : undefined }}><b>{num(i.qty)}</b> {i.unit}</td>
                <td className="small">{i.stores.map((s: any) => `${locName(s.locationId)} ${num(s.qty)}`).join(' · ') || '—'}</td>
                <td style={R}>{num(i.reorderLevel)}</td><td style={R}>{rs(i.avgCost)}</td><td style={R}>{rs(i.value)}</td>
              </tr>))}</tbody>
          </table></div>)}
      </Card>
      {open && <ItemModal id={open} opts={opts} onClose={() => setOpen(null)} onChanged={list.reload} />}
      {modal === 'item' && <ItemForm opts={opts} onClose={() => setModal(null)} onSaved={() => { setModal(null); list.reload(); }} />}
      {modal === 'receive' && <ReceiveModal opts={opts} onClose={() => setModal(null)} onSaved={() => { setModal(null); list.reload(); }} />}
      {modal === 'issue' && <IssueModal opts={opts} onClose={() => setModal(null)} onSaved={() => { setModal(null); list.reload(); }} />}
    </>
  );
}

/** Item lines for receipts, issues and requests. */
function LinesEditor({ items, lines, setLines, withCost, locationId, error }: {
  items: any[]; lines: any[]; setLines: (l: any[]) => void; withCost?: boolean; locationId?: string; error?: string;
}) {
  const t = useT();
  const set = (i: number, k: string, v: string) => setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const avail = (id: string) => {
    const it = items.find(x => x.id === id);
    if (!it) return null;
    return locationId ? (it.stores.find((s: any) => s.locationId === locationId)?.qty ?? 0) : it.qty;
  };
  return (
    <div style={{ marginTop: 10 }}>
      {error && <div className="hint" style={{ color: 'var(--danger)' }}>{error}</div>}
      <table className="tbl"><thead><tr><th>{t('Item')}</th><th style={R}>{t('Quantity')}</th>{withCost && <th style={R}>{t('Unit cost (Rs)')}</th>}{withCost && <th style={R}>{t('Amount')}</th>}<th></th></tr></thead>
        <tbody>{lines.map((l, i) => {
          const it = items.find(x => x.id === l.itemId), a = avail(l.itemId);
          return (
            <tr key={i}>
              <td><select className="input" value={l.itemId} onChange={e => set(i, 'itemId', e.target.value)} aria-label={t('Item')} style={{ minWidth: 220 }}>
                <option value="">{t('Choose')}</option>
                {items.map(x => <option key={x.id} value={x.id} disabled={lines.some((y, j) => j !== i && y.itemId === x.id)}>{x.name} · {x.code}</option>)}</select>
                {it && !withCost && <div className="muted small">{t('In store')}: {num(a)} {it.unit}</div>}</td>
              <td style={R}><input className="input" type="number" min={0} step="any" value={l.qty} onChange={e => set(i, 'qty', e.target.value)} style={{ width: 90 }} aria-label={t('Quantity')} /> <span className="muted small">{it?.unit}</span></td>
              {withCost && <td style={R}><input className="input" type="number" min={0} step="any" value={l.unitCost} onChange={e => set(i, 'unitCost', e.target.value)} style={{ width: 100 }} aria-label={t('Unit cost (Rs)')} /></td>}
              {withCost && <td style={R}>{rs(Number(l.qty || 0) * Number(l.unitCost || 0))}</td>}
              <td><button className="btn ghost sm" onClick={() => setLines(lines.filter((_, j) => j !== i))} aria-label={t('Remove')}><Icon name="i-x" size="sm" /></button></td>
            </tr>);
        })}</tbody></table>
      <button className="btn sm" style={{ marginTop: 6 }} onClick={() => setLines([...lines, { itemId: '', qty: '', unitCost: '' }])}><Icon name="i-plus" size="sm" /> {t('Add item')}</button>
    </div>
  );
}
const cleanLines = (lines: any[], withCost = false) => lines.filter(l => l.itemId).map(l => ({ itemId: l.itemId, qty: Number(l.qty), ...(withCost ? { unitCost: Number(l.unitCost || 0) } : {}) }));

function ReceiveModal({ opts, onClose, onSaved }: { opts: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const items = useAsync<any[]>(() => api.get('/inventory/items'), []);
  const active = opts.locations.filter((l: any) => l.active);
  const f = useForm({ supplierId: '', locationId: active[0]?.id ?? '', receivedOn: pkToday(), invoiceNo: '', note: '' });
  const [lines, setLines] = useState<any[]>([{ itemId: '', qty: '', unitCost: '' }]);
  const total = lines.reduce((n, l) => n + Number(l.qty || 0) * Number(l.unitCost || 0), 0);
  return (
    <Modal title={t('Receive goods')} wide onClose={onClose} footer={<>
      <span className="muted" style={{ marginRight: 'auto' }}>{t('Total')}: <b>{rs(total)}</b></span>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post('/inventory/receipts', { ...f.values, supplierId: f.values.supplierId || null, invoiceNo: f.values.invoiceNo || null, note: f.values.note || null, lines: cleanLines(lines, true) });
        toast(`${t('Goods received')}: ${r.receiptNo}`); onSaved();
      })}>{f.busy ? '…' : t('Save receipt')}</button></>}>
      <div className="form-grid">
        <Field label={t('Supplier')} error={f.errors.supplierId}><select {...f.bind('supplierId')}><option value="">{t('Not recorded')}</option>{opts.suppliers.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>
        <Field label={t('Into store')} required error={f.errors.locationId}><select {...f.bind('locationId')}>{active.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <Field label={t('Received on')} required error={f.errors.receivedOn}><input type="date" {...f.bind('receivedOn')} max={pkToday()} /></Field>
        <Field label={t('Supplier invoice no.')} error={f.errors.invoiceNo}><input {...f.bind('invoiceNo')} maxLength={60} /></Field>
      </div>
      <LinesEditor items={items.data ?? []} lines={lines} setLines={setLines} withCost error={f.errors.lines} />
      <Field label={t('Note')} full><input {...f.bind('note')} maxLength={300} /></Field>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function IssueModal({ opts, onClose, onSaved }: { opts: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const items = useAsync<any[]>(() => api.get('/inventory/items'), []);
  const active = opts.locations.filter((l: any) => l.active);
  const f = useForm({ locationId: active[0]?.id ?? '', staffId: '', department: '', note: '' });
  const [lines, setLines] = useState<any[]>([{ itemId: '', qty: '' }]);
  return (
    <Modal title={t('Issue items')} wide onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post('/inventory/issues', { ...f.values, staffId: f.values.staffId || null, department: f.values.department || null, note: f.values.note || null, lines: cleanLines(lines) });
        toast(`${t('Items issued')}: ${rs(r.value)}`); onSaved();
      })}>{f.busy ? '…' : t('Issue')}</button></>}>
      <p className="muted small">{t('For items handed over without a written request. Staff requests are issued from the Requests tab.')}</p>
      <div className="form-grid">
        <Field label={t('From store')} required error={f.errors.locationId}><select {...f.bind('locationId')}>{active.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <Field label={t('Issued to')} error={f.errors.staffId}><select {...f.bind('staffId')}><option value="">{t('A department')}</option>{opts.staff.map((s: any) => <option key={s.id} value={s.id}>{s.name} · {s.employeeNo}</option>)}</select></Field>
        <Field label={t('Department')} error={f.errors.department} hint={f.values.staffId ? t('Leave empty to use the staff member’s department') : undefined}>
          <input {...f.bind('department')} maxLength={60} list="inv-depts" placeholder="Administration" /></Field>
        <datalist id="inv-depts">{['Administration', 'Teaching', 'Maintenance', 'Accounts', 'Library', 'Transport', 'Science lab', 'Sports'].map(d => <option key={d} value={d} />)}</datalist>
        <Field label={t('Note')}><input {...f.bind('note')} maxLength={300} /></Field>
      </div>
      <LinesEditor items={items.data ?? []} lines={lines} setLines={setLines} locationId={f.values.locationId} error={f.errors.lines} />
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function ItemForm({ opts, item, onClose, onSaved }: { opts: any; item?: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ code: item?.code ?? '', name: item?.name ?? '', category: item?.category ?? 'Stationery', unit: item?.unit ?? 'pcs', reorderLevel: String(item?.reorderLevel ?? 0), description: item?.description ?? '', active: item?.active ?? true });
  return (
    <Modal title={item ? t('Edit item') : t('Add item')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const body = { ...f.values, reorderLevel: Number(f.values.reorderLevel || 0), description: f.values.description || null };
        if (item) await api.put(`/inventory/items/${item.id}`, body); else await api.post('/inventory/items', body);
        toast(t('Item saved')); onSaved();
      })}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Name')} required full error={f.errors.name}><input {...f.bind('name')} maxLength={120} placeholder={t('For example: Whiteboard marker (box of 10)')} /></Field>
        <Field label={t('Code')} required error={f.errors.code}><input {...f.bind('code')} maxLength={20} placeholder="STA-010" /></Field>
        <Field label={t('Category')} required error={f.errors.category}><input {...f.bind('category')} maxLength={40} list="inv-cats" /></Field>
        <datalist id="inv-cats">{opts.categories.map((c: string) => <option key={c} value={c} />)}</datalist>
        <Field label={t('Unit')} required error={f.errors.unit}><input {...f.bind('unit')} maxLength={20} list="inv-units" /></Field>
        <datalist id="inv-units">{['pcs', 'box', 'ream', 'packet', 'pack', 'litre', 'bottle', 'sheet', 'kg', 'set'].map(u => <option key={u} value={u} />)}</datalist>
        <Field label={t('Reorder level')} error={f.errors.reorderLevel} hint={t('Alert when stock falls to this')}><input type="number" min={0} {...f.bind('reorderLevel')} /></Field>
        <Field label={t('Description')} full error={f.errors.description}><input {...f.bind('description')} maxLength={500} /></Field>
        {item && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.values.active} onChange={e => f.set('active', e.target.checked)} /> {t('Active')}</label>}
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function ItemModal({ id, opts, onClose, onChanged }: { id: string; opts: any; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const manager = can('inventory.manage');
  const d = useAsync<any>(() => api.get(`/inventory/items/${id}`), [id]);
  const [action, setAction] = useState<null | 'adjust' | 'transfer' | 'return' | 'edit'>(null);
  const changed = () => { setAction(null); d.reload(); onChanged(); };
  const i = d.data;
  return (
    <Modal title={i ? `${i.name} · ${i.code}` : t('Item')} wide onClose={onClose} footer={i && <>
      <button className="btn" onClick={() => download(`/inventory/items/${id}/ledger.csv`, `ledger-${i.code}.csv`).catch(e => toast(errorText(e)))}><Icon name="i-download" size="sm" /> {t('Ledger CSV')}</button>
      {manager && <>
        <button className="btn" onClick={() => setAction('edit')}>{t('Edit')}</button>
        <button className="btn" onClick={() => setAction('return')}>{t('Return')}</button>
        <button className="btn" onClick={() => setAction('transfer')}>{t('Transfer')}</button>
        <button className="btn" onClick={() => setAction('adjust')}>{t('Adjust')}</button></>}</>}>
      {d.loading && !i ? <Loading /> : d.error || !i ? <ErrorBox error={d.error} /> : <>
        <div className="grid g4" style={{ marginBottom: 12 }}>
          <Kpi label={t('In stock')} value={`${num(i.qty)} ${i.unit}`} sub={i.low ? t('Low in stock') : undefined} />
          <Kpi label={t('Reorder level')} value={num(i.reorderLevel)} />
          <Kpi label={t('Average cost')} value={rs(i.avgCost)} />
          <Kpi label={t('Value')} value={rs(i.value)} />
        </div>
        <div className="small" style={{ marginBottom: 10 }}>{t(i.category)} · {i.stores.map((s: any) => `${s.location}: ${num(s.qty)}`).join(' · ')}{i.description ? ` · ${i.description}` : ''}</div>
        <h4 style={{ margin: '6px 0' }}>{t('Stock ledger')}</h4>
        <div className="tbl-wrap" style={{ maxHeight: 340, overflow: 'auto' }}><table className="tbl">
          <thead><tr><th>{t('Date')}</th><th>{t('Movement')}</th><th>{t('Store')}</th><th style={R}>{t('Quantity')}</th><th style={R}>{t('Unit cost')}</th><th style={R}>{t('Balance')}</th><th>{t('Details')}</th></tr></thead>
          <tbody>{i.ledger.map((m: any) => (
            <tr key={m.id}><td style={{ whiteSpace: 'nowrap' }}>{fmtDateTime(m.at)}</td><td>{t(KIND[m.kind])}</td><td>{m.location}</td>
              <td style={{ ...R, color: m.qty < 0 ? 'var(--danger)' : 'var(--success)' }}>{m.qty > 0 ? '+' : ''}{num(m.qty)}</td><td style={R}>{rs(m.unitCost)}</td><td style={R}>{num(m.balance)}</td>
              <td className="small">{[m.receiptNo && `${m.receiptNo}${m.supplier ? ` · ${m.supplier}` : ''}`, m.reqNo, m.issuedTo, m.department, m.reason].filter(Boolean).join(' · ')} <span className="muted">· {m.by}</span></td></tr>))}</tbody>
        </table></div>
      </>}
      {action === 'edit' && i && <ItemForm opts={opts} item={i} onClose={() => setAction(null)} onSaved={changed} />}
      {action && action !== 'edit' && i && <MoveModal kind={action} item={i} opts={opts} onClose={() => setAction(null)} onSaved={changed} />}
    </Modal>
  );
}

function MoveModal({ kind, item, opts, onClose, onSaved }: { kind: 'adjust' | 'transfer' | 'return'; item: any; opts: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const active = opts.locations.filter((l: any) => l.active);
  const f = useForm({ locationId: active[0]?.id ?? '', toId: active[1]?.id ?? '', direction: '-', qty: '', staffId: '', reason: '' });
  const have = item.stores.find((s: any) => s.locationId === f.values.locationId)?.qty ?? 0;
  const title = kind === 'adjust' ? t('Adjust stock') : kind === 'transfer' ? t('Transfer between stores') : t('Return to store');
  return (
    <Modal title={`${title} · ${item.name}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values, q = Number(v.qty);
        if (kind === 'adjust') await api.post('/inventory/adjustments', { itemId: item.id, locationId: v.locationId, qty: v.direction === '-' ? -q : q, reason: v.reason });
        if (kind === 'transfer') await api.post('/inventory/transfers', { itemId: item.id, fromId: v.locationId, toId: v.toId, qty: q, note: v.reason || null });
        if (kind === 'return') await api.post('/inventory/returns', { itemId: item.id, locationId: v.locationId, qty: q, staffId: v.staffId || null, reason: v.reason });
        toast(t('Stock updated')); onSaved();
      })}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={kind === 'transfer' ? t('From store') : t('Store')} required error={f.errors.locationId} hint={`${t('In store')}: ${num(have)} ${item.unit}`}>
          <select {...f.bind('locationId')}>{active.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        {kind === 'transfer' && <Field label={t('To store')} required error={f.errors.toId}><select {...f.bind('toId')}>{active.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>}
        {kind === 'adjust' && <Field label={t('Change')}><select {...f.bind('direction')}><option value="-">{t('Remove from stock')}</option><option value="+">{t('Add to stock')}</option></select></Field>}
        <Field label={`${t('Quantity')} (${item.unit})`} required error={f.errors.qty}><input type="number" min={0} step="any" {...f.bind('qty')} /></Field>
        {kind === 'return' && <Field label={t('Returned by')}><select {...f.bind('staffId')}><option value="">{t('Not recorded')}</option>{opts.staff.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></Field>}
        <Field label={kind === 'transfer' ? t('Note') : t('Reason')} required={kind !== 'transfer'} full error={f.errors.reason}>
          <input {...f.bind('reason')} maxLength={300} placeholder={kind === 'adjust' ? t('For example: Broken, expired, stock count difference') : ''} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------------------------- requisitions
function RequisitionsTab({ opts, openId }: { opts: any; openId: string | null }) {
  const t = useT();
  const { can } = useAuth();
  const [status, setStatus] = useState('pending,approved,partly_issued');
  const list = useAsync<any[]>(() => api.get(`/inventory/requisitions${status ? `?status=${status}` : ''}`), [status]);
  const [open, setOpen] = useState<string | null>(openId);
  const [add, setAdd] = useState(false);
  return (
    <Card title={t('Staff requests')} pad={false} right={<div className="row" style={{ gap: 8 }}>
      <select className="input" style={{ width: 'auto' }} value={status} onChange={e => setStatus(e.target.value)} aria-label={t('Status')}>
        <option value="pending,approved,partly_issued">{t('Open')}</option><option value="pending">{t('Waiting for approval')}</option><option value="approved,partly_issued">{t('To issue')}</option>
        <option value="issued">{t('Issued')}</option><option value="rejected,cancelled">{t('Rejected or cancelled')}</option><option value="">{t('All')}</option></select>
      {can('inventory.request', 'inventory.manage') && <button className="btn sm primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('New request')}</button>}</div>}>
      <ReqTable list={list} onOpen={setOpen} showWho />
      {open && <ReqModal id={open} onClose={() => setOpen(null)} onChanged={list.reload} />}
      {add && <NewReqModal opts={opts} onClose={() => setAdd(false)} onSaved={() => { setAdd(false); list.reload(); }} />}
    </Card>
  );
}

function ReqTable({ list, onOpen, showWho }: { list: any; onOpen: (id: string) => void; showWho?: boolean }) {
  const t = useT();
  if (list.loading && !list.data) return <Loading />;
  if (list.error) return <ErrorBox error={list.error} onRetry={list.reload} />;
  if (!list.data.length) return <Empty text={t('No requests.')} icon="i-clipboard" />;
  return (
    <div className="tbl-wrap"><table className="tbl">
      <thead><tr><th>{t('Request no.')}</th><th>{t('Date')}</th>{showWho && <th>{t('Requested by')}</th>}<th>{t('Purpose')}</th><th style={R}>{t('Items')}</th>
        <th style={R}>{t('Estimated value')}</th><th>{t('Needed by')}</th><th>{t('Status')}</th></tr></thead>
      <tbody>{list.data.map((r: any) => (
        <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => onOpen(r.id)}>
          <td className="muted" style={{ whiteSpace: 'nowrap' }}>{r.reqNo}</td><td style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.createdAt)}</td>
          {showWho && <td><b>{r.requestedBy}</b>{r.department && <div className="muted small">{r.department}</div>}</td>}
          <td>{r.purpose}</td><td style={R}>{r.lines}</td><td style={R}>{rs(r.estValue)}</td><td>{fmtDate(r.neededBy)}</td>
          <td><StatusChip status={r.status} />{r.needsApproval && r.status === 'pending' && <div className="muted small">{t('needs approval')}</div>}</td>
        </tr>))}</tbody>
    </table></div>
  );
}

function ReqModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const d = useAsync<any>(() => api.get(`/inventory/requisitions/${id}`), [id]);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<null | 'reject' | 'cancel'>(null);
  const r = d.data;
  const run = async (fn: () => Promise<any>, msg: string) => {
    setBusy(true);
    try { await fn(); toast(msg); d.reload(); onChanged(); setQty({}); } catch (e) { toast(errorText(e)); } finally { setBusy(false); }
  };
  const approving = r && r.status === 'pending' && can('inventory.approve') && !r.mine;
  const issuing = r && ['approved', 'partly_issued'].includes(r.status) && can('inventory.manage');
  const canCancel = r && ((r.mine && ['pending', 'approved'].includes(r.status)) || (can('inventory.manage') && ['pending', 'approved', 'partly_issued'].includes(r.status)));
  const left = (l: any) => Math.max(0, (l.approved ?? 0) - l.issued);
  return (
    <Modal title={r ? `${t('Request')} ${r.reqNo}` : t('Request')} wide onClose={onClose} footer={r && <>
      {canCancel && <button className="btn" onClick={() => { setNote(''); setConfirm('cancel'); }}>{r.status === 'partly_issued' ? t('Close request') : t('Cancel request')}</button>}
      {approving && <>
        <button className="btn" disabled={busy} onClick={() => { setNote(''); setConfirm('reject'); }}>{t('Reject')}</button>
        <button className="btn primary" disabled={busy} onClick={() => run(() => api.post(`/inventory/requisitions/${id}/decide`, {
          approve: true, note: note || null, lines: r.lines.map((l: any) => ({ lineId: l.id, qty: qty[l.id] !== undefined ? Number(qty[l.id]) : l.requested })),
        }), t('Request approved'))}><Icon name="i-check" size="sm" /> {t('Approve')}</button></>}
      {issuing && <button className="btn primary" disabled={busy} onClick={() => run(() => api.post(`/inventory/requisitions/${id}/issue`, {
        lines: r.lines.map((l: any) => ({ lineId: l.id, qty: qty[l.id] !== undefined ? Number(qty[l.id]) : Math.min(left(l), l.inStore) })),
      }), t('Items issued'))}>{t('Issue items')}</button>}</>}>
      {d.loading && !r ? <Loading /> : d.error || !r ? <ErrorBox error={d.error} /> : <>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
          <div><b>{r.requestedBy}</b>{r.designation ? ` · ${r.designation}` : ''}{r.department ? ` · ${r.department}` : ''}<div className="muted small">{fmtDateTime(r.createdAt)} · {r.location}{r.neededBy ? ` · ${t('Needed by')} ${fmtDate(r.neededBy)}` : ''}</div></div>
          <div style={{ textAlign: 'right' }}><StatusChip status={r.status} /><div className="muted small">{t('Estimated value')} {rs(r.estValue)}</div></div>
        </div>
        <div className="info" style={{ marginBottom: 10 }}><Icon name="i-info" /><span>{r.purpose}</span></div>
        {r.decidedBy && <div className="small" style={{ marginBottom: 10 }}>{t('Decided by')} {r.decidedBy} · {fmtDateTime(r.decidedAt)}{r.decisionNote ? ` — ${r.decisionNote}` : ''}</div>}
        {!r.decidedBy && r.decisionNote && <div className="small" style={{ marginBottom: 10 }}>{r.decisionNote}</div>}
        <table className="tbl"><thead><tr><th>{t('Item')}</th><th style={R}>{t('Asked')}</th><th style={R}>{t('Approved')}</th><th style={R}>{t('Issued')}</th>
          {(approving || issuing) && <th style={R}>{t('In store')}</th>}{approving && <th style={R}>{t('Approve')}</th>}{issuing && <th style={R}>{t('Issue now')}</th>}</tr></thead>
          <tbody>{r.lines.map((l: any) => (
            <tr key={l.id}><td>{l.name} <span className="muted small">{l.code}</span></td><td style={R}>{num(l.requested)} {l.unit}</td><td style={R}>{num(l.approved)}</td><td style={R}>{num(l.issued)}</td>
              {(approving || issuing) && <td style={{ ...R, color: l.inStore < (issuing ? left(l) : l.requested) ? 'var(--danger)' : undefined }}>{num(l.inStore)}</td>}
              {approving && <td style={R}><input className="input" type="number" min={0} max={l.requested} step="any" style={{ width: 80 }} value={qty[l.id] ?? String(l.requested)} onChange={e => setQty({ ...qty, [l.id]: e.target.value })} aria-label={t('Approve')} /></td>}
              {issuing && <td style={R}><input className="input" type="number" min={0} max={left(l)} step="any" style={{ width: 80 }} value={qty[l.id] ?? String(Math.min(left(l), l.inStore))} onChange={e => setQty({ ...qty, [l.id]: e.target.value })} aria-label={t('Issue now')} /></td>}
            </tr>))}</tbody></table>
        {approving && <Field label={t('Note for the person who asked')}><input className="input" value={note} onChange={e => setNote(e.target.value)} maxLength={300} /></Field>}
        {issuing && r.lines.some((l: any) => l.inStore < left(l)) && <div className="info warn" style={{ marginTop: 10 }}><Icon name="i-alert" /><span>{t('Not everything is in stock. Issue what is available now; the request stays open for the rest.')}</span></div>}
      </>}
      {confirm === 'reject' && <Confirm title={t('Reject request')} danger confirmLabel={t('Reject')} onClose={() => setConfirm(null)}
        onConfirm={async () => { await api.post(`/inventory/requisitions/${id}/decide`, { approve: false, note }); toast(t('Request rejected')); d.reload(); onChanged(); }}>
        <Field label={t('Reason for the person who asked')} required><textarea className="input" rows={2} value={note} onChange={e => setNote(e.target.value)} maxLength={300} /></Field>
      </Confirm>}
      {confirm === 'cancel' && <Confirm title={r?.status === 'partly_issued' ? t('Close request') : t('Cancel request')} confirmLabel={t('Confirm')} onClose={() => setConfirm(null)}
        text={r?.status === 'partly_issued' ? t('The rest of this request will not be issued.') : undefined}
        onConfirm={async () => { await api.post(`/inventory/requisitions/${id}/cancel`, { reason: note }); toast(t('Request updated')); d.reload(); onChanged(); }}>
        <Field label={t('Reason')} required><input className="input" value={note} onChange={e => setNote(e.target.value)} maxLength={300} /></Field>
      </Confirm>}
    </Modal>
  );
}

function NewReqModal({ opts, onClose, onSaved }: { opts: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const items = useAsync<any[]>(() => api.get('/inventory/items'), []);
  const active = opts.locations.filter((l: any) => l.active);
  const f = useForm({ locationId: active[0]?.id ?? '', purpose: '', neededBy: '' });
  const [lines, setLines] = useState<any[]>([{ itemId: '', qty: '' }]);
  return (
    <Modal title={t('New store request')} wide onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post('/inventory/requisitions', { ...f.values, neededBy: f.values.neededBy || null, lines: cleanLines(lines).map(({ itemId, qty }) => ({ itemId, qty })) });
        toast(r.needsApproval ? `${r.reqNo}: ${t('sent for approval')}` : `${r.reqNo}: ${t('sent to the store')}`); onSaved();
      })}>{f.busy ? '…' : t('Send request')}</button></>}>
      <p className="muted small">{t('Small requests go straight to the store; larger ones are approved by the Principal or School Admin first.')} ({t('Limit')} {rs(opts.settings.approvalAbove)})</p>
      <div className="form-grid">
        <Field label={t('Store')} required error={f.errors.locationId}><select {...f.bind('locationId')}>{active.map((l: any) => <option key={l.id} value={l.id}>{l.name}</option>)}</select></Field>
        <Field label={t('Needed by')} error={f.errors.neededBy}><input type="date" {...f.bind('neededBy')} min={pkToday()} /></Field>
        <Field label={t('Purpose')} required full error={f.errors.purpose}><input {...f.bind('purpose')} maxLength={300} placeholder={t('For example: Class 5 science practical')} /></Field>
      </div>
      <LinesEditor items={items.data ?? []} lines={lines} setLines={setLines} locationId={f.values.locationId} error={f.errors.lines} />
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

/** Staff without store rights: their own requests. */
function RequesterPage() {
  const t = useT();
  const [params] = useSearchParams();
  const opts = useOptions();
  const list = useAsync<any[]>(() => api.get('/inventory/requisitions?mine=1'), []);
  const [open, setOpen] = useState<string | null>(params.get('id'));
  const [add, setAdd] = useState(false);
  return (
    <div className="page">
      <PageHead title={t('Store requests')} sub={t('Ask the school store for stationery, lab, sports and other supplies')}
        actions={opts.data && <button className="btn primary" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('New request')}</button>} />
      <Card pad={false}><ReqTable list={list} onOpen={setOpen} /></Card>
      {open && <ReqModal id={open} onClose={() => setOpen(null)} onChanged={list.reload} />}
      {add && opts.data && <NewReqModal opts={opts.data} onClose={() => setAdd(false)} onSaved={() => { setAdd(false); list.reload(); }} />}
    </div>
  );
}

// ------------------------------------------------------------------- receipts
function ReceiptsTab({ opts }: { opts: any }) {
  const t = useT();
  const [supplier, setSupplier] = useState('');
  const list = useAsync<any[]>(() => api.get(`/inventory/receipts${supplier ? `?supplier=${supplier}` : ''}`), [supplier]);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Card title={t('Goods received')} pad={false} right={<select className="input" style={{ width: 'auto' }} value={supplier} onChange={e => setSupplier(e.target.value)} aria-label={t('Supplier')}>
      <option value="">{t('All suppliers')}</option>{opts.suppliers.map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>}>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No goods received yet.')} icon="i-download" /> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{t('Receipt no.')}</th><th>{t('Received on')}</th><th>{t('Supplier')}</th><th>{t('Invoice no.')}</th><th>{t('Store')}</th><th style={R}>{t('Items')}</th><th style={R}>{t('Total')}</th><th>{t('Received by')}</th></tr></thead>
          <tbody>{list.data!.map(r => (
            <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(r.id)}>
              <td className="muted" style={{ whiteSpace: 'nowrap' }}>{r.receiptNo}</td><td>{fmtDate(r.receivedOn)}</td><td>{r.supplier ?? '—'}</td><td>{r.invoiceNo ?? '—'}</td>
              <td>{r.location}</td><td style={R}>{r.lines}</td><td style={R}><b>{rs(r.total)}</b></td><td>{r.receivedBy}</td></tr>))}</tbody>
        </table></div>)}
      {open && <ReceiptModal id={open} onClose={() => setOpen(null)} />}
    </Card>
  );
}

function ReceiptModal({ id, onClose }: { id: string; onClose: () => void }) {
  const t = useT();
  const d = useAsync<any>(() => api.get(`/inventory/receipts/${id}`), [id]);
  const r = d.data;
  return (
    <Modal title={r ? `${t('Goods received')} ${r.receiptNo}` : t('Goods received')} wide onClose={onClose}>
      {d.loading && !r ? <Loading /> : d.error || !r ? <ErrorBox error={d.error} /> : <>
        <div className="small" style={{ marginBottom: 10 }}>{fmtDate(r.receivedOn)} · {r.supplier ?? t('Supplier not recorded')}{r.invoiceNo ? ` · ${t('Invoice')} ${r.invoiceNo}` : ''} · {r.location} · {r.receivedBy}{r.note ? ` · ${r.note}` : ''}</div>
        <table className="tbl"><thead><tr><th>{t('Code')}</th><th>{t('Item')}</th><th style={R}>{t('Quantity')}</th><th style={R}>{t('Unit cost')}</th><th style={R}>{t('Amount')}</th></tr></thead>
          <tbody>{r.lines.map((l: any, i: number) => <tr key={i}><td className="muted">{l.code}</td><td>{l.name}</td><td style={R}>{num(l.qty)} {l.unit}</td><td style={R}>{rs(l.unitCost)}</td><td style={R}>{rs(l.value)}</td></tr>)}
            <tr><td colSpan={4}><b>{t('Total')}</b></td><td style={R}><b>{rs(r.total)}</b></td></tr></tbody></table>
      </>}
    </Modal>
  );
}

// ------------------------------------------------------------------- suppliers
function SuppliersTab() {
  const t = useT();
  const { can } = useAuth();
  const list = useAsync<any[]>(() => api.get('/inventory/suppliers'), []);
  const [edit, setEdit] = useState<any>(null);
  return (
    <Card title={t('Suppliers')} pad={false} right={can('inventory.manage') && <button className="btn sm primary" onClick={() => setEdit({})}><Icon name="i-plus" size="sm" /> {t('Add supplier')}</button>}>
      {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('No suppliers yet.')} /> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{t('Name')}</th><th>{t('Contact')}</th><th>{t('Phone')}</th><th>{t('NTN')}</th><th style={R}>{t('Receipts')}</th><th style={R}>{t('Last 12 months')}</th><th>{t('Last delivery')}</th><th></th></tr></thead>
          <tbody>{list.data!.map(s => (
            <tr key={s.id} style={{ opacity: s.active ? 1 : 0.6 }}><td><b>{s.name}</b>{s.address && <div className="muted small">{s.address}</div>}</td><td>{s.contactPerson ?? '—'}</td><td>{s.phone ?? '—'}</td>
              <td>{s.ntn ?? '—'}</td><td style={R}>{s.receipts}</td><td style={R}>{rs(s.lastYear)}</td><td>{fmtDate(s.lastReceipt)}</td>
              <td>{can('inventory.manage') && <button className="btn ghost sm" onClick={() => setEdit(s)}>{t('Edit')}</button>}</td></tr>))}</tbody>
        </table></div>)}
      {edit && <SupplierModal s={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); list.reload(); }} />}
    </Card>
  );
}

function SupplierModal({ s, onClose, onSaved }: { s: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ name: s.name ?? '', contactPerson: s.contactPerson ?? '', phone: s.phone ?? '', email: s.email ?? '', address: s.address ?? '', ntn: s.ntn ?? '', active: s.active ?? true });
  return (
    <Modal title={s.id ? t('Edit supplier') : t('Add supplier')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values, body = { ...v, contactPerson: v.contactPerson || null, phone: v.phone || null, email: v.email || null, address: v.address || null, ntn: v.ntn || null };
        if (s.id) await api.put(`/inventory/suppliers/${s.id}`, body); else await api.post('/inventory/suppliers', body);
        toast(t('Supplier saved')); onSaved();
      })}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Name')} required full error={f.errors.name}><input {...f.bind('name')} maxLength={120} /></Field>
        <Field label={t('Contact person')} error={f.errors.contactPerson}><input {...f.bind('contactPerson')} maxLength={120} /></Field>
        <Field label={t('Phone')} error={f.errors.phone}><input {...f.bind('phone')} maxLength={20} /></Field>
        <Field label={t('Email')} error={f.errors.email}><input type="email" {...f.bind('email')} /></Field>
        <Field label={t('NTN')} error={f.errors.ntn}><input {...f.bind('ntn')} maxLength={20} /></Field>
        <Field label={t('Address')} full error={f.errors.address}><input {...f.bind('address')} maxLength={300} /></Field>
        {s.id && <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={f.values.active} onChange={e => f.set('active', e.target.checked)} /> {t('Active')}</label>}
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// ------------------------------------------------------------------- reports
function ReportsTab() {
  const t = useT();
  const toast = useToast();
  const [f, setF] = useState({ from: `${pkToday().slice(0, 8)}01`, to: pkToday(), by: 'department' });
  const qs = `from=${f.from}&to=${f.to}&by=${f.by}`;
  const r = useAsync<any>(() => api.get(`/inventory/reports/consumption?${qs}`), [qs]);
  return (
    <Card title={t('Consumption')} pad={false} right={<div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <input type="date" className="input" style={{ width: 'auto' }} value={f.from} onChange={e => setF({ ...f, from: e.target.value })} aria-label={t('From')} />
      <input type="date" className="input" style={{ width: 'auto' }} value={f.to} onChange={e => setF({ ...f, to: e.target.value })} aria-label={t('To')} />
      <select className="input" style={{ width: 'auto' }} value={f.by} onChange={e => setF({ ...f, by: e.target.value })} aria-label={t('Group by')}>
        <option value="department">{t('By department')}</option><option value="staff">{t('By staff member')}</option><option value="item">{t('By item')}</option></select>
      <button className="btn sm" onClick={() => download(`/inventory/reports/consumption?${qs}&format=csv`, `store-consumption-${f.from}-${f.to}.csv`).catch(e => toast(errorText(e)))}><Icon name="i-download" size="sm" /> CSV</button>
    </div>}>
      <p className="muted small" style={{ padding: '0 12px' }}>{t('Items issued less items returned, at the cost when they left the store.')}</p>
      {r.loading && !r.data ? <Loading /> : r.error || !r.data ? <ErrorBox error={r.error} onRetry={r.reload} /> : !r.data.rows.length ? <Empty text={t('Nothing issued in this period.')} /> : (
        <div className="tbl-wrap"><table className="tbl">
          <thead><tr><th>{f.by === 'item' ? t('Item') : f.by === 'staff' ? t('Staff member') : t('Department')}</th><th style={R}>{t('Different items')}</th><th style={R}>{t('Quantity')}</th><th style={R}>{t('Value')}</th><th style={{ width: '30%' }}></th></tr></thead>
          <tbody>{r.data.rows.map((x: any) => (
            <tr key={x.label}><td><b>{t(x.label)}</b></td><td style={R}>{x.items}</td><td style={R}>{num(x.qty)}</td><td style={R}>{rs(x.value)}</td>
              <td><div style={{ height: 8, borderRadius: 4, background: 'var(--accent)', width: `${Math.max(2, (x.value / r.data.rows[0].value) * 100)}%` }} /></td></tr>))}
            <tr><td><b>{t('Total')}</b></td><td></td><td></td><td style={R}><b>{rs(r.data.total)}</b></td><td></td></tr></tbody>
        </table></div>)}
    </Card>
  );
}

// ------------------------------------------------------------------- settings
function SettingsTab({ opts, reload }: { opts: any; reload: () => void }) {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const manager = can('inventory.manage');
  const [limit, setLimit] = useState(String(opts.settings.approvalAbove));
  const [add, setAdd] = useState(false);
  const toggle = async (l: any) => { try { await api.patch(`/inventory/locations/${l.id}`, { active: !l.active }); reload(); } catch (e) { toast(errorText(e)); } };
  return (
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 3fr) minmax(0, 2fr)', gap: 16, alignItems: 'start' }}>
      <Card title={t('Stores')} pad={false} right={manager && <button className="btn sm" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('Add store')}</button>}>
        <table className="tbl"><thead><tr><th>{t('Name')}</th><th>{t('Campus')}</th><th>{t('Status')}</th><th></th></tr></thead>
          <tbody>{opts.locations.map((l: any) => (
            <tr key={l.id} style={{ opacity: l.active ? 1 : 0.6 }}><td><b>{l.name}</b></td><td>{l.campus ?? '—'}</td><td><StatusChip status={l.active ? 'active' : 'deactivated'} /></td>
              <td>{manager && <button className="btn ghost sm" onClick={() => toggle(l)}>{l.active ? t('Close store') : t('Reopen')}</button>}</td></tr>))}</tbody></table>
      </Card>
      <Card title={t('Approval of requests')}>
        <Field label={t('Requests worth more than (Rs) need approval')} hint={t('Valued at average cost. Below this they go straight to the store. 0 means every request is approved first.')}>
          <input type="number" className="input" min={0} step={500} value={limit} onChange={e => setLimit(e.target.value)} disabled={!manager} /></Field>
        {manager && <button className="btn primary sm" style={{ marginTop: 10 }} onClick={async () => {
          try { await api.put('/inventory/settings', { approvalAbove: Number(limit || 0) }); toast(t('Settings saved')); reload(); } catch (e) { toast(errorText(e)); }
        }}>{t('Save')}</button>}
      </Card>
      {add && <LocationModal opts={opts} onClose={() => setAdd(false)} onSaved={() => { setAdd(false); reload(); }} />}
    </div>
  );
}

function LocationModal({ opts, onClose, onSaved }: { opts: any; onClose: () => void; onSaved: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ name: '', campusId: '' });
  return (
    <Modal title={t('Add store')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => { await api.post('/inventory/locations', { name: f.values.name, campusId: f.values.campusId || null }); toast(t('Store added')); onSaved(); })}>{t('Add')}</button></>}>
      <div className="form-grid">
        <Field label={t('Name')} required error={f.errors.name}><input {...f.bind('name')} maxLength={60} placeholder={t('For example: Science lab store')} /></Field>
        <Field label={t('Campus')}><select {...f.bind('campusId')}><option value="">—</option>{opts.campuses.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}
