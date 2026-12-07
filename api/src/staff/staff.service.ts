import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { decrypt, encrypt, maskId, searchHash } from '../common/crypto';
import { nextCounter, paging, paged } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { MessagingService } from '../messaging/messaging.service';
import { ensureUser, grantRoles, resolveRoles } from '../users/users.service';

export interface StaffInput {
  campusId: string; fullName: string; designation: string; department?: string | null; qualification?: string | null;
  gender?: 'male' | 'female' | null; joiningDate?: string | null; cnicNo?: string | null; employeeNo?: string | null;
  email?: string | null; mobile?: string | null; maxPeriodsDay?: number;
  createLogin?: boolean; roles?: string[];
}

@Injectable()
export class StaffService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  async list(a: AuthCtx, f: { q?: string; campusId?: string; status?: string; department?: string; limit?: unknown; cursor?: unknown; page?: unknown }) {
    const p = paging(f);
    const { limit, cur } = p;
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT COUNT(*) OVER()::int AS "_total", s.id, s.employee_no AS "employeeNo", s.full_name AS "fullName", s.designation, s.department, s.campus_id AS "campusId",
                c.name AS "campusName", s.status, s.joining_date AS "joiningDate", s.gender, u.email, u.mobile, u.status AS "accountStatus",
                (SELECT count(*)::int FROM teacher_assignment ta WHERE ta.staff_id = s.id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)) AS "assignmentCount"
           FROM staff s JOIN campus c ON c.id = s.campus_id LEFT JOIN app_user u ON u.id = s.user_id
          WHERE ($1::text IS NULL OR s.full_name ILIKE '%' || $1 || '%' OR s.employee_no ILIKE '%' || $1 || '%' OR s.designation ILIKE '%' || $1 || '%')
            AND ($2::uuid IS NULL OR s.campus_id = $2) AND ($3::text IS NULL OR s.status = $3)
            AND ($4::text IS NULL OR s.department = $4)
            AND ($5::text IS NULL OR (s.full_name, s.id) > ($5, $6::uuid))
          ORDER BY s.full_name, s.id LIMIT $7 OFFSET $8`,
        [f.q || null, f.campusId || null, f.status || null, f.department || null, cur?.[0] ?? null, cur?.[1] ?? null, p.pageNo ? limit : limit + 1, p.offset]);
      return paged(rows, p, r => [r.fullName, r.id]);
    });
  }

  async get(a: AuthCtx, id: string) {
    const restricted = !!a.perms['staff.restricted'];
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one(
        `SELECT s.id, s.employee_no AS "employeeNo", s.full_name AS "fullName", s.designation, s.department, s.qualification, s.gender,
                s.campus_id AS "campusId", c.name AS "campusName", s.status, s.joining_date AS "joiningDate", s.max_periods_day AS "maxPeriodsDay",
                s.cnic_no, s.user_id AS "userId", u.email, u.mobile, u.status AS "accountStatus", s.created_at AS "createdAt"
           FROM staff s JOIN campus c ON c.id = s.campus_id LEFT JOIN app_user u ON u.id = s.user_id WHERE s.id = $1`, [id]);
      if (!s) throw Errors.notFound('Staff member');
      const cnic = decrypt(s.cnic_no);
      delete s.cnic_no;
      s.cnicNoMasked = maskId(cnic);
      if (restricted && cnic) {
        s.cnicNo = cnic;
        await audit(q, actor(a), 'staff.restricted_viewed', 'staff', id, undefined, { fields: ['cnicNo'] });
      }
      s.assignments = await q.many(
        `SELECT ta.id, c.name || '-' || sec.name AS "sectionLabel", sb.name AS "subjectName", ta.valid_from AS "validFrom", ta.valid_to AS "validTo"
           FROM teacher_assignment ta JOIN section sec ON sec.id = ta.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN subject sb ON sb.id = ta.subject_id WHERE ta.staff_id = $1 ORDER BY ta.valid_to NULLS FIRST, c.sort_order, sb.name`, [id]);
      s.classTeacherOf = await q.many(
        `SELECT sec.id, c.name || '-' || sec.name AS label FROM section sec JOIN school_class c ON c.id = sec.class_id
           JOIN academic_session se ON se.id = sec.session_id AND se.is_active WHERE sec.class_teacher_id = $1`, [id]);
      s.roles = s.userId ? await q.many(
        `SELECT r.code, r.name FROM user_role ur JOIN role r ON r.id = ur.role_id
          WHERE ur.user_id = $1 AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`, [s.userId]) : [];
      return s;
    });
  }

  /** Creates one staff record (also used by the import). Returns the invitation link in dev mode. */
  async createIn(q: Q, a: AuthCtx, b: StaffInput) {
    const camp = await q.one(`SELECT id FROM campus WHERE id = $1 AND archived_at IS NULL`, [b.campusId]);
    if (!camp) throw Errors.field('campusId', 'Choose an active campus');
    if (b.cnicNo) {
      const dup = await q.one('SELECT employee_no FROM staff WHERE cnic_hash = $1', [searchHash(b.cnicNo)]);
      if (dup) throw Errors.field('cnicNo', `This CNIC is already recorded for employee ${dup.employee_no}`, 'DUPLICATE');
    }
    let employeeNo = b.employeeNo;
    if (!employeeNo) {
      const t = await q.one(`SELECT settings->'numbering'->>'employeePrefix' AS p FROM tenant WHERE id = $1`, [a.tenantId]);
      employeeNo = `${t?.p || 'EMP'}-${String(await nextCounter(q, a.tenantId, 'employee_no')).padStart(4, '0')}`;
    }

    let userId: string | null = null;
    let invitation: { url: string } | null = null;
    if (b.createLogin) {
      const roles = await resolveRoles(q, (b.roles?.length ? b.roles : ['teacher']).map(role => ({ role })));
      const r = await ensureUser(q, this.messaging, a.tenantId, { fullName: b.fullName, email: b.email, mobile: b.mobile, invite: 'password' });
      const linked = await q.one('SELECT id FROM staff WHERE user_id = $1', [r.userId]);
      if (linked) throw Errors.conflict('This email or mobile already belongs to another staff record.');
      await grantRoles(q, a.tenantId, r.userId, roles);
      userId = r.userId;
      invitation = r.invitation;
    }
    const row = await q.one<{ id: string }>(
      `INSERT INTO staff (tenant_id, user_id, campus_id, employee_no, full_name, designation, department, qualification, gender,
                          cnic_no, cnic_hash, joining_date, max_periods_day)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [a.tenantId, userId, b.campusId, employeeNo, b.fullName, b.designation, b.department ?? null, b.qualification ?? null, b.gender ?? null,
        encrypt(b.cnicNo), searchHash(b.cnicNo), b.joiningDate ?? null, b.maxPeriodsDay ?? 7]);
    await audit(q, actor(a), 'staff.created', 'staff', row!.id, undefined, { ...b, employeeNo });
    return { id: row!.id, employeeNo, userId, ...(config.devExposeCodes && invitation ? { devInvitationUrl: invitation.url } : {}) };
  }

  create(a: AuthCtx, b: StaffInput) {
    return this.db.tx(a.tenantId, q => this.createIn(q, a, b));
  }

  async update(a: AuthCtx, id: string, b: Partial<StaffInput> & { status?: 'active' | 'on_leave' | 'left' }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM staff WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Staff member');
      if (b.cnicNo) {
        const dup = await q.one('SELECT employee_no FROM staff WHERE cnic_hash = $1 AND id <> $2', [searchHash(b.cnicNo), id]);
        if (dup) throw Errors.field('cnicNo', `This CNIC is already recorded for employee ${dup.employee_no}`, 'DUPLICATE');
      }
      if (b.campusId) {
        const camp = await q.one(`SELECT id FROM campus WHERE id = $1 AND archived_at IS NULL`, [b.campusId]);
        if (!camp) throw Errors.field('campusId', 'Choose an active campus');
      }
      await q.exec(
        `UPDATE staff SET campus_id = COALESCE($2, campus_id), full_name = COALESCE($3, full_name), designation = COALESCE($4, designation),
                department = CASE WHEN $5::boolean THEN $6 ELSE department END, qualification = CASE WHEN $7::boolean THEN $8 ELSE qualification END,
                gender = COALESCE($9, gender), joining_date = CASE WHEN $10::boolean THEN $11::date ELSE joining_date END,
                cnic_no = CASE WHEN $12::boolean THEN $13 ELSE cnic_no END, cnic_hash = CASE WHEN $12::boolean THEN $14 ELSE cnic_hash END,
                status = COALESCE($15, status), max_periods_day = COALESCE($16, max_periods_day), updated_at = now()
          WHERE id = $1`,
        [id, b.campusId ?? null, b.fullName ?? null, b.designation ?? null, b.department !== undefined, b.department ?? null,
          b.qualification !== undefined, b.qualification ?? null, b.gender ?? null, b.joiningDate !== undefined, b.joiningDate ?? null,
          b.cnicNo !== undefined, encrypt(b.cnicNo), searchHash(b.cnicNo), b.status ?? null, b.maxPeriodsDay ?? null]);

      // Leaving the school ends teaching assignments (history kept) and deactivates the login.
      if (b.status === 'left' && old.status !== 'left') {
        await q.exec(`UPDATE teacher_assignment SET valid_to = GREATEST(valid_from, current_date - 1) WHERE staff_id = $1 AND valid_to IS NULL`, [id]);
        await q.exec(`UPDATE section SET class_teacher_id = NULL WHERE class_teacher_id = $1`, [id]);
        if (old.user_id) {
          await q.exec(`UPDATE app_user SET status = 'deactivated', updated_at = now() WHERE id = $1`, [old.user_id]);
          await q.exec(`UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [old.user_id]);
        }
      }
      await audit(q, actor(a), 'staff.updated', 'staff', id, old, b);
      return { id };
    });
  }

  departments(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q =>
      (await q.many(`SELECT DISTINCT department FROM staff WHERE department IS NOT NULL ORDER BY 1`)).map(r => r.department));
  }
}
