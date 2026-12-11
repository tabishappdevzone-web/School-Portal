import { Controller, Get } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { todayIn } from '../common/util';
import { activeEnrolment } from '../common/academic-scope';
import { breakDutiesOf, slotsOn } from '../timetable/timetable.service';
import { unmarkedSections } from '../attendance/attendance.service';
import { absentStaff } from '../timetable/substitutions.service';
import { FeesService } from '../fees/fees.service';
import { LibraryService } from '../library/library.service';
import { TransportService } from '../transport/transport.service';
import { QuizzesService } from '../quizzes/quizzes.service';
import { GalleryService } from '../gallery/gallery.service';
import { PtmService } from '../ptm/ptm.service';
import { PayrollService } from '../payroll/payroll.service';
import { InventoryService } from '../inventory/inventory.service';

/**
 * Role dashboards (SRS 5.18). Phase 2 adds attendance, timetable, homework,
 * leave, substitutions and communication figures; fee and result tiles are
 * returned with available=false until Phase 3.
 */
@Controller('dashboards')
export class DashboardController {
  constructor(private readonly db: Db, private readonly fees: FeesService, private readonly library: LibraryService, private readonly transport: TransportService,
    private readonly quizzes: QuizzesService, private readonly gallery: GalleryService, private readonly ptm: PtmService, private readonly payroll: PayrollService, private readonly inventory: InventoryService) {}

