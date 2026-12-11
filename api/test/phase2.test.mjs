// Phase 2 (Academic Operations) acceptance tests. Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { api, signIn, uuid, BASE } from './helpers.mjs';

let admin, principal, parent, ct3a, ct3aStaffId, class3a, hamza, otherTeacher, today, working;

const firstName = n => n.split(' ')[0].toLowerCase();

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  const secs = (await api('GET', '/sections', { token: admin.accessToken })).data;
  class3a = secs.find(s => s.label === 'Class 3-A');
  ct3aStaffId = class3a.classTeacherId;
  ct3a = await signIn('bfschool', `${firstName(class3a.classTeacherName)}@brightfuture.edu.pk`);
  const other = secs.find(s => s.label === 'Class 6-A');
  otherTeacher = await signIn('bfschool', `${firstName(other.classTeacherName)}@brightfuture.edu.pk`);
  hamza = (await api('GET', '/students?q=GR-00001', { token: admin.accessToken })).data.data[0];
  const sheet = await api('GET', `/sections/${class3a.id}/attendance/${new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)}`, { token: ct3a.accessToken });
  today = sheet.data.date;
  working = sheet.data.workingDay && !sheet.data.holiday;
});

test('optional query parameters can be left out (defaults apply)', async () => {
  for (const path of ['/classes', '/attendance/unmarked', '/substitutions/suggestions', '/diary/completeness', '/timetable-versions', '/holidays', '/calendar']) {
    const r = await api('GET', path, { token: admin.accessToken });
    assert.equal(r.status, 200, `${path} → ${r.status} ${JSON.stringify(r.data)}`);
  }
  assert.equal((await api('GET', `/students/${hamza.id}/diary`, { token: parent.accessToken })).status, 200);
});

// ------------------------------------------------------------- timetable
test('timetable: teacher sees own week, parent sees child, scope enforced, PDF downloads (FR-TT-03/06/07)', async () => {
  const mine = await api('GET', '/timetable?view=week', { token: ct3a.accessToken });
  assert.equal(mine.status, 200);
  assert.equal(mine.data.days.length, 6);
  assert.ok(mine.data.days.some(d => d.slots.length > 0), 'teacher has periods');
  const child = await api('GET', `/timetable?studentId=${hamza.id}&view=day`, { token: parent.accessToken });
  assert.equal(child.status, 200);
  assert.equal(child.data.label, 'Class 3-A');
  assert.equal((await api('GET', `/timetable?staffId=${ct3aStaffId}`, { token: parent.accessToken })).status, 403);
  const pdf = await fetch(`${BASE}/timetable?format=pdf`, { headers: { Authorization: `Bearer ${ct3a.accessToken}` } });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
});

test('timetable: clashes are refused with a reason before publishing (FR-TT-02)', async () => {
  const campuses = (await api('GET', '/campuses', { token: admin.accessToken })).data;
  const main = campuses.find(c => c.name === 'Main Campus');
  const draft = await api('POST', '/timetable-versions', { token: admin.accessToken, body: { campusId: main.id, effectiveFrom: '2027-03-01' } });
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  const v = (await api('GET', `/timetable-versions/${draft.data.id}`, { token: admin.accessToken })).data;
  const e = v.entries[0];
  const otherSection = v.sections.find(s => s.id !== e.sectionId);
  const clash = await api('PUT', `/timetable-versions/${v.id}/entries`, { token: admin.accessToken,
    body: { set: [{ periodId: e.periodId, sectionId: otherSection.id, subjectId: e.subjectId, staffId: e.staffId }] } });
  assert.equal(clash.status, 409);
  assert.match(clash.data.errors[0].message, /Teacher already in/);
  assert.equal((await api('DELETE', `/timetable-versions/${v.id}`, { token: admin.accessToken })).status, 204);
});

