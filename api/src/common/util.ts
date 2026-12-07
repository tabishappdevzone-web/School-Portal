import type { Q } from '../db/db.service';
import { Errors } from './errors';
import { sha256 } from './crypto';

/** Next value of a per-tenant counter (application no., GR no., employee no.). */
export async function nextCounter(q: Q, tenantId: string, name: string): Promise<number> {
  const row = await q.one<{ value: string }>(
    `INSERT INTO tenant_counter (tenant_id, name, value) VALUES ($1,$2,1)
     ON CONFLICT (tenant_id, name) DO UPDATE SET value = tenant_counter.value + 1
     RETURNING value`, [tenantId, name]);
  return Number(row!.value);
}

// ---- Cursor pagination (Appendix D.1: ?limit= default 50, max 200; nextCursor) ----
export function pageLimit(raw: unknown): number {
  const n = Number(raw ?? 50);
  if (!Number.isFinite(n) || n < 1) return 50;
  return Math.min(Math.floor(n), 200);
}
export function encodeCursor(values: unknown[]): string {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}
export function decodeCursor(raw: unknown): unknown[] | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (Array.isArray(v)) return v;
  } catch { /* fall through */ }
  throw Errors.badRequest('Invalid cursor');
}
/** Builds {data, page} from rows fetched with LIMIT limit+1. */
export function page<T>(rows: T[], limit: number, cursorOf: (row: T) => unknown[]) {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  return { data, page: { nextCursor: hasMore ? encodeCursor(cursorOf(data[data.length - 1])) : null, limit } };
}

/**
 * Paging for list endpoints: the cursor (Appendix D.1) by default, or numbered pages with `?page=N` for the
 * portal's list screens. Queries select `COUNT(*) OVER()::int AS "_total"` and end in `LIMIT <limit> OFFSET <offset>`.
 */
export function paging(f: { limit?: unknown; cursor?: unknown; page?: unknown }) {
  const limit = pageLimit(f.limit);
  const n = f.page == null || f.page === '' ? null : Number(f.page);
  if (n !== null && (!Number.isInteger(n) || n < 1 || n > 100000)) throw Errors.field('page', 'Page must be a whole number from 1');
  return { limit, pageNo: n, cur: n ? null : decodeCursor(f.cursor), offset: n ? (n - 1) * limit : 0 };
}
/** Builds {data, page} for `paging()`; numbered pages also report the page number, total rows and total pages. */
export function paged<T extends { _total?: number }>(rows: T[], p: ReturnType<typeof paging>, cursorOf: (row: T) => unknown[]) {
  const total = rows[0]?._total ?? 0;
  for (const r of rows) delete r._total;
  if (!p.pageNo) return page(rows, p.limit, cursorOf);
  return { data: rows, page: { nextCursor: null, limit: p.limit, number: p.pageNo, total, totalPages: Math.max(1, Math.ceil(total / p.limit)) } };
}

// ---- Idempotency-Key (Appendix D.1) ----
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function requireIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) {
    throw Errors.field('Idempotency-Key', 'Header Idempotency-Key (UUID) is required for this request', 'REQUIRED');
  }
  return raw.toLowerCase();
}

/**
 * Same key + same body → original response; same key + different body → 409.
 * Runs inside the caller's transaction so the record commits with the work.
 */
export async function idempotent<T>(
  q: Q, tenantId: string, scope: string, key: string, body: unknown, run: () => Promise<T>,
): Promise<T> {
  const hash = sha256(JSON.stringify(body ?? {}));
  const prior = await q.one<{ request_hash: string; response: T }>(
    'SELECT request_hash, response FROM idempotency_record WHERE tenant_id=$1 AND scope=$2 AND key=$3',
    [tenantId, scope, key]);
  if (prior) {
    if (prior.request_hash !== hash) throw Errors.duplicateRequest();
    return prior.response;
  }
  const result = await run();
  await q.exec(
    `INSERT INTO idempotency_record (tenant_id, key, scope, request_hash, status_code, response)
     VALUES ($1,$2,$3,$4,200,$5)`, [tenantId, key, scope, hash, JSON.stringify(result)]);
  return result;
}

// ---- Simple in-memory rate limiter for public endpoints ----
// (Per API instance. Behind a load balancer use a shared store such as Redis.)
export { rateLimit } from './ops';

export function todayIn(tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

export function ageOn(dob: string, on: string): number {
  const [y1, m1, d1] = dob.split('-').map(Number);
  const [y2, m2, d2] = on.split('-').map(Number);
  let age = y2 - y1;
  if (m2 < m1 || (m2 === m1 && d2 < d1)) age--;
  return age;
}
