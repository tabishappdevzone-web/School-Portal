import { Injectable, Logger } from '@nestjs/common';
import { readdirSync, statSync } from 'node:fs';
import { access, mkdir, writeFile, unlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { metrics, securityEvent } from '../common/ops';
import { NotificationsService } from '../notifications/notifications.service';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'db', 'migrations');
export const COMPONENT = `${config.appRole === 'worker' ? 'worker' : 'scheduler'}@${hostname()}`;

/** Thresholds for operational alerts (SRS 12.3). */
const ALERT = { backlog: 200, webhookErrors: 1, notificationsFailed: 50, authFailed15m: 30, heartbeatStaleSec: 180, backupMaxAgeHours: 26 };

@Injectable()
export class OpsService {
  private readonly log = new Logger('Ops');
  private started = Date.now();
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ----------------------------------------------------------- health checks
  async readiness() {
    const checks: Record<string, { ok: boolean; detail?: string }> = {};
    const t0 = Date.now();
    try { await this.db.pool.query('SELECT 1'); checks.database = { ok: true, detail: `${Date.now() - t0} ms` }; }
    catch (e: any) { checks.database = { ok: false, detail: e.message }; }
    try {
      const files = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql'));
      const done = new Set((await this.db.pool.query('SELECT name FROM public.schema_migrations')).rows.map(r => r.name));
      const missing = files.filter(f => !done.has(f));
      checks.migrations = { ok: missing.length === 0, detail: missing.length ? `pending: ${missing.join(', ')}` : `${files.length} applied` };
    } catch (e: any) { checks.migrations = { ok: false, detail: e.message }; }
    try {
      await mkdir(config.storageDir, { recursive: true });
      const probe = join(config.storageDir, `.probe-${process.pid}`);
      await writeFile(probe, 'ok'); await unlink(probe);
      checks.storage = { ok: true };
    } catch (e: any) { checks.storage = { ok: false, detail: e.message }; }
    try {
      const hb = (await this.db.pool.query(`SELECT component, extract(epoch FROM now() - last_seen)::int AS age FROM portal.ops_heartbeat ORDER BY last_seen DESC LIMIT 1`)).rows[0];
      checks.scheduler = hb ? { ok: hb.age < ALERT.heartbeatStaleSec, detail: `${hb.component} ${hb.age}s ago` } : { ok: false, detail: 'no worker heartbeat yet' };
    } catch (e: any) { checks.scheduler = { ok: false, detail: e.message }; }
    if (config.malwareScanner === 'clamav') checks.malwareScanner = await this.pingClamav();
    else checks.malwareScanner = { ok: config.malwareScanner !== 'off' || !config.isProd, detail: config.malwareScanner };
    const critical = ['database', 'migrations', 'storage'];
    return { status: critical.every(k => checks[k]?.ok) ? 'ready' : 'not_ready', role: config.appRole, uptimeSeconds: Math.round((Date.now() - this.started) / 1000), checks };
  }

  private pingClamav(): Promise<{ ok: boolean; detail?: string }> {
    return new Promise(resolve => {
      const s = net.createConnection(config.clamav);
      let out = '';
      s.setTimeout(3000, () => { s.destroy(); resolve({ ok: false, detail: 'timeout' }); });
      s.on('error', e => resolve({ ok: false, detail: e.message }));
      s.on('connect', () => s.write('zPING\0'));
      s.on('data', d => { out += d; });
      s.on('end', () => resolve({ ok: out.includes('PONG'), detail: out.replace(/\0/g, '').trim() }));
    });
  }

  // --------------------------------------------------------------- metrics
  private storageCache: { at: number; bytes: number } = { at: 0, bytes: 0 };
  private storageBytes() {
    if (Date.now() - this.storageCache.at < 10 * 60_000) return this.storageCache.bytes;
    let bytes = 0;
    const walk = (dir: string) => { try { for (const f of readdirSync(dir)) { const p = join(dir, f); const st = statSync(p); st.isDirectory() ? walk(p) : (bytes += st.size); } } catch { /* missing dir */ } };
    walk(config.storageDir);
    this.storageCache = { at: Date.now(), bytes };
    return bytes;
  }

  async stats(): Promise<any> {
    return (await this.db.pool.query('SELECT portal.ops_stats() AS s')).rows[0].s;
  }

