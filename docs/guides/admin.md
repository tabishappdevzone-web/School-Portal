# School Admin guide

Sign in at the portal address with your email, password and the 6-digit code (SMS or authenticator app).
Turn on an authenticator app under **My account → Two-step verification**.

## First-time setup (once per session)
1. **School setup** → profile, branding, numbering, working days, campuses.
2. **Academic sessions** → create 2026-27, mark it active (only one active).
3. **Classes and sections** → class teachers; **Subjects**; **Teacher assignments** (who teaches what, where).
4. **Holidays** → attendance is blocked on these dates automatically.
5. **Timetable editor** → bell schedule per campus, place periods, publish (clashes are refused with the reason).
6. **Import** → Staff, then Students (with guardians), then **Fee arrears** from the old system. Always **Preview** first; nothing is saved until there are no errors.

## Users and roles
- **Users** → invite staff (they set their password from the link), suspend or deactivate (sessions end at once).
- **Roles** → custom roles can never have more rights than you.
- A person with two roles (e.g. teacher and parent) switches role from the profile menu.

## Students: records, certificates and ID cards
- **Correction requests** (People): families ask for corrections; approve or reject (a reason is required to reject). The old value is kept in the audit log.
- **ID cards**: Students → choose a section → **ID cards** (PDF, 10 per A4 page), or one card from a student's **Certificates** tab. The QR code opens the student only for signed-in staff.
- **Certificates**: a student's **Certificates** tab → **Issue certificate** (bonafide or character for current students; School Leaving Certificate after withdrawal). Reprints say "DUPLICATE COPY". Wording and signatories: **Administration → Certificates**.
- **Leaving certificate and fees**: blocked while fees are outstanding; the Principal or School Admin can record a waiver reason, which is printed on the certificate and logged.

## Daily oversight
- **Dashboard**: today's attendance %, sections not marked, absent teachers and periods needing cover, pending leave/corrections/appointments/complaints, fee collection, results on hold.
- **Substitutions**: approve suggested substitutes (or "Approve all suggested").
- **Popup alerts**: urgent messages shown until each person acknowledges; see who has read.

## Messaging & integrations
- **Providers**: connect the school's WhatsApp (Cloud API/BSP), SMS, email, push and video provider; use **Send test**.
- **Message routing**: which channels each message uses. Critical messages (absence, receipts, result hold) always keep WhatsApp/SMS.
- **WhatsApp templates**: English and Urdu texts; edits go to Meta for approval.
- **Delivery log / Cost report / Alerts**: every attempt with status and cost; alerts when a template is paused, failures exceed 5%/hour or the budget reaches 80%.

## Transport and live bus location
The Transport Manager runs routes, vehicles and student transport. **Live bus location** is your decision:
in **Transport → Settings** write down the safety and consent review (guardian consent, the GPS provider or
driver app contract, who sees the location, how long it is kept) and press **Turn on live location**. The note
and the date are kept with the setting and in the audit log. You can turn it off at any time; trackers are
then refused and families no longer see the bus.

## Payroll
The School Admin can do the accountant's payroll work (salaries, advances, preparing the month) and can approve
like the Principal, but never a payroll they prepared or last recalculated themselves. **Pay heads & settings**
holds the school's own allowances and deductions and how unpaid absences are worked out. Check staff attendance is
marked before the month's payroll: days marked absent (not on approved leave) are deducted.

## Inventory
The School Admin can do everything the store keeper does (see the Store Keeper guide) and approves requests like
the Principal. Under **Stores & settings** set the approval limit (requests above it need approval; 0 means every
request does) and add a store per campus. Give the store keeper the **Store Keeper** role under **Users**.

## PTM days
The School Admin and the admissions office plan PTM days and book for families exactly as the Principal does
(see the Principal guide). Before publishing, check that class teachers and subject teachers are assigned in
the timetable setup: they are the teachers who get slots.

## Photo gallery
The School Admin can make whole-school albums and approves albums with the Principal (see the Principal
guide). Before the first album, check the wording under **Photo gallery → Settings** and record the paper
consent forms collected at admission under **Photo consent** (each answer keeps its evidence and the wording
version). A published album can be reopened or archived; reported photos stay hidden until someone decides.

## Security and privacy
- **Security events**: failed and locked sign-ins, refused requests, blocked uploads, exports, system alerts.
- **Data retention**: the schedule (SRS 8.5), a **Preview** of what is due, **Legal hold** (stops deletion for a category or one student), and **Export a student's data** for a guardian request or transfer.
- **Audit log**: who changed what, with old and new values.

## Good habits
- Never share your password or code. Sign out on shared computers (the web signs you out after 30 minutes idle).
- Use **Preview** before every import, voucher run or retention run.
- Quote the **Request ID** shown in any error when contacting support.
