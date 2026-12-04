# UAT checklist — SRS 14.2 core acceptance criteria

Each criterion is covered by the automated acceptance suite (`npm run test:fresh -w api`,
69 tests, all passing on 2026-12-03) and/or a manual UAT step to run with representative
school staff, parents and students on staging. Tick the **UAT** column when the school's
reviewer has seen it work.

Legend for tests: `e2e` = Phase 1 file, `p2`…`p5` = phase files in `api/test/`.

| ID | Criterion (short) | Automated evidence | Manual UAT step | UAT |
|---|---|---|---|---|
| AC-01 | Each role sees only authorised modules and records | e2e "non-privileged roles…", "menus are not access control…", "privileged roles must pass a second factor" | Sign in as Admin, Principal, Accountant, Teacher, Parent, Student; compare menus with SRS 4.2 | ☐ |
| AC-02 | Teacher cannot open an unassigned section by URL/ID | e2e "a teacher sees only students of assigned sections"; p2 "attendance: another teacher cannot open the section" | Change a section id in the address bar as a teacher | ☐ |
| AC-03 | Guardian cannot see another family's child | e2e "a parent sees only linked children; another child id returns 404" | Parent tries another student's results/attendance link | ☐ |
| AC-04 | Out-of-hours admission gets a number and acknowledgement ≤ 60 s | e2e "admission: public form → … → parent signs in" | Submit the public form at night; check SMS/WhatsApp | ☐ |
| AC-05 | Duplicate admissions handled safely | e2e admission flow (idempotency) | Submit the same form twice | ☐ |
| AC-06 | Attendance starts Unmarked; corrections need reason + audit | p2 "attendance: starts unmarked…", "…past days need an approved correction" | Teacher marks; office corrects a past day | ☐ |
| AC-07 | One guardian alert per absent student with delivery outcome | p2 attendance test; p4 "WhatsApp STOP/START… delivery status" | Mark a student absent; check notification log | ☐ |
| AC-08 | Fee calculations: heads, discounts, fines, partial payments | p3 vouchers, concessions, offline payment tests | Accountant checks 5 prepared vouchers against a spreadsheet | ☐ |
| AC-09 | Verified webhook updates the invoice once; repeats are harmless | p3 "checkout: … duplicate/forged webhooks are harmless"; load test LT-03 (0 duplicate receipts) | Pay online, refresh the payment page | ☐ |
| AC-10 | Pending/failed payment never shows as paid | p3 checkout test (pending before confirmation); p4 payment hardening | Start a payment and close the provider page | ☐ |
| AC-11 | Published result only to authorised users after hold policy | p3 "result hold: held result shows only the fee notice" | Parent with overdue fee opens results | ☐ |
| AC-12 | Result correction creates a new version, audited | p3 "publish and correction: positions, versioning…" | Principal publishes a correction | ☐ |
| AC-13 | Holiday blocks attendance | p2 attendance tests (holiday rule) | Add a holiday, try to mark that day | ☐ |
| AC-14 | Failure, retry and fallback visible in the notification log | p4 "…failure fallback" | Admin opens Messaging → Delivery log | ☐ |
| AC-15 | No cross-tenant access (API, DB, exports, files) | e2e "a school cannot read another school's records", "row-level security blocks cross-tenant rows"; p5 security events per school | Second school admin tries first school's ids | ☐ |
| AC-16 | Restore meets RPO 1 h / RTO 4 h | `scripts/restore.mjs --test`: 111 tables, 7,444 rows, 25 files verified in 2 s (dev); CI runs it on every build | Run the restore test on staging with production-size data; record time | ☐ |
| AC-17 | Performance targets in a repeatable environment | `scripts/loadtest.mjs` (see load-test-report.md); k6 script for staging | Run `loadtest/k6/capacity.js` on staging at 1,000 VUs | ☐ |
| AC-18 | English and Urdu render correctly incl. RTL | Accessibility audit (Urdu mode: dir=rtl, 0 violations) | Switch to اردو on web and app | ☐ |
| AC-19 | Overdue fee → fee notice (app, API, PDF); paying shows the result ≤ 1 min | p3 hold + checkout tests | Parent pays a held child's voucher on the phone | ☐ |
| AC-20 | "Fee already paid?" ticket releases the result | p3 "payment dispute…" | Parent raises a ticket; accountant confirms | ☐ |
| AC-21 | "Mark all present" + 3 exceptions in < 60 s | p2 attendance; mobile app check | Time a teacher on a 40-student section | ☐ |
| AC-22 | 6.7 events on default channels; WhatsApp → SMS once; quiet hours | p4 routing, fallback tests; p2 absence alert | Review Message routing screen with the school | ☐ |
| AC-23 | Two children in one checkout → receipt per child | p3 "one payment for several children → receipt per child" | Parent pays both children together | ☐ |
| AC-24 | Dashboards match reports for the same filters | p3 "dashboards show finance and results tiles" | Compare Admin dashboard figures with Fee and Attendance reports | ☐ |
| AC-25 | Diary entry reaches only that section within 1 minute | p2 "diary: assigned sections only…" | Teacher posts; parents of two sections check | ☐ |
| AC-26 | Absent 08:30 → one WhatsApp at 10:00; changed to Present → none; leave → none | p2 attendance (alert once) | Run through the morning on staging | ☐ |
| AC-27 | Leave Pending → Approved/Not Approved; guardian told; Leave in attendance | p2 "leave: …" | Parent applies; class teacher decides | ☐ |
| AC-28 | Monthly attendance PDF totals match records | p2 "attendance reports: section register as PDF and Excel" | Compare PDF with the register | ☐ |
| AC-29 | Teacher absent → ranked substitutes; approval in substitute timetable ≤ 1 min | p2 "substitutions: …" | Mark a teacher absent at 07:45 | ☐ |
| AC-30 | Weekly timetable PDF includes approved substitutions | p2 timetable tests | Download a teacher's week PDF | ☐ |
| AC-31 | Enrolled student joins a lecture with one tap; others cannot; attendance recorded | p4 "lectures: one-tap single-use join…" | Student joins from the app; a parent tries the link | ☐ |
| AC-32 | Progress report invisible until approved; notification on approval | p4 "progress reports: … nothing visible before approval" | Teacher submits, Principal approves, parent checks | ☐ |
| AC-33 | Principal slot booking, no double booking, decisions notified | p2 "appointments: …" | Two parents try the same slot | ☐ |
| AC-34 | Urgent popup only to target sections, reappears until acknowledged | p2 "urgent popup reappears until acknowledged" | Send to two sections; check a third | ☐ |
| AC-35 | Admin sees submitted/missing planners and coverage % | p2 planner test; p4 teacher work report | Admin opens Planners review | ☐ |
| AC-36 | STOP stops WhatsApp within 1 minute with confirmation; critical events go by SMS | p4 "WhatsApp STOP/START keywords, SMS fallback…" | Real phone replies STOP to the school number (staging BSP) | ☐ |
| AC-37 | Paused template / failed WhatsApp → one SMS + Admin alert | p4 providers test (template paused alert), fallback test | Pause a template in the BSP sandbox | ☐ |
| AC-38 | Log shows attempts with provider ID, status changes, error code | p4 fallback test (provider id, status, pricing, error) | Admin opens Delivery log | ☐ |

