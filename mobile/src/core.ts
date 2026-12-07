/**
 * Core services for the School Portal mobile app (SRS 7.1, OD-10):
 * configuration, secure token storage, the API client with refresh-token
 * rotation, an offline read cache and an outbox for offline attendance.
 * The app uses the same /api/v1 business APIs as the web portal (FR-API-02).
 */
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';

// ------------------------------------------------------------------ config
const DEFAULT_API = Platform.OS === 'android' ? 'http://10.0.2.2:3000/api/v1' : 'http://localhost:3000/api/v1';
export const API_URL = (process.env.EXPO_PUBLIC_API_URL || DEFAULT_API).replace(/\/$/, '');
/** Web portal address: payment return page and links the app opens in the browser. */
export const WEB_URL = (process.env.EXPO_PUBLIC_WEB_URL || 'http://localhost:5173').replace(/\/$/, '');
export const DEFAULT_SCHOOL = process.env.EXPO_PUBLIC_SCHOOL_CODE || '';
export const APP_VERSION = '1.0.0';

// ----------------------------------------------------------------- storage
/** Tokens live in the Keychain / Keystore (expo-secure-store); the web preview uses localStorage. */
export const secure = {
  get: (k: string): Promise<string | null> => (Platform.OS === 'web' ? Promise.resolve(globalThis.localStorage?.getItem(k) ?? null) : SecureStore.getItemAsync(k)),
  set: (k: string, v: string): Promise<void> => (Platform.OS === 'web' ? Promise.resolve(globalThis.localStorage?.setItem(k, v)) : SecureStore.setItemAsync(k, v)),
  del: (k: string): Promise<void> => (Platform.OS === 'web' ? Promise.resolve(globalThis.localStorage?.removeItem(k)) : SecureStore.deleteItemAsync(k)),
};

export interface Session { accessToken: string; refreshToken: string; activeRole?: string; tenantCode: string; userId?: string }
const SESSION_KEY = 'sp.session';
const SCHOOL_KEY = 'sp.school';
let session: Session | null = null;
/** "Remember this device" off: the session stays in memory only and ends when the app is closed. */
let persist = true;
let onSignedOut: (() => void) | null = null;

export const tokens = {
  async load() { const raw = await secure.get(SESSION_KEY); session = raw ? JSON.parse(raw) : null; persist = true; return session; },
  get: () => session,
  async set(s: Session | null) {
    session = s;
    if (s && persist) await secure.set(SESSION_KEY, JSON.stringify(s)); else await secure.del(SESSION_KEY);
  },
  setPersist(p: boolean) { persist = p; },
  onSignedOut(fn: () => void) { onSignedOut = fn; },
};

/** Last school code used on this device, so the sign-in screen can fill it in. */
export const lastSchool = {
  get: () => secure.get(SCHOOL_KEY),
  set: (code: string) => secure.set(SCHOOL_KEY, code),
};

// --------------------------------------------------------------------- API
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public fields: Record<string, string> = {}) { super(message); }
}
export class OfflineError extends Error { constructor() { super('You are offline'); } }