test('timetable: breaks between periods, break duty shows in the teacher\'s week only, roster checks', async () => {
  const main = (await api('GET', '/campuses', { token: admin.accessToken })).data.find(c => c.name === 'Main Campus');
  const week = await api('GET', '/timetable?view=week', { token: ct3a.accessToken });
  assert.equal(week.status, 200);
  const day = week.data.days.find(d => !d.holiday && d.breaks.length && !d.breaks[0].duties.length);
  assert.ok(day, 'a working day with a break and no duty yet');
  const brk = day.breaks[0];
  assert.ok(day.periods.length > 0, 'bell schedule is included');
  assert.ok(brk.startsAt < brk.endsAt && day.periods.some(p => p.endsAt === brk.startsAt), 'break starts when a period ends');

  const body = { campusId: main.id, dayOfWeek: day.dow, afterPeriod: brk.afterPeriod, staffId: ct3aStaffId, area: 'Library', note: 'junior block' };
  assert.equal((await api('POST', '/break-duties', { token: ct3a.accessToken, body })).status, 403, 'teachers cannot assign duties');
  const added = await api('POST', '/break-duties', { token: admin.accessToken, body });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal((await api('POST', '/break-duties', { token: admin.accessToken, body })).status, 409, 'same teacher twice in one break');
  const noBreak = await api('POST', '/break-duties', { token: admin.accessToken, body: { ...body, afterPeriod: 1 } });
  assert.equal(noBreak.status, 422);
  assert.equal(noBreak.data.errors[0].field, 'afterPeriod');

  // The teacher sees the duty in that break; the section's timetable shows the break without anyone's duty.
  const mine = (await api('GET', '/timetable?view=week', { token: ct3a.accessToken })).data.days.find(d => d.dow === day.dow);
  assert.deepEqual(mine.breaks[0].duties.map(x => [x.area, x.note]), [['Library', 'junior block']]);
  const sec = (await api('GET', `/sections/${class3a.id}/timetable?view=week`, { token: admin.accessToken })).data.days.find(d => d.dow === day.dow);
  assert.equal(sec.breaks[0].afterPeriod, brk.afterPeriod);
  assert.equal(sec.breaks[0].duties.length, 0);
  const roster = (await api('GET', `/break-duties?campusId=${main.id}`, { token: admin.accessToken })).data;
  assert.ok(roster.days.find(d => d.dayOfWeek === day.dow).breaks[0].duties.some(x => x.id === added.data.id));
  // The teacher's dashboard lists the week's duties with the break time; "today" only on that weekday
  const dash = (await api('GET', '/dashboards/me', { token: ct3a.accessToken })).data;
  const d1 = dash.breakDuties.find(x => x.area === 'Library');
  assert.ok(d1, 'duty on the teacher dashboard');
  assert.deepEqual([d1.dayOfWeek, d1.afterPeriod, d1.startsAt, d1.endsAt, d1.note], [day.dow, brk.afterPeriod, brk.startsAt, brk.endsAt, 'junior block']);
  assert.equal(typeof d1.today, 'boolean');
  if (d1.today) assert.equal(d1.dayOfWeek, ((new Date().getDay() + 6) % 7) + 1);

  assert.equal((await api('DELETE', `/break-duties/${added.data.id}`, { token: admin.accessToken })).status, 204);
  const after = (await api('GET', '/timetable?view=week', { token: ct3a.accessToken })).data.days.find(d => d.dow === day.dow);
  assert.equal(after.breaks[0].duties.length, 0);
  assert.ok(!(await api('GET', '/dashboards/me', { token: ct3a.accessToken })).data.breakDuties.some(x => x.area === 'Library'));
});

