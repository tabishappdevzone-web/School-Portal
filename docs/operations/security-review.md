# Security review — pre-production (NFR-SEC-08/14), 2026-12-03

Internal review by the development team. A **third-party penetration test is still required before
go-live** (NFR-SEC-14) and yearly afterwards.

## OWASP Top 10 (2021) mapping (NFR-SEC-04)

| Risk | Controls in the portal | Evidence |
|---|---|---|
| A01 Broken access control | Server-side permission + scope on every endpoint; PostgreSQL row-level security per school with a non-superuser API role (checked at start-up); record scope (own / linked / assigned / school); IDOR returns 404; refusals logged as security events | e2e tenant/parent/teacher tests; p5 security events; start-up role check |
| A02 Cryptographic failures | TLS 1.2+/HSTS; bcrypt (cost 12) passwords; AES-256-GCM field encryption for B-form/CNIC/medical notes and provider secrets with key versioning and rotation; encrypted backups; signed, expiring links | p5 encryption test; `scripts/rotate-keys.mjs`; backup manifest |
| A03 Injection | Parameterised SQL only; zod validation on every input; React escaping; CSV export escaping | p5 injection probe; validation tests |
| A04 Insecure design | Threats modelled per SRS 13 (duplicate webhooks, payment pending, result hold, cross-tenant); idempotency keys; append-only ledgers and audit | p3/p4 webhook and idempotency tests |
| A05 Security misconfiguration | Production start-up refuses sample secrets, dev codes, open rate limits, http URLs, scanner off, superuser DB; security headers (CSP, nosniff, frame-deny, no-store, CORP, Permissions-Policy, HSTS) on API and web | p5 header and configuration tests; `deploy/nginx.conf` |
| A06 Vulnerable components | `npm audit` in CI; **0 production vulnerabilities** after upgrading nodemailer 10 and zod 4 (2 high fixed); 5 moderate remain in development-only tooling (Nest CLI glob/minimatch) | CI job; audit output |
| A07 Identification and authentication failures | MFA for privileged roles; lockout after 5 failures (15 min); OTP limits per mobile; shared rate limits; refresh-token rotation and revocation; 30-min web idle timeout; generic sign-in errors | e2e auth tests; p5 lockout events |
| A08 Software and data integrity failures | Webhook signatures (Stripe, local gateway, Meta, Twilio, Postmark, sandbox) with replay windows; migrations versioned and verified by readiness; backups checksummed | p3/p4 forged webhook tests; restore verification |
| A09 Logging and monitoring failures | Audit log (append-only), security event log, JSON access logs with request ids, Prometheus metrics, ops alerts (auth spikes, webhook failures, backlog, backups) | p5 monitoring tests; runbook §4 |
| A10 SSRF | No user-supplied URLs are fetched; provider endpoints are fixed or admin-configured; payment return URL must be on the portal | p3 checkout return-URL test |

## Other controls

- **Uploads (NFR-SEC-06):** type checked by content (magic bytes), 10 MB limit, ClamAV scan before storage, infected files refused and logged, private storage with 5-minute signed download links.
- **Secrets (NFR-SEC-09):** environment from the secret store; provider secrets encrypted in the database and never returned by the API.
- **Data classification (NFR-SEC-11):** see `data-classification.md`; Restricted fields masked by default and every view audited.
- **Privacy (NFR-PRV-03):** retention schedule with legal holds; audited student data export.
- **CSRF:** the API uses bearer tokens (no cookies), so cross-site requests cannot carry credentials.

## Open items before go-live

1. Third-party penetration test (web, API, mobile) and remediation.
2. Configure WAF / DDoS protection at the load balancer.
3. Managed key service (KMS) for `ENCRYPTION_KEY` and `BACKUP_KEY` instead of environment variables (NFR-SEC-10).
4. Static analysis (e.g. CodeQL / Semgrep) added to CI alongside the dependency audit.
