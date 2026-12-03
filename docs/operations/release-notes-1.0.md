# School Portal 1.0 — release notes

Built from SRS v2.4, roadmap phases 1–5.

## Included

- **Foundation:** schools/campuses, sign-in with MFA, roles and record-level permissions, users, sessions, classes, staff and student records, imports, admissions.
- **Academic operations:** timetable and substitutions, student/staff attendance with the 10:00 absence message, leave, daily diary and homework, planners, notices, urgent popups, calendar, meetings, Principal appointments, messages, complaints.
- **Finance and results:** fee structure, concessions, vouchers and challans, online payments (sandbox / Stripe / local gateway), receipts, refunds, reconciliation, reports, exams, marks, results, report cards, result hold with "fee already paid?" tickets.
- **Mobile and integrations:** Android/iOS app (Expo) for parents, students and teachers with push and offline attendance; WhatsApp, SMS, email and push providers with templates, consent keywords, fallback, delivery tracking, cost report and alerts; online lectures (BigBlueButton / Jitsi); progress reports; payment hardening.
- **Launch readiness:** security hardening (headers, malware scanning, security event log, shared rate limits, production start-up checks, key rotation), health/readiness/metrics and alerts, platform operations screen, retention schedule with legal holds, student data export, encrypted backups with verified restore tests, fee-arrears import, Docker images and CI, accessibility fixes (WCAG 2.1 AA, 0 automated violations on 38 pages), runbook, go-live and UAT checklists, training guides.

## Database migrations

`001`–`008`, additive. `008` adds security events, rate-limit buckets, retention runs, yearly attendance totals,
heartbeats, backup records, performance indexes, `invoice_item.description` and the `ops_stats()` function.
Run `node scripts/migrate.mjs` before starting the new version; take a backup first.

## Upgrade notes

- New required production settings: `RATE_LIMIT_STORE=db`, `MALWARE_SCANNER=clamav` (+ `CLAMAV_HOST`), `BACKUP_KEY`, `METRICS_TOKEN`; optional `APP_ROLE`, `LOG_FORMAT=json`.
- Dependencies upgraded: zod 4, nodemailer 10.
- Development databases created on Windows before this release used WIN1252 and are recreated as UTF-8 automatically by `npm run db:start` (re-seed afterwards).

## Known limitations

- Third-party penetration test and the staging load test (1,000 / 10,000 VUs) are pending (go-live checklist D and C).
- Development providers are active until the school's WhatsApp, SMS, email, push, payment and video accounts are configured.
- Mobile store publishing needs the school's/vendor's Apple and Google accounts.
- Release 2 / optional modules (library, transport/GPS, quizzes, gallery, payroll) are not included.
