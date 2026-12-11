# CampusFlow — School Management Portal 1.0 (SRS roadmap phases 1 to 5)

Product name **CampusFlow**, tagline "School Management Portal" (logo line: "Your School in Your Pocket").
The original 3D logo is `docs/brand/campusflow-logo-3d.webp`; the web cuts (full logo, square emblem) are in
`web/public/brand/` and used through `web/src/Brand.tsx`; the app icons are in `mobile/assets/`.

Multi-tenant school management portal built from **SRS v2.4** (`docs/`).
This release delivers all five delivery phases of the SRS roadmap (section 15):

- **Phase 1 — Foundation:** tenant/campus setup, authentication, roles, users,
  academic sessions, classes, staff/student records, imports and admissions.
- **Phase 2 — Academic Operations:** timetable with substitutions, student and
  staff attendance, the 10:00 absence message, leave, daily diary, homework,
  teacher planners, notices, urgent popups, calendar, meetings, Principal
  appointment booking, messages and complaints.
- **Phase 3 — Finance & Results:** fee structure, concessions, monthly vouchers
  with bank challan, online payment (Stripe / local gateway / built-in test
  gateway), receipts, offline payments, refunds and reversals, reconciliation,
  fee reports, exams, marks entry, review and publication, report cards, and the
  result hold for overdue fees with the "fee already paid?" ticket.
- **Phase 4 — Mobile & Integrations:** Android/iOS app (React Native / Expo) for
  parents, students and teachers with push and offline attendance; WhatsApp
  (Cloud API), SMS, email and push providers behind adapters with templates,
  opt-out keywords, SMS fallback, delivery webhooks, cost report and alerts;
  online lectures through a video adapter (BigBlueButton / Jitsi as a Service);
  progress reports; payment-provider hardening.
- **Phase 5 — Stabilisation & Launch:** security hardening (security headers,
  malware scanning, security event log, shared rate limits, production start-up
  checks, key rotation), health/readiness/Prometheus metrics and alerts, platform
  operations screen, SRS 8.5 retention with legal holds, student data export,
  encrypted backups with verified restore tests, fee-arrears import for data
  migration, Docker images and CI, load tests, accessibility audit and fixes,
  runbook, go-live and UAT checklists, and training guides.

| Part | Technology |
|---|---|
| API | Node.js 22+ · NestJS 11 · PostgreSQL 16+ (row-level security) |
| Web | React 19 · Vite · prototype design system (`docs/Final School_Portal_Prototype.html`) |
| Mobile | Expo SDK 58 · React Native 0.88 (`mobile/`) — one codebase for Android and iOS |
| Database | `api/db/migrations/001_baseline_schema.sql` is the SRS `schema.sql`, unchanged |

## Run it locally (Windows / macOS / Linux)

Requires Node.js 22 or later. No PostgreSQL install is needed for development: an
embedded PostgreSQL runs from `node_modules`.

```powershell
npm install
copy api\.env.example api\.env
```

Then, in three terminals:

```powershell
npm run db:start        # 1. local PostgreSQL on port 54329 (keep running)
```
```powershell
npm run db:reset        # 2. once: create schema + demo data
npm run dev:api         #    API on http://localhost:3000/api/v1
```
```powershell
npm run dev:web         # 3. web portal on http://localhost:5173
```

### Demo accounts (password `Portal@2026`)

