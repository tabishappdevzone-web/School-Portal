/**
 * Operational helpers shared by the whole API (Phase 5):
 *  - rate limiting with a shared Postgres store so limits hold across instances (NFR-ARCH-03, NFR-SEC-07)
 *  - the security event log (NFR-SEC-08, SRS 12.3 / 13)
 *  - in-process metrics exposed in Prometheus text format (NFR-OBS-01)
 * The Db service registers its pool here at start-up (setOpsPool).
 */
import { Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import { Errors } from './errors';

let pool: Pool | null = null;
export const setOpsPool = (p: Pool) => { pool = p; };
const log = new Logger('Security');

// ------------------------------------------------------------- rate limits
const buckets = new Map<string, { count: number; resetAt: number }>();
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k); }, 60_000).unref();

/** Throws 429 when `key` exceeded `maxPerWindow` in `windowSec`. RATE_LIMIT_STORE=db shares counters between instances. */
export async function rateLimit(key: string, maxPerWindow: number, windowSec: number, ctx: { tenantId?: string | null; ip?: string | null } = {}) {
  const max = maxPerWindow * Math.max(1, Number(process.env.RATE_LIMIT_SCALE || 1));
  let count: number, resetAt: number;
  if (process.env.RATE_LIMIT_STORE === 'db' && pool) {
    const r = await pool.query(
      `INSERT INTO portal.rate_limit_bucket (key, reset_at, count) VALUES ($1, now() + make_interval(secs => $2), 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limit_bucket.reset_at <= now() THEN 1 ELSE rate_limit_bucket.count + 1 END,
         reset_at = CASE WHEN rate_limit_bucket.reset_at <= now() THEN EXCLUDED.reset_at ELSE rate_limit_bucket.reset_at END
       RETURNING count, extract(epoch FROM reset_at) * 1000 AS reset_ms`, [key, windowSec]);
    count = r.rows[0].count; resetAt = Number(r.rows[0].reset_ms);
    if (Math.random() < 0.01) pool.query(`DELETE FROM portal.rate_limit_bucket WHERE reset_at < now() - interval '1 hour'`).catch(() => {});
  } else {
    const now = Date.now();
    const b = buckets.get(key);
    if (!b || b.resetAt <= now) { buckets.set(key, { count: 1, resetAt: now + windowSec * 1000 }); return; }
    b.count++; count = b.count; resetAt = b.resetAt;
  }
  if (count > max) {
    metrics.inc('rate_limited_total', { scope: key.split(':')[0] });
    if (count === max + 1) securityEvent({ kind: 'rate_limited', severity: 'warning', tenantId: ctx.tenantId, ip: ctx.ip ?? key.split(':').slice(1).join(':'), detail: { scope: key.split(':')[0] } });
    throw Errors.rateLimited(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)));
  }
}

