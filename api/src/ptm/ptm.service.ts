import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { csv, tablePdf } from '../common/pdf';
import { todayIn } from '../common/util';
import { assertStudent } from '../common/academic-scope';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { ics, localToUtc } from '../communication/meetings.service';

export interface PtmInput {
  title: string; instructions?: string | null; eventDate: string; startTime: string; endTime: string; slotMinutes: number;
  breakStart?: string | null; breakEnd?: string | null; mode: 'in_person' | 'online';
  bookingOpensAt?: string | null; bookingClosesAt: string; sectionIds: string[];
}

const NIL = '00000000-0000-0000-0000-000000000000';
const LIVE = `status <> 'cancelled'`;

/** SQL: does staff `st` teach section `sec` (class teacher or a current subject assignment)? */
const TEACHES = (st: string, sec: string) => `(EXISTS (SELECT 1 FROM section s0 WHERE s0.id = ${sec} AND s0.class_teacher_id = ${st})
  OR EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = ${sec} AND ta.staff_id = ${st} AND ta.valid_from <= current_date AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))`;
/** SQL: what the teacher teaches the section ("Class teacher, English, Urdu"). */
const ROLE_IN = (st: string, sec: string) => `concat_ws(', ',
  (SELECT 'Class teacher' FROM section s1 WHERE s1.id = ${sec} AND s1.class_teacher_id = ${st}),
  (SELECT string_agg(sb.name, ', ' ORDER BY sb.name) FROM teacher_assignment ta JOIN subject sb ON sb.id = ta.subject_id
    WHERE ta.section_id = ${sec} AND ta.staff_id = ${st} AND ta.valid_from <= current_date AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))`;
/** SQL rows (student_id, section_id, ptm_teacher_id): every child–teacher meeting the day allows. */
const PAIRS = (ev: string) => `SELECT e.student_id, e.section_id, pt.id AS ptm_teacher_id
  FROM ptm_event_section es JOIN enrolment e ON e.section_id = es.section_id AND e.status = 'active'
  JOIN ptm_teacher pt ON pt.event_id = es.event_id AND pt.active AND ${TEACHES('pt.staff_id', 'es.section_id')}
 WHERE es.event_id = ${ev}`;

const hm = (t: string) => String(t).slice(0, 5);
const toMin = (t: string) => { const [h, m] = hm(t).split(':').map(Number); return h * 60 + m; };
const fromMin = (n: number) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
const fmtTime = (d: string | Date, tz: string) => new Date(d).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
const fmtDay = (d: string, tz = 'UTC') => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { timeZone: tz, weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });

/**
 * Parent-teacher meeting days (SRS 15 "advanced PTM"; builds on 5.24). The office plans the day for chosen sections;
 * publishing gives every class and subject teacher of those sections a slot timetable. Guardians book one slot per
 * teacher per child; teachers run the day (attendance, running late, notes shared with the family); families rate it.
 */