| Role | School code | Sign-in |
|---|---|---|
| School Admin | `bfschool` | admin@brightfuture.edu.pk |
| Principal | `bfschool` | principal@brightfuture.edu.pk |
| Admissions officer | `bfschool` | admissions@brightfuture.edu.pk |
| Accountant | `bfschool` | accounts@brightfuture.edu.pk |
| Teacher | `bfschool` | usman@brightfuture.edu.pk |
| Librarian (issue desk, catalogue, fines) | `bfschool` | librarian@brightfuture.edu.pk |
| Transport Manager (routes, vehicles, student transport) | `bfschool` | transport@brightfuture.edu.pk |
| Store Keeper (school store: stock, goods received, staff requests) | `bfschool` | store@brightfuture.edu.pk |
| Class teacher of Class 3-A (attendance, diary, leave demo) | `bfschool` | faisal@brightfuture.edu.pk |
| Teacher **and** parent | `bfschool` | sana@brightfuture.edu.pk |
| Parent (2 children; Hamza's result is on hold for an unpaid voucher) | `bfschool` | parent@example.pk |
| Student (Class 3-A; joins online lectures) | `bfschool` | hamza@students.brightfuture.edu.pk |
| Admin of a second school | `gvschool` | admin@greenvalley.edu.pk |
| Admins of two more small schools (City Model is suspended) | `sunrise` / `citymodel` | admin@sunrise.example.pk / admin@citymodel.example.pk |
| Super Admin | `platform` | superadmin@schoolportal.pk |

Admins, principals, accountants and the Super Admin must pass a second factor
(FR-AUTH-05). No SMS provider is connected yet, so with `DEV_EXPOSE_CODES=true`
the code is shown on screen and in **Dev outbox**. Parents can also sign in with
their mobile number and an SMS code.

Public pages: admission form `http://localhost:5173/admissions/bfschool`,
tracking `http://localhost:5173/admissions/bfschool/track`.

### Tests

End-to-end acceptance tests run against the live API and a freshly seeded database:

```powershell
npm run test:fresh -w api
```

They cover tenant isolation (API and database level), parent/teacher record scope,
restricted fields and their audit trail, MFA, lockout, refresh-token rotation,
session revocation, custom-role privilege escalation, invitations, the complete
admission flow with idempotency, validation per Appendix E.1, imports, sessions
and promotion. Phase 2 tests cover timetable scope, PDF and clash detection;
attendance (unmarked start, absence message sent once, same-day edit, past-day
lock and correction approval, PDF/Excel register); leave overlap and decisions;
substitution suggestion, approval and cancellation; diary and Seen; planner
workflow; notice scope; urgent popup acknowledgement; appointment double-booking;
meeting responses; and messaging permissions. Phase 3 tests cover voucher
generation (preview, no duplicates), guardian scope, concession approval, the
result hold (fee notice only, no marks, report card refused), payment queries
lifting the hold, checkout (return-URL check, idempotency, pending lock),
multi-child payment with one receipt per child, forged / replayed / wrong-amount
webhooks, offline payments, refunds and reversals with approval rights, reports,
reconciliation, encrypted gateway secrets, marks entry rules, publication,
corrections as new versions, and manual hold release. Phase 4 tests cover
provider configuration (secrets never returned), the Meta webhook subscription
check and signed template-status callback, template and routing guard rails,
push to registered devices with invalid-token cleanup, muting only Mutable
categories, WhatsApp STOP/START keywords, SMS when not opted in, forward-only
delivery status, SMS after a WhatsApp failure, cost report and budget, lecture
scheduling scope, timetable-clash warning, host double-booking, single-use
join links, the 10-minute window, observer role, attendance from join/leave
and teacher adjustment, recordings, lecture reports, progress-report bulk entry,
submit/return/approve, visibility only after approval, corrections as versions,
trend and PDF, teacher work reports, and offline attendance sync conflicts.
Phase 5 tests cover security headers and the error contract, an injection probe,
malware scanning (EICAR), security events for lockouts / unknown accounts /
refused requests, health/readiness/metrics and the platform operations view,
retention preview / legal holds / runs, student data export, the production
start-up checks, key-versioned encryption, and the fee-arrears import.
Release 1.1 and 2 tests cover records and certificates, the library (issue, return,
renewals, fines, lost books, reports), transport (seats, date-aware assignments,
fares on vouchers, live location behind the review, route alerts) and quizzes
(teacher scope, locked papers, no answer keys before results, server-side deadline,
teacher marking, results after close, oversight) and the photo gallery (photo consent
hiding photos from families, teacher album flow with approval, consent versions,
reported photos) and PTM days (booking rules and clashes, teacher schedule and running late,
shared notes and ratings, office planning and reports, booking window and reminders) and payroll
(salary history, encrypted bank details, advances, absence deductions, adjustments kept on recalculation,
maker-checker approval, payslips only to their owner once paid) and inventory (weighted average cost,
stock never below zero, append-only ledger, transfers, requests with approval above the limit and partial issue,
reports and low-stock alerts), numbered paging of the list screens, timetable breaks with the break-duty roster, **Books & notes** (teachers' digital library) and the **Super Admin panel** — **118 tests in total**.

The demo data is generated relative to today's date: one teacher (Kamran Akhtar)
is absent today so substitutions can be shown, and today's attendance is left
unmarked. Fee demo data: November and December 2026 vouchers (most of November
paid online or at the bank, a few overdue), a published "First Term 2026" with
results held for the students with overdue fees, and a "December Monthly Test"
open for marks entry in Class 3-A.

### Mobile app (Android / iOS)

```powershell
cd mobile
npm install
npx expo start
```

Press **w** for the web preview, or scan the QR code with a development build on
a phone. The app talks to `EXPO_PUBLIC_API_URL` (default `http://localhost:3000/api/v1`,
`http://10.0.2.2:3000/api/v1` on the Android emulator) — on a real phone set it to
your computer's LAN address, e.g. `EXPO_PUBLIC_API_URL=http://192.168.1.20:3000/api/v1`,
and `EXPO_PUBLIC_WEB_URL` likewise. Parents, students and teachers sign in;
Admin, Principal and Accountant are sent to the web portal (OD-10). Push needs a
development or store build and an EAS project (`npx eas-cli@latest init` adds
`extra.eas.projectId`); builds and store submission go through `eas build` /
`eas submit`.

**Paying in the demo:** sign in as the parent, open **Fees**, select vouchers and
choose **Pay online**. With no live provider configured the portal uses its
built-in **test gateway** (clearly labelled, no real money); press Pay and you
return to the payment status page with the receipts, and any held result opens.

## What Phase 1 contains (Foundation)

| SRS area | Implemented |
|---|---|
| 3.1 Identity | One identity per person per tenant, multiple roles, role switching without re-login, invitation → active → suspended / deactivated lifecycle with immediate session revocation |
| 4 Access control | Server-side permission + scope checks on every endpoint; PostgreSQL RLS per tenant (API connects as a non-superuser); teacher = assigned sections, parent = linked children, student = own record; restricted fields (medical notes, B-form, CNIC) behind a separate permission, encrypted (AES-256-GCM) and access-audited; custom roles capped at the creator's permissions |
| 5.1 Authentication | Password sign-in, OTP sign-in, MFA (SMS code or authenticator app) for privileged roles, lockout after 5 failures for 15 min, password reset by OTP or single-use link, 15-min access token + rotating 30-day refresh token, device list and remote sign-out, 30-min web idle timeout, auth events in the audit log |
| 5.2 Setup | School profile/branding/numbering/calendar, campuses, academic sessions (one active, no overlaps), classes with age ranges, sections with class teachers, subjects, effective-dated teacher assignments, holidays, CSV import with preview, promotion to next session with preview and exceptions |
| 5.3 Admissions | Public form with mobile OTP, document upload, application number + SMS acknowledgement, idempotent submission, duplicate detection, secure tracking (number + mobile), statuses and full history, test scheduling, approve/reject/waitlist by Principal/Admin only, approval creates student + enrolment + guardian + parent login, messaging consent with text version, inquiries |
| 5.4 Students | Profiles, guardians (multiple, priority, revoke access), emergency contacts, documents, enrolment history, transfer, withdraw, re-enrol |
| 5.5 Staff | Staff records, employee numbers, optional login with invitation, assignment history, leaving ends assignments and login |
| 5.17 / 5.18 | Super Admin creates/suspends schools; role dashboards |
| 12.2 | Append-only audit log with before/after values (restricted values redacted) |
| Appendix D | `/api/v1`, problem+json errors with request ID, cursor pagination, Idempotency-Key, X-Request-Id |

## What Phase 2 contains (Academic Operations)

| SRS area | Implemented |
|---|---|
| 5.6 Timetable | Bell schedule per campus, draft → published versions with effective date and history, teacher/section/room clash check with the reason per cell, teacher, section and child day/week views with substitutions marked (days down, periods across, with the break between periods as its own column), PDF for a teacher, section or whole campus. **Break duty:** the office keeps a weekly roster of who is on duty in each break and where (playground, main gate, canteen …); the teacher is told and sees the duty in their timetable and PDF, on the dashboard ("My break duties", with a "Break duty today" notice) and in the mobile app; changes are audited (migration `017_break_duty.sql`) |
| 5.7 Attendance | Section sheet starting Unmarked with "Mark all present", Submit only when every row is marked, approved leave pre-filled and locked, holidays blocked, same-day edits, later changes by correction request + approval (old value kept as a version), unmarked-section list, student/section/class reports with low-attendance flag, monthly register PDF and Excel (CSV) |
| 6.10 Absence message | WhatsApp (SMS if the guardian has not opted in) at 10:00 school time, or on submission after 10:00; once per student per day; approved leave excluded; English and Urdu text from the SRS |
| 5.5 Staff attendance | Office marks staff, teacher self check-in/out with campus geofence (outside is flagged, not blocked), staff reports PDF/Excel, "periods need cover" prompt |
| 5.7 Leave | Guardian applies for a child, staff for themselves, overlap refused, class teacher (students) or Principal/Admin (staff) sets Approved / Not Approved with remark, guardian notified, approved days become Leave, full history |
| 5.21 Substitutions | Affected periods from staff absence and approved leave, ranked free candidates (same subject → same section → fewest substitutions this month → fewest periods today, max 7 periods incl. 2 substitutions), approve / merge / free period / approve all, substitute notified and sees it in their timetable, automatic cancellation when the teacher is present, monthly report |
| 5.19 / 5.8 Diary and homework | One entry for several sections, homework entries are the homework records, scheduled publishing, attachments, parent/student daily view with absent banner and Seen, Seen count for teachers, 15:00 completeness check, online homework submission with versions, teacher review with grade and feedback |
| 5.20 Planners | Daily/weekly/monthly planners with SRS deadlines, copy from a previous planner, submit / review / return with comment, edits after submission saved as versions, coverage per item and %, publish an item to the diary, reviewer view of submitted vs missing, PDF |
| 5.12 / 5.25 Notices and popups | Notices to roles, classes, sections or users (teachers only to their own sections) with audience preview, scheduling and read tracking; urgent/important popups shown until acknowledged, urgent first, with read report, CSV export and reminders; holiday notice to everyone |
| 5.24 Meetings and appointments | Meeting invitations to guardians of students, a section or a class, responses, change/cancel with "time changed" banner, staff and shared notes, add-to-calendar; Principal weekly availability generating 15-minute slots (holidays skipped), 1-working-day lead time, slot held while pending (no double booking), approve / reject / propose new time, 2-hour cancellation cut-off, attended / no-show |
| 5.13 Communication | Guardian ↔ teacher and guardian ↔ office conversations limited to permitted people, attachments, unread counts, logged safeguarding view; complaint tickets with 2-working-day response deadline, assignment, resolution and history |
| 6.6–6.8 Notifications | Notification queue per SRS event, in-app history and bell, WhatsApp/SMS dispatcher with consent, fallback, quiet hours 21:00–07:00 and de-duplication; scheduler for the 10:00, 15:00 and 24 h / 1 h reminder jobs (each daily job runs once per school) |
| 5.18 Dashboards | Today's attendance %, sections not marked, teachers absent and periods needing cover, pending leave/corrections/appointments/complaints; teacher's periods, pending attendance and homework to review; each child's attendance, homework due and latest diary for parents |

## What Phase 3 contains (Finance & Results)

| SRS area | Implemented |
|---|---|
| 5.10 Fee setup | Fee heads (with "counts for result hold"), fee structure per class and session (monthly / quarterly / annual / once), late-fine rules, reminder switch, bank details printed on the challan |
| 5.10 Concessions | Percent or fixed, per fee head or all, validity dates; approved automatically only for users with approval rights, otherwise by the Principal/Admin (never by the requester) |
| 5.10 Vouchers | Generation per month with preview, never duplicated (safe to re-run), concessions applied, voucher numbers `V-YYYY-MM-0001`, 1Bill-style bank reference, 3-copy bank challan PDF, guardians notified; late fine added as its own line after the grace period; reminders 7 and 1 days before, on the due date, then every 3 days (max 6) |
| 5.10 Online payment | One checkout for several vouchers and children, return URL must be on the portal, Idempotency-Key, a second checkout is refused while one is pending; adapters for **Stripe Checkout** (signed webhooks, 5-minute replay window), a **local gateway** (JazzCash / Easypaisa / bank, signed redirect + webhook; field names confirmed at onboarding, OD-01) and a **built-in test gateway**; "Paid" only after a verified provider event; duplicate events ignored; amount mismatches flagged, not settled |
| 5.10 Receipts and offline | One receipt per child per payment (`R-YYYY-00001`, PDF, SMS/WhatsApp, exempt from quiet hours); offline payments (cash / bank challan) settle the oldest voucher first and cannot exceed the balance |
| 5.10 Refunds, reversals, adjustments | Refunds (partial, Stripe API or recorded), reversals void receipts and reopen vouchers, waivers / fine waivers / corrections, voucher cancellation — all need `fees.approve` and are audited; ledger tables cannot be deleted from |
| 5.10 Reconciliation and reports | Pending > 30 min, failed, unallocated money, webhook problems, possible duplicates, totals per channel; daily collections, by fee head, by class, defaulters — on screen, PDF and Excel (CSV) |
| 5.9 Exams | Exams with type, dates and weightage, subjects per class/section with max/pass marks and paper dates, date sheet, admit cards PDF, grading bands (failing any subject gives the lowest failing grade) |
| 5.9 Marks | Teachers see only their own section-subjects; draft or submit; marks cannot exceed the maximum; every student needs marks, Absent or Exempt before submitting; submitted marks are read-only until the reviewer returns them (teacher notified) |
| 5.9 Results | Review with completeness, anomalies and preview; publish only when everything is submitted; totals, percentage, grade, competition-ranked position per section, attendance on the report card; corrections republished as a new version with a reason; analytics by section and subject; report card PDFs per student or section |
| 5.11 Result hold | Results held at publication for students with dues overdue past the grace days (configurable, minimum amount); the family sees only the fee notice (amount, vouchers, pay link, challan, accounts contact) — no marks, no report card; released automatically on payment or a confirmed payment query; Principal can release with a reason (sticks); hold list with outstanding totals |
| 5.11 Payment queries | "Fee already paid?" ticket with slip upload (`PD-00001`), reference required for online methods, one open ticket per voucher, reply due next working day 17:00, overdue tickets escalate to the Principal; "payment found" records the payment and lifts the hold |
| Dashboards | Parent: dues per child and latest result; accountant: collected today / month, defaulters, unmatched payments, open tickets, vouchers due, held results; admin/principal: collected vs due and results on hold |

## What Phase 4 contains (Mobile & Integrations)

| SRS area | Implemented |
|---|---|
| OD-10 / 7.1 Mobile app | Expo (React Native) app for Guardian, Student and Teacher with bottom navigation, EN/Urdu with RTL; parent: children, diary (last 7 days cached offline), fees with online payment, results with hold notice, lectures and lecture attendance, progress reports; student: timetable (cached), diary, one-tap lecture join (audio-only option); teacher: today's periods, attendance with **offline marking and sync** (conflicts flagged, never overwritten — FR-ATT-12), timetable, start/end lectures; notifications, notification preferences, role switching; tokens in the Keychain/Keystore |
| 7.2 Push | Expo push service (FCM/APNs) or Firebase HTTP v1; device tokens registered per sign-in, disabled on sign-out/revocation or when the provider reports them invalid; urgent channel on Android |
| 7.5 WhatsApp | WhatsApp Cloud API (direct or via a BSP) behind the messaging adapter; English + Urdu template catalogue from 7.5.2 with approval status; consent-based sending; STOP/بند and START/شروع keywords with confirmation; attempts with provider ID, status, error, pricing category and cost; template paused/rejected → SMS and Admin alert; Meta webhook verification and signature check |
| 6.6–6.8 Routing | Channels per event from the 6.7 catalogue (editable per school, critical events keep WhatsApp/SMS); WhatsApp → SMS when not opted in or on failure, and for critical events if not delivered within 15 minutes — never both; free push for Mutable events, which guardians can mute; quiet hours; monthly budget (80% alert, only critical messages when used up); failure-rate alert over 5%/hour; monthly cost report per channel and event |
| 7.2 SMS / email | Twilio or any HTTP SMS gateway with an API key; SMTP or Postmark email; delivery/bounce webhooks; test send from the Admin screen |
| 5.22 Online lectures | Video adapter: BigBlueButton (create/join with checksum, recordings, analytics callback, end callback), Jitsi as a Service (signed JWT links) or the built-in practice room; scheduling for own section/subject with weekly repeats, timetable/holiday clash warnings, host double-booking refused; join 10 minutes early with single-use links, enrolled students only, Admin/Principal as visible observers; low-bandwidth options; attendance from join/leave (present / partly / absent, teacher can adjust with a reason, separate from daily attendance); private recordings for the section with 90-day retention; scheduled vs held report; reminders 10 minutes before; not-held marking and auto-end |
| 5.23 Progress reports | Admin-configured templates (rating scale, skills, behaviour, subject remarks; teacher work fields); periods with deadlines; class-teacher bulk entry for a section with auto-filled attendance; teacher work reports auto-filled from planners, timetable, substitutions, homework, exams and lectures; submit / return with comment / approve (bulk); nothing visible before approval; approved reports locked, corrections as new versions with reason and re-notification; history with trend and PDF; completion tracker and deadline reminders |
| Payment hardening | Pending online payments re-checked with the provider (missed webhooks recovered), expired after 24 hours unconfirmed |
| Fixes | Development database created as UTF-8 (Urdu text); migrations refuse non-UTF-8 databases |

## What Phase 5 contains (Stabilisation & Launch)

| SRS area | Implemented |
|---|---|
| NFR-SEC (security) | API security headers (CSP, nosniff, frame-deny, no-store, CORP, Permissions-Policy, HSTS in production) and the nginx equivalents; uploads malware-scanned with ClamAV (dev: EICAR detector) before storage; security event log (failed/locked sign-ins, MFA failures, refused requests, rate limits, rejected webhooks, malware, exports, ops alerts) with a school screen; rate limits shared through PostgreSQL across instances; the API refuses to start in production with sample secrets, dev codes, open limits, http URLs, the scanner off or a superuser DB role; key-versioned field encryption with `scripts/rotate-keys.mjs`; dependencies upgraded (zod 4, nodemailer 10) — 0 production vulnerabilities |
| NFR-OBS / 12.3 (monitoring) | `/health`, `/health/ready` (database, migrations, storage, scheduler heartbeat, ClamAV), `/metrics` in Prometheus format (HTTP counts and latency, queue backlog, failed messages, pending payments, webhook errors, failed sign-ins, DB pool, storage, scheduler and backup age); JSON logs with request ids; worker alerts for message backlog, webhook failures, failed-message spikes, abnormal sign-ins and missing/failed backups; **Platform → Operations** screen |
| NFR-SCL / NFR-ARCH | `APP_ROLE=api` (stateless HTTP, scale out) and `APP_ROLE=worker` (scheduler, dispatch, retention) from the same image |
| 8.5 / NFR-PRV-03 (retention, privacy) | Every retention category with its period and action; monthly job (02:00–06:00), preview, legal holds by category or student, run history; attendance detail → permanent yearly totals; finance and audit partitions reported for the DBA procedure; audited student data export (JSON) |
| NFR-AVL / NFR-DR (backup) | `scripts/backup.mjs`: consistent snapshot of every table + private files, AES-256-GCM encrypted, manifest with row counts and checksums, 30-day retention; `scripts/restore.mjs --test` restores into a scratch database and verifies every table and file (RTO/RPO evidence, recorded on the operations screen) |
| 10.1 (performance) | Indexes for the capacity-model hot paths; `scripts/loadtest.mjs` (LT-01/03/04/05) and `loadtest/k6/capacity.js` for staging — baseline in `docs/operations/load-test-report.md` |
| NFR-ACC-01 | axe-core audit of 38 pages across roles and Urdu RTL; fixes for accessible names, contrast, keyboard-scrollable tables and in-text links — 0 automated violations (`docs/operations/accessibility-report.md`) |
| Migration | Import → **Fee arrears** (opening balances from the previous system) next to student and staff imports; `docs/operations/data-migration-plan.md` |
| Deployment | `deploy/` Dockerfiles (API, web/nginx), `docker-compose.prod.yml` (PostgreSQL, API ×2, worker, web, ClamAV, backup), `.env.production.example`, GitHub Actions CI (audit, typecheck, build, acceptance suite, backup + restore test, mobile checks) |
| 15.1 governance | `docs/operations/`: runbook (deploy, rollback, monitoring, backups, key rotation, incidents, breach response), go-live checklist, UAT checklist mapping AC-01…AC-38, security review (OWASP Top 10), data classification, sub-processors, release notes; `docs/guides/` for Admin, Principal, Teacher, Accountant and Parent/Student |

### Operations commands

```powershell
npm run backup              # encrypted backup to api/backups
npm run restore:test        # restore the newest backup into a scratch DB and verify it
npm run loadtest            # local load-test baseline (writes data — never against production)
npm run rotate-keys -- --dry-run
```

### Still to do before a school goes live

- Third-party penetration test; staging load test at 1,000 / 10,000 virtual users; KMS for keys.
- School-specific provider accounts (WhatsApp, SMS, email, payment, video) and mobile store publishing.
- Go-live checklist and UAT sign-off with the school (`docs/operations/`).

### Deliberately left for later releases

- **Live provider accounts**: WhatsApp (Meta verification, approved templates), SMS
  sender ID, email domain, FCM/APNs credentials and the video host are configured
  per school in **Messaging & integrations**; until then the development providers
  keep messages in the outbox and lectures use the practice room (no real video).
- **Store publishing** of the mobile app (Apple/Google accounts, EAS project).
- **Live payment credentials**: Stripe and the local gateway are implemented but
  need the school's merchant keys (Fee setup → Online payment provider); the
  local gateway's exact field names are confirmed at onboarding (OD-01).
- **Urdu for school-entered content and server messages**: the whole interface is in Urdu
  (`web/src/i18n-ur.ts`), but notices, diary text and in-app notification text stay in the
  language they were written in. WhatsApp/SMS templates already have Urdu versions.
- **Release 2 / optional** (SRS 15): all done — library, transport, quizzes, the photo gallery,
  PTM days (advanced PTM), payroll and inventory (see below).

### Added in 1.1

| Area | What it does |
|---|---|
| Admission acknowledgement (FR-ADM) | PDF with application number, details, documents and next steps; downloadable by the office, from the online form's success screen and from Track application (school code + application no. + mobile) |
| Student ID cards (FR-STU-04) | CR80 cards, 10 per A4, photo or initials, QR code; print one student or a whole section; the QR opens the student in the portal for authorised staff only (`/id/<token>`) |
| Certificates (FR-STU-05) | Bonafide, character and School Leaving Certificate; serial numbers per year (`SLC-2026-0001`), editable wording and signatories (Administration → Certificates), "DUPLICATE COPY" on reprints, cancellation kept on record |
| SLC fee clearance (FR-STU-09) | The leaving certificate is blocked while fees are outstanding unless the Principal or School Admin records a waiver reason (shown on the certificate and in the audit log) |
| Mobile number change (FR-AUTH-06) | My account → Mobile number: current password, then an OTP to the new number; the guardian record follows; security event logged |
| Correction requests (FR-STU-06) | Guardians and students ask for a correction (name, date of birth, gender, guardian email/WhatsApp) with optional proof; the office approves or rejects in People → Correction requests; old and new values kept |
| Mobile sign-in | New design matching the web: role tiles, live school-code check, show password, "remember this device" (off = session ends when the app closes) |
| Urdu | Full interface translation (about 1,600 strings) applied in Urdu mode, including status labels and notification settings |

### Release 2: Library (SRS 5.14)

| Area | What it does |
|---|---|
| Catalogue (FR-LIB-01) | Title, author, ISBN (check digit validated), publisher, category, language, rack and price; each physical copy gets an accession number (`ACC-00001`); a second record for the same ISBN is refused and the librarian is offered "add copies" instead; copies can be marked damaged or withdrawn; books can be archived with their history kept |
| Issue and return desk (FR-LIB-02) | Find a student or staff member, see books out, limit and fines; issue by accession number (due date from settings, or chosen); return by accession number with condition; overdue books or unpaid fines block a new issue (switchable) |
| Renewals, fines, lost books | Renew up to the set limit (not when overdue); fine per day late with an optional cap, worked out on return; lost copy charges the book price (or a standard charge); fines are collected with a receipt (`LIB-2026-0001`) or waived with a reason (audited) |
| Overdue reminders (SRS 6.7) | Daily at 08:00 to the student and guardians, or the staff member ("Library overdue" event, push by default); run by hand with `POST /admin/jobs/run {"job":"library_overdue"}` |
| Reports and dashboard | Titles, copies, books out, overdue, issued/returned/lost in a period, fines collected/waived/outstanding, most borrowed, loans by class and category; Librarian dashboard tiles for books issued, overdue and fines due |
| Families and staff | Library page shows each child's (or the teacher's own) books, due dates, late days, fines and history |
| Access | `library.manage`: Librarian, School Admin. `library.view`: Principal (read-only). Migration `010_library.sql` |

### Release 2: Transport (SRS 5.15)

| Area | What it does |
|---|---|
| Routes, stops, vehicles, drivers (FR-TRN-01) | Route code, name, vehicle, driver, attendant and monthly fee; stops in morning-run order with pickup/drop times, landmark and an optional stop fare; vehicles with seats, fitness and insurance expiry; drivers with licence expiry. Seats are checked: a full route refuses another student, and a vehicle cannot shrink below its riders |
| Student assignments (FR-TRN-01) | A student rides a route and stop from a date (both ways, pickup only or drop only), inside the academic session. Changing route ends the current one the day before the new start, so history and past fees stay right; the family is told (Transport route assigned) |
| Transport fees (FR-TRN-02) | Voucher generation adds a **Transport fee** line (head `TRANSPORT`) for every month the student is on transport: the stop fare if set, otherwise the route fee; concessions on that head apply. Reports show billed, collected and outstanding by route |
| Route roster and alerts | Each route lists students by stop with guardian names and mobiles (emergency contacts); **Message guardians** sends a route alert (bus late, vehicle changed, no service) to guardians of everyone on the route |
| Live bus location (FR-TRN-03) | Off by default. Only the School Admin can turn it on, after writing down the safety and consent review (kept with the setting and audited). A GPS tracker or driver app posts to `POST /api/v1/transport/tracker?t=<school id>` with header `X-Tracker-Key` (one key per vehicle, shown once, revocable): `start`, `ping` (lat/lng) and `end`. Location is accepted only during a run; guardians of riders see the last position with a map link; points are deleted after the retention period (30 days by default) and runs left open are closed after 4 hours |
| Daily job | 07:00: fitness, insurance and licence expiry warnings to transport managers (30 days ahead and on expiry), forgotten runs closed, old location points deleted; run by hand with `POST /admin/jobs/run {"job":"transport_daily"}` |
| Access | `transport.manage`: Transport Manager, School Admin. `transport.view`: Principal, Accountant. Families see their child's route under **Transport**. Migration `011_transport.sql` |

### Release 2: Online quizzes

The SRS lists quizzes as an optional Release 2 module without functional requirements, so the
scope below was set during the build, following how diary, homework and results already work.

| Area | What it does |
|---|---|
| Building a quiz | A subject teacher (or the class teacher) picks the subject and one or more of their sections, sets the open and close time, an optional time limit (1–300 minutes), attempts (1–5), shuffling of questions and options, and when results appear (on submit, or after the quiz closes). Questions: single choice, multiple choice (all and only the right options for full marks), true/false, short answer (accepted answers, ignoring capitals and extra spaces) and long answer (teacher marks). Each question has marks and an optional explanation |
| Publishing | Publishing tells students and guardians of the chosen sections (**Quiz published**). Questions are locked once the quiz is published; before any student starts it can go back to draft. After that only the title, instructions, closing time and "show answers" can change. **Duplicate** copies a quiz to a new draft for another section or next year; **Close now** ends it early |
| Taking a quiz | The student sees the paper without answer keys, in their own shuffled order. Answers are saved as they go and survive a reload or a lost connection. The deadline (start + time limit, never later than the close) is enforced by the server with 20 seconds' grace; when time runs out, what was saved is submitted, by the page or by the scheduler if the student left |
| Marking and results | Choice, true/false and short answers are marked at once; long answers wait for the teacher, who can also change any mark and add feedback. Students and guardians see the score when results are released (on submit or after the close); correct answers and explanations appear only when the student has no attempts left or the quiz has closed, so they cannot be copied into a second attempt. **Quiz result** is sent when an attempt is fully marked and released |
| Results for teachers | Per quiz: submitted / not started / in progress, average, highest and lowest percentage, students waiting for marking, and for each question how many answered and got it right |
| Dashboards | Students: quizzes still to take. Teachers: quiz answers to mark |
| Access | `quizzes.manage` and `quizzes.view` (assigned sections): Teacher. `quizzes.view` (school): Principal, School Admin (read-only). `quizzes.take`: Student. `quizzes.view` (linked): Parent. Migration `012_quizzes.sql` |

### Release 2: Event photo gallery (FR-NOT-08)

| Area | What it does |
|---|---|
| Albums | A teacher makes an album for an event in their own sections (the School Admin can also make whole-school albums): title, date, description, sections, then uploads JPG/PNG photos (up to 200 per album) with captions and a cover photo |
| Tagging and consent | Every student who can be recognised is tagged. A photo is shown to families only when **every** tagged student's guardian has said yes to photo consent; otherwise it stays visible to staff with a "No consent" badge. Withdrawing consent hides the photos at once, including in albums already published |
| Approval | **Send for approval** goes to the Principal and School Admin (**Photo album to approve**). They approve and publish (parents, students and teachers of the sections are told: **New photo album**) or send it back with a note. Nobody approves their own album. A published album can be reopened to draft or archived |
| Photo consent | Guardians answer Allow / Do not allow on the gallery page for each child. The office records paper answers with evidence (for example "signed form received 3 Dec"). Answers are never overwritten: history keeps who decided, when, how, and which wording version (`GAL-1`, `GAL-2`…) they agreed to. Changing the wording in Settings starts a new version. A section overview shows yes / no / not asked |
| Reports | Anyone who can see a photo can report it; it is hidden for everyone straight away and the approvers get an urgent alert (**Photo reported**). They keep it or remove it with a note, and the person who reported it is told |
| Viewing | Families see only showable photos of published albums for their children's sections (or whole-school albums), with their own children's names; links to photos are signed and expire after 30 minutes. Dashboard tile for approvers: albums to approve and reported photos |
| Access | `gallery.manage`: Teacher (own sections), School Admin. `gallery.approve`: Principal, School Admin. `gallery.view`: Teacher, Principal, School Admin, Student, Parent. Migration `013_gallery.sql` |

### Release 2: Parent-teacher meeting days (advanced PTM)

The SRS names "advanced PTM" as an optional Release 2 module without functional requirements, so the scope below
was set during the build. It sits next to the meeting invitations and Principal appointments of SRS 5.24.

| Area | What it does |
|---|---|
| Planning the day | The Principal, School Admin or admissions office picks the date, meeting hours, minutes per meeting (5–30, default 10), an optional break, the sections, and when booking opens and closes (it must close before the meetings start). A draft shows which teachers will take part: the class teacher and current subject teachers of those sections |
| Publishing | Creates a slot timetable for every teacher and tells the families of those sections (**Parent-teacher meeting day**) and the teachers. After publishing only the title, instructions and booking close can change. Teachers can be taken off the day (only with no bookings) or put back; rooms are set per teacher |
| Booking by families | For each child, the page lists the child's teachers (class teacher first, with subjects and room) and their times. One meeting per teacher per child; booking another time with the same teacher moves the meeting. Times that clash with another of the guardian's own bookings are marked and refused, so siblings' meetings never overlap. Who booked other times is never shown. Families can change or cancel until booking closes; **Add to calendar** gives an ICS file |
| Office booking | **Book for a family** (phone calls and walk-ins) until the day ends, for any guardian of the child; the family is told. The office can cancel with a reason; the family is told and can choose another time |
| Running the day | Teachers see their schedule with student, class, what they teach the child, guardian and mobile; they block times they are not available (not booked ones), post **running late** (families still waiting are told and see the expected time), and from the meeting time mark attended / no-show and write notes: a summary and agreed next steps that the family sees (told once when first shared) and staff-only notes that families never see. Schedule PDF for the classroom door |
| Feedback and reports | After an attended meeting the family rates it (1–5) with an optional comment, once. The office sees students with a booking, meetings booked out of all child–teacher meetings, attended, no-shows and the average rating; per teacher: students, booked, attended, no-show, not marked, notes shared and rating (CSV); students with teachers not booked, with the guardian's mobile for follow-up; family comments. A warning shows when a teacher has more students than slots |
| Reminders and dashboards | **Remind families** by hand, and automatically once when booking closes within 24 hours, to guardians with teachers still to book; reminders 24 hours and 1 hour before each meeting. The day is closed two hours after it ends. Dashboard tiles: families — PTM meetings to book; teachers — PTM meetings booked; office — PTM day bookings |
| Access | `ptm.manage`: Principal, School Admin, Receptionist / Admissions Officer. `ptm.conduct` (own schedule): Teacher. `ptm.book` (linked children): Parent. Migration `014_ptm.sql` |

### Release 2: Payroll

SRS 15 lists payroll as a Release 2 module "if separately approved" and keeps full HR out of scope, so the scope
below was set during the build: monthly salary for the staff already in the portal, not recruitment, contracts,
leave balances or tax filing.

| Area | What it does |
|---|---|
| Pay heads | Created the first time payroll is opened: Basic pay, House rent, Conveyance, Medical, Bonus / arrears (earnings); Unpaid absence, EOBI, Provident fund, Income tax, Advance recovery, Other deduction (deductions). The school adds its own; Basic pay, Unpaid absence and Advance recovery are worked out by payroll and cannot be switched off |
| Staff salaries | Per person: basic pay, allowances and deductions as a fixed amount or a percentage of basic, and how they are paid (bank, cash, cheque). A change is a new salary **from a date**; earlier months keep the old one, and a date inside an approved or paid month is refused. The bank account / IBAN is encrypted field by field; screens show only the last 4 digits. Staff without a salary are listed and left out of payroll |
| Advances | Amount, monthly instalment, date given and the month recovery starts (not an approved month). Each month's payroll deducts the instalment (or the balance if smaller); the advance is marked recovered once paid off. Cancel stops further instalments |
| Monthly payroll | **Prepare payroll** for this month or an earlier one (one live run a month). Each payslip uses the salary in force at the month's end; new joiners are paid for the days from their joining date; days marked **absent** in staff attendance (approved leave is recorded as leave, not absent) cost the monthly gross ÷ 30 a day, a half day counts as half (both set under **Pay heads & settings**; 26 or 31 can be chosen). One-off adjustments (bonus, arrears, other deductions) need a note and are kept when the draft is **recalculated** |
| Approval | Maker-checker: the person who prepared or last recalculated the payroll cannot approve it. **Send for approval** tells the Principal and School Admin (**Payroll to approve**, dashboard tile). Approval needs no negative net pay; an approved payroll can be **sent back** with a reason or **marked paid** with the payment date and bank reference. Paid is final: advance instalments are recorded as recovered and staff are told (**Payslip ready**) |
| Outputs | **Bank sheet** (CSV with full account numbers, bank-paid staff, approved or paid months only) and **Register** (one column per pay head); both downloads are audited. Payslip PDF with earnings, deductions, days payable, unpaid days and the account's last 4 digits |
| Staff | **My payslips** for every staff member with a login: their own payslips of paid months only, with the PDF |
| Access | `payroll.manage`: Accountant, School Admin. `payroll.approve`: Principal, School Admin. `payroll.payslips` (own): every staff role. Salary data is Confidential; bank account numbers are Restricted. Migration `015_payroll.sql` |

### Release 2: Inventory

Like payroll, inventory is in SRS 15 "if separately approved" with no functional requirements, so the scope below
was set during the build: the school's store of consumables (stationery, cleaning, lab, sports, printing, first aid).
A fixed-asset register (furniture, computers, depreciation) and purchase orders are not part of it.

| Area | What it does |
|---|---|
| Items and stores | Items with a code, category, unit and reorder level. Stock is held per store (a school starts with **Main store**; add one per campus or a lab store). A store with stock in it cannot be closed |
| Stock ledger | Every change of stock is a ledger line, never edited or deleted (the database refuses it): **received** from a supplier (goods received note with invoice number and unit costs), **issued**, **returned**, **adjusted** (always with a reason: stock count, breakage, expiry) and **transferred** between stores. Stock never goes below zero. Cost is the **weighted average**: receipts at a new price move it; issues, returns and transfers use it |
| Staff requests | Staff with a login (teachers, office, library, transport, accounts) ask for items with a purpose and a date. A request worth up to the school's limit (Rs 5,000 by default, at average cost) goes straight to the store; above it the Principal or School Admin approves (possibly fewer than asked) or rejects with a reason, never their own request. The store keeper issues it in full or in part (**partly issued** until the rest arrives or the request is closed). Requesters see quantities in stock but not costs, and only their own requests |
| Counter issues | Items handed over without a written request (cleaning supplies to maintenance, office paper) are issued to a staff member or a department |
| Alerts and dashboards | One low-stock alert a day to the store (from 08:00). Notifications: **Store request to approve or issue**, **approved, rejected or cancelled**, **Store items ready**. Dashboard tiles: store keeper — requests to issue, items low in stock; Principal / School Admin — requests to approve |
| Reports | Stock on hand per store with value (CSV); consumption in a period by department, staff member or item (issues less returns, CSV); goods received by supplier; stock ledger per item (CSV); supplier list with spend in the last 12 months |
| Access | New role **Store Keeper**: `inventory.manage` and `inventory.view`. School Admin: manage, view and `inventory.approve`. Principal: view and approve. Accountant: view and request. Teacher, Receptionist, Librarian, Transport Manager: `inventory.request` (own). Migration `016_inventory.sql` |

### Books & notes (teachers' digital library)

Teachers share books, notes, worksheets and past papers with each other; the physical **Library** (issue desk,
catalogue, fines) is separate.

| Area | What it does |
|---|---|
| Sharing | A teacher uploads a file (PDF, Word, PowerPoint, JPG or PNG, up to **25 MB** — other uploads stay at 10 MB) and says what it is (e-book, notes, worksheet, past paper, other), the title, author, subject and class (a class name such as "Class 3", the same on every campus) and a description. Files are type-checked and malware-scanned like every upload |
| Browsing | **Books & notes** in the menu (web and the teacher's app under More): newest first, search by title, author, description or file name, filter by type, subject, class or "Added by me", numbered pages |
| Open and download | **Open** shows the file in the browser; **Download** saves it and is counted (downloads column). Links are signed and expire after 5 minutes |
| Changes | The teacher who added an item edits or removes it; the Principal and School Admin can remove anyone's. Removal hides it (kept for the audit trail); adding, editing and removing are audited |
| Access | `resources.view` (browse, open, download) and `resources.share` (upload, own items): teachers, Librarian, Principal, School Admin. `resources.manage` (remove anyone's): Principal, School Admin. Families and students have no access. Migration `018_teaching_resources.sql` |

### Super Admin panel (all schools)

Signed in as the Super Admin (school code `platform`), **Schools** lists every school on the platform.

| Area | What it does |
|---|---|
| All schools | Totals (schools active / suspended / closed, students, teachers, staff, parents, campuses, active logins) and one row per school: city, current students, teachers, staff, parents, campuses, School Admin, last sign-in and status with its reason. Search, status filter and **Download list (CSV)** for the full record |
| One school | **Overview**: numbers, students / staff / classes per campus, accounts by role. **Profile**: name, address, city, phone, email, website, time zone, currency and numbering prefixes (the school code is fixed). **Campuses**: add or rename. **School admins**: add another (an existing account of the school can be promoted), resend the invitation or send a password reset, unlock, suspend or reactivate — the only School Admin cannot be suspended. **History**: every platform change with who made it and the old → new value |
| Status | **Suspend** (reason required; everyone is signed out and nobody can sign in, data kept), **Reactivate**, or **Close** (reason plus typing the school code; reopening needs support) |
| Privacy and audit | Only totals leave a school — no pupil or staff records are shown. Every change is written to that school's audit log, marked with the platform user. `platform.tenants.manage` (Super Admin only) |

### Release 2 in the mobile app

The Expo app (`mobile/src/release2.tsx`) has the Release 2 features that parents, students and teachers use day to
day. They are under **More**, shown by role and permission as in the web menu, and notifications open them directly.
Planning and management work (PTM days, writing quizzes, uploading photos, running the library, transport, store
and payroll) stays in the web portal.

| Who | In the app |
|---|---|
| Parent | **PTM days**: book, change or cancel a time with each of the child's teachers (clashes marked), see a teacher running late, read the teacher's summary and next steps, rate the meeting. **Quizzes**: each child's quizzes and released results with answers. **Photo gallery**: albums, full-screen photos, report a photo, give or withdraw photo permission per child. **Library**: books out, due dates, late days and fines, history. **Transport**: route, stop, pickup and drop times, vehicle, driver and attendant (tap to call), monthly fare, bus location during runs when the school uses GPS |
| Student | **Quizzes**: start, answer (saved every few seconds and when leaving the screen), timer from the server clock, automatic submit when time runs out, results and correct answers when released. Gallery, library and transport as above |
| Teacher | **PTM day**: own schedule with student, guardian (tap to call) and status, running late (families waiting are told), block free times, mark attended / no-show, write notes for the family and staff-only notes. **My payslips**: each paid month with earnings, deductions and net pay. **Store requests**: new request (search items, see stock in the chosen store), follow status, cancel before issue. **Books & notes**: search and filter, open or download (adding is done in the web portal). Gallery (own sections) and library |

All Release 2 screens are in English and Urdu (RTL); most Urdu wording matches the web portal (`mobile/src/i18n-r2.ts`).
PDFs (payslip, PTM schedule) and calendar files are downloaded from the web portal.

## Production notes

- Set `NODE_ENV=production`, `DEV_EXPOSE_CODES=false`, `RATE_LIMIT_SCALE=1` (this
  also restores the 3-per-15-minutes OTP limit per mobile), and
  fresh `JWT_SECRET`, `ENCRYPTION_KEY` (32 bytes, base64) and `HASH_KEY`.
- Point `DATABASE_URL` at PostgreSQL 16+ as the `portal_api` role and
  `DATABASE_ADMIN_URL` at an owner role for migrations (`npm run db:migrate`).
  Never run the API as a superuser: superusers bypass row-level security.
- `RATE_LIMIT_STORE=db` shares rate limits between API instances (required in production).
- Use `deploy/docker-compose.prod.yml` or the same images on a container platform; see
  `docs/operations/runbook.md` and `docs/operations/go-live-checklist.md`.
- Messaging webhooks: `https://<portal>/api/v1/webhooks/messaging/<provider>?t=<school id>`
  (shown on the Providers screen). Set `CORS_EXTRA_ORIGINS` only for extra browser origins;
  native apps need none.
- Payment webhooks: give the provider `https://<portal>/api/v1/webhooks/payments/stripe`
  (or `/local_gateway`). Switch the provider away from the test gateway before go-live.
- Terminate TLS with HSTS at the proxy; serve `web/dist` (`npm run build`) and
  proxy `/api` to the API.

## Layout

```
api/
  db/migrations/   001 = SRS schema.sql, 002–004 = Phase 1 additions, 005 = Phase 2, 006 = Phase 3, 007 = Phase 4, 008 = Phase 5
  scripts/         dev-db (embedded Postgres), migrate, seed, backup, restore, rotate-keys, loadtest
  src/             auth, setup, users, staff, students, admissions, files, imports, audit, platform, dashboard,
                   timetable (+ substitutions), attendance (+ leave), diary (+ planners), communication, notifications (+ scheduler),
                   fees (+ payment gateways), results (+ result hold), messaging (providers),
                   integrations, lectures (+ video adapter), progress, ops (health/metrics/alerts), retention
  test/            end-to-end acceptance tests
web/src/           pages, shell, API client, i18n (EN/UR)
mobile/            Expo app: App.tsx, src/core.ts (API, offline cache, outbox), src/screens.tsx, src/release2.tsx, src/push.ts
docs/              SRS v2.4, OpenAPI contract, prototype, operations/ (runbook, checklists, reports), guides/ (per role)
deploy/            Dockerfiles, nginx, docker-compose.prod.yml, .env.production.example
loadtest/k6/       staging load test
.github/workflows/ CI
```
