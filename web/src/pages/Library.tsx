// Library (SRS 5.14, Release 2): issue/return desk, catalogue with copies and duplicate-ISBN handling (FR-LIB-01),
// loans with renewals, fines and lost books, reports and settings (FR-LIB-02). Families and staff see their own books.
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, ApiError, qs } from '../api';
import { useAuth } from '../auth';
import { useT } from '../i18n';
import {
  Card, Confirm, Empty, ErrorBox, Field, fmtDate, Icon, Loading, Modal, PageHead, StatusChip, Tabs,
  errorText, useAsync, useForm, useToast,
} from '../ui';

const rs = (n: number) => `Rs ${Math.round(Number(n) || 0).toLocaleString('en-PK')}`;
const isoToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);

type Loan = {
  id: string; status: 'issued' | 'returned' | 'lost'; issuedOn: string; dueOn: string; returnedOn: string | null; renewals: number;
  returnCondition: string | null; fineAmount: number; fineStatus: 'none' | 'due' | 'paid' | 'waived'; fineReceiptNo: string | null;
  fineSettledOn: string | null; fineWaiveReason: string | null; borrowerKind: 'student' | 'staff'; studentId: string | null; staffId: string | null;
  borrowerName: string; borrowerNo: string | null; classSection: string | null; bookId: string; title: string; author: string; accessionNo: string;
  overdue: boolean; daysLate: number; accruedFine: number;
};

/** Status of a loan in words: due date, days late, fine. */
function LoanState({ l }: { l: Loan }) {
  const t = useT();
  if (l.status === 'issued') return l.overdue
    ? <span><span className="chip bad">{t('Late')}</span> <span className="small">{l.daysLate} {t('days late')} · {rs(l.accruedFine)}</span></span>
    : <span className="chip ok">{t('Issued')}</span>;
  return <span><StatusChip status={l.status} />{l.fineStatus !== 'none' && <> <span className="small">{t('Fine')} {rs(l.fineAmount)}</span> <FineChip s={l.fineStatus} /></>}</span>;
}
function FineChip({ s }: { s: Loan['fineStatus'] }) {
  const t = useT();
  if (s === 'none') return null;
  const cls = s === 'paid' ? 'ok' : s === 'due' ? 'warn' : 'neutral';
  return <span className={`chip ${cls}`} style={cls === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>
    {s === 'due' ? t('Fine due') : s === 'paid' ? t('Paid') : t('Waived')}</span>;
}

/** API blockers carry numbers, so they are put into words here (the Urdu dictionary needs fixed text). */
function blockerText(x: string, t: (s: string) => string) {
  let m = x.match(/(\d+) of (\d+) books/);
  if (m) return `${t('Book limit reached')} (${m[1]}/${m[2]}).`;
  m = x.match(/fine of Rs ([\d,.]+)/);
  if (m) return `${t('Unpaid library fine')}: Rs ${m[1]}.`;
  return t(x);
}

// =================================================================== entry
export function LibraryPage() {
  const { can } = useAuth();
  if (can('library.manage', 'library.view')) return <LibraryStaff />;
  return <MyLibrary />;
}

function LibraryStaff() {
  const t = useT();
  const { can } = useAuth();
  const manage = can('library.manage');
  const [params, setParams] = useSearchParams();
  type Tab = 'desk' | 'catalogue' | 'loans' | 'reports' | 'settings';
  const tabs: [Tab, string][] = [
    ...(manage ? [['desk', t('Issue & return')] as [Tab, string]] : []),
    ['catalogue', t('Catalogue')], ['loans', t('Loans')], ['reports', t('Reports')], ['settings', t('Settings')],
  ];
  const tab = (tabs.find(x => x[0] === params.get('tab'))?.[0] ?? tabs[0][0]) as Tab;
  const go = (k: Tab) => setParams(k === tabs[0][0] ? {} : { tab: k });
  return (
    <div className="page">
      <PageHead title={t('Library')} sub={t('Books, copies, loans and fines')} />
      <Tabs tabs={tabs} value={tab} onChange={go} />
      <div style={{ marginTop: 14 }}>
        {tab === 'desk' && <DeskTab />}
        {tab === 'catalogue' && <CatalogueTab />}
        {tab === 'loans' && <LoansTab />}
        {tab === 'reports' && <ReportsTab />}
        {tab === 'settings' && <SettingsTab />}
      </div>
    </div>
  );
}

// =================================================================== loan actions (shared by desk, loans list, borrower)
function LoanActions({ l, onDone }: { l: Loan; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const [m, setM] = useState<null | 'return' | 'lost' | 'fine'>(null);
  const renew = async () => {
    try { const r = await api.post(`/library/loans/${l.id}/renew`); toast(`${t('Renewed. New due date')}: ${fmtDate(r.dueOn)}`); onDone(); }
    catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
      {l.status === 'issued' && <>
        <button className="btn sm primary" onClick={() => setM('return')}><Icon name="i-check" size="sm" /> {t('Return')}</button>
        <button className="btn sm" onClick={renew} disabled={l.overdue} title={l.overdue ? t('Overdue books cannot be renewed') : undefined}>{t('Renew')}</button>
        <button className="btn sm ghost" onClick={() => setM('lost')}>{t('Lost')}</button>
      </>}
      {l.fineStatus === 'due' && <button className="btn sm primary" onClick={() => setM('fine')}>{t('Settle fine')}</button>}
      {m === 'return' && <ReturnModal l={l} onClose={() => setM(null)} onDone={onDone} />}
      {m === 'fine' && <FineModal l={l} onClose={() => setM(null)} onDone={onDone} />}
      {m === 'lost' && <LostModal l={l} onClose={() => setM(null)} onDone={onDone} />}
    </div>
  );
}

function ReturnModal({ l, onClose, onDone }: { l: Loan; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ returnedOn: isoToday(), condition: 'ok', note: '' });
  return (
    <Modal title={`${t('Return')}: ${l.title}`} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post(`/library/loans/${l.id}/return`, { returnedOn: f.values.returnedOn, condition: f.values.condition, note: f.values.note || undefined });
        toast(r.fineAmount > 0 ? `${t('Returned')} · ${r.daysLate} ${t('days late')} · ${t('Fine')} ${rs(r.fineAmount)}` : t('Returned on time'));
        onClose(); onDone();
      })}>{t('Record return')}</button></>}>
      <dl className="kv">
        <dt>{t('Copy')}</dt><dd>{l.accessionNo}</dd>
        <dt>{t('Borrower')}</dt><dd>{l.borrowerName}{l.classSection ? ` · ${l.classSection}` : ''}</dd>
        <dt>{t('Due')}</dt><dd>{fmtDate(l.dueOn)}{l.overdue && <> · <b style={{ color: 'var(--danger)' }}>{l.daysLate} {t('days late')}, {rs(l.accruedFine)}</b></>}</dd>
      </dl>
      <div className="form-grid">
        <Field label={t('Return date')} error={f.errors.returnedOn}><input type="date" max={isoToday()} {...f.bind('returnedOn')} /></Field>
        <Field label={t('Condition')}><select {...f.bind('condition')}><option value="ok">{t('Good')}</option><option value="damaged">{t('Damaged')}</option></select></Field>
        <Field label={t('Note (optional)')} full><input {...f.bind('note')} placeholder={t('For example: torn cover')} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function FineModal({ l, onClose, onDone }: { l: Loan; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ action: 'paid' as 'paid' | 'waive', reason: '' });
  return (
    <Modal title={t('Library fine')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy || (f.values.action === 'waive' && f.values.reason.trim().length < 5)} onClick={() => f.submit(async () => {
        const r = await api.post(`/library/loans/${l.id}/fine`, { action: f.values.action, reason: f.values.action === 'waive' ? f.values.reason : undefined });
        toast(r.receiptNo ? `${t('Fine collected')} · ${t('Receipt')} ${r.receiptNo}` : t('Fine waived'));
        onClose(); onDone();
      })}>{f.values.action === 'paid' ? t('Collect') : t('Waive')}</button></>}>
      <p><b>{rs(l.fineAmount)}</b> · {l.title} · {l.borrowerName}</p>
      <div className="choice">
        <label><input type="radio" checked={f.values.action === 'paid'} onChange={() => f.set('action', 'paid')} /> {t('Cash received')}</label>
        <label><input type="radio" checked={f.values.action === 'waive'} onChange={() => f.set('action', 'waive')} /> {t('Waive the fine')}</label>
      </div>
      {f.values.action === 'waive' && <Field label={t('Reason')} required error={f.errors.reason} hint={t('Kept in the audit log')}>
        <input {...f.bind('reason')} /></Field>}
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

