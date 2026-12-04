// Parent-teacher meeting days (Release 2, "advanced PTM"): the office plans the day, publishing gives each class and
// subject teacher a slot timetable, guardians book one time per teacher per child (no double booking, no clashes,
// only within the booking window), teachers run the day (attendance, running late, notes), families rate meetings.
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let admin, principal, faisal, usman, parent, tenantId, term1, mid;
const tok = u => ({ token: u.accessToken });
const day = n => { const d = new Date(Date.now() + n * 86400_000); return d.toISOString().slice(0, 10); };

async function sql(text, params = []) {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
    return (await c.query(text, params)).rows;
  } finally { await c.end(); }
}
const events = async u => (await api('GET', '/ptm/events', tok(u))).data;
const view = async (u, id) => (await api('GET', `/ptm/events/${id}`, tok(u))).data;
const child = (v, name) => v.children.find(c => c.name === name);

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  faisal = await signIn('bfschool', 'faisal@brightfuture.edu.pk');
  usman = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  tenantId = (await sql(`SELECT id FROM portal.tenant WHERE code = 'bfschool'`))[0].id;
  const list = await events(admin);
  term1 = list.find(e => e.title === 'Term 1 parent-teacher meeting');
  mid = list.find(e => e.title === 'Mid-term parent-teacher meeting');
  assert.ok(term1 && mid);
});

test('guardians see their children’s teachers and book one time each, without clashes or double booking', async () => {
  const list = await events(parent);
  assert.deepEqual(list.map(e => e.title).sort(), ['Mid-term parent-teacher meeting', 'Term 1 parent-teacher meeting'], 'drafts are not shown');
  const v = await view(parent, term1.id);
  assert.equal(v.view, 'guardian');
  assert.equal(v.bookingOpen, true);
  const hamza = child(v, 'Hamza Sheikh'), zoya = child(v, 'Zoya Sheikh');
  const fh = hamza.teachers.find(t => t.name === 'Faisal Mirza');
  assert.ok(fh.role.includes('Class teacher'));
  assert.equal(hamza.teachers[0].name, 'Faisal Mirza', 'class teacher first');
  assert.ok(fh.booking && fh.booking.bookedByMe, 'Hamza is booked with his class teacher');
  assert.equal(fh.booking.notesShared, null);
  assert.ok(fh.slots.some(s => s.state === 'taken') && fh.slots.some(s => s.state === 'blocked'));
  assert.equal(fh.slots[0].student, undefined, 'families never see who booked other slots');
  assert.ok(zoya.teachers.every(t => !t.booking));

  // A free slot for Zoya at the same time as Hamza's meeting is marked as a clash and refused
  const zt = zoya.teachers[0];
  const clashSlot = zt.slots.find(s => s.state === 'clash');
  assert.ok(clashSlot, 'clashing times are flagged');
  const clash = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: clashSlot.id, studentId: zoya.id } });
  assert.equal(clash.status, 409);
  assert.equal(clash.data.code, 'BOOKING_CLASH');

  const free = zt.slots.filter(s => s.state === 'free');
  const ok = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: free[0].id, studentId: zoya.id } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.moved, false);
  // Booking the same teacher again moves the meeting instead of adding a second one
  const moved = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: free[1].id, studentId: zoya.id } });
  assert.equal(moved.data.moved, true);
  assert.equal(moved.data.id, ok.data.id);
  const after = child(await view(parent, term1.id), 'Zoya Sheikh').teachers.find(t => t.id === zt.id);
  assert.equal(after.booking.slotId, free[1].id);

  // Taken or blocked slots, and teachers who do not teach the child, are refused
  const taken = fh.slots.find(s => s.state === 'taken' && s.id !== fh.booking.slotId);
  const t2 = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: taken.id, studentId: hamza.id } });
  assert.equal(t2.status, 409);
  const blocked = fh.slots.find(s => s.state === 'blocked');
  assert.equal((await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: blocked.id, studentId: hamza.id } })).status, 409);
  const notZoyas = hamza.teachers.find(t => !zoya.teachers.some(z => z.id === t.id));
  const wrong = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: notZoyas.slots.find(s => s.state === 'free').id, studentId: zoya.id } });
  assert.equal(wrong.status, 403);

  // Guardians cancel their own booking while booking is open; the ICS file is available
  const ics = await api('GET', `/ptm/bookings/${ok.data.id}/ics`, { ...tok(parent)});
  assert.equal(ics.status, 200);
  assert.equal((await api('POST', `/ptm/bookings/${ok.data.id}/cancel`, { ...tok(parent), body: {} })).status, 200);
});

