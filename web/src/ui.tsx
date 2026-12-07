import { cloneElement, createContext, isValidElement, ReactElement, ReactNode, useCallback, useContext, useEffect, useId, useRef, useState } from 'react';
import { ApiError } from './api';
import { useI18n, useT } from './i18n';

export const Icon = ({ name, size = '', className = '' }: { name: string; size?: '' | 'sm' | 'lg'; className?: string }) => (
  <svg className={`icon ${size} ${className}`} aria-hidden="true"><use href={`#${name}`} /></svg>
);

// ------------------------------------------------------------------ toast
const ToastCtx = createContext<(msg: string, kind?: 'ok' | 'bad') => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [t, setT] = useState<{ msg: string; kind: string; n: number } | null>(null);
  const show = useCallback((msg: string, kind: 'ok' | 'bad' = 'ok') => setT({ msg, kind, n: Date.now() }), []);
  useEffect(() => { if (!t) return; const h = setTimeout(() => setT(null), 3800); return () => clearTimeout(h); }, [t]);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div className={`toast ${t ? 'open' : ''}`} role="status" aria-live="polite" style={t?.kind === 'bad' ? { background: 'var(--danger)' } : undefined}>
        <Icon name={t?.kind === 'bad' ? 'i-alert' : 'i-check'} size="sm" /><span>{t?.msg}</span>
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const first = e.problem.errors?.[0];
    return first && !e.problem.detail ? first.message : e.problem.detail || e.problem.title;
  }
  return (e as Error)?.message || 'Something went wrong';
}

