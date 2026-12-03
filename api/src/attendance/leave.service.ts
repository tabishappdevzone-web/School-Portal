import { Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { activeEnrolment, addDays, assertStudent } from '../common/academic-scope';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { cancelSubstitutionsFor } from '../timetable/substitutions.service';

export interface LeaveInput {
  applicantType: 'student' | 'staff'; studentId?: string; fromDate: string; toDate: string;
  leaveType: 'sick' | 'family' | 'other'; reason: string; attachmentId?: string;
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86400_000) + 1;

@Injectable()
export class LeaveService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  async apply(a: AuthCtx, b: LeaveInput) {
    const today = todayIn(a.timezone);
    if (b.toDate < b.fromDate) throw Errors.field('toDate', 'To date must not be before From date');
    if (b.fromDate < addDays(today, -3)) throw Errors.field('fromDate', 'From date can be at most 3 days in the past');
    if (daysBetween(b.fromDate, b.toDate) > 30) throw Errors.field('toDate', 'A single application can cover at most 30 days');
    return this.db.tx(a.tenantId, async q => {
      let studentId: string | null = null, staffId: string | null = null;
      if (b.applicantType === 'student') {
        if (!b.studentId) throw Errors.field('studentId', 'Choose the child', 'REQUIRED');
        if (a.perms['leave.apply'] !== 'linked') throw Errors.forbidden('Student leave is applied for by a guardian.');
        await assertStudent(q, a, b.studentId, 'leave.apply');
        studentId = b.studentId;
      } else {
        if (!a.staffId || !a.perms['leave.apply']) throw Errors.forbidden('Only staff members can apply for staff leave.');
        staffId = a.staffId;
      }
      if (b.attachmentId) {
        const f = await q.one('SELECT uploaded_by FROM stored_file WHERE id = $1', [b.attachmentId]);
        if (!f || f.uploaded_by !== a.userId) throw Errors.field('attachmentId', 'Upload the attachment again');
      }
      try {
        await q.exec('SAVEPOINT leave_insert');
        const row = await q.one(
          `INSERT INTO leave_application (tenant_id, applicant_type, student_id, staff_id, submitted_by, from_date, to_date, leave_type, reason, attachment_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
          [a.tenantId, b.applicantType, studentId, staffId, a.userId, b.fromDate, b.toDate, b.leaveType, b.reason, b.attachmentId ?? null]);
        await audit(q, actor(a), 'leave.applied', 'leave_application', row.id, undefined, b);
        // Tell the reviewer: class teacher for students, Principal/Admin for staff.
        const reviewers = studentId
          ? await q.many<{ user_id: string }>(
            `SELECT st.user_id FROM enrolment e JOIN section sec ON sec.id = e.section_id JOIN staff st ON st.id = sec.class_teacher_id
              WHERE e.student_id = $1 AND e.status = 'active' AND st.user_id IS NOT NULL`, [studentId])
          : await q.many<{ user_id: string }>(
            `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id
              WHERE r.code IN ('principal','school_admin') AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`);
        await this.notifications.notify(q, a.tenantId, {
          event: 'LEAVE_SUBMITTED', dedupeKey: `leave:${row.id}`, toUsers: reviewers.map(r => r.user_id),
          title: 'Leave application to review', body: `${b.fromDate}${b.toDate !== b.fromDate ? ` to ${b.toDate}` : ''} · ${b.leaveType}`, link: '/leave',
        });
        return { id: row.id, status: 'pending' };
      } catch (e: any) {
        if (e?.code === '23P01') {
          await q.exec('ROLLBACK TO SAVEPOINT leave_insert');
          throw Errors.conflict('A leave application already covers these dates.');
        }
        throw e;
      }
    });
  }

  /** FR-ATT-16: history visible to guardian, class teacher and Admin. */
  async list(a: AuthCtx, f: { status?: string; studentId?: string; mine?: boolean; kind?: 'student' | 'staff' }) {
    return this.db.tx(a.tenantId, async q => {
      const review = a.perms['leave.review'];
      // $4 = caller's user id, $5 = guardian id or staff id depending on the branch
      const params: unknown[] = [f.status || null, f.studentId || null, f.kind || null, a.userId];
      let where = '';
      if (f.mine || !review) {
        if (a.guardianId) {
          params.push(a.guardianId);
          where = `AND (l.submitted_by = $4 OR EXISTS (SELECT 1 FROM student_guardian sg WHERE sg.student_id = l.student_id AND sg.guardian_id = $5 AND sg.access_status = 'active'))`;
        } else {
          where = 'AND l.submitted_by = $4';
        }
      } else if (review === 'assigned') {
        params.push(a.staffId);
        where = `AND ((l.applicant_type = 'student' AND EXISTS (SELECT 1 FROM enrolment e JOIN section sec ON sec.id = e.section_id
                   WHERE e.student_id = l.student_id AND e.status = 'active' AND sec.class_teacher_id = $5)) OR l.submitted_by = $4)`;
      }
      const rows = await q.many(
        `SELECT l.id, l.applicant_type AS "applicantType", l.from_date AS "fromDate", l.to_date AS "toDate", l.leave_type AS "leaveType", l.reason,
                l.status, l.created_at AS "createdAt", l.attachment_id AS "attachmentId", l.submitted_by = $4 AS "isMine",
                s.id AS "studentId", s.full_name AS "studentName", st.id AS "staffId", st.full_name AS "staffName", u.full_name AS "submittedBy",
                (SELECT c.name || '-' || sec.name FROM enrolment e JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
                  WHERE e.student_id = s.id AND e.status = 'active' LIMIT 1) AS "classSection",
                COALESCE((SELECT json_agg(json_build_object('decision', d.decision, 'remark', d.remark, 'by', du.full_name, 'at', d.decided_at) ORDER BY d.decided_at)
                   FROM leave_decision d JOIN app_user du ON du.id = d.decided_by WHERE d.leave_id = l.id), '[]') AS history
           FROM leave_application l LEFT JOIN student s ON s.id = l.student_id LEFT JOIN staff st ON st.id = l.staff_id JOIN app_user u ON u.id = l.submitted_by
          WHERE ($1::text IS NULL OR l.status = $1) AND ($2::uuid IS NULL OR l.student_id = $2) AND ($3::text IS NULL OR l.applicant_type = $3) ${where}
          ORDER BY (l.status = 'pending') DESC, l.from_date DESC LIMIT 300`, params);
      return rows;
    });
  }

  /** FR-ATT-14/15: Approved / Not Approved with optional remark (required for Not Approved). */
  async decide(a: AuthCtx, id: string, b: { decision: 'approved' | 'not_approved'; remark?: string }) {
    if (b.decision === 'not_approved' && !b.remark?.trim()) throw Errors.field('remark', 'Give a remark when not approving', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      const l = await q.one(`SELECT * FROM leave_application WHERE id = $1 FOR UPDATE`, [id]);
      if (!l) throw Errors.notFound('Leave application');
      const review = a.perms['leave.review'];
      if (!review) throw Errors.forbidden();
      if (l.applicant_type === 'staff' && review !== 'school') throw Errors.forbidden('Staff leave is decided by the Principal or Admin.');
      if (l.applicant_type === 'student' && review === 'assigned') {
        const e = await activeEnrolment(q, l.student_id);
        if (!e || e.class_teacher_id !== a.staffId) throw Errors.forbidden('Only the class teacher or Admin can decide this leave.');
      }
      if (l.submitted_by === a.userId) throw Errors.forbidden('You cannot decide your own leave application.');
      if (l.status !== 'pending') throw Errors.conflict(`This application is already ${l.status.replace('_', ' ')}.`);
      await q.exec(`UPDATE leave_application SET status = $2, updated_at = now() WHERE id = $1`, [id, b.decision]);
      await q.exec(`INSERT INTO leave_decision (tenant_id, leave_id, decision, remark, decided_by) VALUES ($1,$2,$3,$4,$5)`,
        [a.tenantId, id, b.decision, b.remark ?? null, a.userId]);

      let marked = 0;
      if (b.decision === 'approved' && l.applicant_type === 'student') {
        // Already-marked days in the range become Leave (version kept); later days are pre-filled on the sheet.
        marked = await q.exec(
          `UPDATE attendance_record ar SET status = 'leave', source = 'leave_auto', version = version + 1, marked_by = $4, marked_at = now()
             FROM enrolment e WHERE e.id = ar.enrolment_id AND e.student_id = $1 AND ar.on_date BETWEEN $2 AND $3 AND ar.status IN ('absent')`,
          [l.student_id, l.from_date, l.to_date, a.userId]);
      }
      if (b.decision === 'approved' && l.applicant_type === 'staff') {
        await q.exec(
          `INSERT INTO staff_attendance (tenant_id, staff_id, on_date, status, source, marked_by)
           SELECT $1, $2, d::date, 'leave', 'leave_auto', $5 FROM generate_series($3::date, $4::date, interval '1 day') d
            WHERE d::date <= current_date
           ON CONFLICT (staff_id, on_date) DO UPDATE SET status = 'leave', source = 'leave_auto', version = staff_attendance.version + 1`,
          [a.tenantId, l.staff_id, l.from_date, l.to_date, a.userId]);
      }

      const label = `${l.from_date}${l.to_date !== l.from_date ? ` to ${l.to_date}` : ''}`;
      const word = b.decision === 'approved' ? 'Approved' : 'Not Approved';
      if (l.applicant_type === 'student') {
        const st = await q.one(`SELECT full_name FROM student WHERE id = $1`, [l.student_id]);
        const gs = await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [l.student_id]);
        await this.notifications.notify(q, a.tenantId, {
          event: 'LEAVE_DECISION', dedupeKey: `leave:${id}:${b.decision}`, toGuardians: gs.map(g => g.guardian_id),
          title: `Leave ${word}`, body: `Leave for ${st.full_name} (${label}): ${word}.${b.remark ? ` Remark: ${b.remark}` : ''}`, link: '/leave',
          text: { en: `Leave application for ${st.full_name} (${label}) is ${word}.${b.remark ? ` Remark: ${b.remark}` : ''}`,
            ur: `${st.full_name} کی چھٹی کی درخواست (${label}) ${b.decision === 'approved' ? 'منظور' : 'نامنظور'} کر دی گئی ہے۔${b.remark ? ` ${b.remark}` : ''}` },
        });
      } else {
        const u = await q.one(`SELECT user_id FROM staff WHERE id = $1`, [l.staff_id]);
        if (u?.user_id) await this.notifications.notify(q, a.tenantId, {
          event: 'LEAVE_DECISION', dedupeKey: `leave:${id}:${b.decision}`, toUsers: [u.user_id],
          title: `Leave ${word}`, body: `Your leave (${label}) is ${word}.${b.remark ? ` Remark: ${b.remark}` : ''}`, link: '/leave',
        });
      }
      await audit(q, actor(a), `leave.${b.decision}`, 'leave_application', id, { status: 'pending' }, b);
      return { id, status: b.decision, attendanceUpdated: marked, substitutionsNeeded: l.applicant_type === 'staff' && b.decision === 'approved' };
    });
  }

  async cancel(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const l = await q.one(`SELECT * FROM leave_application WHERE id = $1 FOR UPDATE`, [id]);
      if (!l) throw Errors.notFound('Leave application');
      const own = l.submitted_by === a.userId;
      if (l.status === 'pending' && !own) throw Errors.forbidden('Only the applicant can cancel a pending application.');
      if (l.status === 'approved' && a.perms['leave.review'] !== 'school') throw Errors.forbidden('Ask the office to cancel an approved leave.');
      if (!['pending', 'approved'].includes(l.status)) throw Errors.conflict('This application can no longer be cancelled.');
      await q.exec(`UPDATE leave_application SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
      await q.exec(`INSERT INTO leave_decision (tenant_id, leave_id, decision, decided_by) VALUES ($1,$2,'cancelled',$3)`, [a.tenantId, id, a.userId]);
      if (l.status === 'approved' && l.applicant_type === 'staff') {
        await cancelSubstitutionsFor(q, this.notifications, a.tenantId, l.staff_id, l.from_date, l.to_date, 'leave cancelled');
      }
      await audit(q, actor(a), 'leave.cancelled', 'leave_application', id, { status: l.status }, { status: 'cancelled' });
      return { id, status: 'cancelled' };
    });
  }
}
