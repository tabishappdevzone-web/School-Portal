# Load test report — development baseline (2026-12-03)

**Environment:** one Windows laptop running everything (API single process, embedded PostgreSQL 17,
load generator on the same machine), demo school with 142 students, 32 guardian logins, 12 sections.
This is a **baseline and regression check**, not the formal SRS 10.1 run: the pass/fail decision for
AC-17 must come from staging sized like production using `loadtest/k6/capacity.js`.

Command: `node api/scripts/loadtest.mjs --users 50 --seconds 60` (scenarios LT-01, LT-03, LT-04, LT-05).

| Scenario | Load | Result | SRS pass criteria | Baseline |
|---|---|---|---|---|
| LT-01 Result day | 50 concurrent guardians, 60 s, no think time (dashboard, results list, result, notifications, vouchers) | 28,220 requests, **0 errors**, 470 req/s; p50 102 ms, **p95 163 ms**, p99 199 ms | p95 < 2 s, errors < 0.5% | ✅ within target |
| LT-04 Morning attendance | all 12 sections submitted at the same moment | 12/12 OK; **p95 63 ms**; absence alerts queued in the same transaction | submit < 1 s p95; alerts queued ≤ 5 s | ✅ |
| LT-03 Fee due date | 30 concurrent online payments, each provider confirmation sent **twice** at once | 30/30 succeeded, **0 duplicate receipts**, 0 errors; p95 2.0 s (includes 30 concurrent sign-ins on one laptop) | no duplicate receipts; receipt ≤ 60 s | ✅ correctness; latency to re-check on staging |
| LT-05 Report cards | 142 report cards as 12 section PDFs in parallel | 425 ms total, **3 ms per student** → about 6 s projected for 2,000 | 2,000 PDFs < 10 min | ✅ large margin |

Throughput note: 470 requests/second with no think time is roughly the load of 1,000–2,000 real guardians
with normal think time (one action every 3–7 s), on a single process. Production runs several API
instances behind the load balancer (stateless; shared rate limits in PostgreSQL), so LT-01/LT-02 targets
are expected to be met by horizontal scaling — to be confirmed on staging.

## Indexes added for these paths (migration 008)

Active enrolments by section/student, attendance by date, published results by enrolment, open result
holds, invoice items and allocations, pending payment intents (GIN), receipts by transaction, active
guardian links, marks by exam subject, published diary by section/date, notification attempts by job,
latest consent per guardian, teacher assignments by staff, lecture participants by user.

## To run on staging (before UAT sign-off and each major release)

1. Seed a load-test school with 1,500 students, 2,500 guardians and 120 staff (import templates).
2. `k6 run -e BASE=… -e SCHOOL=… -e PASSWORD=… -e USERS=users.json -e EXAM=… loadtest/k6/capacity.js` (LT-01, 1,000 VUs, 30 min).
3. LT-02: run the same against 20 schools in parallel (10,000 VUs total); compare per-school p95 (< 20% difference).
4. LT-03/04/05: `node api/scripts/loadtest.mjs` pointed at staging with `LOADTEST_URL`, larger `--users`.
5. LT-06 soak: LT-01 at 20% load for 24 h; watch `process_resident_memory_bytes` and `notification_backlog`.
6. LT-07 failover: kill one API instance and fail over the database during LT-01; recovery within RTO.