function LostModal({ l, onClose, onDone }: { l: Loan; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const [note, setNote] = useState('');
  return (
    <Confirm title={t('Mark book as lost')} danger confirmLabel={t('Mark lost')} onClose={onClose}
      text={`${l.title} (${l.accessionNo}) · ${l.borrowerName}. ${t('The replacement charge (book price, or the standard charge) becomes a fine.')}`}
      onConfirm={async () => {
        const r = await api.post(`/library/loans/${l.id}/lost`, { note: note || undefined });
        toast(`${t('Marked lost')} · ${t('Fine')} ${rs(r.fineAmount)}`); onDone();
      }}>
      <Field label={t('Note (optional)')}><input className="input" value={note} onChange={e => setNote(e.target.value)} /></Field>
    </Confirm>
  );
}

// =================================================================== desk
function DeskTab() {
  const t = useT();
  const [who, setWho] = useState<{ kind: 'student' | 'staff'; id: string } | null>(null);
  const [tick, setTick] = useState(0);
  return (
    <div className="grid g2" style={{ alignItems: 'start' }}>
      <div className="stack">
        <Card title={t('Borrower')}>
          <BorrowerSearch onPick={setWho} />
        </Card>
        {who && <BorrowerPanel key={`${who.kind}:${who.id}:${tick}`} who={who} onChange={() => setTick(n => n + 1)} />}
      </div>
      <ReturnByAccession onChange={() => setTick(n => n + 1)} />
    </div>
  );
}

function BorrowerSearch({ onPick }: { onPick: (w: { kind: 'student' | 'staff'; id: string }) => void }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<any[] | null>(null);
  useEffect(() => {
    if (q.trim().length < 2) { setRes(null); return; }
    const h = setTimeout(() => { api.get(`/library/borrowers${qs({ q: q.trim() })}`).then(setRes).catch(() => setRes([])); }, 250);
    return () => clearTimeout(h);
  }, [q]);
  return (
    <>
      <input className="input" value={q} onChange={e => setQ(e.target.value)} placeholder={t('Student or staff name, GR no. or employee no.')} aria-label={t('Find borrower')} autoFocus />
      {res && (res.length ? <div className="stack" style={{ marginTop: 8, gap: 4 }}>{res.map(r => (
        <button key={r.kind + r.id} className="setrow" style={{ textAlign: 'start', width: '100%', cursor: 'pointer', background: 'none', border: 0 }}
          onClick={() => { onPick({ kind: r.kind, id: r.id }); setQ(''); setRes(null); }}>
          <div><b>{r.name}</b> <span className="muted small">{r.number}</span><div className="muted small">{r.kind === 'staff' ? t('Staff') : t('Student')}{r.detail ? ` · ${r.detail}` : ''}</div></div>
          <Icon name="i-chev-r" size="sm" />
        </button>))}</div> : <p className="muted small" style={{ marginTop: 8 }}>{t('No one found.')}</p>)}
    </>
  );
}

function BorrowerPanel({ who, onChange }: { who: { kind: 'student' | 'staff'; id: string }; onChange: () => void }) {
  const t = useT();
  const toast = useToast();
  const b = useAsync<any>(() => api.get(`/library/borrowers/${who.kind}/${who.id}`), [who.kind, who.id]);
  const f = useForm({ accessionNo: '', dueOn: '' });
  const accRef = useRef<HTMLInputElement>(null);
  if (b.loading && !b.data) return <Card><Loading /></Card>;
  if (b.error) return <ErrorBox error={b.error} onRetry={b.reload} />;
  const d = b.data;
  const open: Loan[] = d.loans.filter((l: Loan) => l.status === 'issued');
  const fines: Loan[] = d.loans.filter((l: Loan) => l.status !== 'issued' && l.fineStatus === 'due');
  const past: Loan[] = d.loans.filter((l: Loan) => l.status !== 'issued' && l.fineStatus !== 'due').slice(0, 8);
  const issue = () => f.submit(async () => {
    const r = await api.post('/library/loans', { accessionNo: f.values.accessionNo.trim(), borrowerKind: who.kind, borrowerId: who.id, dueOn: f.values.dueOn || undefined });
    toast(`${r.title} → ${r.borrowerName} · ${t('due')} ${fmtDate(r.dueOn)}`);
    f.setValues({ accessionNo: '', dueOn: '' }); onChange();
  });
  return (
    <Card title={<span>{d.name} <span className="muted small">{d.number}</span></span>}
      right={<span className="muted small">{d.kind === 'staff' ? t('Staff') : t('Student')}{d.detail ? ` · ${d.detail}` : ''}</span>}>
      <div className="row" style={{ gap: 16, marginBottom: 10 }}>
        <span>{t('Books out')}: <b>{d.openCount} / {d.limit}</b></span>
        <span>{t('Fines due')}: <b style={{ color: d.finesDue > 0 ? 'var(--danger)' : undefined }}>{rs(d.finesDue)}</b></span>
      </div>
      {d.blockers.length > 0 && <div className="info warn" role="status"><Icon name="i-alert" /><span>{d.blockers.map((x: string) => blockerText(x, t)).join(' ')}</span></div>}
      <div className="form-grid" style={{ marginTop: 8 }}>
        <Field label={t('Accession no. to issue')} error={f.errors.accessionNo}>
          <input ref={accRef} {...f.bind('accessionNo')} placeholder="ACC-00001" onKeyDown={e => e.key === 'Enter' && f.values.accessionNo && d.canIssue && issue()} /></Field>
        <Field label={t('Due date (optional)')} hint={t('Leave empty for the usual loan period')}><input type="date" min={isoToday()} {...f.bind('dueOn')} /></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      <button className="btn primary" disabled={f.busy || !d.canIssue || !f.values.accessionNo.trim()} onClick={issue}><Icon name="i-book" size="sm" /> {t('Issue book')}</button>

      <h4 style={{ margin: '16px 0 6px' }}>{t('Books out')}</h4>
      {!open.length ? <p className="muted small">{t('No books out.')}</p> : open.map(l => (
        <div key={l.id} className="setrow"><div><b>{l.title}</b> <span className="muted small">{l.accessionNo}</span>
          <div className="small">{t('Due')} {fmtDate(l.dueOn)}{l.renewals ? ` · ${t('renewed')} ×${l.renewals}` : ''} <LoanState l={l} /></div></div>
          <LoanActions l={l} onDone={onChange} /></div>))}
      {fines.length > 0 && <><h4 style={{ margin: '16px 0 6px' }}>{t('Unpaid fines')}</h4>{fines.map(l => (
        <div key={l.id} className="setrow"><div><b>{l.title}</b><div className="small">{l.status === 'lost' ? t('Lost') : `${t('Returned')} ${fmtDate(l.returnedOn)}`} · {rs(l.fineAmount)}</div></div>
          <LoanActions l={l} onDone={onChange} /></div>))}</>}
      {past.length > 0 && <><h4 style={{ margin: '16px 0 6px' }}>{t('Recent history')}</h4>{past.map(l => (
        <div key={l.id} className="setrow"><div>{l.title}<div className="muted small">{fmtDate(l.issuedOn)} → {fmtDate(l.returnedOn)}</div></div><LoanState l={l} /></div>))}</>}
    </Card>
  );
}

function ReturnByAccession({ onChange }: { onChange: () => void }) {
  const t = useT();
  const [acc, setAcc] = useState('');
  const [copy, setCopy] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const find = async (value = acc) => {
    setErr(null); setCopy(null);
    if (!value.trim()) return;
    try { setCopy(await api.get(`/library/copies/lookup${qs({ accessionNo: value.trim() })}`)); } catch (e) { setErr(errorText(e)); }
  };
  return (
    <Card title={t('Return or look up a copy')}>
      <div className="row">
        <input className="input" value={acc} onChange={e => setAcc(e.target.value)} onKeyDown={e => e.key === 'Enter' && find()} placeholder={t('Scan or type the accession no.')} aria-label={t('Accession no.')} />
        <button className="btn" onClick={() => find()}><Icon name="i-search" size="sm" /> {t('Find')}</button>
      </div>
      {err && <div className="info warn" role="alert" style={{ marginTop: 8 }}><Icon name="i-alert" /><span>{err}</span></div>}
      {copy && <div style={{ marginTop: 12 }}>
        <div><Link to={`/library/books/${copy.bookId}`}><b>{copy.title}</b></Link> <span className="muted small">{copy.author}</span></div>
        <div className="small">{copy.accessionNo} · {t('Rack')} {copy.rack ?? '—'} · <StatusChip status={copy.status} /></div>
        {copy.openLoan ? <div className="setrow" style={{ marginTop: 8 }}>
          <div><b>{copy.openLoan.borrowerName}</b>{copy.openLoan.classSection ? ` · ${copy.openLoan.classSection}` : ''}
            <div className="small">{t('Due')} {fmtDate(copy.openLoan.dueOn)} <LoanState l={copy.openLoan} /></div></div>
          <LoanActions l={copy.openLoan} onDone={() => { find(copy.accessionNo); onChange(); }} />
        </div> : <p className="muted small" style={{ marginTop: 8 }}>{copy.status === 'available' ? t('On the shelf. Pick a borrower to issue it.') : t('Not on loan.')}</p>}
      </div>}
    </Card>
  );
}

// =================================================================== catalogue
function CatalogueTab() {
  const t = useT();
  const nav = useNavigate();
  const { can } = useAuth();
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const [avail, setAvail] = useState(false);
  const [archived, setArchived] = useState(false);
  const [add, setAdd] = useState(false);
  const [term, setTerm] = useState('');
  useEffect(() => { const h = setTimeout(() => setTerm(q), 250); return () => clearTimeout(h); }, [q]);
  const list = useAsync<any>(() => api.get(`/library/books${qs({ q: term || undefined, category: cat || undefined, available: avail || undefined, archived: archived || undefined })}`), [term, cat, avail, archived]);
  return (
    <>
      <div className="toolbar">
        <input className="input" value={q} onChange={e => setQ(e.target.value)} placeholder={t('Title, author, ISBN or accession no.')} aria-label={t('Search books')} style={{ minWidth: 260 }} />
        <select className="input" value={cat} onChange={e => setCat(e.target.value)} aria-label={t('Category')}>
          <option value="">{t('All categories')}</option>{list.data?.categories.map((c: string) => <option key={c} value={c}>{c}</option>)}</select>
        <label className="row small"><input type="checkbox" aria-label={t('On the shelf')} checked={avail} onChange={e => setAvail(e.target.checked)} /> {t('On the shelf')}</label>
        <label className="row small"><input type="checkbox" aria-label={t('Archived')} checked={archived} onChange={e => setArchived(e.target.checked)} /> {t('Archived')}</label>
        {can('library.manage') && <button className="btn primary right" onClick={() => setAdd(true)}><Icon name="i-plus" size="sm" /> {t('Add book')}</button>}
      </div>
      <div style={{ marginTop: 12 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data.books.length ? <Empty text={t('No books found.')} icon="i-book" /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Title')}</th><th>{t('ISBN')}</th><th>{t('Category')}</th><th>{t('Rack')}</th><th style={{ textAlign: 'right' }}>{t('On shelf')}</th><th style={{ textAlign: 'right' }}>{t('Copies')}</th></tr></thead>
            <tbody>{list.data.books.map((b: any) => (
              <tr key={b.id} onClick={() => nav(`/library/books/${b.id}`)}>
                <td><b>{b.title}</b><div className="muted small">{b.author}</div></td>
                <td className="small">{b.isbn ?? '—'}</td><td>{b.category ?? '—'}</td><td>{b.rack ?? '—'}</td>
                <td style={{ textAlign: 'right' }}><b style={{ color: b.available ? 'var(--success)' : 'var(--danger)' }}>{b.available}</b></td>
                <td style={{ textAlign: 'right' }}>{b.copies}</td>
              </tr>))}</tbody>
          </table></div></div>}
      </div>
      {add && <BookModal categories={list.data?.categories ?? []} onClose={() => setAdd(false)} onSaved={id => { setAdd(false); nav(`/library/books/${id}`); }} />}
    </>
  );
}

const BOOK_BLANK = { isbn: '', title: '', author: '', publisher: '', publishedYear: '', category: '', language: 'English', rack: '', price: '', notes: '', copies: '1' };

/** Add a book, or edit one (book given). A duplicate ISBN offers to add copies to the existing record (FR-LIB-01). */
function BookModal({ book, categories, onClose, onSaved }: { book?: any; categories: string[]; onClose: () => void; onSaved: (id: string) => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm(book ? { ...BOOK_BLANK, ...Object.fromEntries(Object.entries(book).map(([k, v]) => [k, v == null ? '' : String(v)])) } : BOOK_BLANK);
  const [dup, setDup] = useState<{ id: string; detail: string } | null>(null);
  const body = () => {
    const v = f.values;
    const out: any = { isbn: v.isbn, title: v.title, author: v.author, publisher: v.publisher, publishedYear: v.publishedYear,
      category: v.category, language: v.language, rack: v.rack, price: v.price, notes: v.notes };
    if (!book) out.copies = v.copies;
    return out;
  };
  const save = () => f.submit(async () => {
    setDup(null);
    try {
      if (book) { await api.patch(`/library/books/${book.id}`, body()); toast(t('Book saved')); onSaved(book.id); }
      else { const r = await api.post('/library/books', body()); toast(`${t('Book added')} · ${r.accessionNos.join(', ')}`); onSaved(r.id); }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DUPLICATE_ISBN') { setDup({ id: e.problem.errors?.[0]?.message ?? '', detail: e.problem.detail ?? '' }); return; }
      throw e;
    }
  });
  const addCopies = async () => {
    try { const r = await api.post(`/library/books/${dup!.id}/copies`, { count: Number(f.values.copies) || 1 }); toast(`${t('Copies added')} · ${r.accessionNos.join(', ')}`); onSaved(dup!.id); }
    catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <Modal wide title={book ? t('Edit book') : t('Add book')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy || !f.values.title.trim() || !f.values.author.trim()} onClick={save}>{t('Save')}</button></>}>
      <div className="form-grid">
        <Field label={t('Title')} required error={f.errors.title} full><input {...f.bind('title')} /></Field>
        <Field label={t('Author')} required error={f.errors.author}><input {...f.bind('author')} /></Field>
        <Field label={t('ISBN')} error={f.errors.isbn} hint={t('10 or 13 digits; leave empty if the book has none')}><input {...f.bind('isbn')} inputMode="numeric" /></Field>
        <Field label={t('Publisher')} error={f.errors.publisher}><input {...f.bind('publisher')} /></Field>
        <Field label={t('Year published')} error={f.errors.publishedYear}><input {...f.bind('publishedYear')} inputMode="numeric" /></Field>
        <Field label={t('Category')} error={f.errors.category}><input {...f.bind('category')} list="lib-cats" /></Field>
        <Field label={t('Language')} error={f.errors.language}><input {...f.bind('language')} list="lib-langs" /></Field>
        <Field label={t('Rack / shelf')} error={f.errors.rack}><input {...f.bind('rack')} placeholder="A-3" /></Field>
        <Field label={t('Price (Rs)')} error={f.errors.price} hint={t('Charged if a copy is lost')}><input {...f.bind('price')} inputMode="decimal" /></Field>
        {!book && <Field label={t('Number of copies')} required error={f.errors.copies}><input {...f.bind('copies')} inputMode="numeric" /></Field>}
        <Field label={t('Notes')} error={f.errors.notes} full><input {...f.bind('notes')} /></Field>
      </div>
      <datalist id="lib-cats">{categories.map(c => <option key={c} value={c} />)}</datalist>
      <datalist id="lib-langs"><option value="English" /><option value="Urdu" /></datalist>
      {dup && <div className="info warn" role="alert"><Icon name="i-alert" /><div>
        <div>{dup.detail}</div>
        <div className="row" style={{ marginTop: 6 }}>
          <button className="btn sm primary" onClick={addCopies}>{t('Add')} {f.values.copies || 1} {t('copies to that book')}</button>
          <Link className="btn sm" to={`/library/books/${dup.id}`} onClick={onClose}>{t('Open that book')}</Link>
        </div></div></div>}
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

export function BookDetailPage() {
  const t = useT();
  const { id } = useParams();
  const { can } = useAuth();
  const toast = useToast();
  const manage = can('library.manage');
  const b = useAsync<any>(() => api.get(`/library/books/${id}`), [id]);
  const [edit, setEdit] = useState(false);
  const [more, setMore] = useState(false);
  const [archive, setArchive] = useState(false);
  if (b.loading && !b.data) return <div className="page"><Loading /></div>;
  if (b.error) return <div className="page"><ErrorBox error={b.error} onRetry={b.reload} /></div>;
  const d = b.data;
  const setStatus = async (copyId: string, status: string) => {
    try { await api.patch(`/library/copies/${copyId}`, { status }); toast(t('Copy updated')); b.reload(); } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <div className="page">
      <PageHead title={d.title} sub={`${d.author}${d.archived ? ` · ${t('Archived')}` : ''}`}
        crumbs={<Link to="/library?tab=catalogue">{t('Library')}</Link>}
        actions={manage && <div className="row">
          <button className="btn" onClick={() => setEdit(true)}><Icon name="i-pen" size="sm" /> {t('Edit')}</button>
          <button className="btn" onClick={() => setMore(true)}><Icon name="i-plus" size="sm" /> {t('Add copies')}</button>
          <button className="btn ghost" onClick={() => setArchive(true)}>{d.archived ? t('Restore') : t('Archive')}</button>
        </div>} />
      <div className="grid g2" style={{ alignItems: 'start' }}>
        <Card title={t('Details')}>
          <dl className="kv">
            <dt>{t('ISBN')}</dt><dd>{d.isbn ?? '—'}</dd>
            <dt>{t('Publisher')}</dt><dd>{[d.publisher, d.publishedYear].filter(Boolean).join(', ') || '—'}</dd>
            <dt>{t('Category')}</dt><dd>{d.category ?? '—'}</dd>
            <dt>{t('Language')}</dt><dd>{d.language}</dd>
            <dt>{t('Rack / shelf')}</dt><dd>{d.rack ?? '—'}</dd>
            <dt>{t('Price')}</dt><dd>{d.price != null ? rs(d.price) : '—'}</dd>
            {d.notes && <><dt>{t('Notes')}</dt><dd>{d.notes}</dd></>}
          </dl>
        </Card>
        <Card title={`${t('Copies')} (${d.copies.length})`} pad={false}>
          <table className="tbl"><tbody>{d.copies.map((c: any) => (
            <tr key={c.id} style={{ cursor: 'default' }}>
              <td><b>{c.accessionNo}</b><div className="muted small">{t('Acquired')} {fmtDate(c.acquiredOn)}{c.conditionNote ? ` · ${c.conditionNote}` : ''}</div></td>
              <td><StatusChip status={c.status} />{c.openLoan && <div className="small">{c.openLoan.borrowerName} · {t('due')} {fmtDate(c.openLoan.dueOn)}</div>}</td>
              <td style={{ textAlign: 'right' }}>{manage && !['issued', 'lost'].includes(c.status) &&
                <select className="input" value={c.status} onChange={e => setStatus(c.id, e.target.value)} aria-label={`${t('Status')} ${c.accessionNo}`}>
                  <option value="available">{t('available')}</option><option value="damaged">{t('damaged')}</option><option value="withdrawn">{t('withdrawn')}</option></select>}</td>
            </tr>))}</tbody></table>
        </Card>
      </div>
      <div style={{ marginTop: 14 }}>
        <Card title={t('Loan history')} pad={false}>
          {!d.history.length ? <div className="card-b"><p className="muted small">{t('Not borrowed yet.')}</p></div> : <div className="tbl-wrap" tabIndex={0}><table className="tbl">
            <thead><tr><th>{t('Copy')}</th><th>{t('Borrower')}</th><th>{t('Issued')}</th><th>{t('Due')}</th><th>{t('Returned')}</th><th>{t('Status')}</th></tr></thead>
            <tbody>{d.history.map((l: Loan) => (
              <tr key={l.id} style={{ cursor: 'default' }}><td>{l.accessionNo}</td><td>{l.borrowerName}<div className="muted small">{l.classSection ?? (l.borrowerKind === 'staff' ? t('Staff') : '')}</div></td>
                <td>{fmtDate(l.issuedOn)}</td><td>{fmtDate(l.dueOn)}</td><td>{fmtDate(l.returnedOn)}</td><td><LoanState l={l} /></td></tr>))}</tbody>
          </table></div>}
        </Card>
      </div>
      {edit && <BookModal book={d} categories={[]} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); b.reload(); }} />}
      {more && <AddCopiesModal bookId={d.id} onClose={() => setMore(false)} onDone={() => { setMore(false); b.reload(); }} />}
      {archive && <Confirm title={d.archived ? t('Restore book') : t('Archive book')} confirmLabel={d.archived ? t('Restore') : t('Archive')} onClose={() => setArchive(false)}
        text={d.archived ? t('The book returns to the catalogue.') : t('The book leaves the catalogue. Its loan history is kept.')}
        onConfirm={async () => { await api.patch(`/library/books/${d.id}`, { archived: !d.archived }); b.reload(); }} />}
    </div>
  );
}

function AddCopiesModal({ bookId, onClose, onDone }: { bookId: string; onClose: () => void; onDone: () => void }) {
  const t = useT();
  const toast = useToast();
  const f = useForm({ count: '1', acquiredOn: isoToday() });
  return (
    <Modal title={t('Add copies')} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>{t('Cancel')}</button>
      <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const r = await api.post(`/library/books/${bookId}/copies`, { count: f.values.count, acquiredOn: f.values.acquiredOn });
        toast(`${t('Copies added')} · ${r.accessionNos.join(', ')}`); onDone();
      })}>{t('Add')}</button></>}>
      <div className="form-grid">
        <Field label={t('Number of copies')} error={f.errors.count}><input {...f.bind('count')} inputMode="numeric" /></Field>
        <Field label={t('Acquired on')} error={f.errors.acquiredOn}><input type="date" {...f.bind('acquiredOn')} /></Field>
      </div>
      <p className="muted small">{t('Each copy gets its own accession number for the spine label.')}</p>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
    </Modal>
  );
}

