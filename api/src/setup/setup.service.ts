import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

export const DEFAULT_SETTINGS = {
  profile: { address: '', phone: '', email: '', website: '', city: '' },
  branding: { logoFileId: null as string | null, letterheadText: '' },
  numbering: { applicationPrefix: 'APP', grPrefix: 'GR', employeePrefix: 'EMP' },
  calendar: { workingDays: [1, 2, 3, 4, 5, 6], schoolStart: '08:00', schoolEnd: '14:00' },
  admissions: { open: true, requireBform: false },
  accounts: { phone: '', whatsapp: '', hours: 'Mon–Sat 08:00–14:00' },
};

function deepMerge<T>(base: T, patch: any): T {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) return (patch ?? base) as T;
  const out: any = { ...(base as any) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge((base as any)?.[k] ?? {}, v) : v;
  }
  return out;
}

@Injectable()
export class SetupService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ---------------------------------------------------------- school profile
  async getProfile(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const t = await q.one('SELECT id, code, name, timezone, currency, settings FROM tenant WHERE id = $1', [a.tenantId]);
      return { id: t.id, code: t.code, name: t.name, timezone: t.timezone, currency: t.currency, settings: deepMerge(DEFAULT_SETTINGS, t.settings) };
    });
  }

  async updateProfile(a: AuthCtx, body: { name?: string; timezone?: string; settings?: any }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT name, timezone, settings FROM tenant WHERE id = $1 FOR UPDATE', [a.tenantId]);
      const settings = deepMerge(deepMerge(DEFAULT_SETTINGS, old.settings), body.settings ?? {});
      await q.exec('UPDATE tenant SET name = COALESCE($2, name), timezone = COALESCE($3, timezone), settings = $4, updated_at = now() WHERE id = $1',
        [a.tenantId, body.name ?? null, body.timezone ?? null, JSON.stringify(settings)]);
      await audit(q, actor(a), 'school.profile_updated', 'tenant', a.tenantId, old, { name: body.name, timezone: body.timezone, settings });
      return { name: body.name ?? old.name, timezone: body.timezone ?? old.timezone, settings };
    });
  }

  // ---------------------------------------------------------------- campuses
  listCampuses(a: AuthCtx, includeArchived = false) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT c.id, c.name, c.address, c.latitude, c.longitude, c.geofence_m AS "geofenceM", c.archived_at AS "archivedAt",
              (SELECT count(*)::int FROM school_class sc WHERE sc.campus_id = c.id) AS "classCount",
              (SELECT count(*)::int FROM staff s WHERE s.campus_id = c.id AND s.status <> 'left') AS "staffCount"
         FROM campus c WHERE ($1 OR c.archived_at IS NULL) ORDER BY c.name`, [includeArchived]));
  }

  async createCampus(a: AuthCtx, b: { name: string; address?: string; latitude?: number; longitude?: number; geofenceM?: number }) {
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(
        `INSERT INTO campus (tenant_id, name, address, latitude, longitude, geofence_m) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name`,
        [a.tenantId, b.name, b.address ?? null, b.latitude ?? null, b.longitude ?? null, b.geofenceM ?? null]);
      await audit(q, actor(a), 'campus.created', 'campus', row.id, undefined, b);
      return row;
    });
  }

  async updateCampus(a: AuthCtx, id: string, b: { name?: string; address?: string | null; latitude?: number | null; longitude?: number | null; geofenceM?: number | null; archived?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM campus WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Campus');
      if (b.archived) {
        const active = await q.one(`SELECT count(*)::int AS n FROM staff WHERE campus_id = $1 AND status <> 'left'`, [id]);
        if (active.n > 0) throw Errors.conflict('Move or close the staff records of this campus before archiving it.');
      }
      await q.exec(
        `UPDATE campus SET name = COALESCE($2, name), address = CASE WHEN $3::boolean THEN $4 ELSE address END,
                latitude = CASE WHEN $5::boolean THEN $6::numeric ELSE latitude END, longitude = CASE WHEN $5::boolean THEN $7::numeric ELSE longitude END,
                geofence_m = CASE WHEN $8::boolean THEN $9::int ELSE geofence_m END,
                archived_at = CASE WHEN $10::boolean IS NULL THEN archived_at WHEN $10 THEN now() ELSE NULL END, updated_at = now()
          WHERE id = $1`,
        [id, b.name ?? null, b.address !== undefined, b.address ?? null, b.latitude !== undefined || b.longitude !== undefined,
          b.latitude ?? null, b.longitude ?? null, b.geofenceM !== undefined, b.geofenceM ?? null, b.archived ?? null]);
      await audit(q, actor(a), b.archived ? 'campus.archived' : 'campus.updated', 'campus', id, old, b);
      return { id };
    });
  }

  // -------------------------------------------------------- academic sessions
  listSessions(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT id, name, starts_on AS "startsOn", ends_on AS "endsOn", is_active AS "isActive",
              (SELECT count(*)::int FROM section s WHERE s.session_id = academic_session.id) AS "sectionCount"
         FROM academic_session ORDER BY starts_on DESC`));
  }

  async createSession(a: AuthCtx, b: { name: string; startsOn: string; endsOn: string; makeActive?: boolean }) {
    if (b.endsOn <= b.startsOn) throw Errors.field('endsOn', 'End date must be after the start date');
    return this.db.tx(a.tenantId, async q => {
      const overlap = await q.one(
        `SELECT name FROM academic_session WHERE daterange(starts_on, ends_on, '[]') && daterange($1::date, $2::date, '[]') LIMIT 1`,
        [b.startsOn, b.endsOn]);
      if (overlap) throw Errors.conflict(`These dates overlap the session ${overlap.name}.`);
      const row = await q.one(
        `INSERT INTO academic_session (tenant_id, name, starts_on, ends_on) VALUES ($1,$2,$3,$4) RETURNING id, name`,
        [a.tenantId, b.name, b.startsOn, b.endsOn]);
      await audit(q, actor(a), 'session.created', 'academic_session', row.id, undefined, b);
      if (b.makeActive) await this.activateIn(q, a, row.id);
      return row;
    });
  }

  async updateSession(a: AuthCtx, id: string, b: { name?: string; startsOn?: string; endsOn?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM academic_session WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Academic session');
      const starts = b.startsOn ?? old.starts_on, ends = b.endsOn ?? old.ends_on;
      if (ends <= starts) throw Errors.field('endsOn', 'End date must be after the start date');
      const overlap = await q.one(
        `SELECT name FROM academic_session WHERE id <> $3 AND daterange(starts_on, ends_on, '[]') && daterange($1::date, $2::date, '[]') LIMIT 1`,
        [starts, ends, id]);
      if (overlap) throw Errors.conflict(`These dates overlap the session ${overlap.name}.`);
      await q.exec('UPDATE academic_session SET name = COALESCE($2, name), starts_on = $3, ends_on = $4 WHERE id = $1', [id, b.name ?? null, starts, ends]);
      await audit(q, actor(a), 'session.updated', 'academic_session', id, old, b);
      return { id };
    });
  }

  private async activateIn(q: Q, a: AuthCtx, id: string) {
    const prev = await q.one('SELECT id FROM academic_session WHERE is_active');
    await q.exec('UPDATE academic_session SET is_active = false WHERE is_active AND id <> $1', [id]);
    const n = await q.exec('UPDATE academic_session SET is_active = true WHERE id = $1', [id]);
    if (!n) throw Errors.notFound('Academic session');
    await audit(q, actor(a), 'session.activated', 'academic_session', id, { activeSessionId: prev?.id ?? null }, { activeSessionId: id });
  }

  activateSession(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => { await this.activateIn(q, a, id); return { id, isActive: true }; });
  }

  // ----------------------------------------------------------------- classes
  listClasses(a: AuthCtx, campusId?: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT c.id, c.name, c.campus_id AS "campusId", cp.name AS "campusName", c.sort_order AS "sortOrder",
              c.admission_open AS "admissionOpen", c.min_age AS "minAge", c.max_age AS "maxAge",
              c.student_login_enabled AS "studentLoginEnabled",
              (SELECT count(*)::int FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active WHERE s.class_id = c.id) AS "sectionCount"
         FROM school_class c JOIN campus cp ON cp.id = c.campus_id
        WHERE ($1::uuid IS NULL OR c.campus_id = $1) ORDER BY cp.name, c.sort_order, c.name`, [campusId ?? null]));
  }

  async createClass(a: AuthCtx, b: { campusId: string; name: string; sortOrder?: number; admissionOpen?: boolean; minAge?: number; maxAge?: number; studentLoginEnabled?: boolean }) {
    if (b.minAge != null && b.maxAge != null && b.maxAge < b.minAge) throw Errors.field('maxAge', 'Maximum age must not be below minimum age');
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(
        `INSERT INTO school_class (tenant_id, campus_id, name, sort_order, admission_open, min_age, max_age, student_login_enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name`,
        [a.tenantId, b.campusId, b.name, b.sortOrder ?? 0, b.admissionOpen ?? true, b.minAge ?? null, b.maxAge ?? null, b.studentLoginEnabled ?? false]);
      await audit(q, actor(a), 'class.created', 'school_class', row.id, undefined, b);
      return row;
    });
  }

  async updateClass(a: AuthCtx, id: string, b: Record<string, any>) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM school_class WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Class');
      const minAge = b.minAge !== undefined ? b.minAge : old.min_age;
      const maxAge = b.maxAge !== undefined ? b.maxAge : old.max_age;
      if (minAge != null && maxAge != null && maxAge < minAge) throw Errors.field('maxAge', 'Maximum age must not be below minimum age');
      await q.exec(
        `UPDATE school_class SET name = COALESCE($2, name), sort_order = COALESCE($3, sort_order), admission_open = COALESCE($4, admission_open),
                min_age = $5, max_age = $6, student_login_enabled = COALESCE($7, student_login_enabled) WHERE id = $1`,
        [id, b.name ?? null, b.sortOrder ?? null, b.admissionOpen ?? null, minAge, maxAge, b.studentLoginEnabled ?? null]);
      await audit(q, actor(a), 'class.updated', 'school_class', id, old, b);
      return { id };
    });
  }

  // ---------------------------------------------------------------- sections
  async listSections(a: AuthCtx, f: { sessionId?: string; classId?: string; campusId?: string }) {
    const assignedOnly = a.perms['school.view'] === 'assigned';
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT s.id, s.name, s.class_id AS "classId", c.name AS "className", c.campus_id AS "campusId", cp.name AS "campusName",
              s.session_id AS "sessionId", se.name AS "sessionName", s.class_teacher_id AS "classTeacherId", st.full_name AS "classTeacherName",
              c.name || '-' || s.name AS "label",
              (SELECT count(*)::int FROM enrolment e WHERE e.section_id = s.id AND e.status = 'active') AS "studentCount"
         FROM section s
         JOIN school_class c ON c.id = s.class_id
         JOIN campus cp ON cp.id = c.campus_id
         JOIN academic_session se ON se.id = s.session_id
         LEFT JOIN staff st ON st.id = s.class_teacher_id
        WHERE (CASE WHEN $1::uuid IS NULL THEN se.is_active ELSE s.session_id = $1 END)
          AND ($2::uuid IS NULL OR s.class_id = $2)
          AND ($3::uuid IS NULL OR c.campus_id = $3)
          AND (NOT $4 OR s.class_teacher_id = $5 OR EXISTS (
                SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = s.id AND ta.staff_id = $5
                   AND ta.valid_from <= current_date AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))
        ORDER BY cp.name, c.sort_order, c.name, s.name`,
      [f.sessionId ?? null, f.classId ?? null, f.campusId ?? null, assignedOnly, a.staffId ?? '00000000-0000-0000-0000-000000000000']));
  }

  async createSection(a: AuthCtx, b: { classId: string; sessionId: string; name: string; classTeacherId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      if (b.classTeacherId) await this.assertTeacher(q, b.classTeacherId);
      const row = await q.one(
        `INSERT INTO section (tenant_id, class_id, session_id, name, class_teacher_id) VALUES ($1,$2,$3,$4,$5) RETURNING id, name`,
        [a.tenantId, b.classId, b.sessionId, b.name, b.classTeacherId ?? null]);
      await audit(q, actor(a), 'section.created', 'section', row.id, undefined, b);
      return row;
    });
  }

  async updateSection(a: AuthCtx, id: string, b: { name?: string; classTeacherId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM section WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Section');
      if (b.classTeacherId) await this.assertTeacher(q, b.classTeacherId);
      await q.exec(
        `UPDATE section SET name = COALESCE($2, name), class_teacher_id = CASE WHEN $3::boolean THEN $4::uuid ELSE class_teacher_id END WHERE id = $1`,
        [id, b.name ?? null, b.classTeacherId !== undefined, b.classTeacherId ?? null]);
      await audit(q, actor(a), 'section.updated', 'section', id, old, b);
      return { id };
    });
  }

  private async assertTeacher(q: Q, staffId: string) {
    const s = await q.one(`SELECT status FROM staff WHERE id = $1`, [staffId]);
    if (!s) throw Errors.field('classTeacherId', 'Staff member not found');
    if (s.status === 'left') throw Errors.field('classTeacherId', 'This staff member has left the school');
  }

  // ---------------------------------------------------------------- subjects
  listSubjects(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many('SELECT id, code, name, kind FROM subject ORDER BY name'));
  }

  async createSubject(a: AuthCtx, b: { code: string; name: string; kind?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(`INSERT INTO subject (tenant_id, code, name, kind) VALUES ($1,$2,$3,$4) RETURNING id, code, name, kind`,
        [a.tenantId, b.code.toUpperCase(), b.name, b.kind ?? 'theory']);
      await audit(q, actor(a), 'subject.created', 'subject', row.id, undefined, b);
      return row;
    });
  }

  async updateSubject(a: AuthCtx, id: string, b: { code?: string; name?: string; kind?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM subject WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Subject');
      await q.exec('UPDATE subject SET code = COALESCE($2, code), name = COALESCE($3, name), kind = COALESCE($4, kind) WHERE id = $1',
        [id, b.code?.toUpperCase() ?? null, b.name ?? null, b.kind ?? null]);
      await audit(q, actor(a), 'subject.updated', 'subject', id, old, b);
      return { id };
    });
  }

  // ----------------------------------------------- teacher assignments (FR-SET-03)
  listAssignments(a: AuthCtx, f: { sectionId?: string; staffId?: string; includeEnded?: boolean }) {
    const assignedOnly = a.perms['school.view'] === 'assigned';
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT ta.id, ta.section_id AS "sectionId", c.name || '-' || s.name AS "sectionLabel", ta.subject_id AS "subjectId",
              sb.name AS "subjectName", ta.staff_id AS "staffId", st.full_name AS "staffName",
              ta.valid_from AS "validFrom", ta.valid_to AS "validTo"
         FROM teacher_assignment ta
         JOIN section s ON s.id = ta.section_id JOIN school_class c ON c.id = s.class_id
         JOIN subject sb ON sb.id = ta.subject_id JOIN staff st ON st.id = ta.staff_id
        WHERE ($1::uuid IS NULL OR ta.section_id = $1) AND ($2::uuid IS NULL OR ta.staff_id = $2)
          AND ($3 OR ta.valid_to IS NULL OR ta.valid_to >= current_date)
          AND (NOT $4 OR ta.staff_id = $5)
        ORDER BY c.sort_order, c.name, s.name, sb.name`,
      [f.sectionId ?? null, f.staffId ?? null, f.includeEnded ?? false, assignedOnly, a.staffId ?? '00000000-0000-0000-0000-000000000000']));
  }

  async assign(a: AuthCtx, b: { sectionId: string; subjectId: string; staffId: string; validFrom?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const from = b.validFrom ?? (await q.one(`SELECT current_date::text AS d`)).d;
      const st = await q.one(`SELECT status FROM staff WHERE id = $1`, [b.staffId]);
      if (!st || st.status === 'left') throw Errors.field('staffId', 'Choose an active staff member');
      // End the current assignment for this section+subject (history is kept, FR-SET-03 / FR-STF-05).
      const cur = await q.one(`SELECT id, staff_id, valid_from FROM teacher_assignment WHERE section_id = $1 AND subject_id = $2 AND valid_to IS NULL FOR UPDATE`,
        [b.sectionId, b.subjectId]);
      if (cur) {
        if (cur.staff_id === b.staffId) throw Errors.conflict('This teacher is already assigned to this subject and section.');
        if (cur.valid_from >= from) await q.exec('DELETE FROM teacher_assignment WHERE id = $1', [cur.id]);
        else await q.exec(`UPDATE teacher_assignment SET valid_to = $2::date - 1 WHERE id = $1`, [cur.id, from]);
      }
      const row = await q.one(
        `INSERT INTO teacher_assignment (tenant_id, section_id, subject_id, staff_id, valid_from) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [a.tenantId, b.sectionId, b.subjectId, b.staffId, from]);
      await audit(q, actor(a), 'teacher_assignment.created', 'teacher_assignment', row.id, cur ?? undefined, { ...b, validFrom: from });
      return row;
    });
  }

  async endAssignment(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const cur = await q.one('SELECT * FROM teacher_assignment WHERE id = $1 FOR UPDATE', [id]);
      if (!cur) throw Errors.notFound('Assignment');
      if (cur.valid_to) throw Errors.conflict('This assignment has already ended.');
      const today = (await q.one(`SELECT current_date::text AS d`)).d;
      if (cur.valid_from >= today) await q.exec('DELETE FROM teacher_assignment WHERE id = $1', [id]);
      else await q.exec(`UPDATE teacher_assignment SET valid_to = current_date - 1 WHERE id = $1`, [id]);
      await audit(q, actor(a), 'teacher_assignment.ended', 'teacher_assignment', id, cur);
      return { id };
    });
  }

  // ---------------------------------------------------------------- holidays
  listHolidays(a: AuthCtx, from?: string, to?: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT h.id, h.title, h.starts_on AS "startsOn", h.ends_on AS "endsOn", h.campus_id AS "campusId", c.name AS "campusName"
         FROM holiday h LEFT JOIN campus c ON c.id = h.campus_id
        WHERE ($1::date IS NULL OR h.ends_on >= $1) AND ($2::date IS NULL OR h.starts_on <= $2)
        ORDER BY h.starts_on`, [from ?? null, to ?? null]));
  }

  async createHoliday(a: AuthCtx, b: { title: string; startsOn: string; endsOn: string; campusId?: string | null }) {
    if (b.endsOn < b.startsOn) throw Errors.field('endsOn', 'End date must not be before the start date');
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(`INSERT INTO holiday (tenant_id, campus_id, starts_on, ends_on, title) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [a.tenantId, b.campusId ?? null, b.startsOn, b.endsOn, b.title]);
      await audit(q, actor(a), 'holiday.created', 'holiday', row.id, undefined, b);
      // SRS 6.7 "Holiday / closure": everyone in scope is told (in-app; WhatsApp/SMS to guardians).
      const users = (await q.many<{ id: string }>(
        `SELECT DISTINCT u.id FROM app_user u WHERE u.status IN ('active','invited') AND ($1::uuid IS NULL
           OR u.id IN (SELECT user_id FROM staff WHERE campus_id = $1)
           OR u.id IN (SELECT g.user_id FROM guardian g JOIN student_guardian sg ON sg.guardian_id = g.id JOIN enrolment e ON e.student_id = sg.student_id AND e.status = 'active'
                         JOIN section s ON s.id = e.section_id JOIN school_class c ON c.id = s.class_id WHERE c.campus_id = $1))`, [b.campusId ?? null])).map(r => r.id);
      const guardians = (await q.many<{ id: string }>(`SELECT id FROM guardian WHERE user_id = ANY($1)`, [users])).map(r => r.id);
      const when = b.startsOn === b.endsOn ? b.startsOn : `${b.startsOn} to ${b.endsOn}`;
      await this.notifications.notify(q, a.tenantId, {
        event: 'HOLIDAY_NOTICE', dedupeKey: `holiday:${row.id}`, toUsers: users, toGuardians: guardians,
        title: `Holiday: ${b.title}`, body: `The school is closed ${when} (${b.title}).`, link: '/calendar',
        text: { en: `School closed ${when}: ${b.title}.`, ur: `اسکول ${when} کو بند رہے گا: ${b.title}۔` },
      });
      return row;
    });
  }

  async deleteHoliday(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM holiday WHERE id = $1', [id]);
      if (!old) throw Errors.notFound('Holiday');
      await q.exec('DELETE FROM holiday WHERE id = $1', [id]);
      await audit(q, actor(a), 'holiday.deleted', 'holiday', id, old);
    });
  }
}