test('teachers run their own schedule: block times, running late, attendance and notes from the meeting time', async () => {
  const list = await events(faisal);
  assert.ok(list.some(e => e.id === term1.id) && !list.some(e => e.status === 'draft'));
  const v = await view(faisal, term1.id);
  assert.equal(v.view, 'teacher');
  const booked = v.slots.filter(s => s.bookingId);
  assert.equal(booked.length, 8);
  assert.ok(booked.find(s => s.student === 'Hamza Sheikh').guardian);
  assert.ok(v.notBooked.length > 0, 'students without a booking are listed for follow-up');

  // A booked time cannot be blocked; a free one can, and back again
  assert.equal((await api('POST', `/ptm/slots/${booked[0].id}/block`, { ...tok(faisal), body: { blocked: true } })).status, 409);
  const free = v.slots.find(s => !s.bookingId && !s.blocked);
  assert.equal((await api('POST', `/ptm/slots/${free.id}/block`, { ...tok(faisal), body: { blocked: true } })).data.blocked, true);
  assert.equal((await api('POST', `/ptm/slots/${free.id}/block`, { ...tok(faisal), body: { blocked: false } })).data.blocked, false);
  // Another teacher cannot touch Faisal's slots or bookings
  assert.equal((await api('POST', `/ptm/slots/${free.id}/block`, { ...tok(usman), body: { blocked: true } })).status, 404);
  assert.equal((await api('POST', `/ptm/bookings/${booked[0].bookingId}/mark`, { ...tok(usman), body: { status: 'attended' } })).status, 404);

  // Attendance and notes wait for the meeting time
  assert.equal((await api('POST', `/ptm/bookings/${booked[0].bookingId}/mark`, { ...tok(faisal), body: { status: 'attended' } })).status, 409);

  // Running late tells the families still waiting
  const late = await api('PATCH', `/ptm/teachers/${v.me.id}`, { ...tok(faisal), body: { delayMinutes: 15, venue: 'Class 3-A room' } });
  assert.equal(late.status, 200);
  assert.ok(late.data.told >= 1);
  const pv = child(await view(parent, term1.id), 'Hamza Sheikh').teachers.find(t => t.name === 'Faisal Mirza');
  assert.equal(pv.delayMinutes, 15);
  assert.equal(pv.venue, 'Class 3-A room');
  const jobs = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'PTM_RUNNING_LATE'`, [tenantId]);
  assert.ok(jobs[0].n >= 1);
  // Only the office takes a teacher off the day
  assert.equal((await api('PATCH', `/ptm/teachers/${v.me.id}`, { ...tok(faisal), body: { active: false } })).status, 403);
  assert.equal((await api('PATCH', `/ptm/teachers/${v.me.id}`, { ...tok(admin), body: { active: false } })).status, 409, 'not while families are booked');
  await api('PATCH', `/ptm/teachers/${v.me.id}`, { ...tok(faisal), body: { delayMinutes: 0 } });

  // Schedule PDF for the door
  const pdf = await api('GET', `/ptm/teachers/${v.me.id}/schedule.pdf`, { ...tok(faisal)});
  assert.equal(pdf.status, 200);
  assert.equal((await api('GET', `/ptm/teachers/${v.me.id}/schedule.pdf`, { ...tok(usman)})).status, 404);
});

test('after the meeting: shared notes reach the family, staff notes do not, and the family rates it once', async () => {
  const pv = child(await view(parent, mid.id), 'Hamza Sheikh');
  const f = pv.teachers.find(t => t.name === 'Faisal Mirza');
  assert.equal(f.booking.status, 'attended');
  assert.match(f.booking.notesShared, /reading speed/);
  assert.match(f.booking.actionPoints, /Read aloud/);
  assert.equal(JSON.stringify(pv).includes('screen time'), false, 'staff-only notes never reach the family');
  assert.equal(f.booking.rating, null);

  const r = await api('POST', `/ptm/bookings/${f.booking.id}/feedback`, { ...tok(parent), body: { rating: 5, comment: 'Very clear advice, thank you.' } });
  assert.equal(r.status, 200);
  assert.equal((await api('POST', `/ptm/bookings/${f.booking.id}/feedback`, { ...tok(parent), body: { rating: 3 } })).status, 409);
  assert.equal((await api('POST', `/ptm/bookings/${f.booking.id}/feedback`, { ...tok(faisal), body: { rating: 3 } })).status, 403);

  // The teacher sees the rating; writing notes on a booked meeting marks it attended and tells the family once
  const tv = await view(faisal, mid.id);
  assert.equal(tv.slots.find(s => s.bookingId === f.booking.id).rating, 5);
  const noShow = tv.slots.find(s => s.status === 'no_show');
  assert.equal((await api('POST', `/ptm/bookings/${noShow.bookingId}/mark`, { ...tok(faisal), body: { status: 'attended' } })).data.status, 'attended');
  const n = await api('PUT', `/ptm/bookings/${noShow.bookingId}/notes`, { ...tok(faisal), body: { notesStaff: 'Mother came late.', notesShared: 'Handwriting is improving.', actionPoints: 'Practise joined-up writing.' } });
  assert.equal(n.data.shared, true);
  const sent = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'PTM_NOTES_SHARED'`, [tenantId]);
  assert.ok(sent[0].n >= 1);
  assert.equal((await api('PUT', `/ptm/bookings/${noShow.bookingId}/notes`, { ...tok(parent), body: { notesShared: 'x' } })).status, 403);

  // Office overview has the numbers
  const ov = await view(principal, mid.id);
  assert.equal(ov.view, 'manager');
  assert.equal(ov.status, 'completed');
  assert.ok(ov.summary.attended >= 9);
  assert.ok(Number(ov.summary.rating) >= 4);
});