  async prometheus() {
    const s = await this.stats();
    const hb = (await this.db.pool.query(`SELECT extract(epoch FROM now() - max(last_seen))::int AS age FROM portal.ops_heartbeat`)).rows[0]?.age;
    const bk = (await this.db.pool.query(`SELECT status, extract(epoch FROM now() - finished_at)::int AS age FROM portal.backup_run WHERE kind = 'backup' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`)).rows[0];
    const sum = (k: string) => s.tenants.reduce((n: number, t: any) => n + Number(t[k] ?? 0), 0);
    const mem = process.memoryUsage();
    const gauges = [
      { name: 'school_portal_up', help: 'API process is up', value: 1 },
      { name: 'process_resident_memory_bytes', help: 'Resident memory', value: mem.rss },
      { name: 'process_uptime_seconds', help: 'Process uptime', value: Math.round(process.uptime()) },
      { name: 'db_pool_total', help: 'Database pool connections', value: this.db.pool.totalCount },
      { name: 'db_pool_idle', help: 'Idle database connections', value: this.db.pool.idleCount },
      { name: 'db_pool_waiting', help: 'Requests waiting for a database connection', value: this.db.pool.waitingCount },
      { name: 'db_size_bytes', help: 'Database size', value: Number(s.dbSizeBytes) },
      { name: 'notification_backlog', help: 'Notifications due more than 10 minutes ago and not sent', value: sum('notificationBacklog') },
      { name: 'notifications_failed_1h', help: 'Failed notification attempts in the last hour', value: sum('notificationsFailed1h') },
      { name: 'payments_pending_30m', help: 'Online payments pending for more than 30 minutes', value: sum('pendingPayments30m') },
      { name: 'payment_webhook_errors_1h', help: 'Provider webhooks that failed processing in the last hour', value: sum('webhookErrors1h') },
      { name: 'webhooks_rejected_1h', help: 'Webhooks rejected (bad signature) in the last hour', value: Number(s.webhookRejected1h) },
      { name: 'auth_failures_15m', help: 'Failed sign-ins in the last 15 minutes', value: sum('authFailed15m') },
      { name: 'storage_bytes', help: 'Bytes in private object storage', value: this.storageBytes() },
      { name: 'scheduler_heartbeat_age_seconds', help: 'Seconds since the scheduler last ran', value: hb ?? -1 },
      { name: 'backup_last_success', help: '1 if the last backup succeeded', value: bk ? (bk.status === 'ok' ? 1 : 0) : -1 },
      { name: 'backup_age_seconds', help: 'Seconds since the last backup finished', value: bk?.age ?? -1 },
    ];
    return metrics.render(gauges);
  }

  // ------------------------------------------------------- platform overview
  async overview() {
    const s = await this.stats();
    const ready = await this.readiness();
    const total = metrics.counterSum('http_requests_total');
    const errors5xx = metrics.counterSum('http_requests_total', k => k.includes('status="5xx"'));
    const backups = (await this.db.pool.query(`SELECT id, kind, status, started_at AS "startedAt", finished_at AS "finishedAt", size_bytes AS "sizeBytes", location, detail FROM portal.backup_run ORDER BY started_at DESC LIMIT 10`)).rows;
    const heartbeats = (await this.db.pool.query(`SELECT component, last_seen AS "lastSeen", info FROM portal.ops_heartbeat ORDER BY last_seen DESC`)).rows;
    const alerts = (await this.db.pool.query(`SELECT id, tenant_id AS "tenantId", severity, detail, at FROM portal.security_event WHERE kind = 'ops_alert' ORDER BY at DESC LIMIT 30`)).rows;
    return { readiness: ready, http: { requests: total, errors5xx, errorRate: total ? Math.round((errors5xx / total) * 10000) / 100 : 0, p95Seconds: metrics.p95('http_request_duration_seconds') },
      memoryBytes: process.memoryUsage().rss, dbSizeBytes: Number(s.dbSizeBytes), webhookRejected1h: Number(s.webhookRejected1h), tenants: s.tenants, backups, heartbeats, alerts };
  }

  securityEvents(f: { tenantId?: string | null; kind?: string; limit: number }) {
    return this.db.pool.query(
      `SELECT se.id, se.kind, se.severity, se.user_id AS "userId", host(se.ip) AS ip, se.request_id AS "requestId", se.detail, se.at, t.code AS "tenantCode"
         FROM portal.security_event se LEFT JOIN portal.tenant t ON t.id = se.tenant_id
        WHERE ($1::uuid IS NULL OR se.tenant_id = $1) AND ($2::text IS NULL OR se.kind = $2) ORDER BY se.at DESC LIMIT $3`,
      [f.tenantId ?? null, f.kind ?? null, f.limit]).then(r => r.rows);
  }

