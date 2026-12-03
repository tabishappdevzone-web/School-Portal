# Data migration plan — moving a school onto the portal

Goal: the school's current records are in the portal, verified, before the first live day.

## Order and tools

| Step | Data | Tool | Check |
|---|---|---|---|
| 1 | School profile, campuses, academic session, classes, sections, subjects, holidays | School setup screens | Principal reviews the structure |
| 2 | Staff (+ logins) | Import → Staff (`staff-import-template.csv`) | Preview shows 0 errors; duplicates reviewed |
| 3 | Teacher assignments, class teachers, bell schedule, timetable | Setup / Timetable editor | Timetable published without clashes |
| 4 | Students with guardians | Import → Students (`students-import-template.csv`); guardians matched by mobile so siblings share one login | 0 errors; possible duplicates resolved; GR numbers kept |
| 5 | Fee heads, structure, concessions | Fees → Fee setup | Accountant compares 10 vouchers with the old system |
| 6 | **Outstanding fees** | Import → Fee arrears (`opening_balances-import-template.csv`: gr_no, amount, description, due_date) | Total imported = old system's outstanding total |
| 7 | Messaging consent | From the admission form / import (consent source "import" with evidence) | Opt-in counts match the school's records |
| 8 | Historical results (optional) | Kept as PDFs in student documents, or entered as a past exam | Spot check 10 students |

## Rehearsal (required)

1. Run the full import on **staging** with the school's real files; fix template issues.
2. Profile the data: missing mobiles, invalid dates, duplicate GR numbers, students without sections.
3. Time the import and verification; agree the cut-over window.

## Cut-over

1. Freeze changes in the old system (admissions, fee collection) at the agreed time.
2. Take the final export; import steps 2–7 in production; take a backup (`scripts/backup.mjs`).
3. School verifies a sample of **20 records** (5 students, 5 guardians, 5 vouchers, 5 staff) against the old system and signs off.
4. Send account invitations (staff) and guardian sign-in instructions.

## Rollback

If verification fails: restore the pre-import backup (`scripts/restore.mjs --target … --force`), keep the
old system live, fix the files and repeat. Every import is all-or-nothing (one transaction) and audited,
so a partial import cannot happen.