test('office plans a day: checks, publish creates slots, books for a guardian, reminders, report, cancel', async () => {
  const opts = (await api('GET', '/ptm/options', tok(admin))).data;
  const sec = opts.sections.find(s => s.label === 'Class 2-A');
  const date = day(20);
  const base = { title: 'Class 2 PTM', eventDate: date, startTime: '10:00', endTime: '11:00', slotMinutes: 10, sectionIds: [sec.id],
    bookingClosesAt: new Date(Date.now() + 10 * 86400_000).toISOString() };
  const badBreak = await api('POST', '/ptm/events', { ...tok(admin), body: { ...base, breakStart: '11:30', breakEnd: '11:45' } });
  assert.equal(badBreak.status, 422);
  const late = await api('POST', '/ptm/events', { ...tok(admin), body: { ...base, bookingClosesAt: new Date(Date.now() + 30 * 86400_000).toISOString() } });
  assert.equal(late.status, 422, 'booking must close before the meetings start');
  assert.equal((await api('POST', '/ptm/events', { ...tok(faisal), body: base })).status, 403);

  const c = await api('POST', '/ptm/events', { ...tok(admin), body: { ...base, breakStart: '10:20', breakEnd: '10:30' } });
  assert.equal(c.status, 201);
  assert.equal(c.data.slotsPerTeacher, 5);
  const draft = await view(admin, c.data.id);
  assert.ok(draft.teachers.length >= 2 && draft.teachers.every(t => t.preview), 'a draft previews the teachers who will take part');
  assert.equal((await api('GET', `/ptm/events/${c.data.id}`, tok(parent))).status, 404);

  const pub = await api('POST', `/ptm/events/${c.data.id}/publish`, tok(admin));
  assert.equal(pub.status, 200);
  assert.equal(pub.data.slots, pub.data.teachers * 5);
  const told = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'PTM_PUBLISHED' AND dedupe_key LIKE $2`, [tenantId, `ptm:${c.data.id}:%`]);
  assert.ok(told[0].n > 0);
  assert.equal((await api('PUT', `/ptm/events/${c.data.id}`, { ...tok(admin), body: { ...base, startTime: '09:00' } })).status, 200, 'title/close can change');
  assert.equal((await view(admin, c.data.id)).startTime, '10:00', 'times stay fixed once published');

  // Office books for a family (walk-in or phone) and the family is told
  const students = (await api('GET', `/ptm/events/${c.data.id}/students`, tok(admin))).data;
  const st = students[0];
  const ss = (await api('GET', `/ptm/events/${c.data.id}/students/${st.id}`, tok(admin))).data;
  const b = await api('POST', `/ptm/events/${c.data.id}/bookings`, { ...tok(admin), body: { slotId: ss.teachers[0].free[0].id, studentId: st.id } });
  assert.equal(b.status, 200);
  const list = (await api('GET', `/ptm/events/${c.data.id}/bookings`, tok(admin))).data;
  assert.equal(list[0].source, 'office');
  assert.equal((await api('POST', `/ptm/bookings/${b.data.id}/cancel`, { ...tok(admin), body: {} })).status, 422, 'the office gives the family a reason');

  const rem = await api('POST', `/ptm/events/${c.data.id}/remind`, tok(admin));
  assert.ok(rem.data.guardians > 0);
  const rep = (await api('GET', `/ptm/events/${c.data.id}/report`, tok(admin))).data;
  assert.equal(rep.teachers.reduce((n, t) => n + t.booked, 0), 1);
  assert.ok(rep.notBooked.length >= students.length - 1);
  const csvR = await api('GET', `/ptm/events/${c.data.id}/report?format=csv`, { ...tok(admin)});
  assert.equal(csvR.status, 200);

  // Cancelling the day cancels the bookings and tells everyone
  assert.equal((await api('POST', `/ptm/events/${c.data.id}/cancel`, { ...tok(admin), body: { reason: 'Weather warning' } })).status, 200);
  const left = await sql(`SELECT count(*)::int AS n FROM portal.ptm_booking WHERE event_id = $1 AND status = 'booked'`, [c.data.id]);
  assert.equal(left[0].n, 0);
});

test('booking window: guardians only while it is open, the office until the day; reminders run on the scheduler', async () => {
  const v = await view(parent, term1.id);
  const zoya = child(v, 'Zoya Sheikh');
  const slot = zoya.teachers[0].slots.find(s => s.state === 'free');
  await sql(`UPDATE portal.ptm_event SET booking_closes_at = now() - interval '1 minute' WHERE id = $1`, [term1.id]);
  try {
    const closed = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(parent), body: { slotId: slot.id, studentId: zoya.id } });
    assert.equal(closed.status, 409);
    assert.equal(closed.data.code, 'BOOKING_CLOSED');
    const hamzaB = child(v, 'Hamza Sheikh').teachers.find(t => t.booking).booking;
    assert.equal((await api('POST', `/ptm/bookings/${hamzaB.id}/cancel`, { ...tok(parent), body: {} })).status, 409);
    const office = await api('POST', `/ptm/events/${term1.id}/bookings`, { ...tok(principal), body: { slotId: slot.id, studentId: zoya.id } });
    assert.equal(office.status, 200);
  } finally {
    await sql(`UPDATE portal.ptm_event SET booking_closes_at = now() + interval '12 hours' WHERE id = $1`, [term1.id]);
  }
  // Booking closes within 24 hours → the scheduler reminds families with teachers still to book (once)
  const run = await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'lectures' } });
  assert.equal(run.status, 200);
  const rem = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'PTM_BOOKING_REMINDER' AND dedupe_key = $2`, [tenantId, `ptm:${term1.id}:unbooked:auto`]);
  assert.ok(rem[0].n > 0);
  await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'lectures' } });
  const again = await sql(`SELECT count(*)::int AS n FROM portal.notification_job WHERE tenant_id = $1 AND event_code = 'PTM_BOOKING_REMINDER' AND dedupe_key = $2`, [tenantId, `ptm:${term1.id}:unbooked:auto`]);
  assert.equal(again[0].n, rem[0].n, 'not sent twice');

  // Dashboard tiles
  const dash = (await api('GET', '/dashboards/me', tok(parent))).data;
  assert.ok(dash.tiles.some(t => t.key === 'ptmBook'));
  assert.ok((await api('GET', '/dashboards/me', tok(faisal))).data.tiles.some(t => t.key === 'ptmMine'));
  assert.ok((await api('GET', '/dashboards/me', tok(principal))).data.tiles.some(t => t.key === 'ptmDay'));
});
