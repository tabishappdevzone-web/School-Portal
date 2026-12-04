import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { addDays, assertStudent, dowOf, isWorkingDay, teacherSectionIds } from '../common/academic-scope';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { localParts, NotificationsService } from '../notifications/notifications.service';

const fmt = (d: string | Date, tz: string) => new Date(d).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

/** iCalendar file for "Add to calendar" (FR-APT-05, Appendix E.14). */
export function ics(uid: string, title: string, start: string | Date, end: string | Date, location: string, description = '') {
  const z = (d: string | Date) => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s: string) => s.replace(/[\\,;]/g, m => '\\' + m).replace(/\n/g, '\\n');
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//School Portal//EN', 'BEGIN:VEVENT', `UID:${uid}@schoolportal`, `DTSTAMP:${z(new Date())}`,
    `DTSTART:${z(start)}`, `DTEND:${z(end)}`, `SUMMARY:${esc(title)}`, `LOCATION:${esc(location)}`, `DESCRIPTION:${esc(description)}`,
    'BEGIN:VALARM', 'TRIGGER:-PT1H', 'ACTION:DISPLAY', 'DESCRIPTION:Reminder', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}

/** Converts a school-local date + HH:MM to a UTC instant (Pakistan has no DST; works for fixed-offset zones). */
export function localToUtc(date: string, hm: string, tz: string): Date {
  const guess = new Date(`${date}T${hm}:00Z`);
  const lp = localParts(tz, guess);
  const diffMin = (Date.parse(`${lp.date}T${lp.hm}:00Z`) - guess.getTime()) / 60000;
  return new Date(guess.getTime() - diffMin * 60000);
}