// =================================================================== loans
function LoansTab() {
  const t = useT();
  const { can } = useAuth();
  const manage = can('library.manage');
  const [params, setParams] = useSearchParams();
  type V = 'issued' | 'overdue' | 'fines' | 'history';
  const view = (['issued', 'overdue', 'fines', 'history'].includes(params.get('view') ?? '') ? params.get('view') : 'issued') as V;
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  useEffect(() => { const h = setTimeout(() => setTerm(q), 250); return () => clearTimeout(h); }, [q]);
  const list = useAsync<Loan[]>(() => api.get(`/library/loans${qs({ view, q: term || undefined })}`), [view, term]);
  return (
    <>
      <div className="toolbar">
        <Tabs tabs={[['issued', t('Out now')], ['overdue', t('Overdue books')], ['fines', t('Fines due')], ['history', t('History')]] as [V, string][]}
          value={view} onChange={v => setParams({ tab: 'loans', ...(v === 'issued' ? {} : { view: v }) })} />
        <input className="input right" value={q} onChange={e => setQ(e.target.value)} placeholder={t('Book, borrower, GR no. or accession no.')} aria-label={t('Search loans')} style={{ minWidth: 240 }} />
      </div>
      <div style={{ marginTop: 12 }}>
        {list.loading && !list.data ? <Loading /> : list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data!.length ? <Empty text={t('Nothing here.')} icon="i-book" /> :
          <div className="card"><div className="tbl-wrap" tabIndex={0}><table className="tbl cardify">
            <thead><tr><th>{t('Title')}</th><th>{t('Borrower')}</th><th>{t('Issued')}</th><th>{t('Due')}</th><th>{t('Status')}</th>{manage && view !== 'history' && <th />}</tr></thead>
            <tbody>{list.data!.map(l => (
              <tr key={l.id} style={{ cursor: 'default' }}>
                <td><Link to={`/library/books/${l.bookId}`}><b>{l.title}</b></Link><div className="muted small">{l.accessionNo}</div></td>
                <td>{l.borrowerName}<div className="muted small">{l.borrowerKind === 'staff' ? t('Staff') : `${l.borrowerNo ?? ''}${l.classSection ? ` · ${l.classSection}` : ''}`}</div></td>
                <td>{fmtDate(l.issuedOn)}</td><td>{fmtDate(l.dueOn)}{l.returnedOn && <div className="muted small">{t('Returned')} {fmtDate(l.returnedOn)}</div>}</td>
                <td><LoanState l={l} />{l.fineReceiptNo && <div className="muted small">{l.fineReceiptNo}</div>}{l.fineWaiveReason && <div className="muted small">{l.fineWaiveReason}</div>}</td>
                {manage && view !== 'history' && <td><LoanActions l={l} onDone={list.reload} /></td>}
              </tr>))}</tbody>
          </table></div></div>}
      </div>
    </>
  );
}