// ---------------------------------------------------------- security events
export interface SecurityEventInput {
  kind: 'auth_failed' | 'lockout' | 'mfa_failed' | 'rate_limited' | 'forbidden' | 'malware' | 'webhook_rejected' | 'cross_tenant' | 'ops_alert' | 'session_revoked' | 'export' | 'mobile_changed';
  severity?: 'info' | 'warning' | 'critical';
  tenantId?: string | null; userId?: string | null; ip?: string | null; requestId?: string | null;
  detail?: Record<string, unknown>;
}
/** Fire-and-forget: a logging failure never breaks the request. */
export function securityEvent(e: SecurityEventInput) {
  metrics.inc('security_events_total', { kind: e.kind });
  if (e.severity === 'critical') log.warn(`${e.kind} ${JSON.stringify(e.detail ?? {})}`);
  if (!pool) return;
  const ip = e.ip && /^[0-9a-fA-F.:]+$/.test(e.ip.replace(/^::ffff:/, '')) ? e.ip.replace(/^::ffff:/, '') : null;
  pool.query(`INSERT INTO portal.security_event (tenant_id, kind, severity, user_id, ip, request_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [e.tenantId ?? null, e.kind, e.severity ?? 'info', e.userId ?? null, ip, e.requestId ?? null, JSON.stringify(e.detail ?? {})]).catch(err => log.error(`security_event insert failed: ${err.message}`));
}

// ------------------------------------------------------------------ metrics
type Labels = Record<string, string | number>;
const key = (name: string, l: Labels = {}) => `${name}{${Object.entries(l).map(([k, v]) => `${k}="${String(v).replace(/"/g, '')}"`).join(',')}}`;
const BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8];

class Metrics {
  private counters = new Map<string, number>();
  private hist = new Map<string, { buckets: number[]; sum: number; count: number; name: string; labels: Labels }>();
  private help = new Map<string, string>([
    ['http_requests_total', 'HTTP requests by method, route and status class'],
    ['http_request_duration_seconds', 'HTTP request latency'],
    ['rate_limited_total', 'Requests refused by rate limits'],
    ['security_events_total', 'Security events recorded'],
    ['scheduler_ticks_total', 'Scheduler ticks completed'],
    ['scheduler_errors_total', 'Scheduler tenant errors'],
    ['notifications_dispatched_total', 'Notification attempts sent by the dispatcher'],
    ['malware_scans_total', 'Uploaded files scanned'],
  ]);
  inc(name: string, labels: Labels = {}, by = 1) { const k = key(name, labels); this.counters.set(k, (this.counters.get(k) ?? 0) + by); }
  observe(name: string, labels: Labels, seconds: number) {
    const k = key(name, labels);
    let h = this.hist.get(k);
    if (!h) { h = { buckets: BUCKETS.map(() => 0), sum: 0, count: 0, name, labels }; this.hist.set(k, h); }
    BUCKETS.forEach((b, i) => { if (seconds <= b) h!.buckets[i]++; });
    h.sum += seconds; h.count++;
  }
  /** Approximate p95 of a histogram family (for the ops screen). */
  p95(name: string): number | null {
    const all = [...this.hist.values()].filter(h => h.name === name);
    const total = all.reduce((n, h) => n + h.count, 0);
    if (!total) return null;
    for (let i = 0; i < BUCKETS.length; i++) if (all.reduce((n, h) => n + h.buckets[i], 0) >= total * 0.95) return BUCKETS[i];
    return BUCKETS[BUCKETS.length - 1];
  }
  counterSum(name: string, filter: (k: string) => boolean = () => true) {
    let n = 0; for (const [k, v] of this.counters) if (k.startsWith(name + '{') && filter(k)) n += v; return n;
  }
  render(gauges: { name: string; help: string; value: number; labels?: Labels }[]) {
    const out: string[] = [];
    const families = new Set([...[...this.counters.keys()].map(k => k.split('{')[0])]);
    for (const f of families) {
      out.push(`# HELP ${f} ${this.help.get(f) ?? f}`, `# TYPE ${f} counter`);
      for (const [k, v] of this.counters) if (k.startsWith(f + '{')) out.push(`${k.replace('{}', '')} ${v}`);
    }
    const hf = new Set([...this.hist.values()].map(h => h.name));
    for (const f of hf) {
      out.push(`# HELP ${f} ${this.help.get(f) ?? f}`, `# TYPE ${f} histogram`);
      for (const h of this.hist.values()) if (h.name === f) {
        let cum = 0;
        BUCKETS.forEach((b, i) => { cum = h.buckets[i]; out.push(`${key(f + '_bucket', { ...h.labels, le: b })} ${cum}`); });
        out.push(`${key(f + '_bucket', { ...h.labels, le: '+Inf' })} ${h.count}`, `${key(f + '_sum', h.labels)} ${h.sum.toFixed(4)}`, `${key(f + '_count', h.labels)} ${h.count}`);
      }
    }
    for (const g of gauges) out.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`, `${key(g.name, g.labels).replace('{}', '')} ${g.value}`);
    return out.join('\n') + '\n';
  }
}
export const metrics = new Metrics();
