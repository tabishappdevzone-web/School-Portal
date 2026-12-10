# Operations runbook — School Portal v1.0

For the on-call engineer and the platform operator. Support baseline (SRS 15.2 / OD-15):
Monday–Saturday 08:00–18:00 PKT, on-call on fee due dates, result days and for Sev 1 at all times.

## 1. Environments (NFR-ARCH-04)

| | Development | Staging | Production |
|---|---|---|---|
| Purpose | Laptops, CI | UAT, load tests, provider sandboxes | Schools |
| Database | embedded PostgreSQL (`npm run db:start`) | PostgreSQL 16, production-sized | Managed PostgreSQL 16 with PITR (7 days), in Pakistan or a school-approved region (NFR-SEC-15) |
| Secrets | `api/.env` samples | own secret set | secret store only; never copied to lower environments |
| Providers | development (outbox) | provider sandboxes (WhatsApp BSP test number, gateway sandbox, BigBlueButton test host) | live accounts |
| `NODE_ENV` | development | production | production |

The API refuses to start in production with sample secrets, `DEV_EXPOSE_CODES=true`, a rate-limit
scale other than 1, a memory rate-limit store, a non-https portal address, a disabled malware scanner
or a superuser database role (`productionProblems` in `api/src/config.ts`).

Staging on a single server (Docker + Caddy HTTPS + demo schools): see `staging.md`.

## 2. Components

| Component | Image / command | Scale |
|---|---|---|
| Web (nginx + static build) | `deploy/web.Dockerfile` | 2+ behind the load balancer |
| API (HTTP) | `deploy/api.Dockerfile`, `APP_ROLE=api` | horizontal, stateless (2+) |
| Worker (scheduler, dispatch, retention) | same image, `APP_ROLE=worker` | 1 (jobs are claimed per school per day, so 2 is safe for failover) |
| PostgreSQL | managed service | primary + standby |
| ClamAV | `clamav/clamav` | 1 per host |
| Backups | `node scripts/backup.mjs` nightly, `node scripts/restore.mjs --test` monthly | — |

## 3. Deploying a release

1. Read the release notes; confirm the migration plan (new files in `api/db/migrations`).
2. Take an on-demand backup: `docker compose run --rm backup node scripts/backup.mjs`.
3. Run migrations: `docker compose run --rm migrate` (transactional, one file at a time).
4. Roll out API and worker images (rolling update; `/api/v1/health/ready` must return 200 before traffic).
5. Roll out the web image.
6. Smoke test: sign in as a test admin and parent; open dashboard, fees, results; check `/platform/ops`.
7. Watch error rate and p95 for 30 minutes.

**Rollback:** redeploy the previous images. Migrations are additive; when a release notes a
destructive migration, restore the pre-deploy backup instead (`scripts/restore.mjs --target … --force`).

## 4. Monitoring and alerts (NFR-OBS-01, SRS 12.3)

- Liveness `GET /api/v1/health`; readiness `GET /api/v1/health/ready` (database, migrations, storage,
  scheduler heartbeat, ClamAV).
- Prometheus: `GET /api/v1/metrics` with `Authorization: Bearer $METRICS_TOKEN` on the internal network.
- Logs: `LOG_FORMAT=json`, one line per request with `requestId`, route, status, ms, tenant and user ids.
  Quote the request ID from the user's error message to find the request.
- Platform screen: **Platform → Operations** (super admin): readiness, traffic, per-school backlog,
  failed messages, pending payments, webhook errors, failed sign-ins, storage, backups, alerts.

Suggested alert rules:

| Alert | Rule | Severity |
|---|---|---|
| API down | `up == 0` for 2 min or readiness 503 | Sev 1 |
| Error rate | 5xx > 2% for 5 min | Sev 1–2 |
| Latency | p95 `http_request_duration_seconds` > 2 s for 10 min | Sev 2 |
| Payment webhooks failing | `payment_webhook_errors_1h > 0` | Sev 1 on fee days |
| Notification backlog | `notification_backlog > 200` | Sev 2 |
| Scheduler stopped | `scheduler_heartbeat_age_seconds > 180` | Sev 2 |
| Backup | `backup_last_success == 0` or `backup_age_seconds > 93600` | Sev 2 |
| Abnormal sign-ins | `auth_failures_15m > 30` per school | Sev 2 (security) |
| DB pool exhausted | `db_pool_waiting > 0` for 5 min | Sev 2 |