// =================================================================== reports
function ReportsTab() {
  const t = useT();
  const now = isoToday();
  const [from, setFrom] = useState(`${now.slice(0, 7)}-01`);
  const [to, setTo] = useState(now);
  const r = useAsync<any>(() => api.get(`/library/reports${qs({ from, to })}`), [from, to]);
  const kpi = (label: string, val: React.ReactNode, sub?: React.ReactNode) =>
    <div className="kpi" style={{ cursor: 'default' }}><div className="top">{label}</div><div className="val">{val}</div>{sub && <div className="sub">{sub}</div>}</div>;
  return (
    <>
      <div className="toolbar">
        <label className="row small">{t('From')} <input type="date" className="input" value={from} max={to} onChange={e => setFrom(e.target.value)} /></label>
        <label className="row small">{t('To')} <input type="date" className="input" value={to} min={from} onChange={e => setTo(e.target.value)} /></label>
      </div>
      {r.loading && !r.data ? <Loading /> : r.error ? <ErrorBox error={r.error} onRetry={r.reload} /> : <>
        <div className="grid g4" style={{ margin: '12px 0' }}>
          {kpi(t('Titles'), r.data.totals.titles, `${r.data.totals.copies} ${t('copies')} · ${r.data.totals.available} ${t('on shelf')}`)}
          {kpi(t('Out now'), r.data.totals.issuedNow, `${r.data.totals.overdue} ${t('books late')}`)}
          {kpi(t('Issued in period'), r.data.totals.issued, `${r.data.totals.returned} ${t('returned')} · ${r.data.totals.lost} ${t('lost')}`)}
          {kpi(t('Fines collected'), rs(r.data.totals.finesCollected), `${rs(r.data.totals.finesWaived)} ${t('waived')} · ${rs(r.data.totals.finesOutstanding)} ${t('outstanding')}`)}
        </div>
        <div className="grid g2" style={{ alignItems: 'start' }}>
          <Card title={t('Most borrowed')} pad={false}>
            {!r.data.topBooks.length ? <div className="card-b"><p className="muted small">{t('No loans in this period.')}</p></div> :
              <table className="tbl"><tbody>{r.data.topBooks.map((b: any) => (
                <tr key={b.id} style={{ cursor: 'default' }}><td><Link to={`/library/books/${b.id}`}>{b.title}</Link><div className="muted small">{b.author}</div></td><td style={{ textAlign: 'right' }}><b>{b.loans}</b></td></tr>))}</tbody></table>}
          </Card>
          <div className="stack">
            <Card title={t('Loans by class')} pad={false}>
              {!r.data.byClass.length ? <div className="card-b"><p className="muted small">{t('No loans in this period.')}</p></div> :
                <table className="tbl"><tbody>{r.data.byClass.map((c: any) => <tr key={c.className} style={{ cursor: 'default' }}><td>{c.className}</td><td style={{ textAlign: 'right' }}>{c.loans}</td></tr>)}</tbody></table>}
            </Card>
            <Card title={t('Loans by category')} pad={false}>
              {!r.data.byCategory.length ? <div className="card-b"><p className="muted small">{t('No loans in this period.')}</p></div> :
                <table className="tbl"><tbody>{r.data.byCategory.map((c: any) => <tr key={c.category} style={{ cursor: 'default' }}><td>{c.category}</td><td style={{ textAlign: 'right' }}>{c.loans}</td></tr>)}</tbody></table>}
            </Card>
          </div>
        </div>
      </>}
    </>
  );
}