// ------------------------------------------------------------ attendance
test('attendance: starts unmarked, every row required, absence alert once, same-day edit (FR-ATT-01/03/04/11)', { skip: false }, async t => {
  if (!working) return t.skip('today is not a school day');
  const sheet = (await api('GET', `/sections/${class3a.id}/attendance/${today}`, { token: ct3a.accessToken })).data;
  assert.ok(sheet.rows.every(r => r.status === null), 'initial state is Unmarked');
  const missing = await api('PUT', `/sections/${class3a.id}/attendance/${today}`, { token: ct3a.accessToken, body: { mode: 'list', records: [] } });
  assert.equal(missing.data.errors[0].code, 'UNMARKED');
  const hamzaRow = sheet.rows.find(r => r.studentId === hamza.id);
  const r = await api('PUT', `/sections/${class3a.id}/attendance/${today}`, { token: ct3a.accessToken,
    body: { mode: 'all_present_except', exceptions: [{ enrolmentId: hamzaRow.enrolmentId, status: 'absent' }] } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.counts.absent, 1);
  if (r.data.absenceAlerts.startsWith('scheduled')) await api('POST', '/admin/jobs/run', { token: admin.accessToken, body: { job: 'absence_alerts' } });
  await api('POST', '/admin/jobs/run', { token: admin.accessToken, body: { job: 'dispatch' } });
  const log = (await api('GET', '/admin/notification-log?event=ATTENDANCE_ABSENT', { token: admin.accessToken })).data;
  const mine = log.filter(j => j.guardianName === 'Imran Sheikh');
  assert.equal(mine.length, 1, 'exactly one absence message per student per day');
  assert.equal(mine[0].attempts[0].channel, 'sms', 'demo parent has no WhatsApp consent, so SMS is used');
  // Running the job again sends nothing new (dedupe)
  await api('POST', '/admin/jobs/run', { token: admin.accessToken, body: { job: 'absence_alerts' } });
  assert.equal((await api('GET', '/admin/notification-log?event=ATTENDANCE_ABSENT', { token: admin.accessToken })).data.filter(j => j.guardianName === 'Imran Sheikh').length, 1);
  // Same-day correction by the teacher is allowed
  const fix = await api('PUT', `/sections/${class3a.id}/attendance/${today}`, { token: ct3a.accessToken,
    body: { mode: 'all_present_except', exceptions: [{ enrolmentId: hamzaRow.enrolmentId, status: 'late', remark: 'Arrived 08:20' }] } });
  assert.equal(fix.data.changed, 1);
});

test('attendance: another teacher cannot open the section; past days need an approved correction (FR-ACL-03, FR-ATT-09)', async () => {
  assert.equal((await api('GET', `/sections/${class3a.id}/attendance/${today}`, { token: otherTeacher.accessToken })).status, 403);
  const past = (await api('GET', `/attendance/reports?scope=student&id=${hamza.id}`, { token: parent.accessToken })).data.days.find(d => d.status === 'present');
  assert.ok(past, 'Hamza has a past present day');
  const sheet = (await api('GET', `/sections/${class3a.id}/attendance/${past.date}`, { token: ct3a.accessToken })).data;
  assert.equal(sheet.editable, false);
  const row = sheet.rows.find(r => r.studentId === hamza.id);
  const locked = await api('PUT', `/sections/${class3a.id}/attendance/${past.date}`, { token: ct3a.accessToken, body: { mode: 'all_present_except', records: [] } });
  assert.equal(locked.data.code, 'ATTENDANCE_LOCKED');
  const req = await api('POST', '/attendance/corrections', { token: ct3a.accessToken, body: { enrolmentId: row.enrolmentId, date: past.date, newStatus: 'absent', reason: 'Marked present by mistake' } });
  assert.equal(req.status, 201);
  assert.equal((await api('POST', `/attendance/corrections/${req.data.id}/decision`, { token: ct3a.accessToken, body: { decision: 'approved' } })).status, 403);
  const ok = await api('POST', `/attendance/corrections/${req.data.id}/decision`, { token: principal.accessToken, body: { decision: 'approved' } });
  assert.equal(ok.data.status, 'approved');
  const after = (await api('GET', `/sections/${class3a.id}/attendance/${past.date}`, { token: ct3a.accessToken })).data.rows.find(r => r.studentId === hamza.id);
  assert.equal(after.status, 'absent');
  assert.equal(after.version, 2, 'old value kept as an earlier version');
});

test('attendance reports: section register as PDF and Excel (FR-ATT-13)', async () => {
  const j = await api('GET', `/attendance/reports?scope=section&id=${class3a.id}`, { token: ct3a.accessToken });
  assert.equal(j.status, 200);
  assert.ok(j.data.rows.length > 5 && j.data.rows.every(r => 'percentage' in r));
  for (const [format, type] of [['pdf', 'application/pdf'], ['excel', 'text/csv; charset=utf-8']]) {
    const f = await fetch(`${BASE}/attendance/reports?scope=section&id=${class3a.id}&format=${format}`, { headers: { Authorization: `Bearer ${admin.accessToken}` } });
    assert.equal(f.headers.get('content-type'), type);
    const bytes = Buffer.from(await f.arrayBuffer());
    if (format === 'pdf') assert.equal(bytes.subarray(0, 4).toString(), '%PDF');
    else assert.match(bytes.toString('utf8'), /Roll,Student/);
  }
  assert.equal((await api('GET', `/attendance/reports?scope=section&id=${class3a.id}`, { token: parent.accessToken })).status, 403);
});

// ---------------------------------------------------------------- leave
test('leave: overlap refused, class teacher decides, guardian told, remark required for Not Approved (FR-ATT-05/14/15)', async () => {
  const leaves = (await api('GET', '/leave-applications', { token: parent.accessToken })).data;
  const pending = leaves.find(l => l.status === 'pending');
  const overlap = await api('POST', '/leave-applications', { token: parent.accessToken,
    body: { applicantType: 'student', studentId: hamza.id, fromDate: pending.fromDate, toDate: pending.toDate, leaveType: 'sick', reason: 'Fever' } });
  assert.equal(overlap.status, 409);
  assert.match(overlap.data.detail, /already covers these dates/);
  const noRemark = await api('POST', `/leave-applications/${pending.id}/decision`, { token: ct3a.accessToken, body: { decision: 'not_approved' } });
  assert.equal(noRemark.status, 422);
  assert.equal((await api('POST', `/leave-applications/${pending.id}/decision`, { token: otherTeacher.accessToken, body: { decision: 'approved' } })).status, 403);
  const ok = await api('POST', `/leave-applications/${pending.id}/decision`, { token: ct3a.accessToken, body: { decision: 'approved', remark: 'Enjoy the wedding' } });
  assert.equal(ok.data.status, 'approved');
  const inbox = (await api('GET', '/notifications', { token: parent.accessToken })).data.data;
  assert.ok(inbox.some(n => n.title === 'Leave Approved'));
  const otherChild = (await api('GET', '/students?limit=1&q=Rayan', { token: admin.accessToken })).data.data[0];
  const notMine = await api('POST', '/leave-applications', { token: parent.accessToken,
    body: { applicantType: 'student', studentId: otherChild.id, fromDate: today, toDate: today, leaveType: 'sick', reason: 'Fever' } });
  assert.equal(notMine.status, 404);
});

// -------------------------------------------------------- substitutions
test('substitutions: ranked suggestions, approval shows in substitute timetable, cancelled when teacher present (FR-SUB-01..07)', async t => {
  if (!working) return t.skip('today is not a school day');
  const s = await api('GET', `/substitutions/suggestions?date=${today}`, { token: principal.accessToken });
  assert.equal(s.status, 200);
  assert.ok(s.data.absentTeachers.some(x => x.fullName === 'Kamran Akhtar'));
  const p = s.data.periods.find(x => x.suggestions.length);
  assert.ok(p, 'at least one period has a free candidate');
  assert.ok(p.suggestions.length <= 3 && p.suggestions[0].reason);
  const approve = await api('POST', `/substitutions/${p.id}/approve`, { token: principal.accessToken, body: { outcome: 'substitute', staffId: p.suggestions[0].staffId } });
  assert.equal(approve.data.status, 'approved');
  const subTT = await api('GET', `/timetable?staffId=${p.suggestions[0].staffId}&date=${today}&view=day`, { token: admin.accessToken });
  assert.ok(subTT.data.days[0].slots.some(x => x.kind === 'substitution' && x.absentTeacher === 'Kamran Akhtar'));
  const kamran = (await api('GET', '/staff?q=Kamran', { token: admin.accessToken })).data.data[0];
  const mark = await api('PUT', '/staff-attendance', { token: admin.accessToken, body: { date: today, records: [{ staffId: kamran.id, status: 'present' }] } });
  assert.ok(mark.data.substitutionsCancelled >= 1);
});

// ------------------------------------------------------------- diary
test('diary: assigned sections only, parent sees entry and marks Seen, teacher sees Seen count (FR-DRY-01/02/04)', async t => {
  if (!working) return t.skip('today is not a school day');
  const mine = (await api('GET', '/teacher-assignments', { token: ct3a.accessToken })).data.find(x => x.sectionId === class3a.id);
  const notMine = (await api('GET', '/sections', { token: admin.accessToken })).data.find(s => s.label === 'Class 6-A');
  const bad = await api('POST', '/diary-entries', { token: ct3a.accessToken, body: { sectionIds: [notMine.id], subjectId: mine.subjectId, entryDate: today, entryType: 'classwork', title: 'Test entry' } });
  assert.equal(bad.status, 422);
  const ok = await api('POST', '/diary-entries', { token: ct3a.accessToken, body: { sectionIds: [class3a.id], subjectId: mine.subjectId, entryDate: today, entryType: 'reminder', title: 'Bring a leaf tomorrow', details: '<b>green</b> leaf' } });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const d = (await api('GET', `/students/${hamza.id}/diary?date=${today}`, { token: parent.accessToken })).data;
  assert.ok(d.entries.some(e => e.title === 'Bring a leaf tomorrow'));
  assert.equal((await api('POST', `/students/${hamza.id}/diary/seen`, { token: parent.accessToken, body: { date: today } })).status, 200);
  const sec = (await api('GET', `/sections/${class3a.id}/diary?date=${today}`, { token: ct3a.accessToken })).data;
  assert.ok(sec.seen.seen >= 1);
  assert.equal((await api('POST', `/homework/${uuid()}/submissions`, { token: parent.accessToken, body: { body: 'x' } })).status, 403, 'guardians do not submit homework');
});

// ------------------------------------------------------------ planner
test('planner: submit needs an item, return needs a comment, coverage note required (FR-PLN-01/03/06)', async () => {
  const a = (await api('GET', '/teacher-assignments', { token: ct3a.accessToken })).data.find(x => x.sectionId === class3a.id);
  const p = await api('POST', '/planners', { token: ct3a.accessToken, body: { periodType: 'weekly', sectionId: class3a.id, subjectId: a.subjectId, date: '2027-01-12' } });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  assert.equal(p.data.startDate, '2027-01-11');
  assert.equal((await api('POST', `/planners/${p.data.id}/submit`, { token: ct3a.accessToken })).status, 422);
  const noNote = await api('PATCH', `/planners/${p.data.id}`, { token: ct3a.accessToken, body: { items: [{ topic: 'Fractions', coverage: 'partly' }] } });
  assert.equal(noNote.status, 422);
  await api('PATCH', `/planners/${p.data.id}`, { token: ct3a.accessToken, body: { items: [{ topic: 'Fractions', plannedDate: '2027-01-11' }] } });
  assert.equal((await api('POST', `/planners/${p.data.id}/submit`, { token: ct3a.accessToken })).data.status, 'submitted');
  assert.equal((await api('POST', `/planners/${p.data.id}/review`, { token: principal.accessToken, body: { action: 'returned' } })).status, 422);
  assert.equal((await api('POST', `/planners/${p.data.id}/review`, { token: principal.accessToken, body: { action: 'returned', comment: 'Add objectives' } })).data.status, 'returned');
  const list = (await api('GET', '/planners?view=review&from=2027-01-11&to=2027-01-16', { token: principal.accessToken })).data;
  assert.ok(Array.isArray(list.missing) && list.missing.length > 0, 'missing planners are listed for reviewers');
});

// --------------------------------------------- notices and popups
test('notices: teachers send only to their own sections; parents of the section see it (4.2, FR-NOT-01)', async () => {
  const all = await api('POST', '/notices', { token: ct3a.accessToken, body: { title: 'Hello everyone', body: 'Test', audience: { all: true } } });
  assert.equal(all.status, 403);
  const ok = await api('POST', '/notices', { token: ct3a.accessToken, body: { title: 'Class 3-A trip slip', body: 'Return the signed slip by Friday.', audience: { sectionIds: [class3a.id], roles: ['parent'] } } });
  assert.equal(ok.status, 201);
  assert.ok(ok.data.recipients >= 1);
  const board = (await api('GET', '/notices', { token: parent.accessToken })).data;
  assert.ok(board.some(n => n.title === 'Class 3-A trip slip'));
});

test('urgent popup reappears until acknowledged; report counts it (FR-POP-03/04)', async () => {
  const a1 = (await api('GET', '/announcements/active', { token: parent.accessToken })).data;
  const urgent = a1.find(x => x.priority === 'urgent');
  assert.ok(urgent);
  assert.equal((await api('GET', '/announcements/active', { token: parent.accessToken })).data.length, a1.length, 'still shown on the next load');
  await api('POST', `/announcements/${urgent.id}/ack`, { token: parent.accessToken });
  assert.ok(!(await api('GET', '/announcements/active', { token: parent.accessToken })).data.some(x => x.id === urgent.id));
  const report = (await api('GET', `/announcements/${urgent.id}/acknowledgements`, { token: principal.accessToken })).data;
  assert.ok(report.read >= 1 && report.notRead >= 1);
});

// -------------------------------------------- meetings and appointments
test('appointments: free slots, no double booking, approval and guardian cancellation (FR-APT-02..06)', async () => {
  const hosts = (await api('GET', '/appointments/hosts', { token: parent.accessToken })).data;
  assert.equal(hosts[0].fullName, 'Ahmed Raza');
  const slots = (await api('GET', `/appointments/slots?hostId=${hosts[0].id}`, { token: parent.accessToken })).data;
  assert.ok(slots.length > 10);
  assert.ok(Date.parse(slots[0].startsAt) > Date.now() + 6 * 3600_000, 'lead time: nothing today');
  const body = { slotId: slots[0].id, studentId: hamza.id, purposeCategory: 'academic', purposeText: 'Discuss reading support', mode: 'in_person' };
  const r1 = await api('POST', '/appointments', { token: parent.accessToken, body });
  assert.equal(r1.status, 201);
  const r2 = await api('POST', '/appointments', { token: parent.accessToken, body });
  assert.equal(r2.status, 409);
  assert.match(r2.data.detail, /just booked/);
  assert.equal((await api('POST', `/appointments/${r1.data.id}/decision`, { token: principal.accessToken, body: { action: 'reject' } })).status, 422);
  assert.equal((await api('POST', `/appointments/${r1.data.id}/decision`, { token: principal.accessToken, body: { action: 'approve' } })).data.status, 'approved');
  const ics = await fetch(`${BASE}/appointments/${r1.data.id}/ics`, { headers: { Authorization: `Bearer ${parent.accessToken}` } });
  assert.match(await ics.text(), /BEGIN:VCALENDAR/);
  assert.equal((await api('POST', `/appointments/${r1.data.id}/cancel`, { token: parent.accessToken })).data.status, 'cancelled');
});

test('meetings: guardian sees invitation and responds; organiser sees the response (FR-MTG-02/03)', async () => {
  const list = (await api('GET', '/meetings', { token: parent.accessToken })).data;
  const m = list.find(x => x.title === 'Progress discussion');
  assert.ok(m);
  await api('POST', `/meetings/${m.id}/responses`, { token: parent.accessToken, body: { response: 'attend', note: 'See you then' } });
  const org = (await api('GET', '/meetings', { token: ct3a.accessToken })).data.find(x => x.id === m.id);
  assert.equal(org.responses.attend, 1);
});

test('messages: guardian can write only to their child\'s teachers; teacher sees unread (FR-COM-01)', async () => {
  const contacts = (await api('GET', '/conversations/contacts', { token: parent.accessToken })).data;
  const t = contacts.find(c => c.role === 'Class teacher' && c.studentId === hamza.id);
  assert.ok(t);
  const c = await api('POST', '/conversations', { token: parent.accessToken, body: { kind: 'guardian_teacher', studentId: hamza.id, otherUserId: t.userId, subject: 'Homework', body: 'Is the maths homework due Friday?' } });
  assert.equal(c.status, 201);
  const stranger = (await api('GET', '/users?q=superadmin', { token: admin.accessToken })).data.data[0] ?? { id: uuid() };
  const bad = await api('POST', '/conversations', { token: parent.accessToken, body: { kind: 'guardian_teacher', studentId: hamza.id, otherUserId: stranger.id, subject: 'Hello there', body: 'Hi' } });
  assert.equal(bad.status, 403);
  const inbox = (await api('GET', '/conversations', { token: ct3a.accessToken })).data;
  assert.ok(inbox.find(x => x.id === c.data.id).unread >= 1);
});