  /** Security events of one school with user names (tenant-scoped query). */
  schoolSecurityEvents(tenantId: string, kind: string | undefined, limit: number) {
    return this.db.tx(tenantId, q => q.many(
      `SELECT se.id, se.kind, se.severity, host(se.ip) AS ip, se.request_id AS "requestId", se.detail, se.at, u.full_name AS "userName"
         FROM security_event se LEFT JOIN app_user u ON u.id = se.user_id
        WHERE se.tenant_id = $1 AND ($2::text IS NULL OR se.kind = $2) ORDER BY se.at DESC LIMIT $3`, [tenantId, kind ?? null, limit]));
  }

  // ------------------------------------------------------- heartbeat + alerts
  async heartbeat(info: Record<string, unknown>) {
    await this.db.pool.query(`INSERT INTO portal.ops_heartbeat (component, last_seen, info) VALUES ($1, now(), $2)
                              ON CONFLICT (component) DO UPDATE SET last_seen = now(), info = EXCLUDED.info`, [COMPONENT, JSON.stringify(info)]);
  }

  private lastAlert = new Map<string, number>();
  /** Raises an operational alert at most once an hour per key (12.3); school alerts also reach the school's admins. */
  private async raise(key: string, tenantId: string | null, severity: 'warning' | 'critical', message: string, extra: Record<string, unknown> = {}) {
    if ((this.lastAlert.get(key) ?? 0) > Date.now() - 3600_000) return;
    const recent = await this.db.pool.query(`SELECT 1 FROM portal.security_event WHERE kind = 'ops_alert' AND detail->>'key' = $1 AND at > now() - interval '1 hour' LIMIT 1`, [key]);
    this.lastAlert.set(key, Date.now());
    if (recent.rowCount) return;
    securityEvent({ kind: 'ops_alert', severity, tenantId, detail: { key, message, ...extra } });
    this.log.warn(`ALERT ${key}: ${message}`);
    if (tenantId) {
      await this.db.tx(tenantId, async (q: Q) => {
        const admins = (await q.many<{ user_id: string }>(
          `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE r.code = 'school_admin' AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(x => x.user_id);
        await this.notifications.notify(q, tenantId, { event: 'OPS_ALERT', dedupeKey: `ops:${key}:${new Date().toISOString().slice(0, 13)}`, toUsers: admins, title: 'System alert', body: message, priority: 'urgent', link: '/security' });
      }).catch(e => this.log.error(`alert notify failed: ${e.message}`));
    }
  }

  /** Runs from the scheduler every tick (cheap aggregate queries). */
  async checkAlerts() {
    const s = await this.stats();
    for (const t of s.tenants) {
      if (t.notificationBacklog >= ALERT.backlog) await this.raise(`backlog:${t.code}`, t.tenantId, 'warning', `${t.notificationBacklog} notifications are waiting more than 10 minutes. Check the messaging providers.`, { count: t.notificationBacklog });
      if (t.webhookErrors1h >= ALERT.webhookErrors) await this.raise(`webhook:${t.code}`, t.tenantId, 'critical', `${t.webhookErrors1h} payment webhook(s) failed in the last hour. Check Fees → Reconciliation.`, { count: t.webhookErrors1h });
      if (t.notificationsFailed1h >= ALERT.notificationsFailed) await this.raise(`notifyfail:${t.code}`, t.tenantId, 'warning', `${t.notificationsFailed1h} messages failed in the last hour.`, { count: t.notificationsFailed1h });
      if (t.authFailed15m >= ALERT.authFailed15m) await this.raise(`auth:${t.code}`, t.tenantId, 'critical', `Unusual sign-in activity: ${t.authFailed15m} failed sign-ins in 15 minutes.`, { count: t.authFailed15m });
    }
    if (process.env.BACKUP_EXPECTED === 'true' || config.isProd) {
      const bk = (await this.db.pool.query(`SELECT status, extract(epoch FROM now() - started_at)/3600 AS hours FROM portal.backup_run WHERE kind = 'backup' ORDER BY started_at DESC LIMIT 1`)).rows[0];
      if (!bk || bk.status === 'failed' || Number(bk.hours) > ALERT.backupMaxAgeHours) await this.raise('backup', null, 'critical', !bk ? 'No database backup has run yet.' : bk.status === 'failed' ? 'The last backup failed.' : `The last backup is ${Math.round(bk.hours)} hours old.`);
    }
  }
}