| AC-39 | Mobile number changes only after the OTP sent to the new number | records test "changing the registered mobile…" | Guardian changes number on the web | ☐ |
| AC-40 | Guardian correction request → office approves → record updated, old value kept | records test "guardian correction requests…" | Parent requests a DOB correction with a B-form photo | ☐ |
| AC-41 | School Leaving Certificate blocked by fee dues unless waived by Principal/Admin | records test "certificates: … leaving certificate needs cleared dues…" | Withdraw a student with dues; try to issue | ☐ |
| AC-42 | ID cards print for a section with working QR | records test "ID cards: section PDF…" | Print a section, scan a card with a phone | ☐ |
| AC-43 | Admission acknowledgement PDF from the form and from Track application | records test "admission acknowledgement PDF…" | Submit an online application and download | ☐ |
| AC-44 | Whole interface readable in Urdu (RTL) | browser check in Urdu mode | Switch to اردو and walk through each role | ☐ |
| AC-45 | Same ISBN cannot be catalogued twice; copies are added to the existing book | library test "catalogue: ISBN is validated…" | Librarian adds a book that is already on the shelf | ☐ |
| AC-46 | Overdue book or unpaid fine blocks a new issue; return works out the fine; payment gives a receipt | library test "issue desk: …" | Return an overdue book at the desk and collect the fine | ☐ |
| AC-47 | One renewal only, none when overdue; lost book charges the price; waiver needs a reason and is audited | library test "renewal once; …" | Renew a staff loan twice; mark a copy lost; waive | ☐ |
| AC-48 | Overdue reminder reaches the guardian; families see only their own children's books | library test "overdue reminders …" | Parent checks Library and notifications the next morning | ☐ |
| AC-49 | Route change takes effect from the chosen date; full routes refuse; family told | transport test "assignments follow effective dates…" | Move a student to another stop from next Monday | ☐ |
| AC-50 | Transport fare appears on the voucher (stop fare or route fee) and in the transport fee report | transport test "transport fare goes on the fee voucher…" | Generate next month's vouchers; compare with the route list | ☐ |
| AC-51 | Live location stays off until the School Admin records the review; recorded only during a run; families see their bus | transport test "live location stays off…" | Pilot with one van and the tracker provider on staging | ☐ |
| AC-52 | Route alert reaches guardians of riders; expiring vehicle/driver documents warned | transport test "route alerts reach guardians…" | Send "running late" for one route; check a parent's phone | ☐ |
| AC-53 | Teacher can set a quiz only for own sections and subject; questions lock once published; students and parents are told | quizzes test "teacher builds a quiz…" | Build a 5-question quiz for one section; try another teacher's section | ☐ |
| AC-54 | Student paper has no answer keys; answers survive a reload; auto marking plus teacher marking of long answers; one attempt enforced | quizzes test "student attempt…" | Take a quiz on a phone, reload midway, submit; mark the long answer | ☐ |
| AC-55 | Time limit enforced by the server: late answers are not accepted and the saved ones are submitted | quizzes test "deadline is enforced…" | Start a 1-minute quiz, close the browser, check the result after it ends | ☐ |
| AC-56 | "After close" results stay hidden until the quiz closes; parents and Principal see results; per-question report | quizzes tests "results after close…" and "oversight and reports…" | Close a quiz early; check the parent's view and the teacher's results tab | ☐ |
| AC-57 | Families see only approved albums for their sections; photos with any tagged student lacking consent stay hidden | gallery test "families see only published albums…" | Parent opens Sports Day: count photos against the staff view | ☐ |
| AC-58 | Teacher albums need approval by someone else; send back with a note; families told on publish | gallery test "teacher builds an album…" | Teacher uploads 5 photos and tags; Principal sends back once, then approves | ☐ |
| AC-59 | Withdrawn consent hides photos at once; office answers need evidence; history keeps the wording version | gallery test "photo consent…" | Parent switches to "Do not allow"; check the album; change the wording and view history | ☐ |
| AC-60 | Reported photo hidden at once; approvers alerted; keep/remove decision reaches the reporter | gallery test "reports hide a photo…" | Parent reports a photo; Principal removes it with a note | ☐ |
| AC-61 | Families book one time per teacher per child; clashes, taken and blocked times refused; another time moves the meeting | ptm test "guardians see their children’s teachers…" | Parent with two children books all teachers on a phone | ☐ |
| AC-62 | Teachers block times, post running late (waiting families told), mark attendance and notes from the meeting time | ptm test "teachers run their own schedule…" | Teacher runs a 30-minute mock PTM; office watches the counts | ☐ |
| AC-63 | Shared notes reach the family, staff-only notes never do; one rating per meeting | ptm test "after the meeting…" | Parent reads the notes and rates; Principal checks the report | ☐ |
| AC-64 | Office plans and publishes a day, books for a family, reminds, reports and cancels; booking only within the window | ptm tests "office plans a day…" and "booking window…" | Plan the next real PTM day on staging and compare the slot sheet with the timetable | ☐ |
| AC-65 | Salary changes start from a date and never alter approved months; bank account numbers are stored encrypted and shown as the last 4 digits | payroll test "salary setup…" | Accountant enters three real salaries; compare with the current salary sheet | ☐ |
| AC-66 | Monthly payroll works out part-month joiners, unpaid absences and advance instalments; adjustments survive recalculation | payroll test "monthly run…" | Prepare last month in parallel with the manual payroll; every net pay matches to the rupee | ☐ |
| AC-67 | The preparer cannot approve; approved payroll can be sent back or paid; paid is final and recovers advances | payroll test "approve, reopen…" | Accountant prepares, Principal sends back once, then approves and marks paid | ☐ |
| AC-68 | Staff see only their own payslips and only after payment; bank sheet and register downloads are audited | payroll tests "monthly run…" and "approve, reopen…" | Two teachers compare: each sees only their own; check the audit log for the bank sheet | ☐ |
| AC-69 | Goods received update stock and the weighted average cost; stock on hand matches a physical count | inventory test "stock on hand…" | Enter last month's supplier invoices; count three shelves and compare | ☐ |
| AC-70 | Stock never below zero; adjustments need a reason; transfers keep the cost; the ledger cannot be edited | inventory test "issues, returns, adjustments…" | Store keeper corrects a count difference and moves stock to the North Campus store | ☐ |
| AC-71 | Requests above the limit need approval (not by the requester); part issue when stock is short; requesters see only their own | inventory test "requisitions…" | Teacher requests lab items; Principal approves fewer; store issues part, then closes the rest | ☐ |
| AC-72 | Daily low-stock alert; consumption report by department matches the issues | inventory test "items, suppliers, stores…" | Compare the month's consumption CSV with the issue register kept by hand | ☐ |

**Phase 5 additions verified automatically:** security headers and error contract, malware scanning,
security events, health/readiness/metrics, retention with legal holds, student data export, production
start-up checks, key-versioned encryption, opening-balance import.

Sign-off: School representative ____________________  Date ________  Vendor ____________________