// =================================================================== settings
function SettingsTab() {
  const t = useT();
  const toast = useToast();
  const { can } = useAuth();
  const manage = can('library.manage');
  const s = useAsync<any>(() => api.get('/library/settings'), []);
  const f = useForm<Record<string, any>>({});
  useEffect(() => { if (s.data) f.setValues({ ...s.data, maxFine: s.data.maxFine ?? '' }); }, [s.data]); // eslint-disable-line react-hooks/exhaustive-deps
  if (s.loading && !s.data) return <Loading />;
  if (s.error) return <ErrorBox error={s.error} onRetry={s.reload} />;
  const num = (k: string, label: string, hint?: string) =>
    <Field label={label} error={f.errors[k]} hint={hint}><input {...f.bind(k)} inputMode="numeric" disabled={!manage} /></Field>;
  return (
    <Card title={t('Loan rules')}>
      <div className="form-grid">
        {num('loanDaysStudent', t('Loan period for students (days)'))}
        {num('loanDaysStaff', t('Loan period for staff (days)'))}
        {num('maxBooksStudent', t('Books a student may hold'))}
        {num('maxBooksStaff', t('Books a staff member may hold'))}
        {num('maxRenewals', t('Renewals allowed per loan'))}
        {num('finePerDay', t('Fine per day late (Rs)'))}
        {num('maxFine', t('Highest fine per book (Rs)'), t('Leave empty for no limit'))}
        {num('lostBookCharge', t('Charge for a lost book without a price (Rs)'))}
        <Field label={t('Block new loans')} full>
          <label className="row"><input type="checkbox" checked={!!f.values.blockWhenOverdue} disabled={!manage} onChange={e => f.set('blockWhenOverdue', e.target.checked)} />
            {t('while the borrower has an overdue book or an unpaid fine')}</label></Field>
      </div>
      {f.formError && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{f.formError}</span></div>}
      {manage && <button className="btn primary" disabled={f.busy} onClick={() => f.submit(async () => {
        const v = f.values;
        const body: any = {};
        for (const k of ['loanDaysStudent', 'loanDaysStaff', 'maxBooksStudent', 'maxBooksStaff', 'maxRenewals', 'finePerDay', 'lostBookCharge']) body[k] = v[k];
        body.maxFine = v.maxFine === '' ? null : v.maxFine;
        body.blockWhenOverdue = !!v.blockWhenOverdue;
        await api.put('/library/settings', body); toast(t('Library settings saved')); s.reload();
      })}>{t('Save')}</button>}
    </Card>
  );
}