// ------------------------------------------------------------- data hook
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [state, setState] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const seq = useRef(0);
  const reload = useCallback(() => {
    const n = ++seq.current;
    setState(s => ({ ...s, loading: true }));
    fn().then(data => n === seq.current && setState({ data, loading: false }), error => n === seq.current && setState({ error, loading: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { ...state, reload, setData: (d: T) => setState({ data: d, loading: false }) };
}

type PageInfo = { number: number; total: number; totalPages: number; limit: number };

/** List with numbered pages (`?page=N` on the API). Goes back to page 1 when a filter (deps) changes. */
export function usePaged<T>(fetchPage: (page: number) => Promise<{ data: T[]; page: PageInfo } & Record<string, any>>, deps: unknown[]) {
  const [rows, setRows] = useState<T[]>([]);
  const [extra, setExtra] = useState<Record<string, any>>({});
  const [info, setInfo] = useState<PageInfo>({ number: 1, total: 0, totalPages: 1, limit: 50 });
  const [pageNo, setPageNo] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const seq = useRef(0);
  const fetcher = useRef(fetchPage);
  fetcher.current = fetchPage;
  const load = useCallback(async (p: number) => {
    const n = ++seq.current;
    setLoading(true);
    try {
      const r = await fetcher.current(p);
      if (n !== seq.current) return;
      // A page past the end (e.g. after records were removed) falls back to the last page.
      if (!r.data.length && p > 1 && r.page.totalPages < p) { setPageNo(r.page.totalPages); return; }
      setRows(r.data);
      setInfo(r.page);
      const { data: _d, page: _p, ...rest } = r;
      setExtra(rest);
      setError(undefined);
    } catch (e) { if (n === seq.current) setError(e); } finally { if (n === seq.current) setLoading(false); }
  }, []);
  // A filter change starts again at page 1.
  const depKey = JSON.stringify(deps);
  const lastKey = useRef(depKey);
  useEffect(() => {
    if (lastKey.current !== depKey) { lastKey.current = depKey; if (pageNo !== 1) { setPageNo(1); return; } }
    load(pageNo);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depKey, pageNo]);
  return {
    rows, extra, loading, error, page: info.number, total: info.total, totalPages: info.totalPages, limit: info.limit,
    setPage: (p: number) => setPageNo(Math.min(Math.max(1, p), info.totalPages)), reload: () => load(pageNo),
  };
}

/** Page numbers to show: all when few, otherwise first, last and the pages around the current one. */
function pageItems(cur: number, last: number): (number | '…')[] {
  if (last <= 7) return Array.from({ length: last }, (_, i) => i + 1);
  const set = [1, last, cur - 1, cur, cur + 1].filter(n => n >= 1 && n <= last);
  if (cur <= 4) set.push(2, 3, 4, 5);
  if (cur >= last - 3) set.push(last - 4, last - 3, last - 2, last - 1);
  const nums = [...new Set(set)].sort((a, b) => a - b);
  const out: (number | '…')[] = [];
  nums.forEach((n, i) => { if (i && n - nums[i - 1] > 1) out.push('…'); out.push(n); });
  return out;
}

/** Table footer: "51–100 of 145" and ‹ 1 2 3 … 9 › for a usePaged list. */
export function Pagination({ list }: { list: { page: number; total: number; totalPages: number; limit: number; loading: boolean; setPage: (p: number) => void } }) {
  const { t, lang } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  if (!list.total) return null;
  const from = (list.page - 1) * list.limit + 1;
  const to = Math.min(list.total, list.page * list.limit);
  const go = (p: number) => {
    if (p === list.page) return;
    list.setPage(p);
    // Back to the top of the table so the new page is read from its first row.
    const card = ref.current?.closest<HTMLElement>('.card');
    if (card) { card.style.scrollMarginTop = '84px'; card.scrollIntoView({ block: 'start', behavior: 'smooth' }); } // clear of the sticky top bar
  };
  return (
    <div className="tbl-foot" ref={ref}>
      {/* Urdu puts the total first ("142 میں سے 1–50"); the range stays left-to-right so it never reads "50–1". */}
      {(() => {
        const range = <bdi dir="ltr">{from.toLocaleString()}–{to.toLocaleString()}</bdi>;
        const total = <bdi>{list.total.toLocaleString()}</bdi>;
        return <span>{lang === 'ur' ? <>{total} {t('of')} {range}</> : <>{range} {t('of')} {total}</>}</span>;
      })()}
      {list.totalPages > 1 && (
        <nav className="pg" aria-label={t('Pages')}>
          <button className="btn sm" disabled={list.page <= 1} onClick={() => go(list.page - 1)} aria-label={t('Previous page')}><Icon name="i-chev-l" size="sm" /></button>
          {pageItems(list.page, list.totalPages).map((n, i) => n === '…'
            ? <span key={`gap${i}`} className="muted" aria-hidden="true">…</span>
            : <button key={n} className={`btn sm ${n === list.page ? 'primary' : ''}`} aria-current={n === list.page ? 'page' : undefined}
                aria-label={`${t('Page')} ${n}`} onClick={() => go(n)} style={{ minWidth: 34 }}>{n}</button>)}
          <button className="btn sm" disabled={list.page >= list.totalPages} onClick={() => go(list.page + 1)} aria-label={t('Next page')}><Icon name="i-chev-r" size="sm" /></button>
        </nav>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ layout
export function PageHead({ title, sub, actions, crumbs }: { title: string; sub?: ReactNode; actions?: ReactNode; crumbs?: ReactNode }) {
  return (
    <div className="page-head">
      <div>{crumbs && <div className="crumbs">{crumbs}</div>}<h1>{title}</h1>{sub && <p>{sub}</p>}</div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

export function Card({ title, right, children, pad = true }: { title?: ReactNode; right?: ReactNode; children: ReactNode; pad?: boolean }) {
  return (
    <section className="card">
      {(title || right) && <div className="card-h"><h3>{title}</h3>{right && <div className="right">{right}</div>}</div>}
      {pad ? <div className="card-b">{children}</div> : children}
    </section>
  );
}

export function Loading() { const t = useT(); return <div className="empty"><span className="muted">{t('Loading')}</span></div>; }
export function Empty({ text, icon = 'i-list', children }: { text: string; icon?: string; children?: ReactNode }) {
  return <div className="empty"><Icon name={icon} size="lg" /><p>{text}</p>{children}</div>;
}
export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <div className="info warn" role="alert"><Icon name="i-alert" />
      <div><b>{errorText(error)}</b>{error instanceof ApiError && error.problem.requestId && <div className="muted small">Request ID: {error.problem.requestId}</div>}</div>
      {onRetry && <button className="btn sm" onClick={onRetry}>Retry</button>}
    </div>
  );
}

const CHIP: Record<string, string> = {
  active: 'ok', approved: 'ok', clean: 'ok', opted_in: 'ok', issued: 'ok', cancelled: 'bad', pending: 'warn',
  rejected: 'bad', deactivated: 'bad', suspended: 'bad', withdrawn: 'bad', left: 'bad', opted_out: 'bad', revoked: 'bad',
  submitted: '', under_review: '', info_requested: 'warn', test_scheduled: '', waitlisted: 'warn', invited: 'warn', on_leave: 'warn',
  graduated: 'neutral', transferred: 'neutral', promoted: 'neutral',
  available: 'ok', returned: 'neutral', lost: 'bad', damaged: 'warn',
  booked: '', attended: 'ok', no_show: 'bad', completed: 'neutral',
  paid: 'ok', recovered: 'neutral', partly_issued: 'warn',
  open: 'ok', scheduled: '', marked: 'ok', published: 'ok', kept: 'neutral', removed: 'bad', in_progress: 'warn', to_mark: 'warn', not_started: 'neutral',
};
export function StatusChip({ status }: { status: string }) {
  const t = useT();
  const cls = CHIP[status] ?? 'neutral';
  return <span className={`chip ${cls}`} style={cls === 'warn' ? { background: 'var(--warning-50)', color: 'var(--warning)' } : undefined}>{t(status).replace(/_/g, ' ')}</span>;
}

export function Initials({ name }: { name: string }) {
  const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map(p => p[0]).join('').toUpperCase();
  return <span className="ini">{ini}</span>;
}

// ------------------------------------------------------------------- forms
export function Field({ label, error, hint, required, full, children }: { label: string; error?: string; hint?: ReactNode; required?: boolean; full?: boolean; children: ReactNode }) {
  // Link the label (and hint/error) to a single input/select/textarea child for screen readers (WCAG 2.1 AA, SRS 7.1).
  const autoId = useId();
  const single = isValidElement(children) && typeof children.type === 'string' && ['input', 'select', 'textarea'].includes(children.type);
  const el = single ? (children as ReactElement<any>) : null;
  const id = el?.props.id ?? autoId;
  const noteId = `${id}-note`;
  const control = el ? cloneElement(el, { id, 'aria-describedby': error || hint ? noteId : undefined, 'aria-required': required || undefined }) : children;
  return (
    <div className={`field ${full ? 'full' : ''}`}>
      <label htmlFor={el ? id : undefined}>{label}{required && <span className="req"> *</span>}</label>
      {control}
      {error ? <div id={noteId} className="hint" style={{ color: 'var(--danger)' }} role="alert">{error}</div> : hint ? <div id={noteId} className="hint">{hint}</div> : null}
    </div>
  );
}

/** Small form-state helper: values, field errors from 422 responses, submit with busy flag. */
export function useForm<T extends Record<string, any>>(initial: T) {
  const [values, setValues] = useState<T>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const set = (k: keyof T | string, v: any) => {
    setValues(prev => {
      const path = String(k).split('.');
      if (path.length === 1) return { ...prev, [k]: v };
      const next: any = { ...prev };
      let cur = next;
      for (let i = 0; i < path.length - 1; i++) { cur[path[i]] = { ...cur[path[i]] }; cur = cur[path[i]]; }
      cur[path[path.length - 1]] = v;
      return next;
    });
    setErrors(e => { const { [String(k)]: _, ...rest } = e; return rest; });
  };
  const bind = (k: string) => ({
    value: String(k).split('.').reduce((o: any, p) => o?.[p], values) ?? '',
    onChange: (e: any) => set(k, e.target.type === 'checkbox' ? e.target.checked : e.target.value),
    className: `input ${errors[k] ? 'err' : ''}`,
    'aria-invalid': !!errors[k],
  });
  const submit = async (fn: () => Promise<void>) => {
    setBusy(true); setFormError(null);
    try { await fn(); setErrors({}); } catch (e) {
      if (e instanceof ApiError && e.problem.errors?.length) { setErrors(e.fieldErrors()); setFormError(e.problem.detail ?? null); }
      else setFormError(errorText(e));
    } finally { setBusy(false); }
  };
  return { values, setValues, set, bind, errors, setErrors, busy, submit, formError, setFormError };
}

// ------------------------------------------------------------------- modal
export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onClose]);
  return (
    <div className="overlay open" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-h"><h3>{title}</h3><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="i-x" /></button></div>
        <div className="modal-b">{children}</div>
        {footer && <div className="modal-f">{footer}</div>}
      </div>
    </div>
  );
}

export function Confirm({ title, text, confirmLabel = 'Confirm', danger, onConfirm, onClose, children }: {
  title: string; text?: ReactNode; confirmLabel?: string; danger?: boolean; onConfirm: () => Promise<void>; onClose: () => void; children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={title} onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className={`btn ${danger ? 'danger' : 'primary'}`} disabled={busy} onClick={async () => {
        setBusy(true); setErr(null);
        try { await onConfirm(); onClose(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
      }}>{busy ? '…' : confirmLabel}</button>
    </>}>
      {text && <p>{text}</p>}
      {children}
      {err && <div className="info warn" role="alert"><Icon name="i-alert" /><span>{err}</span></div>}
    </Modal>
  );
}

export function Tabs<K extends string>({ tabs, value, onChange }: { tabs: [K, string, number?][]; value: K; onChange: (k: K) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map(([k, label, n]) => (
        <button key={k} role="tab" aria-selected={value === k} className={`tab ${value === k ? 'on' : ''}`} onClick={() => onChange(k)}>
          {label}{n !== undefined && <span className="badge soft">{n}</span>}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- formatting
export const fmtDate = (d?: string | null) => (d ? new Date(d.length === 10 ? d + 'T00:00:00' : d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
export const fmtDateTime = (d?: string | null) => (d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
export const today = () => new Date().toISOString().slice(0, 10);
export const roleLabel = (r: string) => ({
  super_admin: 'Super Admin', school_admin: 'School Admin', principal: 'Principal', teacher: 'Teacher', accountant: 'Accountant',
  student: 'Student', parent: 'Parent', receptionist: 'Admissions Officer', librarian: 'Librarian', transport_manager: 'Transport Manager', store_keeper: 'Store Keeper',
} as Record<string, string>)[r] ?? r.replace(/_/g, ' ');