let refreshing: Promise<boolean> | null = null;
async function refresh(): Promise<boolean> {
  if (!session?.refreshToken) return false;
  refreshing ??= (async () => {
    try {
      const r = await fetch(`${API_URL}/auth/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: session!.refreshToken, role: session!.activeRole }) });
      if (!r.ok) return false;
      const d = await r.json();
      await tokens.set({ ...session!, accessToken: d.accessToken, refreshToken: d.refreshToken, activeRole: d.activeRole });
      return true;
    } catch { return false; } finally { setTimeout(() => (refreshing = null), 0); }
  })();
  return refreshing;
}

const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = (Math.random() * 16) | 0; return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16); });

export async function request<T = any>(method: string, path: string, opts: { body?: unknown; auth?: boolean; idempotent?: boolean; lang?: string } = {}): Promise<T> {
  const go = () => fetch(API_URL + path, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.auth !== false && session?.accessToken ? { Authorization: `Bearer ${session.accessToken}` } : {}),
      ...(opts.idempotent ? { 'Idempotency-Key': uuid() } : {}),
      'Accept-Language': opts.lang ?? 'en',
      'X-Client': `mobile/${Platform.OS}/${APP_VERSION}`,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  let res: Response;
  try { res = await go(); } catch { throw new OfflineError(); }
  if (res.status === 401 && opts.auth !== false && session) {
    const b = await res.clone().json().catch(() => null);
    if (b?.code === 'UNAUTHENTICATED' && (await refresh())) res = await go();
    else if (b?.code === 'UNAUTHENTICATED') { await tokens.set(null); onSignedOut?.(); }
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const fields: Record<string, string> = {};
    for (const e of data?.errors ?? []) fields[e.field] ??= e.message;
    throw new ApiError(res.status, data?.code ?? 'ERROR', data?.detail || data?.errors?.[0]?.message || data?.title || 'Request failed', fields);
  }
  return data as T;
}

export const api = {
  get: <T = any>(p: string) => request<T>('GET', p),
  post: <T = any>(p: string, body: unknown = {}, o: { idempotent?: boolean } = {}) => request<T>('POST', p, { body, ...o }),
  put: <T = any>(p: string, body: unknown = {}) => request<T>('PUT', p, { body }),
  patch: <T = any>(p: string, body: unknown = {}) => request<T>('PATCH', p, { body }),
  del: <T = any>(p: string, body?: unknown) => request<T>('DELETE', p, { body }),
};

export const errorText = (e: unknown) => (e instanceof OfflineError ? 'You are offline. Showing saved information where available.' : (e as Error)?.message || 'Something went wrong');
export const qs = (o: Record<string, unknown>) => { const s = Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&'); return s ? `?${s}` : ''; };

// ---------------------------------------------------------- offline cache
/**
 * Read-through cache (SRS OD-10: read-only cached timetable and homework; 5.19:
 * last 7 days of the diary cached for offline reading). On a network failure the
 * last saved copy is returned with `fromCache: true`.
 */
const cacheKey = (path: string) => `cache:${session?.userId ?? 'anon'}:${path}`;
export async function cachedGet<T = any>(path: string): Promise<{ data: T; fromCache: boolean; savedAt: string }> {
  try {
    const data = await api.get<T>(path);
    const savedAt = new Date().toISOString();
    AsyncStorage.setItem(cacheKey(path), JSON.stringify({ data, savedAt })).catch(() => {});
    return { data, fromCache: false, savedAt };
  } catch (e) {
    if (!(e instanceof OfflineError)) throw e;
    const raw = await AsyncStorage.getItem(cacheKey(path));
    if (!raw) throw e;
    const c = JSON.parse(raw);
    return { data: c.data, fromCache: true, savedAt: c.savedAt };
  }
}
export async function clearCache() {
  const keys = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith('cache:') || k.startsWith('outbox:'));
  await AsyncStorage.multiRemove(keys);
}

// ------------------------------------------------------------------ outbox
/** Changes made offline (attendance) wait here and are sent when the phone is online again (FR-ATT-12). */
export interface OutboxItem { id: string; label: string; method: 'PUT' | 'POST'; path: string; body: any; createdAt: string; status: 'pending' | 'conflict' | 'failed'; message?: string }
const outboxKey = () => `outbox:${session?.userId ?? 'anon'}`;
const listeners = new Set<() => void>();
export const outbox = {
  async list(): Promise<OutboxItem[]> { return JSON.parse((await AsyncStorage.getItem(outboxKey())) || '[]'); },
  async save(items: OutboxItem[]) { await AsyncStorage.setItem(outboxKey(), JSON.stringify(items)); listeners.forEach(l => l()); },
  async add(i: Omit<OutboxItem, 'id' | 'createdAt' | 'status'>) {
    const items = (await outbox.list()).filter(x => !(x.path === i.path && x.status === 'pending'));   // newest change for the same sheet wins
    await outbox.save([...items, { ...i, id: uuid(), createdAt: new Date().toISOString(), status: 'pending' }]);
  },
  async remove(id: string) { await outbox.save((await outbox.list()).filter(x => x.id !== id)); },
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
  /** Sends pending items; conflicts are kept for the user to review (never silently overwritten). */
  async flush(): Promise<{ sent: number; conflicts: number }> {
    const items = await outbox.list();
    let sent = 0, conflicts = 0;
    for (const it of items.filter(x => x.status === 'pending')) {
      try {
        await request(it.method, it.path, { body: it.body });
        items.splice(items.indexOf(it), 1);
        sent++;
      } catch (e) {
        if (e instanceof OfflineError) break;
        it.status = e instanceof ApiError && e.status === 409 ? 'conflict' : 'failed';
        it.message = errorText(e);
        conflicts++;
      }
    }
    await outbox.save(items);
    return { sent, conflicts };
  },
};

// -------------------------------------------------------------- date utils
export const localToday = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
export const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const fmtDate = (d?: string | null) => (d ? new Date(d.length === 10 ? d + 'T00:00:00' : d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) : '—');
export const fmtTime = (d: string) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
export const rs = (v: any) => `Rs ${Number(typeof v === 'object' && v ? v.amount : v ?? 0).toLocaleString('en-PK', { maximumFractionDigits: 2 })}`;
