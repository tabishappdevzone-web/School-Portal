// API client: bearer token, automatic refresh-token rotation, RFC 9457 errors.
export type Problem = {
  type?: string; title: string; status: number; code: string; detail?: string; requestId?: string;
  errors?: { field: string; code: string; message: string }[];
};

export class ApiError extends Error {
  constructor(public problem: Problem) { super(problem.detail || problem.title); }
  get status() { return this.problem.status; }
  get code() { return this.problem.code; }
  fieldErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of this.problem.errors ?? []) if (!out[e.field]) out[e.field] = e.message;
    return out;
  }
}

const KEY = 'sp.session';
// remember=false keeps the session only until the browser is closed (sessionStorage).
type Stored = { accessToken: string; refreshToken: string; activeRole?: string; tenantCode?: string; remember?: boolean };

let session: Stored | null = (() => {
  try { return JSON.parse(localStorage.getItem(KEY) || sessionStorage.getItem(KEY) || 'null'); } catch { return null; }
})();
let onSignedOut: (() => void) | null = null;
let refreshing: Promise<boolean> | null = null;

export const tokens = {
  get: () => session,
  set(s: Stored | null) {
    session = s;
    localStorage.removeItem(KEY); sessionStorage.removeItem(KEY);
    if (s) (s.remember === false ? sessionStorage : localStorage).setItem(KEY, JSON.stringify(s));
  },
  onSignedOut(fn: () => void) { onSignedOut = fn; },
};

async function refresh(): Promise<boolean> {
  if (!session?.refreshToken) return false;
  refreshing ??= (async () => {
    try {
      const r = await fetch('/api/v1/auth/refresh', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: session!.refreshToken, role: session!.activeRole }),
      });
      if (!r.ok) return false;
      const d = await r.json();
      tokens.set({ ...session!, accessToken: d.accessToken, refreshToken: d.refreshToken, activeRole: d.activeRole });
      return true;
    } catch { return false; } finally { setTimeout(() => (refreshing = null), 0); }
  })();
  return refreshing;
}

export interface ReqOpts { body?: unknown; headers?: Record<string, string>; auth?: boolean; idempotent?: boolean }

export async function request<T = any>(method: string, path: string, opts: ReqOpts = {}): Promise<T> {
  const doFetch = () => fetch('/api/v1' + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.auth !== false && session?.accessToken ? { Authorization: `Bearer ${session.accessToken}` } : {}),
      'Accept-Language': document.documentElement.lang || 'en',
      ...(opts.idempotent ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let res = await doFetch();
  if (res.status === 401 && opts.auth !== false && session) {
    const body = await res.clone().json().catch(() => null);
    if (body?.code === 'UNAUTHENTICATED' && (await refresh())) res = await doFetch();
    else if (body?.code === 'UNAUTHENTICATED') { tokens.set(null); onSignedOut?.(); }
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    throw new ApiError(data && typeof data === 'object' && data.code ? data : { title: res.statusText || 'Request failed', status: res.status, code: 'ERROR' });
  }
  return data as T;
}

export const api = {
  get: <T = any>(p: string, o?: ReqOpts) => request<T>('GET', p, o),
  post: <T = any>(p: string, body?: unknown, o?: ReqOpts) => request<T>('POST', p, { ...o, body: body ?? {} }),
  put: <T = any>(p: string, body?: unknown, o?: ReqOpts) => request<T>('PUT', p, { ...o, body: body ?? {} }),
  patch: <T = any>(p: string, body?: unknown, o?: ReqOpts) => request<T>('PATCH', p, { ...o, body }),
  del: <T = any>(p: string, o?: ReqOpts) => request<T>('DELETE', p, o),
};

/** Upload a file through a signed ticket; returns the stored file id. */
export async function uploadFile(file: File, headers: Record<string, string> = {}, extra: Record<string, unknown> = {}): Promise<string> {
  const ticket = await api.post<{ fileId: string; uploadUrl: string }>('/files',
    { fileName: file.name, mimeType: file.type, sizeBytes: file.size, ...extra }, { headers, auth: !headers['X-Otp-Token'] });
  const r = await fetch(ticket.uploadUrl, { method: 'PUT', body: file, headers: { 'Content-Type': file.type } });
  if (!r.ok) throw new ApiError(await r.json());
  return ticket.fileId;
}

export async function openFile(id: string) {
  const f = await api.get<{ url: string }>(`/files/${id}`);
  window.open(f.url, '_blank', 'noopener');
}

/** Downloads an authenticated file (PDF, Excel/CSV, calendar) and saves it. */
export async function download(path: string, filename: string, opts: { auth?: boolean } = {}) {
  const auth = opts.auth !== false;
  const go = () => fetch('/api/v1' + path, { headers: auth ? { Authorization: `Bearer ${session?.accessToken ?? ''}` } : {} });
  let r = await go();
  if (auth && r.status === 401 && (await refresh())) r = await go();
  if (!r.ok) throw new ApiError(await r.json().catch(() => ({ title: 'Download failed', status: r.status, code: 'ERROR' })));
  const url = URL.createObjectURL(await r.blob());
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function qs(params: Record<string, unknown>): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : '';
}
