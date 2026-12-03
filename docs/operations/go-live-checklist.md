# Go-live checklist (SRS 15 Phase 5 exit criteria, 15.1 governance, 7.5.3)

Complete per school. Exit criteria: **UAT sign-off, restore test, monitoring and this checklist complete.**

## A. Agreement and data protection
- [ ] School agreement signed: scope, support (15.2), hosting region and any cross-border transfer recorded (NFR-SEC-15)
- [ ] Sub-processor list shared and reviewed (`docs/operations/sub-processors.md`, NFR-SEC-13)
- [ ] Data classification accepted (`docs/operations/data-classification.md`, NFR-SEC-11)
- [ ] Retention schedule (8.5) and legal-hold process agreed (OD-13)
- [ ] Breach response contacts exchanged (runbook §9)

## B. Infrastructure
- [ ] Production stack deployed from tagged images; `/api/v1/health/ready` = ready on every API instance
- [ ] TLS 1.2+ (1.3 preferred) at the load balancer; HSTS confirmed (NFR-SEC-01)
- [ ] API connects as `portal_api` (not a superuser) — start-up check passes
- [ ] Secrets in the secret store; fresh `JWT_SECRET`, `HASH_KEY`, `ENCRYPTION_KEY`, `BACKUP_KEY`, `METRICS_TOKEN`
- [ ] `RATE_LIMIT_STORE=db`, `RATE_LIMIT_SCALE=1`, `DEV_EXPOSE_CODES=false`, `MALWARE_SCANNER=clamav`
- [ ] Worker running (`APP_ROLE=worker`), heartbeat < 3 min
- [ ] Database encrypted at rest, PITR enabled (7 days), daily backups retained 30 days (NFR-AVL-02, NFR-SEC-10)
- [ ] `scripts/backup.mjs` scheduled nightly, off-site copy configured
- [ ] **Restore test passed** on production-size data; time recorded against RTO 4 h, backup age against RPO 1 h (AC-16)

## C. Monitoring
- [ ] Prometheus scraping `/api/v1/metrics`; alert rules from runbook §4 loaded and routed to on-call
- [ ] JSON logs shipped to central logging with 1-year retention (security/access logs, 8.5)
- [ ] Platform → Operations shows the school with no alerts

## D. Security
- [ ] `npm audit --omit=dev` clean (0 production vulnerabilities on 2026-12-03)
- [ ] Third-party penetration test completed and findings closed (NFR-SEC-14) — **vendor to schedule**
- [ ] MFA working for School Admin, Principal, Accountant (authenticator app or SMS)
- [ ] Admin reviewed Security events screen with the vendor

## E. School data (migration)
- [ ] School profile, campuses, academic session, classes, sections, subjects, holidays configured
- [ ] Staff imported (Import → Staff) and teacher assignments set
- [ ] Students with guardians imported (Import → Students); duplicates reviewed
- [ ] Fee heads, structure, concessions configured; **opening balances** imported (Import → Fee arrears)
- [ ] Timetable published; bell schedule checked
- [ ] Sample of 20 records verified against the old system by the school (see data-migration-plan.md)

## F. Integrations
- [ ] WhatsApp: Meta business verification, dedicated number, display name approved, templates (7.5.2, EN + UR) approved, webhooks verified, pilot with 20 guardians for a week (7.5.3)
- [ ] SMS sender ID approved; test send OK; delivery reports arriving
- [ ] Email domain SPF/DKIM/DMARC; test send OK
- [ ] Payment gateway live keys; webhook URL registered; one real low-value payment and refund reconciled
- [ ] Push: EAS project id set; Android and iOS builds published; test push to a staff phone
- [ ] Video provider (BigBlueButton/Jitsi) configured; a 15-minute pilot lecture held on mobile data
- [ ] Monthly messaging budget set (FR-TEN-05)

## G. People
- [ ] Training delivered with the guides in `docs/guides/` (Admin, Principal, Teacher, Accountant, Parent)
- [ ] Usability checks: a new parent finds attendance and fee status without help (NFR-USE-01); a teacher learns attendance and homework in 15 minutes (NFR-USE-02)
- [ ] UAT checklist signed (`docs/operations/uat-checklist.md`)
- [ ] Support contacts and hours communicated to the school

## H. Release
- [ ] Release notes approved (`docs/operations/release-notes-1.0.md`)
- [ ] Rollback plan reviewed (runbook §3); support owner named
- [ ] Go / no-go meeting held; decision recorded

Approved for go-live: School ______________  Vendor ______________  Date ________