  @Get('me') @Perm('dashboard.view')
  async me(@Auth() a: AuthCtx) {
    const generatedAt = new Date().toISOString();
    const later = (key: string, label: string, phase: number) => ({ key, label, available: false, phase });

    if (a.role === 'super_admin') {
      const t = await this.db.tx(null, q => q.one(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'active')::int AS active FROM tenant WHERE code <> 'platform'`));
      return { role: a.role, generatedAt, tiles: [
        { key: 'tenants', label: 'Schools', value: t.total, link: '/platform/schools' },
        { key: 'activeTenants', label: 'Active schools', value: t.active, link: '/platform/schools' },
      ] };
    }

    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      const holidays = await this.holidays(q, today);
      const notices = await q.many(
        `SELECT id, title, publish_at AS "publishAt" FROM notice WHERE status = 'published' AND publish_at <= now() ORDER BY publish_at DESC LIMIT 4`);
      const unread = (await q.one(`SELECT count(*)::int AS n FROM notification_job WHERE recipient_user_id = $1 AND read_at IS NULL`, [a.userId])).n;
      const unreadMsgs = (await q.one(
        `SELECT count(*)::int AS n FROM message m JOIN conversation_participant p ON p.conversation_id = m.conversation_id AND p.user_id = $1
          WHERE m.sender_id <> $1 AND m.sent_at > COALESCE(p.last_read_at, 'epoch')`, [a.userId])).n;

      if (a.role === 'parent') {
        const children = await q.many(
          `SELECT s.id, s.full_name AS "fullName", s.gr_no AS "grNo", s.photo_file_id AS "photoFileId", c.name || '-' || sec.name AS "classSection",
                  st.full_name AS "classTeacher", e.id AS enrolment_id, e.section_id,
                  (SELECT status FROM attendance_record ar WHERE ar.enrolment_id = e.id AND ar.on_date = $2) AS "todayAttendance",
                  (SELECT count(*)::int FROM homework hw WHERE hw.section_id = e.section_id AND hw.status = 'published' AND hw.due_on >= $2) AS "homeworkDue",
                  (SELECT json_build_object('title', de.title, 'subject', sb.name, 'date', de.entry_date) FROM diary_entry de LEFT JOIN subject sb ON sb.id = de.subject_id
                    WHERE de.section_id = e.section_id AND de.status = 'published' ORDER BY de.entry_date DESC, de.created_at DESC LIMIT 1) AS "latestDiary",
                  (SELECT round(100.0 * count(*) FILTER (WHERE ar.status IN ('present','late')) / NULLIF(count(*) FILTER (WHERE ar.status <> 'leave'), 0), 1)
                     FROM attendance_record ar WHERE ar.enrolment_id = e.id AND ar.on_date >= date_trunc('month', $2::date)) AS "monthAttendance",
                  (SELECT COALESCE(sum(b.billed - b.paid - b.adjusted), 0)::numeric(12,2) FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id
                    WHERE i.enrolment_id = e.id AND i.status NOT IN ('paid','cancelled','refunded')) AS "dues",
                  (SELECT min(i.due_date)::text FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id
                    WHERE i.enrolment_id = e.id AND i.status NOT IN ('paid','cancelled','refunded') AND (b.billed - b.paid - b.adjusted) > 0) AS "nextDue",
                  (SELECT json_build_object('examId', r.exam_id, 'exam', ex.name, 'held', EXISTS (SELECT 1 FROM result_hold h WHERE h.result_id = r.id AND h.released_at IS NULL))
                     FROM result r JOIN exam ex ON ex.id = r.exam_id WHERE r.enrolment_id = e.id AND r.status = 'published' ORDER BY r.published_at DESC LIMIT 1) AS "latestResult"
             FROM student_guardian sg JOIN student s ON s.id = sg.student_id
             LEFT JOIN enrolment e ON e.student_id = s.id AND e.status = 'active'
             LEFT JOIN section sec ON sec.id = e.section_id LEFT JOIN school_class c ON c.id = sec.class_id
             LEFT JOIN staff st ON st.id = sec.class_teacher_id
            WHERE sg.guardian_id = $1 AND sg.access_status = 'active' ORDER BY s.full_name`, [a.guardianId, today]);
        for (const c of children) { delete c.enrolment_id; delete c.section_id; }
        const meetings = (await q.one(
          `SELECT count(*)::int AS n FROM meeting_invitation m JOIN meeting_invitee mi ON mi.meeting_id = m.id AND mi.guardian_id = $1
            WHERE m.status <> 'cancelled' AND m.ends_at >= now()`, [a.guardianId])).n;
        return { role: a.role, generatedAt, children, notices, upcomingHolidays: holidays, tiles: [
          { key: 'meetings', label: 'Upcoming meetings', value: meetings, link: '/meetings' },
          ...(await this.ptm.dashboardTiles(q, a)),
          { key: 'messages', label: 'Unread messages', value: unreadMsgs, link: '/messages' },
          { key: 'notifications', label: 'Unread notifications', value: unread, link: '/notifications' },
          { key: 'dues', label: 'Fee dues', value: `Rs ${children.reduce((n: number, c: any) => n + Number(c.dues ?? 0), 0).toLocaleString('en-PK')}`, link: '/fees' },
        ] };
      }

      if (a.role === 'student') {
        const e = a.studentId ? await activeEnrolment(q, a.studentId) : null;
        const me = await q.one(`SELECT full_name AS "fullName", gr_no AS "grNo" FROM student WHERE id = $1`, [a.studentId]);
        const slots = e ? await slotsOn(q, today, { sectionId: e.section_id }) : [];
        const pending = e ? (await q.one(
          `SELECT count(*)::int AS n FROM homework hw WHERE hw.section_id = $1 AND hw.status = 'published' AND hw.allow_submission AND (hw.due_on IS NULL OR hw.due_on >= $2)
              AND NOT EXISTS (SELECT 1 FROM homework_submission hs WHERE hs.homework_id = hw.id AND hs.enrolment_id = $3)`, [e.section_id, today, e.id])).n : 0;
        return { role: a.role, generatedAt, me: { ...me, classSection: e?.label }, todaySlots: slots, notices, upcomingHolidays: holidays, tiles: [
          { key: 'timetable', label: "Today's periods", value: slots.length, link: '/timetable' },
          { key: 'homework', label: 'Homework to submit', value: pending, link: '/homework' },
          ...(await this.quizzes.dashboardTiles(q, a)),
          { key: 'notifications', label: 'Unread notifications', value: unread, link: '/notifications' },
          { key: 'results', label: 'Published results', value: (await q.one(`SELECT count(*)::int AS n FROM result r JOIN enrolment e ON e.id = r.enrolment_id WHERE e.student_id = $1 AND r.status = 'published'`, [a.studentId])).n, link: '/results' },
        ] };
      }

      if (a.role === 'teacher') {
        const sections = await q.many(
          `SELECT DISTINCT sec.id, c.name || '-' || sec.name AS label, c.sort_order, (sec.class_teacher_id = $1) AS "isClassTeacher",
                  (SELECT count(*)::int FROM enrolment e WHERE e.section_id = sec.id AND e.status = 'active') AS "studentCount"
             FROM section sec JOIN school_class c ON c.id = sec.class_id JOIN academic_session se ON se.id = sec.session_id AND se.is_active
            WHERE sec.class_teacher_id = $1 OR EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = sec.id AND ta.staff_id = $1
                    AND (ta.valid_to IS NULL OR ta.valid_to >= current_date))
            ORDER BY c.sort_order, label`, [a.staffId]);
        const subjects = await q.many(
          `SELECT c.name || '-' || sec.name AS section, sb.name AS subject FROM teacher_assignment ta
             JOIN section sec ON sec.id = ta.section_id JOIN school_class c ON c.id = sec.class_id JOIN subject sb ON sb.id = ta.subject_id
            WHERE ta.staff_id = $1 AND (ta.valid_to IS NULL OR ta.valid_to >= current_date) ORDER BY c.sort_order, sb.name`, [a.staffId]);
        const slots = a.staffId ? await slotsOn(q, today, { staffId: a.staffId }) : [];
        const pendingAtt = await unmarkedSections(q, a.tenantId, today, a.staffId);
        const toReview = (await q.one(
          `SELECT count(*)::int AS n FROM homework_submission hs JOIN homework hw ON hw.id = hs.homework_id WHERE hw.created_by = $1 AND NOT hs.checked`, [a.staffId])).n;
        const leaveToReview = (await q.one(
          `SELECT count(*)::int AS n FROM leave_application l JOIN enrolment e ON e.student_id = l.student_id AND e.status = 'active'
             JOIN section sec ON sec.id = e.section_id WHERE l.status = 'pending' AND sec.class_teacher_id = $1`, [a.staffId])).n;
        const me = await q.one(`SELECT status, check_in_at AS "checkInAt" FROM staff_attendance WHERE staff_id = $1 AND on_date = $2`, [a.staffId, today]);
        const dow = ((new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;   // 1 = Monday, as in the bell schedule
        const offToday = new Set((await q.many<{ c: string | null }>(
          `SELECT campus_id AS c FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on`, [today])).map(h => h.c));
        const breakDuties = (a.staffId ? await breakDutiesOf(q, a.staffId) : [])
          .map(({ campusId, ...d }) => ({ ...d, today: d.dayOfWeek === dow && !offToday.has(null) && !offToday.has(campusId) }));
        return { role: a.role, generatedAt, sections, subjects, todaySlots: slots, breakDuties, pendingAttendance: pendingAtt, myAttendance: me, notices, upcomingHolidays: holidays, tiles: [
          { key: 'timetable', label: "Today's periods", value: slots.length, sub: slots.some(s => s.kind === 'substitution') ? `${slots.filter(s => s.kind === 'substitution').length} substitution(s)` : undefined, link: '/timetable' },
          { key: 'attendance', label: 'Sections pending attendance', value: pendingAtt.length, link: '/attendance' },
          { key: 'homework', label: 'Homework to review', value: toReview, link: '/diary' },
          ...(await this.quizzes.dashboardTiles(q, a)),
          ...(await this.ptm.dashboardTiles(q, a)),
          { key: 'leave', label: 'Leave to review', value: leaveToReview, link: '/leave' },
          { key: 'messages', label: 'Unread messages', value: unreadMsgs, link: '/messages' },
        ] };
      }

      // School Admin, Principal, Accountant and supporting roles
      const n = await q.one(
        `SELECT (SELECT count(*)::int FROM student WHERE status = 'active') AS students,
                (SELECT count(*)::int FROM staff WHERE status <> 'left') AS staff,
                (SELECT count(*)::int FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active) AS sections,
                (SELECT count(*)::int FROM admission_application WHERE submitted_at > now() - interval '7 days') AS new_apps,
                (SELECT count(*)::int FROM admission_application WHERE status IN ('submitted','under_review','info_requested','test_scheduled','waitlisted')) AS pending_apps,
                (SELECT count(*)::int FROM app_user WHERE status = 'invited') AS invited_users,
                (SELECT name FROM academic_session WHERE is_active) AS session_name,
                (SELECT count(*)::int FROM leave_application WHERE status = 'pending') AS pending_leave,
                (SELECT count(*)::int FROM attendance_correction WHERE status = 'pending') AS pending_corrections,
                (SELECT count(*)::int FROM complaint_ticket WHERE status IN ('open','assigned')) AS open_complaints,
                (SELECT count(*)::int FROM appointment_request WHERE status = 'pending') AS pending_appointments`);
      const att = await q.one(
        `SELECT count(*) FILTER (WHERE status IN ('present','late','half_day'))::int AS present, count(*) FILTER (WHERE status = 'absent')::int AS absent,
                count(*) FILTER (WHERE status <> 'leave')::int AS counted FROM attendance_record WHERE on_date = $1`, [today]);
      const unmarked = await unmarkedSections(q, a.tenantId, today, null);
      const absent = await absentStaff(q, today);
      const uncovered = (await q.one(
        `SELECT count(*)::int AS n FROM substitution WHERE on_date = $1 AND status IN ('suggested','uncovered')`, [today])).n;
      const tiles: any[] = [
        { key: 'attendance', label: "Today's attendance", value: att.counted ? `${Math.round((att.present / att.counted) * 1000) / 10}%` : '—',
          sub: att.counted ? `${att.absent} absent` : 'Not marked yet', link: '/attendance/reports' },
        { key: 'unmarked', label: 'Sections not marked', value: unmarked.length, sub: unmarked.slice(0, 3).map(s => s.sectionLabel).join(', ') || undefined, link: '/attendance' },
        { key: 'staffAbsent', label: 'Teachers absent today', value: absent.length, sub: uncovered ? `${uncovered} period(s) need cover` : undefined, link: '/substitutions' },
        { key: 'students', label: 'Active students', value: n.students, link: '/students' },
      ];
      if (a.perms['leave.review']) tiles.push({ key: 'leave', label: 'Leave to decide', value: n.pending_leave, link: '/leave' });
      if (a.perms['attendance.approve']) tiles.push({ key: 'corrections', label: 'Attendance corrections', value: n.pending_corrections, link: '/attendance/corrections' });
      if (a.perms['admissions.view']) tiles.push({ key: 'pendingApplications', label: 'Applications pending', value: n.pending_apps, sub: `${n.new_apps} new this week`, link: '/admissions' });
      if (a.perms['appointments.manage']) tiles.push({ key: 'appointments', label: 'Appointment requests', value: n.pending_appointments, link: '/appointments' });
      if (a.perms['complaints.manage']) tiles.push({ key: 'complaints', label: 'Open complaints', value: n.open_complaints, link: '/complaints' });
      tiles.push({ key: 'staff', label: 'Staff', value: n.staff, link: '/staff' });
      if (a.perms['users.manage']) tiles.push({ key: 'invited', label: 'Invitations not accepted', value: n.invited_users, link: '/users?status=invited' });
      if (a.perms['fees.view'] === 'school' || a.perms['fees.manage']) {
        const f = await this.fees.financeSummary(q, a.timezone);
        const rs = (v: unknown) => `Rs ${Number(v ?? 0).toLocaleString('en-PK')}`;
        if (a.role === 'accountant') {
          tiles.splice(0, tiles.length,
            { key: 'collectedToday', label: 'Collected today', value: rs(f.today.reduce((n: number, t: any) => n + Number(t.amount), 0)),
              sub: f.today.map((t: any) => `${t.method} ${rs(t.amount)}`).join(' · ') || 'No payments yet', link: '/fees/payments' },
            { key: 'fees', label: 'Collected this month', value: rs(f.month), sub: `of ${rs(f.dueThisMonth)} due`, link: '/fees/reports' },
            { key: 'defaulters', label: 'Defaulters', value: f.defaulters.n, sub: rs(f.defaulters.amount), link: '/fees/reports?type=defaulters' },
            { key: 'unmatched', label: 'Unmatched transactions', value: f.unmatched, link: '/fees/reconciliation' },
            { key: 'disputes', label: 'Open payment tickets', value: f.openDisputes, link: '/fees/disputes' },
            { key: 'upcomingDue', label: 'Vouchers due in 7 days', value: f.upcomingDue, link: '/fees/vouchers' },
            { key: 'heldResults', label: 'Results on hold', value: f.heldResults, link: '/results/holds' });
        } else {
          tiles.push({ key: 'fees', label: 'Fee collected vs due (month)', value: rs(f.month), sub: `of ${rs(f.dueThisMonth)} due · ${f.defaulters.n} defaulters`, link: '/fees/reports' },
            { key: 'heldResults', label: 'Results on hold', value: f.heldResults, link: '/results/holds' });
        }
      }

      if (a.perms['library.manage']) {
        const lib = await this.library.dashboardTiles(q, today);
        if (a.role === 'librarian') tiles.splice(0, tiles.length, ...lib, tiles.find(t => t.key === 'students'));
        else tiles.push(...lib.slice(1));
      }
      tiles.push(...(await this.gallery.dashboardTiles(q, a)));
      tiles.push(...(await this.ptm.dashboardTiles(q, a)));
      tiles.push(...(await this.payroll.dashboardTiles(q, a, today)));
      if (a.perms['inventory.manage'] || a.perms['inventory.approve']) {
        const inv = await this.inventory.dashboardTiles(q, a);
        if (a.role === 'store_keeper') tiles.splice(0, tiles.length, ...inv);
        else tiles.push(...inv.filter(t => t.key !== 'invLow' || a.role === 'school_admin'));
      }
      if (a.perms['transport.manage']) {
        const trn = await this.transport.dashboardTiles(q, a.tenantId, today);
        if (a.role === 'transport_manager') tiles.splice(0, tiles.length, ...trn, ...tiles.filter(t => t?.key === 'students'));
        else tiles.push(...trn);
      }

      const recentApplications = a.perms['admissions.view'] ? await q.many(
        `SELECT a.id, a.application_no AS "applicationNo", a.status, a.submitted_at AS "submittedAt",
                a.form_data->'student'->>'fullName' AS "studentName", c.name AS "className"
           FROM admission_application a JOIN school_class c ON c.id = a.class_id ORDER BY a.submitted_at DESC LIMIT 5`) : [];
      const byClass = await q.many(
        `SELECT c.name AS "className", count(e.id)::int AS students
           FROM school_class c JOIN section s ON s.class_id = c.id JOIN academic_session se ON se.id = s.session_id AND se.is_active
           LEFT JOIN enrolment e ON e.section_id = s.id AND e.status = 'active'
          GROUP BY c.id, c.name, c.sort_order ORDER BY c.sort_order, c.name`);
      const store = a.role === 'store_keeper';   // the store keeper's day is the store, not classes and cover
      return { role: a.role, generatedAt, sessionName: n.session_name, tiles, recentApplications, studentsByClass: store ? [] : byClass, unmarkedSections: store ? [] : unmarked.slice(0, 8),
        absentTeachers: store ? [] : absent, notices, upcomingHolidays: holidays };
    });
  }

  private holidays(q: Q, today: string) {
    return q.many(
      `SELECT title, starts_on AS "startsOn", ends_on AS "endsOn" FROM holiday WHERE ends_on >= $1 ORDER BY starts_on LIMIT 5`, [today]);
  }
}