@Injectable()
export class PtmService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ helpers
  private async event(q: Q, id: string, lock = false) {
    const e = await q.one(`SELECT * FROM ptm_event WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
    if (!e) throw Errors.notFound('PTM day');
    return e;
  }

  private startOf(e: any, tz: string) { return localToUtc(String(e.event_date).slice(0, 10), hm(e.start_time), tz); }
  private endOf(e: any, tz: string) { return localToUtc(String(e.event_date).slice(0, 10), hm(e.end_time), tz); }
  private dateOf(e: any) { return e.event_date instanceof Date ? e.event_date.toISOString().slice(0, 10) : String(e.event_date).slice(0, 10); }

  /** Slot start minutes for the day, skipping the break. */
  private slotTimes(e: { start_time: string; end_time: string; slot_minutes: number; break_start?: string | null; break_end?: string | null }) {
    const out: number[] = [];
    const len = Number(e.slot_minutes), end = toMin(e.end_time);
    const bs = e.break_start ? toMin(e.break_start) : null, be = e.break_end ? toMin(e.break_end) : null;
    for (let t = toMin(e.start_time); t + len <= end; t += len) {
      if (bs !== null && be !== null && t < be && t + len > bs) { t = be - len; continue; }
      out.push(t);
    }
    return out;
  }

  private validate(b: PtmInput, tz: string) {
    if (b.eventDate < todayIn(tz)) throw Errors.field('eventDate', 'Choose today or a later date');
    if (toMin(b.endTime) <= toMin(b.startTime)) throw Errors.field('endTime', 'The end time must be after the start time');
    if (!!b.breakStart !== !!b.breakEnd) throw Errors.field('breakEnd', 'Give both the start and the end of the break');
    if (b.breakStart && b.breakEnd && (toMin(b.breakEnd) <= toMin(b.breakStart) || toMin(b.breakStart) < toMin(b.startTime) || toMin(b.breakEnd) > toMin(b.endTime))) {
      throw Errors.field('breakEnd', 'The break must fall inside the day and end after it starts');
    }
    const slots = this.slotTimes({ start_time: b.startTime, end_time: b.endTime, slot_minutes: b.slotMinutes, break_start: b.breakStart, break_end: b.breakEnd });
    if (!slots.length) throw Errors.field('slotMinutes', 'No meeting slot fits between these times');
    const start = localToUtc(b.eventDate, b.startTime, tz);
    if (Date.parse(b.bookingClosesAt) > start.getTime()) throw Errors.field('bookingClosesAt', 'Booking must close before the meetings start');
    if (b.bookingOpensAt && Date.parse(b.bookingOpensAt) >= Date.parse(b.bookingClosesAt)) throw Errors.field('bookingOpensAt', 'Booking must open before it closes');
    if (Date.parse(b.bookingClosesAt) <= Date.now()) throw Errors.field('bookingClosesAt', 'Choose a closing time in the future');
    return slots.length;
  }

  private async sectionsValid(q: Q, ids: string[]) {
    const n = (await q.one<{ n: number }>(
      `SELECT count(*)::int AS n FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active WHERE s.id = ANY($1)`, [ids]))!.n;
    if (n !== new Set(ids).size) throw Errors.field('sectionIds', 'Choose sections of the current session');
  }

  /** Guardians of active students in the sections. */
  private async sectionGuardians(q: Q, sectionIds: string[]) {
    return (await q.many<{ guardian_id: string }>(
      `SELECT DISTINCT sg.guardian_id FROM enrolment e JOIN student_guardian sg ON sg.student_id = e.student_id AND sg.access_status = 'active'
        WHERE e.status = 'active' AND e.section_id = ANY($1)`, [sectionIds])).map(r => r.guardian_id);
  }

  /** Teachers who would take part: class teachers and current subject teachers of the sections. */
  private async candidateTeachers(q: Q, sectionIds: string[]) {
    return q.many<{ staffId: string; name: string; userId: string | null; teaches: string }>(
      `SELECT st.id AS "staffId", st.full_name AS name, st.user_id AS "userId",
              string_agg(DISTINCT c.name || '-' || sec.name || ' (' || ${ROLE_IN('st.id', 'sec.id')} || ')', '; ') AS teaches
         FROM staff st JOIN section sec ON sec.id = ANY($1) AND ${TEACHES('st.id', 'sec.id')}
         JOIN school_class c ON c.id = sec.class_id
        WHERE st.status <> 'left' GROUP BY st.id ORDER BY st.full_name`, [sectionIds]);
  }

  private async myTeacher(q: Q, a: AuthCtx, eventId: string) {
    return q.one(`SELECT * FROM ptm_teacher WHERE event_id = $1 AND staff_id = $2`, [eventId, a.staffId ?? NIL]);
  }

  /** Loads a booking and checks the caller may act on it as `as`. */
  private async booking(q: Q, a: AuthCtx, id: string, as: 'teacher' | 'guardian' | 'any') {
    const b = await q.one(
      `SELECT b.*, pt.staff_id, sl.starts_at, sl.ends_at, ev.title AS event_title, ev.status AS event_status, ev.booking_closes_at, ev.id AS ev_id
         FROM ptm_booking b JOIN ptm_teacher pt ON pt.id = b.ptm_teacher_id JOIN ptm_slot sl ON sl.id = b.slot_id JOIN ptm_event ev ON ev.id = b.event_id
        WHERE b.id = $1 FOR UPDATE OF b`, [id]);
    if (!b) throw Errors.notFound('Booking');
    const manager = !!a.perms['ptm.manage'];
    const teacher = b.staff_id === a.staffId;
    const guardian = !!a.guardianId && !!(await q.one(
      `SELECT 1 FROM student_guardian WHERE student_id = $1 AND guardian_id = $2 AND access_status = 'active'`, [b.student_id, a.guardianId]));
    const ok = as === 'teacher' ? teacher || manager : as === 'guardian' ? guardian || manager : teacher || manager || guardian;
    if (!ok) throw Errors.notFound('Booking');
    return { b, manager, teacher, guardian };
  }

  // ================================================================ events
  async options(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => ({
      sections: await q.many(
        `SELECT sec.id, c.name || '-' || sec.name AS label, (SELECT count(*)::int FROM enrolment e WHERE e.section_id = sec.id AND e.status = 'active') AS students
           FROM section sec JOIN school_class c ON c.id = sec.class_id JOIN academic_session se ON se.id = sec.session_id AND se.is_active
          ORDER BY c.sort_order, sec.name`),
    }));
  }

  async list(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const cols = `ev.id, ev.title, ev.event_date::text AS "eventDate", to_char(ev.start_time, 'HH24:MI') AS "startTime", to_char(ev.end_time, 'HH24:MI') AS "endTime",
        ev.slot_minutes AS "slotMinutes", ev.mode, ev.status, ev.booking_opens_at AS "bookingOpensAt", ev.booking_closes_at AS "bookingClosesAt",
        (now() >= ev.booking_opens_at AND now() < ev.booking_closes_at AND ev.status = 'published') AS "bookingOpen",
        (SELECT string_agg(c.name || '-' || s.name, ', ' ORDER BY c.sort_order, s.name) FROM ptm_event_section es JOIN section s ON s.id = es.section_id
           JOIN school_class c ON c.id = s.class_id WHERE es.event_id = ev.id) AS sections`;
      if (a.perms['ptm.manage']) {
        return q.many(
          `SELECT ${cols},
                  (SELECT count(*)::int FROM ptm_teacher pt WHERE pt.event_id = ev.id AND pt.active) AS teachers,
                  (SELECT count(*)::int FROM ptm_booking b WHERE b.event_id = ev.id AND b.${LIVE}) AS booked,
                  (SELECT count(*)::int FROM ptm_booking b WHERE b.event_id = ev.id AND b.status = 'attended') AS attended,
                  (SELECT count(*)::int FROM (${PAIRS('ev.id')}) p) AS pairs
             FROM ptm_event ev ORDER BY ev.event_date DESC, ev.start_time LIMIT 100`);
      }
      if (a.perms['ptm.conduct']) {
        return q.many(
          `SELECT ${cols}, pt.venue, pt.delay_minutes AS "delayMinutes",
                  (SELECT count(*)::int FROM ptm_booking b WHERE b.ptm_teacher_id = pt.id AND b.${LIVE}) AS booked,
                  (SELECT count(*)::int FROM ptm_slot sl WHERE sl.ptm_teacher_id = pt.id) AS slots
             FROM ptm_event ev JOIN ptm_teacher pt ON pt.event_id = ev.id AND pt.staff_id = $1 AND pt.active
            WHERE ev.status IN ('published','completed') ORDER BY ev.event_date DESC LIMIT 100`, [a.staffId ?? NIL]);
      }
      // Guardians: days that include a section of one of their children
      return q.many(
        `SELECT ${cols},
                (SELECT count(*)::int FROM ptm_booking b WHERE b.event_id = ev.id AND b.${LIVE}
                    AND b.student_id IN (SELECT student_id FROM student_guardian WHERE guardian_id = $1 AND access_status = 'active')) AS booked,
                (SELECT count(*)::int FROM (${PAIRS('ev.id')}) p
                  WHERE p.student_id IN (SELECT student_id FROM student_guardian WHERE guardian_id = $1 AND access_status = 'active')) AS pairs
           FROM ptm_event ev
          WHERE ev.status IN ('published','completed','cancelled') AND (ev.status <> 'cancelled' OR ev.event_date >= current_date)
            AND EXISTS (SELECT 1 FROM ptm_event_section es JOIN enrolment e ON e.section_id = es.section_id AND e.status = 'active'
                          JOIN student_guardian sg ON sg.student_id = e.student_id AND sg.guardian_id = $1 AND sg.access_status = 'active'
                         WHERE es.event_id = ev.id)
          ORDER BY ev.event_date DESC LIMIT 50`, [a.guardianId ?? NIL]);
    });
  }

  async create(a: AuthCtx, b: PtmInput) {
    const slots = this.validate(b, a.timezone);
    return this.db.tx(a.tenantId, async q => {
      await this.sectionsValid(q, b.sectionIds);
      const e = (await q.one<{ id: string }>(
        `INSERT INTO ptm_event (tenant_id, title, instructions, event_date, start_time, end_time, slot_minutes, break_start, break_end, mode,
                                booking_opens_at, booking_closes_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,coalesce($11::timestamptz, now()),$12,$13) RETURNING id`,
        [a.tenantId, b.title, b.instructions ?? null, b.eventDate, b.startTime, b.endTime, b.slotMinutes, b.breakStart ?? null, b.breakEnd ?? null,
          b.mode, b.bookingOpensAt ?? null, b.bookingClosesAt, a.userId]))!;
      for (const s of new Set(b.sectionIds)) await q.exec(`INSERT INTO ptm_event_section (tenant_id, event_id, section_id) VALUES ($1,$2,$3)`, [a.tenantId, e.id, s]);
      await audit(q, actor(a), 'ptm.created', 'ptm_event', e.id, undefined, b);
      return { id: e.id, slotsPerTeacher: slots };
    });
  }

  /** Drafts can change completely; once published only the title, instructions and booking close can change. */
  async update(a: AuthCtx, id: string, b: PtmInput) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id, true);
      if (e.status === 'draft') {
        this.validate(b, a.timezone);
        await this.sectionsValid(q, b.sectionIds);
        await q.exec(
          `UPDATE ptm_event SET title = $2, instructions = $3, event_date = $4, start_time = $5, end_time = $6, slot_minutes = $7, break_start = $8, break_end = $9,
                  mode = $10, booking_opens_at = coalesce($11::timestamptz, booking_opens_at), booking_closes_at = $12, updated_at = now() WHERE id = $1`,
          [id, b.title, b.instructions ?? null, b.eventDate, b.startTime, b.endTime, b.slotMinutes, b.breakStart ?? null, b.breakEnd ?? null, b.mode, b.bookingOpensAt ?? null, b.bookingClosesAt]);
        await q.exec(`DELETE FROM ptm_event_section WHERE event_id = $1`, [id]);
        for (const s of new Set(b.sectionIds)) await q.exec(`INSERT INTO ptm_event_section (tenant_id, event_id, section_id) VALUES ($1,$2,$3)`, [a.tenantId, id, s]);
      } else if (e.status === 'published') {
        if (Date.parse(b.bookingClosesAt) > this.startOf(e, a.timezone).getTime()) throw Errors.field('bookingClosesAt', 'Booking must close before the meetings start');
        await q.exec(`UPDATE ptm_event SET title = $2, instructions = $3, booking_closes_at = $4, updated_at = now() WHERE id = $1`,
          [id, b.title, b.instructions ?? null, b.bookingClosesAt]);
      } else {
        throw new ApiError(409, 'PTM_LOCKED', 'PTM day closed', 'A completed or cancelled PTM day cannot be changed.');
      }
      await audit(q, actor(a), 'ptm.updated', 'ptm_event', id, { status: e.status }, b);
      return { id };
    });
  }

  async get(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id);
      const sections = await q.many(
        `SELECT s.id, c.name || '-' || s.name AS label FROM ptm_event_section es JOIN section s ON s.id = es.section_id JOIN school_class c ON c.id = s.class_id
          WHERE es.event_id = $1 ORDER BY c.sort_order, s.name`, [id]);
      const now = Date.now();
      const base = {
        id, title: e.title, instructions: e.instructions, eventDate: this.dateOf(e), startTime: hm(e.start_time), endTime: hm(e.end_time),
        slotMinutes: e.slot_minutes, breakStart: e.break_start ? hm(e.break_start) : null, breakEnd: e.break_end ? hm(e.break_end) : null,
        mode: e.mode, status: e.status, cancelReason: e.cancel_reason, bookingOpensAt: e.booking_opens_at, bookingClosesAt: e.booking_closes_at,
        bookingOpen: e.status === 'published' && now >= Date.parse(e.booking_opens_at) && now < Date.parse(e.booking_closes_at),
        started: now >= this.startOf(e, a.timezone).getTime(), sections,
      };

      if (a.perms['ptm.manage']) {
        const teachers = e.status === 'draft' ? (await this.candidateTeachers(q, sections.map((s: any) => s.id))).map(t => ({ ...t, preview: true })) : await q.many(
          `SELECT pt.id, pt.staff_id AS "staffId", st.full_name AS name, pt.venue, pt.delay_minutes AS "delayMinutes", pt.active,
                  (SELECT string_agg(DISTINCT c.name || '-' || sec.name || ' (' || ${ROLE_IN('st.id', 'sec.id')} || ')', '; ')
                     FROM ptm_event_section es JOIN section sec ON sec.id = es.section_id JOIN school_class c ON c.id = sec.class_id
                    WHERE es.event_id = pt.event_id AND ${TEACHES('st.id', 'sec.id')}) AS teaches,
                  (SELECT count(*)::int FROM ptm_slot sl WHERE sl.ptm_teacher_id = pt.id AND NOT sl.blocked) AS slots,
                  (SELECT count(*)::int FROM ptm_booking b WHERE b.ptm_teacher_id = pt.id AND b.${LIVE}) AS booked,
                  (SELECT count(*)::int FROM ptm_booking b WHERE b.ptm_teacher_id = pt.id AND b.status = 'attended') AS attended,
                  (SELECT count(*)::int FROM ptm_booking b WHERE b.ptm_teacher_id = pt.id AND b.status = 'no_show') AS "noShow",
                  (SELECT count(*)::int FROM (${PAIRS('pt.event_id')}) p WHERE p.ptm_teacher_id = pt.id) AS students,
                  (SELECT round(avg(f.rating), 1) FROM ptm_feedback f JOIN ptm_booking b ON b.id = f.booking_id WHERE b.ptm_teacher_id = pt.id) AS rating
             FROM ptm_teacher pt JOIN staff st ON st.id = pt.staff_id WHERE pt.event_id = $1 ORDER BY pt.active DESC, st.full_name`, [id]);
        const summary = await q.one(
          `SELECT (SELECT count(DISTINCT student_id)::int FROM (${PAIRS('$1::uuid')}) p) AS students,
                  (SELECT count(*)::int FROM (${PAIRS('$1::uuid')}) p) AS pairs,
                  (SELECT count(DISTINCT student_id)::int FROM ptm_booking WHERE event_id = $1 AND ${LIVE}) AS "studentsBooked",
                  (SELECT count(*)::int FROM ptm_booking WHERE event_id = $1 AND ${LIVE}) AS booked,
                  (SELECT count(*)::int FROM ptm_booking WHERE event_id = $1 AND status = 'attended') AS attended,
                  (SELECT count(*)::int FROM ptm_booking WHERE event_id = $1 AND status = 'no_show') AS "noShow",
                  (SELECT round(avg(f.rating), 1) FROM ptm_feedback f JOIN ptm_booking b ON b.id = f.booking_id WHERE b.event_id = $1) AS rating`, [id]);
        return { ...base, view: 'manager', teachers, summary };
      }

      if (a.perms['ptm.conduct']) {
        const me = await this.myTeacher(q, a, id);
        if (!me || e.status === 'draft') throw Errors.notFound('PTM day');
        const slots = await q.many(
          `SELECT sl.id, sl.starts_at AS "startsAt", sl.ends_at AS "endsAt", sl.blocked,
                  b.id AS "bookingId", b.status, b.source, st.full_name AS student, st.gr_no AS "grNo", c.name || '-' || sec.name AS "classSection",
                  ${ROLE_IN('$2::uuid', 'sec.id')} AS "myRole", g.full_name AS guardian, g.mobile, b.notes_staff AS "notesStaff", b.notes_shared AS "notesShared",
                  b.action_points AS "actionPoints", f.rating, f.comment AS "feedback"
             FROM ptm_slot sl
             LEFT JOIN ptm_booking b ON b.slot_id = sl.id AND b.${LIVE}
             LEFT JOIN student st ON st.id = b.student_id LEFT JOIN guardian g ON g.id = b.guardian_id
             LEFT JOIN enrolment en ON en.student_id = b.student_id AND en.status = 'active'
             LEFT JOIN section sec ON sec.id = en.section_id LEFT JOIN school_class c ON c.id = sec.class_id
             LEFT JOIN ptm_feedback f ON f.booking_id = b.id
            WHERE sl.ptm_teacher_id = $1 ORDER BY sl.starts_at`, [me.id, a.staffId]);
        const notBooked = await q.many(
          `SELECT st.id, st.full_name AS name, c.name || '-' || sec.name AS "classSection",
                  (SELECT g.full_name || ' · ' || g.mobile FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id
                    WHERE sg.student_id = st.id AND sg.access_status = 'active' ORDER BY sg.contact_priority LIMIT 1) AS guardian
             FROM (${PAIRS('$1::uuid')}) p JOIN student st ON st.id = p.student_id JOIN section sec ON sec.id = p.section_id JOIN school_class c ON c.id = sec.class_id
            WHERE p.ptm_teacher_id = $2 AND NOT EXISTS (SELECT 1 FROM ptm_booking b WHERE b.ptm_teacher_id = $2 AND b.student_id = p.student_id AND b.${LIVE})
            ORDER BY c.sort_order, sec.name, st.full_name`, [id, me.id]);
        return { ...base, view: 'teacher', me: { id: me.id, venue: me.venue, delayMinutes: me.delay_minutes }, slots, notBooked };
      }

      // Guardian view: each child with the teachers they can meet
      if (e.status === 'draft') throw Errors.notFound('PTM day');
      const children = await q.many(
        `SELECT st.id, st.full_name AS name, c.name || '-' || sec.name AS "classSection", sec.id AS "sectionId"
           FROM student_guardian sg JOIN student st ON st.id = sg.student_id
           JOIN enrolment en ON en.student_id = st.id AND en.status = 'active' JOIN section sec ON sec.id = en.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE sg.guardian_id = $1 AND sg.access_status = 'active' AND en.section_id IN (SELECT section_id FROM ptm_event_section WHERE event_id = $2)
          ORDER BY st.full_name`, [a.guardianId ?? NIL, id]);
      if (!children.length) throw Errors.notFound('PTM day');
      const mine = await q.many(
        `SELECT b.id, sl.starts_at, sl.ends_at FROM ptm_booking b JOIN ptm_slot sl ON sl.id = b.slot_id WHERE b.event_id = $1 AND b.guardian_id = $2 AND b.${LIVE}`,
        [id, a.guardianId ?? NIL]);
      for (const ch of children) {
        ch.teachers = await q.many(
          `SELECT pt.id, st.full_name AS name, ${ROLE_IN('pt.staff_id', '$2::uuid')} AS role, pt.venue, pt.delay_minutes AS "delayMinutes",
                  (SELECT json_build_object('id', b.id, 'slotId', b.slot_id, 'startsAt', sl.starts_at, 'endsAt', sl.ends_at, 'status', b.status, 'source', b.source,
                          'bookedByMe', b.guardian_id = $3, 'notesShared', b.notes_shared, 'actionPoints', b.action_points,
                          'rating', f.rating, 'feedback', f.comment)
                     FROM ptm_booking b JOIN ptm_slot sl ON sl.id = b.slot_id LEFT JOIN ptm_feedback f ON f.booking_id = b.id
                    WHERE b.ptm_teacher_id = pt.id AND b.student_id = $4 AND b.${LIVE}) AS booking,
                  (SELECT json_agg(json_build_object('id', sl.id, 'startsAt', sl.starts_at,
                          'state', CASE WHEN sl.blocked THEN 'blocked' WHEN EXISTS (SELECT 1 FROM ptm_booking x WHERE x.slot_id = sl.id AND x.${LIVE}) THEN 'taken'
                                        WHEN sl.starts_at <= now() THEN 'past' ELSE 'free' END) ORDER BY sl.starts_at)
                     FROM ptm_slot sl WHERE sl.ptm_teacher_id = pt.id) AS slots
             FROM ptm_teacher pt JOIN staff st ON st.id = pt.staff_id
            WHERE pt.event_id = $1 AND pt.active AND ${TEACHES('pt.staff_id', '$2::uuid')}
            ORDER BY (SELECT 1 FROM section s2 WHERE s2.id = $2 AND s2.class_teacher_id = pt.staff_id) NULLS LAST, st.full_name`,
          [id, ch.sectionId, a.guardianId ?? NIL, ch.id]);
        for (const t of ch.teachers) {
          for (const s of t.slots ?? []) {
            if (s.state === 'free' && mine.some((m: any) => Date.parse(s.startsAt) < Date.parse(m.ends_at) && Date.parse(s.startsAt) + e.slot_minutes * 60000 > Date.parse(m.starts_at))) s.state = 'clash';
          }
        }
        delete ch.sectionId;
      }
      return { ...base, view: 'guardian', children };
    });
  }

  /** Publishing creates the teacher list and their slots, and tells guardians and teachers. */
  async publish(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id, true);
      if (e.status !== 'draft') throw new ApiError(409, 'PTM_LOCKED', 'Already published', 'This PTM day is not a draft.');
      if (Date.parse(e.booking_closes_at) <= Date.now()) throw Errors.field('bookingClosesAt', 'Booking would already be closed; choose a later closing time');
      const sectionIds = (await q.many<{ section_id: string }>(`SELECT section_id FROM ptm_event_section WHERE event_id = $1`, [id])).map(r => r.section_id);
      const teachers = await this.candidateTeachers(q, sectionIds);
      if (!teachers.length) throw Errors.conflict('No class or subject teachers are assigned to these sections.');
      let slots = 0;
      for (const t of teachers) {
        const pt = (await q.one<{ id: string }>(`INSERT INTO ptm_teacher (tenant_id, event_id, staff_id) VALUES ($1,$2,$3) RETURNING id`, [a.tenantId, id, t.staffId]))!;
        slots += await this.makeSlots(q, a, e, pt.id);
      }
      await q.exec(`UPDATE ptm_event SET status = 'published', published_at = now(), updated_at = now() WHERE id = $1`, [id]);
      const date = fmtDay(this.dateOf(e));
      const opens = Date.parse(e.booking_opens_at) > Date.now() ? ` Booking opens ${new Date(e.booking_opens_at).toLocaleString('en-GB', { timeZone: a.timezone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}.` : ' Booking is open now.';
      const closes = new Date(e.booking_closes_at).toLocaleString('en-GB', { timeZone: a.timezone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      await this.notifications.notify(q, a.tenantId, {
        event: 'PTM_PUBLISHED', dedupeKey: `ptm:${id}:published`, toGuardians: await this.sectionGuardians(q, sectionIds), link: `/ptm/${id}`,
        title: `Parent-teacher meeting: ${date}`, body: `${e.title}, ${hm(e.start_time)}–${hm(e.end_time)}. Book a time with each of your child's teachers.${opens} Booking closes ${closes}.`,
        vars: { title: e.title, date, link: `/ptm/${id}` },
      });
      await this.notifications.notify(q, a.tenantId, {
        event: 'PTM_PUBLISHED', dedupeKey: `ptm:${id}:published:staff`, toUsers: teachers.map(t => t.userId).filter(Boolean) as string[], link: `/ptm/${id}`,
        title: `PTM day: ${date}`, body: `${e.title}, ${hm(e.start_time)}–${hm(e.end_time)}. Your slots are ready; block any time you are not available and add your room.`,
      });
      await audit(q, actor(a), 'ptm.published', 'ptm_event', id, undefined, { teachers: teachers.length, slots });
      return { id, teachers: teachers.length, slots };
    });
  }

  private async makeSlots(q: Q, a: AuthCtx, e: any, ptmTeacherId: string) {
    const date = this.dateOf(e);
    let n = 0;
    for (const m of this.slotTimes(e)) {
      const s = localToUtc(date, fromMin(m), a.timezone);
      const r = await q.exec(
        `INSERT INTO ptm_slot (tenant_id, event_id, ptm_teacher_id, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (ptm_teacher_id, starts_at) DO NOTHING`,
        [a.tenantId, e.id, ptmTeacherId, s.toISOString(), new Date(s.getTime() + e.slot_minutes * 60000).toISOString()]);
      n += r;
    }
    return n;
  }

  async cancel(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id, true);
      if (!['draft', 'published'].includes(e.status)) throw new ApiError(409, 'PTM_LOCKED', 'PTM day closed', 'Only a draft or published PTM day can be cancelled.');
      const sectionIds = (await q.many<{ section_id: string }>(`SELECT section_id FROM ptm_event_section WHERE event_id = $1`, [id])).map(r => r.section_id);
      await q.exec(`UPDATE ptm_booking SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3 WHERE event_id = $1 AND status = 'booked'`, [id, a.userId, reason]);
      await q.exec(`UPDATE ptm_event SET status = 'cancelled', cancel_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      if (e.status === 'published') {
        const date = fmtDay(this.dateOf(e));
        await this.notifications.notify(q, a.tenantId, {
          event: 'PTM_CANCELLED', dedupeKey: `ptm:${id}:cancelled`, toGuardians: await this.sectionGuardians(q, sectionIds), link: `/ptm/${id}`,
          title: `PTM day cancelled: ${date}`, body: `${e.title} will not take place. ${reason}`, priority: 'urgent',
        });
        const users = (await q.many<{ user_id: string }>(`SELECT st.user_id FROM ptm_teacher pt JOIN staff st ON st.id = pt.staff_id WHERE pt.event_id = $1 AND st.user_id IS NOT NULL`, [id])).map(r => r.user_id);
        await this.notifications.notify(q, a.tenantId, { event: 'PTM_CANCELLED', dedupeKey: `ptm:${id}:cancelled:staff`, toUsers: users, link: `/ptm/${id}`,
          title: `PTM day cancelled: ${date}`, body: `${e.title}. ${reason}` });
      }
      await audit(q, actor(a), 'ptm.cancelled', 'ptm_event', id, { status: e.status }, { reason });
      return { id, status: 'cancelled' };
    });
  }

  // ================================================================ teachers and slots
  async addTeacher(a: AuthCtx, id: string, staffId: string) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id, true);
      if (e.status !== 'published') throw new ApiError(409, 'PTM_LOCKED', 'Not published', 'Teachers are added to a published PTM day; a draft lists them automatically.');
      const st = await q.one(`SELECT id, user_id, full_name FROM staff WHERE id = $1 AND status <> 'left'`, [staffId]);
      if (!st) throw Errors.notFound('Staff member');
      const pt = (await q.one<{ id: string }>(
        `INSERT INTO ptm_teacher (tenant_id, event_id, staff_id) VALUES ($1,$2,$3) ON CONFLICT (event_id, staff_id) DO UPDATE SET active = true RETURNING id`,
        [a.tenantId, id, staffId]))!;
      const slots = await this.makeSlots(q, a, e, pt.id);
      await audit(q, actor(a), 'ptm.teacher_added', 'ptm_teacher', pt.id, undefined, { staffId });
      return { id: pt.id, slots };
    });
  }

  /** Room or link and "taken off the day" (office); running late (the teacher or the office). */
  async updateTeacher(a: AuthCtx, ptmTeacherId: string, b: { venue?: string | null; active?: boolean; delayMinutes?: number }) {
    return this.db.tx(a.tenantId, async q => {
      const pt = await q.one(`SELECT pt.*, ev.status AS ev_status, ev.title AS ev_title FROM ptm_teacher pt JOIN ptm_event ev ON ev.id = pt.event_id WHERE pt.id = $1 FOR UPDATE OF pt`, [ptmTeacherId]);
      if (!pt) throw Errors.notFound('Teacher');
      const manager = !!a.perms['ptm.manage'], own = pt.staff_id === a.staffId;
      if (!manager && !own) throw Errors.notFound('Teacher');
      if (pt.ev_status !== 'published') throw new ApiError(409, 'PTM_LOCKED', 'PTM day closed', 'This PTM day can no longer be changed.');
      if (b.active !== undefined && b.active !== pt.active) {
        if (!manager) throw Errors.forbidden('Only the office can take a teacher off the day.');
        if (!b.active) {
          const n = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM ptm_booking WHERE ptm_teacher_id = $1 AND status = 'booked'`, [ptmTeacherId]))!.n;
          if (n) throw Errors.conflict(`${n} family booking(s) with this teacher. Cancel or move them first.`);
        }
        await q.exec(`UPDATE ptm_teacher SET active = $2 WHERE id = $1`, [ptmTeacherId, b.active]);
      }
      if (b.venue !== undefined) await q.exec(`UPDATE ptm_teacher SET venue = $2 WHERE id = $1`, [ptmTeacherId, b.venue?.trim() || null]);
      let told = 0;
      if (b.delayMinutes !== undefined && b.delayMinutes !== pt.delay_minutes) {
        await q.exec(`UPDATE ptm_teacher SET delay_minutes = $2, delay_set_at = now() WHERE id = $1`, [ptmTeacherId, b.delayMinutes]);
        if (b.delayMinutes >= 5) {
          const waiting = await q.many<{ guardian_id: string }>(
            `SELECT DISTINCT b.guardian_id FROM ptm_booking b JOIN ptm_slot sl ON sl.id = b.slot_id
              WHERE b.ptm_teacher_id = $1 AND b.status = 'booked' AND sl.starts_at > now() - interval '10 minutes'`, [ptmTeacherId]);
          const name = (await q.one<{ full_name: string }>(`SELECT full_name FROM staff WHERE id = $1`, [pt.staff_id]))!.full_name;
          if (waiting.length) {
            await this.notifications.notify(q, a.tenantId, {
              event: 'PTM_RUNNING_LATE', dedupeKey: `ptm:${ptmTeacherId}:late:${b.delayMinutes}:${Date.now()}`, toGuardians: waiting.map(w => w.guardian_id),
              link: `/ptm/${pt.event_id}`, title: `${name} is running ${b.delayMinutes} minutes late`,
              body: `Your PTM meeting will start about ${b.delayMinutes} minutes after the booked time.`,
            });
            told = waiting.length;
          }
        }
      }
      await audit(q, actor(a), 'ptm.teacher_updated', 'ptm_teacher', ptmTeacherId, { venue: pt.venue, active: pt.active, delay: pt.delay_minutes }, b);
      return { id: ptmTeacherId, told };
    });
  }

  async blockSlot(a: AuthCtx, slotId: string, blocked: boolean) {
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one(
        `SELECT sl.*, pt.staff_id, ev.status AS ev_status FROM ptm_slot sl JOIN ptm_teacher pt ON pt.id = sl.ptm_teacher_id JOIN ptm_event ev ON ev.id = sl.event_id
          WHERE sl.id = $1 FOR UPDATE OF sl`, [slotId]);
      if (!s || (s.staff_id !== a.staffId && !a.perms['ptm.manage'])) throw Errors.notFound('Slot');
      if (s.ev_status !== 'published') throw new ApiError(409, 'PTM_LOCKED', 'PTM day closed', 'This PTM day can no longer be changed.');
      if (blocked && await q.one(`SELECT 1 FROM ptm_booking WHERE slot_id = $1 AND ${LIVE}`, [slotId])) {
        throw Errors.conflict('A family has booked this time. Ask the office to move the booking first.');
      }
      await q.exec(`UPDATE ptm_slot SET blocked = $2 WHERE id = $1`, [slotId, blocked]);
      return { id: slotId, blocked };
    });
  }

  // ================================================================ bookings
  /** Guardians book while booking is open; the office books for any guardian of the child until the day ends. A second booking with the same teacher moves the first. */
  async book(a: AuthCtx, eventId: string, b: { slotId: string; studentId: string; guardianId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, eventId);
      const office = !!a.perms['ptm.manage'];
      if (e.status !== 'published') throw new ApiError(409, 'PTM_LOCKED', 'Booking closed', 'This PTM day is not open for booking.');
      const now = Date.now();
      if (!office) {
        if (now < Date.parse(e.booking_opens_at)) throw new ApiError(409, 'BOOKING_NOT_OPEN', 'Booking not open yet', 'Booking for this PTM day has not opened yet.');
        if (now >= Date.parse(e.booking_closes_at)) throw new ApiError(409, 'BOOKING_CLOSED', 'Booking closed', 'Booking for this PTM day has closed. Please contact the school office.');
      } else if (now >= this.endOf(e, a.timezone).getTime()) {
        throw new ApiError(409, 'BOOKING_CLOSED', 'Day over', 'This PTM day has ended.');
      }
      let guardianId: string;
      if (office) {
        const g = await q.one<{ guardian_id: string }>(
          `SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active' AND ($2::uuid IS NULL OR guardian_id = $2) ORDER BY contact_priority LIMIT 1`,
          [b.studentId, b.guardianId ?? null]);
        if (!g) throw Errors.field('guardianId', 'Choose a guardian of this student');
        guardianId = g.guardian_id;
      } else {
        await assertStudent(q, a, b.studentId, 'ptm.book');
        guardianId = a.guardianId!;
      }
      const slot = await q.one(
        `SELECT sl.*, pt.staff_id, pt.active FROM ptm_slot sl JOIN ptm_teacher pt ON pt.id = sl.ptm_teacher_id WHERE sl.id = $1 AND sl.event_id = $2 FOR UPDATE OF sl`, [b.slotId, eventId]);
      if (!slot || !slot.active) throw Errors.notFound('Slot');
      if (slot.blocked) throw Errors.conflict('The teacher is not available at this time. Please choose another.');
      if (Date.parse(slot.starts_at) <= now) throw Errors.conflict('This time has already passed. Please choose another.');
      const pair = await q.one(`SELECT 1 FROM (${PAIRS('$1::uuid')}) p WHERE p.student_id = $2 AND p.ptm_teacher_id = $3`, [eventId, b.studentId, slot.ptm_teacher_id]);
      if (!pair) throw Errors.forbidden('This teacher does not teach this student, or the class is not part of this PTM day.');
      const clash = await q.one(
        `SELECT st.full_name AS teacher FROM ptm_booking x JOIN ptm_slot s2 ON s2.id = x.slot_id JOIN ptm_teacher pt ON pt.id = x.ptm_teacher_id JOIN staff st ON st.id = pt.staff_id
          WHERE x.event_id = $1 AND x.guardian_id = $2 AND x.${LIVE} AND NOT (x.ptm_teacher_id = $5 AND x.student_id = $6)
            AND s2.starts_at < $4 AND s2.ends_at > $3 LIMIT 1`,
        [eventId, guardianId, slot.starts_at, slot.ends_at, slot.ptm_teacher_id, b.studentId]);
      if (clash) throw new ApiError(409, 'BOOKING_CLASH', 'Time clash', `You already have a meeting with ${clash.teacher} at this time. Choose another time.`);

      const existing = await q.one(`SELECT id, slot_id FROM ptm_booking WHERE ptm_teacher_id = $1 AND student_id = $2 AND ${LIVE} FOR UPDATE`, [slot.ptm_teacher_id, b.studentId]);
      if (existing && existing.slot_id === b.slotId) return { id: existing.id, moved: false };
      await q.exec('SAVEPOINT ptm_book');
      try {
        let id: string;
        if (existing) {
          const old = await q.one(`SELECT status FROM ptm_booking WHERE id = $1`, [existing.id]);
          if (old.status !== 'booked') throw Errors.conflict('This meeting has already taken place.');
          await q.exec(`UPDATE ptm_booking SET slot_id = $2, guardian_id = $3, source = $4, booked_by = $5, booked_at = now() WHERE id = $1`,
            [existing.id, b.slotId, guardianId, office ? 'office' : 'portal', a.userId]);
          id = existing.id;
        } else {
          id = (await q.one<{ id: string }>(
            `INSERT INTO ptm_booking (tenant_id, event_id, slot_id, ptm_teacher_id, student_id, guardian_id, source, booked_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [a.tenantId, eventId, b.slotId, slot.ptm_teacher_id, b.studentId, guardianId, office ? 'office' : 'portal', a.userId]))!.id;
        }
        await q.exec('RELEASE SAVEPOINT ptm_book');
        if (office) {
          const info = await q.one(`SELECT st.full_name AS teacher, s.full_name AS student FROM staff st, student s WHERE st.id = $1 AND s.id = $2`, [slot.staff_id, b.studentId]);
          await this.notifications.notify(q, a.tenantId, {
            event: 'PTM_BOOKING_CHANGED', dedupeKey: `ptm:${id}:office:${b.slotId}`, toGuardians: [guardianId], link: `/ptm/${eventId}`,
            title: `PTM booked: ${info.student} with ${info.teacher}`,
            body: `The school booked ${fmtDay(this.dateOf(e))} at ${fmtTime(slot.starts_at, a.timezone)} for you.`,
          });
        }
        await audit(q, actor(a), existing ? 'ptm.booking_moved' : 'ptm.booked', 'ptm_booking', id, existing ? { slotId: existing.slot_id } : undefined, { ...b, guardianId });
        return { id, moved: !!existing };
      } catch (err: any) {
        if (err?.code === '23505') { await q.exec('ROLLBACK TO SAVEPOINT ptm_book'); throw new ApiError(409, 'SLOT_TAKEN', 'Slot taken', 'Someone has just booked this time. Please choose another.'); }
        throw err;
      }
    });
  }

  async cancelBooking(a: AuthCtx, id: string, reason?: string | null) {
    return this.db.tx(a.tenantId, async q => {
      const { b, manager, guardian } = await this.booking(q, a, id, 'guardian');
      if (b.status !== 'booked') throw Errors.conflict('Only a booked meeting can be cancelled.');
      if (b.event_status !== 'published') throw new ApiError(409, 'PTM_LOCKED', 'PTM day closed', 'This PTM day can no longer be changed.');
      if (!manager && Date.now() >= Date.parse(b.booking_closes_at)) throw new ApiError(409, 'BOOKING_CLOSED', 'Booking closed', 'Booking has closed. Please contact the school office to cancel.');
      if (manager && !guardian && !reason?.trim()) throw Errors.field('reason', 'Give a reason for the family', 'REQUIRED');
      await q.exec(`UPDATE ptm_booking SET status = 'cancelled', cancelled_by = $2, cancelled_at = now(), cancel_reason = $3 WHERE id = $1`, [id, a.userId, reason ?? null]);
      if (manager && !guardian) {
        const info = await q.one(`SELECT st.full_name AS teacher, s.full_name AS student FROM staff st, student s WHERE st.id = $1 AND s.id = $2`, [b.staff_id, b.student_id]);
        await this.notifications.notify(q, a.tenantId, {
          event: 'PTM_BOOKING_CHANGED', dedupeKey: `ptm:${id}:cancelled`, toGuardians: [b.guardian_id], link: `/ptm/${b.event_id}`,
          title: `PTM booking cancelled: ${info.student} with ${info.teacher}`,
          body: `${fmtTime(b.starts_at, a.timezone)} is cancelled by the school: ${reason}. Please choose another time.`,
        });
      }
      await audit(q, actor(a), 'ptm.booking_cancelled', 'ptm_booking', id, { status: 'booked' }, { reason });
      return { id, status: 'cancelled' };
    });
  }

  /** Attended / no-show (or back to booked), from the slot's start on the day. */
  async mark(a: AuthCtx, id: string, status: 'attended' | 'no_show' | 'booked') {
    return this.db.tx(a.tenantId, async q => {
      const { b } = await this.booking(q, a, id, 'teacher');
      if (b.status === 'cancelled') throw Errors.conflict('This booking was cancelled.');
      if (!['published', 'completed'].includes(b.event_status)) throw new ApiError(409, 'PTM_LOCKED', 'PTM day closed', 'This PTM day was cancelled.');
      if (Date.now() < Date.parse(b.starts_at) - 15 * 60000) throw Errors.conflict('Attendance can be marked from the meeting time.');
      await q.exec(`UPDATE ptm_booking SET status = $2, marked_by = $3, marked_at = now() WHERE id = $1`, [id, status, a.userId]);
      await audit(q, actor(a), 'ptm.marked', 'ptm_booking', id, { status: b.status }, { status });
      return { id, status };
    });
  }

  /** Notes: staff-only notes, plus a summary and action points the family sees (told once when first shared). */
  async notes(a: AuthCtx, id: string, n: { notesStaff?: string | null; notesShared?: string | null; actionPoints?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const { b } = await this.booking(q, a, id, 'teacher');
      if (b.status === 'cancelled') throw Errors.conflict('This booking was cancelled.');
      if (Date.now() < Date.parse(b.starts_at) - 15 * 60000) throw Errors.conflict('Notes can be written from the meeting time.');
      const shared = !!(n.notesShared?.trim() || n.actionPoints?.trim());
      await q.exec(
        `UPDATE ptm_booking SET notes_staff = $2::text, notes_shared = $3::text, action_points = $4::text,
                status = CASE WHEN status = 'booked' AND $6::boolean THEN 'attended' ELSE status END,
                marked_by = CASE WHEN status = 'booked' AND $6::boolean THEN $5::uuid ELSE marked_by END,
                marked_at = CASE WHEN status = 'booked' AND $6::boolean THEN now() ELSE marked_at END,
                notes_shared_at = CASE WHEN $6::boolean AND notes_shared_at IS NULL THEN now() ELSE notes_shared_at END WHERE id = $1`,
        [id, n.notesStaff?.trim() || null, n.notesShared?.trim() || null, n.actionPoints?.trim() || null, a.userId, shared]);
      if (shared && !b.notes_shared_at) {
        const info = await q.one(`SELECT st.full_name AS teacher, s.full_name AS student FROM staff st, student s WHERE st.id = $1 AND s.id = $2`, [b.staff_id, b.student_id]);
        await this.notifications.notify(q, a.tenantId, {
          event: 'PTM_NOTES_SHARED', dedupeKey: `ptm:${id}:notes`, toGuardians: [b.guardian_id], link: `/ptm/${b.event_id}`,
          title: `PTM notes from ${info.teacher}`, body: `${info.teacher} shared notes from the meeting about ${info.student}. You can also rate the meeting.`,
        });
      }
      await audit(q, actor(a), 'ptm.notes', 'ptm_booking', id, undefined, { shared, staffNote: !!n.notesStaff });
      return { id, shared };
    });
  }

  async feedback(a: AuthCtx, id: string, f: { rating: number; comment?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      if (!a.guardianId) throw Errors.forbidden('Only a guardian can rate the meeting.');
      const { b, guardian } = await this.booking(q, a, id, 'guardian');
      if (!guardian) throw Errors.notFound('Booking');
      if (b.status !== 'attended') throw Errors.conflict('You can rate a meeting after it has taken place.');
      if (await q.one(`SELECT 1 FROM ptm_feedback WHERE booking_id = $1`, [id])) throw Errors.conflict('You have already rated this meeting.');
      await q.exec(`INSERT INTO ptm_feedback (booking_id, tenant_id, guardian_id, rating, comment) VALUES ($1,$2,$3,$4,$5)`,
        [id, a.tenantId, a.guardianId, f.rating, f.comment?.trim() || null]);
      await audit(q, actor(a), 'ptm.feedback', 'ptm_booking', id, undefined, { rating: f.rating });
      return { id, rating: f.rating };
    });
  }

  async bookingIcs(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const { b } = await this.booking(q, a, id, 'any');
      const info = await q.one(`SELECT st.full_name AS teacher, s.full_name AS student, pt.venue FROM ptm_teacher pt JOIN staff st ON st.id = pt.staff_id, student s WHERE pt.id = $1 AND s.id = $2`,
        [b.ptm_teacher_id, b.student_id]);
      return ics(`ptm-${id}`, `PTM: ${info.student} with ${info.teacher}`, b.starts_at, b.ends_at, info.venue ?? '', b.event_title);
    });
  }

  // ================================================================ office tools
  /** Bookings list for the office (optionally one teacher), and the child list for booking on behalf. */
  async bookings(a: AuthCtx, id: string, f: { ptmTeacherId?: string; search?: string }) {
    return this.db.tx(a.tenantId, async q => {
      await this.event(q, id);
      return q.many(
        `SELECT b.id, b.status, b.source, sl.starts_at AS "startsAt", st.full_name AS teacher, s.full_name AS student, s.gr_no AS "grNo",
                c.name || '-' || sec.name AS "classSection", g.full_name AS guardian, g.mobile, b.cancel_reason AS "cancelReason"
           FROM ptm_booking b JOIN ptm_slot sl ON sl.id = b.slot_id JOIN ptm_teacher pt ON pt.id = b.ptm_teacher_id JOIN staff st ON st.id = pt.staff_id
           JOIN student s ON s.id = b.student_id JOIN guardian g ON g.id = b.guardian_id
           LEFT JOIN enrolment en ON en.student_id = s.id AND en.status = 'active' LEFT JOIN section sec ON sec.id = en.section_id LEFT JOIN school_class c ON c.id = sec.class_id
          WHERE b.event_id = $1 AND ($2::uuid IS NULL OR b.ptm_teacher_id = $2)
            AND ($3::text IS NULL OR s.full_name ILIKE '%' || $3 || '%' OR s.gr_no ILIKE '%' || $3 || '%' OR g.full_name ILIKE '%' || $3 || '%')
          ORDER BY sl.starts_at, st.full_name LIMIT 500`, [id, f.ptmTeacherId ?? null, f.search?.trim() || null]);
    });
  }

  /** Students of the day with their teachers and free slots, for the office to book (walk-ins, phone calls). */
  async studentSlots(a: AuthCtx, id: string, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      await this.event(q, id);
      const st = await q.one(
        `SELECT s.id, s.full_name AS name, c.name || '-' || sec.name AS "classSection", sec.id AS "sectionId" FROM student s
           JOIN enrolment en ON en.student_id = s.id AND en.status = 'active' JOIN section sec ON sec.id = en.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE s.id = $1 AND sec.id IN (SELECT section_id FROM ptm_event_section WHERE event_id = $2)`, [studentId, id]);
      if (!st) throw Errors.notFound('Student on this PTM day');
      const guardians = await q.many(
        `SELECT g.id, g.full_name AS name, g.mobile, sg.relationship FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id
          WHERE sg.student_id = $1 AND sg.access_status = 'active' ORDER BY sg.contact_priority`, [studentId]);
      const teachers = await q.many(
        `SELECT pt.id, s2.full_name AS name, ${ROLE_IN('pt.staff_id', '$2::uuid')} AS role,
                (SELECT json_build_object('id', b.id, 'startsAt', sl.starts_at, 'status', b.status) FROM ptm_booking b JOIN ptm_slot sl ON sl.id = b.slot_id
                  WHERE b.ptm_teacher_id = pt.id AND b.student_id = $3 AND b.${LIVE}) AS booking,
                (SELECT json_agg(json_build_object('id', sl.id, 'startsAt', sl.starts_at) ORDER BY sl.starts_at) FROM ptm_slot sl
                  WHERE sl.ptm_teacher_id = pt.id AND NOT sl.blocked AND sl.starts_at > now()
                    AND NOT EXISTS (SELECT 1 FROM ptm_booking x WHERE x.slot_id = sl.id AND x.${LIVE})) AS free
           FROM ptm_teacher pt JOIN staff s2 ON s2.id = pt.staff_id
          WHERE pt.event_id = $1 AND pt.active AND ${TEACHES('pt.staff_id', '$2::uuid')} ORDER BY s2.full_name`, [id, st.sectionId, studentId]);
      delete st.sectionId;
      return { student: st, guardians, teachers };
    });
  }

  async students(a: AuthCtx, id: string, search?: string) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT s.id, s.full_name AS name, s.gr_no AS "grNo", c.name || '-' || sec.name AS "classSection",
              (SELECT count(*)::int FROM ptm_booking b WHERE b.event_id = $1 AND b.student_id = s.id AND b.${LIVE}) AS booked,
              (SELECT count(*)::int FROM (${PAIRS('$1::uuid')}) p WHERE p.student_id = s.id) AS teachers
         FROM ptm_event_section es JOIN enrolment en ON en.section_id = es.section_id AND en.status = 'active' JOIN student s ON s.id = en.student_id
         JOIN section sec ON sec.id = es.section_id JOIN school_class c ON c.id = sec.class_id
        WHERE es.event_id = $1 AND ($2::text IS NULL OR s.full_name ILIKE '%' || $2 || '%' OR s.gr_no ILIKE '%' || $2 || '%')
        ORDER BY c.sort_order, sec.name, s.full_name LIMIT 300`, [id, search?.trim() || null]));
  }

  /** Reminds guardians who have not booked every teacher yet (also sent automatically a day before booking closes). */
  async remindUnbooked(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id);
      if (e.status !== 'published' || Date.now() >= Date.parse(e.booking_closes_at)) throw new ApiError(409, 'BOOKING_CLOSED', 'Booking closed', 'Reminders can be sent while booking is open.');
      const n = await this.sendUnbookedReminder(q, a.tenantId, e, a.timezone, `manual:${todayIn(a.timezone)}`);
      await audit(q, actor(a), 'ptm.reminded', 'ptm_event', id, undefined, { guardians: n });
      return { guardians: n };
    });
  }

  private async sendUnbookedReminder(q: Q, tenantId: string, e: any, tz: string, key: string) {
    const rows = await q.many<{ guardian_id: string }>(
      `SELECT DISTINCT sg.guardian_id FROM (${PAIRS('$1::uuid')}) p JOIN student_guardian sg ON sg.student_id = p.student_id AND sg.access_status = 'active'
        WHERE NOT EXISTS (SELECT 1 FROM ptm_booking b WHERE b.ptm_teacher_id = p.ptm_teacher_id AND b.student_id = p.student_id AND b.${LIVE})`, [e.id]);
    if (!rows.length) return 0;
    const closes = new Date(e.booking_closes_at).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
    await this.notifications.notify(q, tenantId, {
      event: 'PTM_BOOKING_REMINDER', dedupeKey: `ptm:${e.id}:unbooked:${key}`, toGuardians: rows.map(r => r.guardian_id), link: `/ptm/${e.id}`,
      title: `Book your PTM times: ${fmtDay(this.dateOf(e))}`, body: `Some of your child's teachers are not booked yet. Booking closes ${closes}.`,
    });
    return rows.length;
  }

  /** Per-teacher numbers, students with no booking, and comments; CSV for the office. */
  async report(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const e = await this.event(q, id);
      const teachers = await q.many(
        `SELECT st.full_name AS teacher, pt.venue,
                (SELECT count(*)::int FROM (${PAIRS('$1::uuid')}) p WHERE p.ptm_teacher_id = pt.id) AS students,
                count(b.id) FILTER (WHERE b.status <> 'cancelled')::int AS booked,
                count(b.id) FILTER (WHERE b.status = 'attended')::int AS attended,
                count(b.id) FILTER (WHERE b.status = 'no_show')::int AS "noShow",
                count(b.id) FILTER (WHERE b.status = 'booked')::int AS "notMarked",
                count(b.id) FILTER (WHERE b.notes_shared IS NOT NULL OR b.action_points IS NOT NULL)::int AS "notesShared",
                round(avg(f.rating), 1) AS rating, count(f.rating)::int AS ratings
           FROM ptm_teacher pt JOIN staff st ON st.id = pt.staff_id LEFT JOIN ptm_booking b ON b.ptm_teacher_id = pt.id LEFT JOIN ptm_feedback f ON f.booking_id = b.id
          WHERE pt.event_id = $1 AND pt.active GROUP BY pt.id, st.full_name ORDER BY st.full_name`, [id]);
      const notBooked = await q.many(
        `SELECT s.full_name AS student, s.gr_no AS "grNo", c.name || '-' || sec.name AS "classSection",
                (SELECT g.full_name FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = s.id AND sg.access_status = 'active' ORDER BY sg.contact_priority LIMIT 1) AS guardian,
                (SELECT g.mobile FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = s.id AND sg.access_status = 'active' ORDER BY sg.contact_priority LIMIT 1) AS mobile,
                count(*)::int AS "teachersMissing"
           FROM (${PAIRS('$1::uuid')}) p JOIN student s ON s.id = p.student_id JOIN section sec ON sec.id = p.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE NOT EXISTS (SELECT 1 FROM ptm_booking b WHERE b.ptm_teacher_id = p.ptm_teacher_id AND b.student_id = p.student_id AND b.${LIVE})
          GROUP BY s.id, c.sort_order, c.name, sec.name ORDER BY c.sort_order, sec.name, s.full_name`, [id]);
      const comments = await q.many(
        `SELECT f.rating, f.comment, st.full_name AS teacher, f.created_at AS "createdAt" FROM ptm_feedback f JOIN ptm_booking b ON b.id = f.booking_id
           JOIN ptm_teacher pt ON pt.id = b.ptm_teacher_id JOIN staff st ON st.id = pt.staff_id
          WHERE b.event_id = $1 AND f.comment IS NOT NULL ORDER BY f.created_at DESC LIMIT 200`, [id]);
      return { title: e.title, eventDate: this.dateOf(e), teachers, notBooked, comments };
    });
  }

  async reportCsv(a: AuthCtx, id: string) {
    const r = await this.report(a, id);
    return csv(['Teacher', 'Room', 'Students', 'Booked', 'Attended', 'No-show', 'Not marked', 'Notes shared', 'Average rating', 'Ratings'],
      r.teachers.map((t: any) => [t.teacher, t.venue, t.students, t.booked, t.attended, t.noShow, t.notMarked, t.notesShared, t.rating, t.ratings]));
  }

  /** Printable schedule for a teacher's door (the teacher's own, or any for the office). */
  async schedulePdf(a: AuthCtx, ptmTeacherId: string) {
    const d = await this.db.tx(a.tenantId, async q => {
      const pt = await q.one(
        `SELECT pt.*, st.full_name AS teacher, ev.title, ev.event_date, (SELECT name FROM tenant WHERE id = pt.tenant_id) AS school
           FROM ptm_teacher pt JOIN staff st ON st.id = pt.staff_id JOIN ptm_event ev ON ev.id = pt.event_id WHERE pt.id = $1`, [ptmTeacherId]);
      if (!pt || (pt.staff_id !== a.staffId && !a.perms['ptm.manage'])) throw Errors.notFound('Schedule');
      const rows = await q.many(
        `SELECT sl.starts_at, sl.blocked, s.full_name AS student, c.name || '-' || sec.name AS cls, g.full_name AS guardian, g.mobile, b.status
           FROM ptm_slot sl LEFT JOIN ptm_booking b ON b.slot_id = sl.id AND b.${LIVE} LEFT JOIN student s ON s.id = b.student_id LEFT JOIN guardian g ON g.id = b.guardian_id
           LEFT JOIN enrolment en ON en.student_id = s.id AND en.status = 'active' LEFT JOIN section sec ON sec.id = en.section_id LEFT JOIN school_class c ON c.id = sec.class_id
          WHERE sl.ptm_teacher_id = $1 ORDER BY sl.starts_at`, [ptmTeacherId]);
      return { pt, rows };
    });
    return tablePdf({
      school: d.pt.school, title: `PTM schedule — ${d.pt.teacher}`,
      subtitle: `${d.pt.title} · ${fmtDay(this.dateOf(d.pt))}${d.pt.venue ? ` · ${d.pt.venue}` : ''}`,
      columns: [{ label: 'Time', width: 1 }, { label: 'Student', width: 3 }, { label: 'Class', width: 1.4 }, { label: 'Guardian', width: 2.6 }, { label: 'Mobile', width: 2 }, { label: 'Attended', width: 1.2 }],
      rows: d.rows.map(r => [fmtTime(r.starts_at, a.timezone), r.blocked ? '— not available —' : r.student ?? '', r.cls ?? '', r.guardian ?? '', r.mobile ?? '',
        r.status === 'attended' ? 'Yes' : r.status === 'no_show' ? 'No-show' : '']),
    });
  }

  // ================================================================ scheduler and dashboard
  /** Per tick: reminders (booking closing, 24 h and 1 h before meetings) and closing finished days. */
  async tick(q: Q, tenantId: string, tz: string) {
    let reminded = 0, completed = 0;
    for (const e of await q.many(`SELECT * FROM ptm_event WHERE status = 'published' AND booking_closes_at > now() AND booking_closes_at <= now() + interval '24 hours' AND booking_opens_at <= now()`)) {
      reminded += await this.sendUnbookedReminder(q, tenantId, e, tz, 'auto');
    }
    for (const [label, from, to] of [['24h', 23 * 60, 24 * 60], ['1h', 45, 60]] as const) {
      const rows = await q.many(
        `SELECT b.id, b.guardian_id, b.event_id, sl.starts_at, st.full_name AS teacher, s.full_name AS student, pt.venue, pt.delay_minutes
           FROM ptm_booking b JOIN ptm_slot sl ON sl.id = b.slot_id JOIN ptm_teacher pt ON pt.id = b.ptm_teacher_id JOIN staff st ON st.id = pt.staff_id
           JOIN student s ON s.id = b.student_id JOIN ptm_event ev ON ev.id = b.event_id
          WHERE b.status = 'booked' AND ev.status = 'published' AND sl.starts_at > now() + ($1 || ' minutes')::interval AND sl.starts_at <= now() + ($2 || ' minutes')::interval`,
        [String(from), String(to)]);
      for (const r of rows) {
        await this.notifications.notify(q, tenantId, {
          event: 'PTM_REMINDER', dedupeKey: `ptm:${r.id}:${label}`, toGuardians: [r.guardian_id], link: `/ptm/${r.event_id}`,
          title: `PTM ${label === '1h' ? 'in an hour' : 'tomorrow'}: ${r.student} with ${r.teacher}`,
          body: `${fmtTime(r.starts_at, tz)}${r.venue ? ` · ${r.venue}` : ''}${r.delay_minutes ? ` (running about ${r.delay_minutes} min late)` : ''}`,
        });
        reminded++;
      }
    }
    for (const e of await q.many(`SELECT * FROM ptm_event WHERE status = 'published' AND event_date <= current_date`)) {
      if (Date.now() > this.endOf(e, tz).getTime() + 2 * 3600000) {
        await q.exec(`UPDATE ptm_event SET status = 'completed', updated_at = now() WHERE id = $1`, [e.id]);
        completed++;
      }
    }
    return { reminded, completed };
  }

  async dashboardTiles(q: Q, a: AuthCtx) {
    if (a.perms['ptm.book'] && a.guardianId) {
      const r = await q.one<{ id: string; missing: number }>(
        `SELECT ev.id, (SELECT count(*)::int FROM (${PAIRS('ev.id')}) p
                         WHERE p.student_id IN (SELECT student_id FROM student_guardian WHERE guardian_id = $1 AND access_status = 'active')
                           AND NOT EXISTS (SELECT 1 FROM ptm_booking b WHERE b.ptm_teacher_id = p.ptm_teacher_id AND b.student_id = p.student_id AND b.${LIVE})) AS missing
           FROM ptm_event ev WHERE ev.status = 'published' AND now() >= ev.booking_opens_at AND now() < ev.booking_closes_at ORDER BY ev.event_date LIMIT 1`, [a.guardianId]);
      return r && r.missing ? [{ key: 'ptmBook', label: 'PTM meetings to book', value: r.missing, link: `/ptm/${r.id}` }] : [];
    }
    if (a.perms['ptm.conduct'] && a.staffId) {
      const r = await q.one<{ id: string; event_date: string; n: number }>(
        `SELECT ev.id, ev.event_date::text, (SELECT count(*)::int FROM ptm_booking b WHERE b.ptm_teacher_id = pt.id AND b.${LIVE}) AS n
           FROM ptm_event ev JOIN ptm_teacher pt ON pt.event_id = ev.id AND pt.staff_id = $1 AND pt.active
          WHERE ev.status = 'published' ORDER BY ev.event_date LIMIT 1`, [a.staffId]);
      return r ? [{ key: 'ptmMine', label: 'PTM meetings booked', value: r.n, sub: fmtDay(r.event_date), link: `/ptm/${r.id}` }] : [];
    }
    if (a.perms['ptm.manage']) {
      const r = await q.one<{ id: string; event_date: string; booked: number; pairs: number }>(
        `SELECT ev.id, ev.event_date::text, (SELECT count(*)::int FROM ptm_booking b WHERE b.event_id = ev.id AND b.${LIVE}) AS booked,
                (SELECT count(*)::int FROM (${PAIRS('ev.id')}) p) AS pairs
           FROM ptm_event ev WHERE ev.status = 'published' ORDER BY ev.event_date LIMIT 1`);
      return r ? [{ key: 'ptmDay', label: 'PTM day bookings', value: `${r.booked} / ${r.pairs}`, sub: fmtDay(r.event_date), link: `/ptm/${r.id}` }] : [];
    }
    return [];
  }
}