The worker raises the same conditions itself (security event `ops_alert`, in-app/email alert to the
school's admins) so smaller installs without Prometheus still get them.

## 5. Backups and restore (NFR-AVL-02/03, NFR-DR-01)

- Managed PostgreSQL PITR (7 days) is the first line. In addition `scripts/backup.mjs` writes an
  encrypted (AES-256-GCM, `BACKUP_KEY`) logical backup of every table plus all private files, with a
  manifest of row counts and checksums, and deletes backups older than 30 days. Copy the folder off-site.
- **Restore test** (at least twice a year, CI on every build): `node scripts/restore.mjs --test` restores
  into `<db>_restore_test`, verifies every table and file against the manifest and records the result
  (time = RTO evidence, backup age = RPO evidence) in Platform → Operations.
- **Real restore:** stop API and worker; `node scripts/restore.mjs --target school_portal --force <backup dir>`;
  start the worker, then the API; check readiness; tell schools the restore point.
- Keep `BACKUP_KEY` in the secret store, separate from the backup location. Without it backups cannot be read.

## 6. Encryption key rotation (NFR-SEC-10, yearly)

1. Generate: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
2. Set `ENCRYPTION_KEY=<new>`, `ENCRYPTION_KEY_VERSION=<n+1>`, `ENCRYPTION_KEYS_OLD=<n>:<old key>`; deploy.
3. `node scripts/rotate-keys.mjs --dry-run`, then without `--dry-run`.
4. When it reports 0 values on old keys, remove the old key and redeploy. Record the date.

## 7. Data retention (SRS 8.5)

The worker runs the retention schedule monthly (02:00–06:00 school time). Admins see the schedule,
preview, runs and legal holds under **Administration → Data retention**. Finance records (6 years after
the tax year) and audit-log partitions are reported there and removed by the DBA procedure:
`DROP TABLE portal.audit_log_YYYY_MM` for partitions past their period after exporting finance/result
events if a legal hold exists.

## 8. Incident severities (SRS 15.2)

| Severity | Example | First response | Resolution target |
|---|---|---|---|
| Sev 1 | Portal down, payments failing, data exposure | 30 min, 24×7 | Workaround 4 h; fix 24 h |
| Sev 2 | Attendance, results or receipts broken for a school | 2 business hours | 2 business days |
| Sev 3 | Degraded, workaround exists | 1 business day | Next release |
| Sev 4 | Question, cosmetic, change request | 3 business days | By agreement |

## 9. Security incident / breach response (NFR-SEC-12)

1. **Contain within 4 hours:** revoke affected sessions (Users → deactivate, or rotate `JWT_SECRET` to
   sign everyone out), disable the affected integration, block IPs at the load balancer, set legal holds
   so evidence is not deleted by retention.
2. **Investigate:** security events (Platform → Operations → Security events), audit log (actor, entity,
   old/new values, request id), access logs.
3. **Inform the school within 24 hours** with what happened, which data and which users.
4. Support the school's notification to affected guardians (bulk notice / message templates).
5. Rotate exposed secrets and encryption keys (section 6); file the post-incident review within 5 days.

## 10. Common situations

| Symptom | Check | Action |
|---|---|---|
| Parent says "paid but shows unpaid" | Fees → Reconciliation; payment status; provider dashboard | The verify job re-checks pending payments every 5 min; otherwise record via the payment-query ticket |
| Messages not arriving | Messaging → Delivery log, Alerts; provider status | Template paused → edit/resubmit; budget exhausted → raise budget |
| Results not visible | Result hold list; fee status | Payment or Principal release lifts the hold |
| Lecture join fails | Integrations → video provider test; readiness | Fall back to the practice room provider temporarily |
| Uploads fail with 503 | readiness `malwareScanner` | Restart ClamAV; never set the scanner off in production |
| "Too many requests" | security events `rate_limited` | Expected for abuse; check for NAT'd school networks before raising limits |