// =================================================================== families and staff
export function MyLibrary() {
  const t = useT();
  const { me } = useAuth();
  const m = useAsync<any[]>(() => api.get('/library/mine'), []);
  const family = ['parent', 'student'].includes(me!.activeRole);
  return (
    <div className="page">
      <PageHead title={t('Library')} sub={family ? t('Books borrowed from the school library') : t('Books you have borrowed')} />
      {m.loading && !m.data ? <Loading /> : m.error ? <ErrorBox error={m.error} onRetry={m.reload} /> : !m.data!.length ? <Empty text={t('No library record.')} icon="i-book" /> :
        <div className="stack">{m.data!.map(p => {
          const open = p.loans.filter((l: Loan) => l.status === 'issued');
          const past = p.loans.filter((l: Loan) => l.status !== 'issued');
          return (
            <Card key={p.kind + p.id} title={<span>{p.name} {p.detail && <span className="muted small">{p.detail}</span>}</span>}
              right={<span className="small">{t('Books out')} <b>{open.length} / {p.limit}</b>{p.finesDue > 0 && <> · <b style={{ color: 'var(--danger)' }}>{t('Fine due')} {rs(p.finesDue)}</b></>}</span>}>
              {!open.length ? <p className="muted small">{t('No books out.')}</p> : open.map((l: Loan) => (
                <div key={l.id} className="setrow"><div><b>{l.title}</b> <span className="muted small">{l.author}</span>
                  <div className="small">{t('Issued')} {fmtDate(l.issuedOn)} · {t('Return by')} <b>{fmtDate(l.dueOn)}</b></div></div><LoanState l={l} /></div>))}
              {open.some((l: Loan) => l.overdue) && <div className="info warn" style={{ marginTop: 8 }}><Icon name="i-alert" />
                <span>{t('Please return overdue books to the library. A fine is added for each day late.')}</span></div>}
              {past.length > 0 && <details style={{ marginTop: 10 }}><summary className="small">{t('History')} ({past.length})</summary>
                {past.map((l: Loan) => (
                  <div key={l.id} className="setrow"><div>{l.title}<div className="muted small">{fmtDate(l.issuedOn)} → {fmtDate(l.returnedOn)}{l.fineReceiptNo ? ` · ${t('Receipt')} ${l.fineReceiptNo}` : ''}</div></div><LoanState l={l} /></div>))}
              </details>}
            </Card>
          );
        })}</div>}
    </div>
  );
}