@Injectable()
export class MeetingsService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------- meetings
  async createMeeting(a: AuthCtx, b: {
    title: string; purpose: string; startsAt: string; durationMinutes: number; mode: 'in_person' | 'online'; venue?: string | null;
    guardianIds?: string[]; studentIds?: string[]; sectionId?: string | null; classId?: string | null; relatedStudentId?: string | null;
  }) {
    if (Date.parse(b.startsAt) < Date.now()) throw Errors.field('startsAt', 'Choose a future date and time');
    if (b.mode === 'in_person' && !b.venue?.trim()) throw Errors.field('venue', 'Enter the venue', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      const scope = a.perms['meetings.manage'];
      const mine = scope === 'assigned' ? await teacherSectionIds(q, a.staffId) : null;
      if (mine) {
        if (b.classId) throw Errors.forbidden('Teachers can invite guardians of their own sections only.');
        if (b.sectionId && !mine.includes(b.sectionId)) throw Errors.forbidden('This section is not assigned to you.');
      }
      const studentIds = new Set<string>(b.studentIds ?? []);
      if (b.relatedStudentId) studentIds.add(b.relatedStudentId);
      if (b.sectionId || b.classId) {
        (await q.many<{ student_id: string }>(
          `SELECT e.student_id FROM enrolment e JOIN section s ON s.id = e.section_id WHERE e.status = 'active' AND ($1::uuid IS NULL OR s.id = $1) AND ($2::uuid IS NULL OR s.class_id = $2)`,
          [b.sectionId ?? null, b.classId ?? null])).forEach(r => studentIds.add(r.student_id));
      }
      if (mine) {
        for (const s of studentIds) {
          const e = await q.one(`SELECT section_id FROM enrolment WHERE student_id = $1 AND status = 'active'`, [s]);
          if (!e || !mine.includes(e.section_id)) throw Errors.forbidden('One of the students is not in your sections.');
        }
      }
      const guardians = new Set<string>(b.guardianIds ?? []);
      if (studentIds.size) {
        (await q.many<{ guardian_id: string }>(`SELECT DISTINCT guardian_id FROM student_guardian WHERE student_id = ANY($1) AND access_status = 'active'`, [[...studentIds]]))
          .forEach(r => guardians.add(r.guardian_id));
      }
      if (!guardians.size) throw Errors.field('studentIds', 'Choose at least one guardian, student, section or class', 'REQUIRED');
      const ends = new Date(Date.parse(b.startsAt) + b.durationMinutes * 60000).toISOString();
      const m = await q.one(
        `INSERT INTO meeting_invitation (tenant_id, organiser_id, title, purpose, starts_at, ends_at, mode, venue, related_student_id, section_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [a.tenantId, a.userId, b.title, b.purpose, b.startsAt, ends, b.mode, b.venue?.trim() || (b.mode === 'online' ? 'Online — link shared before the meeting' : null),
          b.relatedStudentId ?? null, b.sectionId ?? null]);
      for (const g of guardians) await q.exec(`INSERT INTO meeting_invitee (meeting_id, guardian_id, tenant_id) VALUES ($1,$2,$3)`, [m.id, g, a.tenantId]);
      const when = fmt(b.startsAt, a.timezone);
      await this.notifications.notify(q, a.tenantId, {
        event: 'MEETING_INVITATION', dedupeKey: `meeting:${m.id}:new`, toGuardians: [...guardians],
        title: `Meeting: ${b.title}`, body: `${when} · ${b.mode === 'online' ? 'Online' : b.venue}. Please respond in the portal.`, link: '/meetings',
      });
      await audit(q, actor(a), 'meeting.created', 'meeting_invitation', m.id, undefined, { ...b, invitees: guardians.size });
      return { id: m.id, invitees: guardians.size };
    });
  }

  async listMeetings(a: AuthCtx, f: { when: 'upcoming' | 'past' }) {
    return this.db.tx(a.tenantId, async q => {
      const asGuardian = !!a.guardianId && !a.perms['meetings.manage'] || a.role === 'parent';
      const rows = await q.many(
        `SELECT m.id, m.title, m.purpose, m.starts_at AS "startsAt", m.ends_at AS "endsAt", m.mode, m.venue, m.status, m.previous_starts_at AS "previousStartsAt",
                m.cancel_reason AS "cancelReason", u.full_name AS "organiser", m.organiser_id = $1 AS "isOrganiser", s.full_name AS "relatedStudent",
                ${asGuardian ? `mi.response, mi.response_note AS "responseNote", m.notes_shared AS "notesShared"` :
                  `m.notes_staff AS "notesStaff", m.notes_shared AS "notesShared",
                   (SELECT json_build_object('total', count(*), 'attend', count(*) FILTER (WHERE response = 'attend'), 'cannot', count(*) FILTER (WHERE response = 'cannot'),
                      'otherTime', count(*) FILTER (WHERE response = 'other_time'), 'pending', count(*) FILTER (WHERE response = 'pending'))
                      FROM meeting_invitee x WHERE x.meeting_id = m.id) AS responses`}
           FROM meeting_invitation m JOIN app_user u ON u.id = m.organiser_id LEFT JOIN student s ON s.id = m.related_student_id
           ${asGuardian ? 'JOIN meeting_invitee mi ON mi.meeting_id = m.id AND mi.guardian_id = $2' : ''}
          WHERE ${asGuardian ? 'true' : `(m.organiser_id = $1 OR $3)`} AND (CASE WHEN $4 = 'upcoming' THEN m.ends_at >= now() ELSE m.ends_at < now() END)
            AND ${asGuardian ? '$3::boolean IS NOT NULL' : '$2::uuid IS NOT NULL'}
          ORDER BY m.starts_at ${f.when === 'upcoming' ? 'ASC' : 'DESC'} LIMIT 200`,
        [a.userId, a.guardianId ?? '00000000-0000-0000-0000-000000000000', a.perms['meetings.manage'] === 'school', f.when]);
      return rows;
    });
  }

  async meetingDetail(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const m = await q.one(`SELECT * FROM meeting_invitation WHERE id = $1`, [id]);
      if (!m) throw Errors.notFound('Meeting');
      if (m.organiser_id !== a.userId && a.perms['meetings.manage'] !== 'school') throw Errors.notFound('Meeting');
      const invitees = await q.many(
        `SELECT g.id AS "guardianId", g.full_name AS "guardianName", g.mobile, mi.response, mi.response_note AS "responseNote", mi.responded_at AS "respondedAt",
                (SELECT string_agg(s.full_name, ', ') FROM student_guardian sg JOIN student s ON s.id = sg.student_id WHERE sg.guardian_id = g.id AND sg.access_status = 'active') AS children
           FROM meeting_invitee mi JOIN guardian g ON g.id = mi.guardian_id WHERE mi.meeting_id = $1 ORDER BY mi.response, g.full_name`, [id]);
      return { id, title: m.title, startsAt: m.starts_at, endsAt: m.ends_at, status: m.status, notesStaff: m.notes_staff, notesShared: m.notes_shared, invitees };
    });
  }

  /** Change time/venue, cancel, or record notes and outcome (FR-MTG-04/05). */
  async updateMeeting(a: AuthCtx, id: string, b: { startsAt?: string; durationMinutes?: number; venue?: string; cancel?: boolean; reason?: string; notesStaff?: string | null; notesShared?: string | null; held?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const m = await q.one(`SELECT * FROM meeting_invitation WHERE id = $1 FOR UPDATE`, [id]);
      if (!m) throw Errors.notFound('Meeting');
      if (m.organiser_id !== a.userId && a.perms['meetings.manage'] !== 'school') throw Errors.forbidden('Only the organiser can change this meeting.');
      if (m.status === 'cancelled') throw Errors.conflict('This meeting was cancelled.');
      const guardians = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM meeting_invitee WHERE meeting_id = $1`, [id])).map(r => r.guardian_id);
      if (b.cancel) {
        if (!b.reason?.trim()) throw Errors.field('reason', 'Give a reason', 'REQUIRED');
        await q.exec(`UPDATE meeting_invitation SET status = 'cancelled', cancel_reason = $2 WHERE id = $1`, [id, b.reason]);
        await this.notifications.notify(q, a.tenantId, { event: 'MEETING_CHANGED', dedupeKey: `meeting:${id}:cancel`, toGuardians: guardians,
          title: `Meeting cancelled: ${m.title}`, body: `The meeting on ${fmt(m.starts_at, a.timezone)} is cancelled. ${b.reason}`, link: '/meetings' });
      } else if (b.startsAt || b.venue || b.durationMinutes) {
        const starts = b.startsAt ?? m.starts_at;
        if (b.startsAt && Date.parse(b.startsAt) < Date.now()) throw Errors.field('startsAt', 'Choose a future date and time');
        const dur = b.durationMinutes ?? Math.round((Date.parse(m.ends_at) - Date.parse(m.starts_at)) / 60000);
        await q.exec(`UPDATE meeting_invitation SET starts_at = $2, ends_at = $3, venue = COALESCE($4, venue), status = 'changed',
                        previous_starts_at = CASE WHEN $2::timestamptz <> starts_at THEN starts_at ELSE previous_starts_at END WHERE id = $1`,
          [id, starts, new Date(Date.parse(starts) + dur * 60000).toISOString(), b.venue ?? null]);
        await q.exec(`UPDATE meeting_invitee SET response = 'pending', responded_at = NULL WHERE meeting_id = $1 AND $2`, [id, !!b.startsAt]);
        await this.notifications.notify(q, a.tenantId, { event: 'MEETING_CHANGED', dedupeKey: `meeting:${id}:change:${Date.now()}`, toGuardians: guardians,
          title: `Meeting changed: ${m.title}`, body: `New time: ${fmt(starts, a.timezone)}${b.venue ? ` · ${b.venue}` : ''} (was ${fmt(m.starts_at, a.timezone)}).`, link: '/meetings' });
      }
      if (b.notesStaff !== undefined || b.notesShared !== undefined || b.held) {
        await q.exec(`UPDATE meeting_invitation SET notes_staff = CASE WHEN $2::boolean THEN $3 ELSE notes_staff END,
                        notes_shared = CASE WHEN $4::boolean THEN $5 ELSE notes_shared END, status = CASE WHEN $6 THEN 'held' ELSE status END WHERE id = $1`,
          [id, b.notesStaff !== undefined, b.notesStaff ?? null, b.notesShared !== undefined, b.notesShared ?? null, !!b.held]);
      }
      await audit(q, actor(a), b.cancel ? 'meeting.cancelled' : 'meeting.updated', 'meeting_invitation', id, { startsAt: m.starts_at, status: m.status }, b);
      return { id };
    });
  }

  async respond(a: AuthCtx, id: string, b: { response: 'attend' | 'cannot' | 'other_time'; note?: string | null }) {
    if (!a.guardianId) throw Errors.forbidden('Only invited guardians respond.');
    return this.db.tx(a.tenantId, async q => {
      const m = await q.one(`SELECT m.status, m.ends_at, m.title, m.organiser_id FROM meeting_invitation m JOIN meeting_invitee mi ON mi.meeting_id = m.id AND mi.guardian_id = $2 WHERE m.id = $1`, [id, a.guardianId]);
      if (!m) throw Errors.notFound('Meeting');
      if (m.status === 'cancelled' || Date.parse(m.ends_at) < Date.now()) throw Errors.conflict('This meeting can no longer be answered.');
      await q.exec(`UPDATE meeting_invitee SET response = $3, response_note = $4, responded_at = now() WHERE meeting_id = $1 AND guardian_id = $2`, [id, a.guardianId, b.response, b.note ?? null]);
      await this.notifications.notify(q, a.tenantId, { event: 'MEETING_RESPONSE', dedupeKey: `meeting:${id}:resp:${a.guardianId}:${b.response}`, toUsers: [m.organiser_id],
        title: `Response: ${m.title}`, body: `${b.response === 'attend' ? 'Will attend' : b.response === 'cannot' ? 'Cannot attend' : 'Asked for another time'}${b.note ? ` — ${b.note}` : ''}`, link: '/meetings' });
      return { id, response: b.response };
    });
  }

  async meetingIcs(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const m = await q.one(
        `SELECT m.* FROM meeting_invitation m WHERE m.id = $1 AND (m.organiser_id = $2 OR EXISTS (SELECT 1 FROM meeting_invitee mi WHERE mi.meeting_id = m.id AND mi.guardian_id = $3))`,
        [id, a.userId, a.guardianId ?? '00000000-0000-0000-0000-000000000000']);
      if (!m) throw Errors.notFound('Meeting');
      return ics(`meeting-${id}`, m.title, m.starts_at, m.ends_at, m.venue ?? '', m.purpose);
    });
  }

  // ---------------------------------------------------------- appointments
  /** Weekly availability → slots for the next 30 days, skipping holidays and blocked dates (FR-APT-01). */
  async setAvailability(a: AuthCtx, b: { rules: { dayOfWeek: number; startTime: string; endTime: string; slotMinutes: number; maxPerDay?: number | null }[]; blockedDates?: string[] }) {
    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      await q.exec(`UPDATE appointment_availability SET valid_to = $2::date - 1 WHERE host_user_id = $1 AND valid_to IS NULL AND valid_from < $2`, [a.userId, today]);
      await q.exec(`DELETE FROM appointment_availability WHERE host_user_id = $1 AND valid_from >= $2`, [a.userId, today]);
      for (const r of b.rules) {
        if (r.endTime <= r.startTime) throw Errors.field('rules', 'Each time window must end after it starts');
        await q.exec(`INSERT INTO appointment_availability (tenant_id, host_user_id, day_of_week, start_time, end_time, slot_minutes, max_per_day, valid_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [a.tenantId, a.userId, r.dayOfWeek, r.startTime, r.endTime, r.slotMinutes, r.maxPerDay ?? null, today]);
      }
      // Remove future free slots, keep any slot with a live request.
      await q.exec(`DELETE FROM appointment_slot sl WHERE sl.host_user_id = $1 AND lower(sl.during) > now()
                      AND NOT EXISTS (SELECT 1 FROM appointment_request r WHERE (r.slot_id = sl.id OR r.proposed_slot_id = sl.id))`, [a.userId]);
      const blocked = new Set(b.blockedDates ?? []);
      let created = 0;
      for (let i = 0; i <= 30; i++) {
        const d = addDays(today, i);
        if (blocked.has(d)) continue;
        if (await q.one(`SELECT 1 FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on AND campus_id IS NULL`, [d])) continue;
        for (const r of b.rules.filter(x => x.dayOfWeek === dowOf(d))) {
          let t = localToUtc(d, r.startTime, a.timezone).getTime();
          const end = localToUtc(d, r.endTime, a.timezone).getTime();
          while (t + r.slotMinutes * 60000 <= end) {
            const from = new Date(t).toISOString(), to = new Date(t + r.slotMinutes * 60000).toISOString();
            if (t > Date.now()) {
              const n = await q.exec(
                `INSERT INTO appointment_slot (tenant_id, host_user_id, during) SELECT $1, $2, tstzrange($3, $4)
                  WHERE NOT EXISTS (SELECT 1 FROM appointment_slot x WHERE x.host_user_id = $2 AND x.during && tstzrange($3, $4))`, [a.tenantId, a.userId, from, to]);
              created += n;
            }
            t += r.slotMinutes * 60000;
          }
        }
      }
      for (const d of blocked) {
        await q.exec(`UPDATE appointment_slot SET is_blocked = true, block_reason = 'Blocked date' WHERE host_user_id = $1 AND lower(during)::date = $2`, [a.userId, d]);
      }
      await audit(q, actor(a), 'appointments.availability_set', 'app_user', a.userId, undefined, { ...b, slotsCreated: created });
      return { slotsCreated: created };
    });
  }

  async getAvailability(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT day_of_week AS "dayOfWeek", to_char(start_time,'HH24:MI') AS "startTime", to_char(end_time,'HH24:MI') AS "endTime", slot_minutes AS "slotMinutes", max_per_day AS "maxPerDay"
         FROM appointment_availability WHERE host_user_id = $1 AND valid_to IS NULL ORDER BY day_of_week, start_time`, [a.userId]));
  }

  /** People guardians can book (those with availability): Principal, or delegated Admin. */
  hosts(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT DISTINCT u.id, u.full_name AS "fullName",
              (SELECT string_agg(r.name, ', ') FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = u.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)) AS roles
         FROM appointment_availability av JOIN app_user u ON u.id = av.host_user_id WHERE av.valid_to IS NULL AND u.status = 'active'`));
  }

  /** Free slots, next 30 days, respecting lead time (1 working day) and max per day (FR-APT-02/03). */
  async freeSlots(a: AuthCtx, hostId: string) {
    return this.db.tx(a.tenantId, async q => {
      let lead = addDays(todayIn(a.timezone), 1);
      for (let i = 0; i < 7 && !(await isWorkingDay(q, a.tenantId, lead)); i++) lead = addDays(lead, 1);
      const leadUtc = localToUtc(lead, '00:00', a.timezone);
      const rows = await q.many(
        `SELECT sl.id, lower(sl.during) AS "startsAt", upper(sl.during) AS "endsAt"
           FROM appointment_slot sl
          WHERE sl.host_user_id = $1 AND NOT sl.is_blocked AND lower(sl.during) >= $2 AND lower(sl.during) < now() + interval '31 days'
            AND NOT EXISTS (SELECT 1 FROM appointment_request r WHERE (r.slot_id = sl.id AND r.status IN ('pending','approved','reschedule_proposed'))
                                                                  OR (r.proposed_slot_id = sl.id AND r.status = 'reschedule_proposed'))
            AND NOT EXISTS (
              SELECT 1 FROM appointment_availability av
               WHERE av.host_user_id = sl.host_user_id AND av.valid_to IS NULL AND av.max_per_day IS NOT NULL
                 AND (SELECT count(*) FROM appointment_request r JOIN appointment_slot s2 ON s2.id = r.slot_id
                       WHERE s2.host_user_id = sl.host_user_id AND lower(s2.during)::date = lower(sl.during)::date AND r.status IN ('pending','approved')) >= av.max_per_day
                 AND av.day_of_week = EXTRACT(ISODOW FROM lower(sl.during)))
          ORDER BY lower(sl.during)`, [hostId, leadUtc]);
      return rows;
    });
  }

  async requestAppointment(a: AuthCtx, b: { slotId: string; studentId: string; purposeCategory: string; purposeText: string; mode: 'in_person' | 'online' }) {
    if (!a.guardianId) throw Errors.forbidden('Only guardians can book appointments.');
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, b.studentId, 'appointments.book');
      const free = (await this.freeSlots(a, (await q.one(`SELECT host_user_id FROM appointment_slot WHERE id = $1`, [b.slotId]))?.host_user_id ?? a.userId))
        .some(s => s.id === b.slotId);
      if (!free) throw Errors.conflict('This slot was just booked. Please choose another.');
      await q.exec('SAVEPOINT appt');
      try {
        const r = await q.one(
          `INSERT INTO appointment_request (tenant_id, slot_id, guardian_id, student_id, purpose_category, purpose_text, mode) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [a.tenantId, b.slotId, a.guardianId, b.studentId, b.purposeCategory, b.purposeText, b.mode]);
        await q.exec(`INSERT INTO appointment_event (tenant_id, request_id, action, actor_id, note) VALUES ($1,$2,'requested',$3,$4)`, [a.tenantId, r.id, a.userId, b.purposeCategory]);
        const sl = await q.one(`SELECT host_user_id, lower(during) AS starts FROM appointment_slot WHERE id = $1`, [b.slotId]);
        await this.notifications.notify(q, a.tenantId, { event: 'APPOINTMENT_REQUEST', dedupeKey: `appt:${r.id}:req`, toUsers: [sl.host_user_id],
          title: 'New appointment request', body: `${fmt(sl.starts, a.timezone)} · ${b.purposeCategory}: ${b.purposeText.slice(0, 120)}`, link: '/appointments' });
        await audit(q, actor(a), 'appointment.requested', 'appointment_request', r.id, undefined, b);
        return { id: r.id, status: 'pending' };
      } catch (e: any) {
        if (e?.code === '23505') { await q.exec('ROLLBACK TO SAVEPOINT appt'); throw Errors.conflict('This slot was just booked. Please choose another.'); }
        throw e;
      }
    });
  }

  async listAppointments(a: AuthCtx, f: { status?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const manage = !!a.perms['appointments.manage'];
      return q.many(
        `SELECT r.id, r.status, r.purpose_category AS "purposeCategory", r.purpose_text AS "purposeText", r.mode, r.decision_reason AS "decisionReason",
                lower(sl.during) AS "startsAt", upper(sl.during) AS "endsAt", lower(ps.during) AS "proposedStartsAt", r.proposed_slot_id AS "proposedSlotId",
                g.full_name AS "guardianName", g.mobile AS "guardianMobile", s.full_name AS "studentName", h.full_name AS "hostName", r.created_at AS "createdAt",
                COALESCE((SELECT json_agg(json_build_object('action', e.action, 'by', u.full_name, 'note', e.note, 'at', e.at) ORDER BY e.at)
                   FROM appointment_event e JOIN app_user u ON u.id = e.actor_id WHERE e.request_id = r.id), '[]') AS history
           FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id LEFT JOIN appointment_slot ps ON ps.id = r.proposed_slot_id
           JOIN guardian g ON g.id = r.guardian_id JOIN student s ON s.id = r.student_id JOIN app_user h ON h.id = sl.host_user_id
          WHERE ($1::text IS NULL OR r.status = $1) AND (CASE WHEN $2 THEN (sl.host_user_id = $3 OR $4) ELSE r.guardian_id = $5 END)
          ORDER BY (r.status IN ('pending','reschedule_proposed')) DESC, lower(sl.during) DESC LIMIT 300`,
        [f.status || null, manage, a.userId, a.perms['appointments.manage'] === 'school', a.guardianId ?? '00000000-0000-0000-0000-000000000000']);
    });
  }

  /** FR-APT-04/06: approve, reject (reason), propose another slot, attended / no-show. */
  async decide(a: AuthCtx, id: string, b: { action: 'approve' | 'reject' | 'reschedule' | 'attended' | 'no_show'; reason?: string; proposedSlotId?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(`SELECT r.*, sl.host_user_id, lower(sl.during) AS starts FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id WHERE r.id = $1 FOR UPDATE OF r`, [id]);
      if (!r) throw Errors.notFound('Appointment');
      if (r.host_user_id !== a.userId && a.perms['appointments.manage'] !== 'school') throw Errors.forbidden();
      const allowed: Record<string, string[]> = { approve: ['pending'], reject: ['pending', 'reschedule_proposed'], reschedule: ['pending', 'approved'], attended: ['approved'], no_show: ['approved'] };
      if (!allowed[b.action].includes(r.status)) throw Errors.conflict(`An appointment that is ${r.status.replace('_', ' ')} cannot be marked ${b.action.replace('_', ' ')}.`);
      if (b.action === 'reject' && !b.reason?.trim()) throw Errors.field('reason', 'Give a reason', 'REQUIRED');
      if ((b.action === 'attended' || b.action === 'no_show') && Date.parse(r.starts) > Date.now()) throw Errors.conflict('This appointment has not started yet.');
      const status = { approve: 'approved', reject: 'rejected', reschedule: 'reschedule_proposed', attended: 'attended', no_show: 'no_show' }[b.action];
      if (b.action === 'reschedule') {
        if (!b.proposedSlotId) throw Errors.field('proposedSlotId', 'Choose the new slot', 'REQUIRED');
        const free = (await this.freeSlots(a, r.host_user_id)).some(s => s.id === b.proposedSlotId);
        if (!free) throw Errors.conflict('That slot is no longer free.');
      }
      await q.exec(`UPDATE appointment_request SET status = $2, decision_reason = COALESCE($3, decision_reason), proposed_slot_id = $4, decided_by = $5, decided_at = now() WHERE id = $1`,
        [id, status, b.reason ?? null, b.action === 'reschedule' ? b.proposedSlotId : null, a.userId]);
      await q.exec(`INSERT INTO appointment_event (tenant_id, request_id, action, actor_id, note) VALUES ($1,$2,$3,$4,$5)`,
        [a.tenantId, id, b.action === 'approve' ? 'approved' : b.action === 'reject' ? 'rejected' : b.action === 'reschedule' ? 'reschedule_proposed' : b.action, a.userId, b.reason ?? null]);
      if (['approve', 'reject', 'reschedule'].includes(b.action)) {
        const ps = b.proposedSlotId ? await q.one(`SELECT lower(during) AS s FROM appointment_slot WHERE id = $1`, [b.proposedSlotId]) : null;
        await this.notifications.notify(q, a.tenantId, { event: 'APPOINTMENT_DECISION', dedupeKey: `appt:${id}:${b.action}:${Date.now()}`, toGuardians: [r.guardian_id],
          title: `Appointment ${b.action === 'approve' ? 'approved' : b.action === 'reject' ? 'not approved' : '— new time proposed'}`,
          body: b.action === 'reschedule' ? `New time proposed: ${fmt(ps.s, a.timezone)}. Please accept or decline in the portal.`
            : `${fmt(r.starts, a.timezone)}${b.reason ? ` — ${b.reason}` : ''}`, link: '/appointments' });
      }
      await audit(q, actor(a), `appointment.${status}`, 'appointment_request', id, { status: r.status }, b);
      return { id, status };
    });
  }

  async rescheduleResponse(a: AuthCtx, id: string, accept: boolean) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(`SELECT * FROM appointment_request WHERE id = $1 AND guardian_id = $2 FOR UPDATE`, [id, a.guardianId ?? '00000000-0000-0000-0000-000000000000']);
      if (!r) throw Errors.notFound('Appointment');
      if (r.status !== 'reschedule_proposed') throw Errors.conflict('There is no new time to answer.');
      if (accept) await q.exec(`UPDATE appointment_request SET slot_id = proposed_slot_id, proposed_slot_id = NULL, status = 'approved' WHERE id = $1`, [id]);
      else await q.exec(`UPDATE appointment_request SET proposed_slot_id = NULL, status = 'cancelled' WHERE id = $1`, [id]);
      await q.exec(`INSERT INTO appointment_event (tenant_id, request_id, action, actor_id) VALUES ($1,$2,$3,$4)`, [a.tenantId, id, accept ? 'reschedule_accepted' : 'reschedule_declined', a.userId]);
      const host = await q.one(`SELECT sl.host_user_id FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id WHERE r.id = $1`, [id]);
      await this.notifications.notify(q, a.tenantId, { event: 'APPOINTMENT_DECISION', dedupeKey: `appt:${id}:resched:${accept}`, toUsers: [host.host_user_id],
        title: accept ? 'New appointment time accepted' : 'New appointment time declined', body: 'Open Appointments for details.', link: '/appointments' });
      return { id, status: accept ? 'approved' : 'cancelled' };
    });
  }

  async cancel(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(`SELECT r.*, lower(sl.during) AS starts, sl.host_user_id FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id
                              WHERE r.id = $1 AND r.guardian_id = $2 FOR UPDATE OF r`, [id, a.guardianId ?? '00000000-0000-0000-0000-000000000000']);
      if (!r) throw Errors.notFound('Appointment');
      if (!['pending', 'approved', 'reschedule_proposed'].includes(r.status)) throw Errors.conflict('This appointment can no longer be cancelled.');
      if (Date.parse(r.starts) - Date.now() < 2 * 3600_000) throw Errors.conflict('Appointments can be cancelled up to 2 hours before. Please call the school office.');
      await q.exec(`UPDATE appointment_request SET status = 'cancelled' WHERE id = $1`, [id]);
      await q.exec(`INSERT INTO appointment_event (tenant_id, request_id, action, actor_id) VALUES ($1,$2,'cancelled',$3)`, [a.tenantId, id, a.userId]);
      await this.notifications.notify(q, a.tenantId, { event: 'APPOINTMENT_DECISION', dedupeKey: `appt:${id}:cancel`, toUsers: [r.host_user_id],
        title: 'Appointment cancelled by guardian', body: fmt(r.starts, a.timezone), link: '/appointments' });
      return { id, status: 'cancelled' };
    });
  }

  async appointmentIcs(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(
        `SELECT r.purpose_category, r.purpose_text, r.mode, lower(sl.during) AS s, upper(sl.during) AS e, h.full_name AS host, t.name AS school
           FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id JOIN app_user h ON h.id = sl.host_user_id JOIN tenant t ON t.id = r.tenant_id
          WHERE r.id = $1 AND (r.guardian_id = $2 OR sl.host_user_id = $3)`, [id, a.guardianId ?? '00000000-0000-0000-0000-000000000000', a.userId]);
      if (!r) throw Errors.notFound('Appointment');
      return ics(`appointment-${id}`, `Meeting with ${r.host} (${r.school})`, r.s, r.e, r.mode === 'online' ? 'Online' : r.school, `${r.purpose_category}: ${r.purpose_text}`);
    });
  }
}
