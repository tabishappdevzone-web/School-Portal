import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { addDays, assertSection, assertStudent, holidayOn, isWorkingDay, teacherSectionIds } from '../common/academic-scope';
import { csv, tablePdf } from '../common/pdf';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { localParts, NotificationsService } from '../notifications/notifications.service';
import { cancelSubstitutionsFor } from '../timetable/substitutions.service';
import { slotsOn } from '../timetable/timetable.service';

export type AttStatus = 'present' | 'absent' | 'late' | 'leave' | 'half_day';
const CUTOFF_HOUR = 10;          // SRS 1.8: attendance cut-off / absence message at 10:00 school time
const LOW_THRESHOLD = 75;        // SRS 1.8: low attendance threshold

const locked = (detail: string) => new ApiError(409, 'ATTENDANCE_LOCKED', 'Same-day edit window closed', detail);
const holiday = (title: string) => new ApiError(409, 'HOLIDAY_DATE', 'Date is a holiday', `${title} — attendance cannot be marked.`);

/**
 * FR-ATT-04 / SRS 6.10: one WhatsApp (SMS fallback) message per absent student per day,
 * in the guardian's language; approved leave is excluded; dedupe guarantees "once".
 */
export async function sendAbsenceAlerts(q: Q, notifications: NotificationsService, tenantId: string, date: string, enrolmentIds?: string[]) {
  const rows = await q.many(
    `SELECT ar.enrolment_id, s.id AS student_id, s.full_name, c.name || '-' || sec.name AS class_section,
            array_agg(sg.guardian_id) FILTER (WHERE sg.guardian_id IS NOT NULL) AS guardians
       FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id JOIN student s ON s.id = e.student_id
       JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
       LEFT JOIN student_guardian sg ON sg.student_id = s.id AND sg.access_status = 'active' AND sg.receives_alerts
      WHERE ar.on_date = $1 AND ar.status = 'absent' AND ($2::uuid[] IS NULL OR ar.enrolment_id = ANY($2))
        AND NOT EXISTS (SELECT 1 FROM leave_application l WHERE l.student_id = s.id AND l.status = 'approved' AND $1::date BETWEEN l.from_date AND l.to_date)
      GROUP BY ar.enrolment_id, s.id, s.full_name, c.name, sec.name`, [date, enrolmentIds ?? null]);
  for (const r of rows) {
    if (!r.guardians?.length) continue;
    const link = `${config.publicWebUrl}/diary?student=${r.student_id}&date=${date}`;
    await notifications.notify(q, tenantId, {
      event: 'ATTENDANCE_ABSENT', dedupeKey: `absent:${r.enrolment_id}:${date}`, toGuardians: r.guardians, priority: 'normal',
      title: `${r.full_name} marked absent`, body: `${r.full_name} (${r.class_section}) was marked absent on ${date}. Today's work is in the Daily Diary.`, link: `/diary?student=${r.student_id}&date=${date}`,
      text: {
        en: `Dear Parent, your child ${r.full_name} (${r.class_section}) has been marked absent today, ${date}. Please note that today's homework and class activities will be available in the Daily Diary section of your parent portal. ${link}`,
        ur: `محترم والدین، آپ کے بچے ${r.full_name} (${r.class_section}) کو آج ${date} غیر حاضر درج کیا گیا ہے۔ آج کا ہوم ورک اور کلاس کی سرگرمیاں پیرنٹ پورٹل کے ڈیلی ڈائری سیکشن میں دستیاب ہوں گی۔ ${link}`,
      },
    });
  }
  return rows.length;
}

/** Students enrolled in a section on a date (history-aware). */
async function rosterOn(q: Q, sectionId: string, date: string) {
  return q.many(
    `SELECT e.id AS "enrolmentId", s.id AS "studentId", e.roll_no AS "rollNo", s.full_name AS "fullName", s.photo_file_id AS "photoFileId",
            ar.id AS "recordId", ar.status, ar.remark, ar.version, ar.marked_at AS "markedAt", u.full_name AS "markedBy",
            EXISTS (SELECT 1 FROM leave_application l WHERE l.student_id = s.id AND l.status = 'approved' AND $2::date BETWEEN l.from_date AND l.to_date) AS "onLeave"
       FROM enrolment e JOIN student s ON s.id = e.student_id
       LEFT JOIN attendance_record ar ON ar.enrolment_id = e.id AND ar.on_date = $2
       LEFT JOIN app_user u ON u.id = ar.marked_by
      WHERE e.section_id = $1 AND e.valid_from <= $2 AND (e.valid_to IS NULL OR e.valid_to >= $2)
        AND (e.status = 'active' OR e.valid_to IS NOT NULL)
      ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`, [sectionId, date]);
}

function counts(rows: { status: string | null }[]) {
  const c: Record<string, number> = { present: 0, absent: 0, late: 0, leave: 0, half_day: 0, unmarked: 0 };
  for (const r of rows) c[r.status ?? 'unmarked']++;
  return c;
}

@Injectable()
export class AttendanceService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  private async sectionCampus(q: Q, sectionId: string) {
    return (await q.one(`SELECT c.campus_id, c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [sectionId]));
  }

  // ------------------------------------------------------- section sheet
  async sheet(a: AuthCtx, sectionId: string, date: string) {
    return this.db.tx(a.tenantId, async q => {
      await assertSection(q, a, sectionId, a.perms['attendance.mark'] ? 'attendance.mark' : 'attendance.view');
      const sec = await this.sectionCampus(q, sectionId);
      const today = todayIn(a.timezone);
      const hol = await holidayOn(q, date, sec.campus_id);
      const working = await isWorkingDay(q, a.tenantId, date);
      const rows = await rosterOn(q, sectionId, date);
      for (const r of rows) if (r.onLeave && !r.status) r.status = null; // shown as Leave (locked) in the UI
      const submitted = rows.some(r => r.recordId);
      let editable = !!a.perms['attendance.mark'] && !hol && working && date <= today;
      let lockedReason: string | null = hol ? `Holiday: ${hol.title}` : !working ? 'Not a working day' : date > today ? 'Future date' : null;
      if (editable && date < today && submitted) { editable = false; lockedReason = 'Past attendance can only be changed by a correction request.'; }
      if (editable && date < today && a.perms['attendance.mark'] !== 'school') { editable = false; lockedReason = 'Only the office can enter attendance for a past day.'; }
      return {
        date, sectionId, sectionLabel: sec.label, holiday: hol?.title ?? null, workingDay: working, editable, lockedReason, submitted,
        submittedAt: rows.reduce<string | null>((m, r) => (r.markedAt && (!m || r.markedAt > m) ? r.markedAt : m), null),
        rows, counts: counts(rows.map(r => ({ status: r.status ?? (r.onLeave ? 'leave' : null) }))),
        cutoff: `${String(CUTOFF_HOUR).padStart(2, '0')}:00`,
      };
    });
  }

  /** FR-ATT-01/03/11: submit or same-day correct; every row must be marked. */
  async submit(a: AuthCtx, sectionId: string, date: string, b: { mode: 'all_present_except' | 'list'; records: { enrolmentId: string; status: AttStatus; remark?: string }[]; source?: 'web' | 'app' | 'offline_sync'; clientMarkedAt?: string; baseSubmitted?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      await assertSection(q, a, sectionId, 'attendance.mark');
      const sec = await this.sectionCampus(q, sectionId);
      const today = todayIn(a.timezone);
      if (date > today) throw Errors.field('date', 'Attendance cannot be marked for a future date');
      const hol = await holidayOn(q, date, sec.campus_id);
      if (hol) throw holiday(hol.title);
      if (!(await isWorkingDay(q, a.tenantId, date))) throw new ApiError(409, 'HOLIDAY_DATE', 'Not a working day', 'This date is not a school working day.');
      const roster = await rosterOn(q, sectionId, date);
      const submitted = roster.some(r => r.recordId);
      // FR-ATT-12 offline sync: never silently overwrite a sheet someone submitted while this device was offline
      if (b.source === 'offline_sync' && submitted && b.baseSubmitted === false) {
        const lastMarked = Math.max(0, ...roster.filter(r => r.markedAt).map(r => new Date(r.markedAt).getTime()));
        if (!b.clientMarkedAt || lastMarked > new Date(b.clientMarkedAt).getTime()) {
          throw new ApiError(409, 'SYNC_CONFLICT', 'Attendance changed while offline', 'This attendance was submitted from another device while you were offline. Review the current sheet and use a correction if needed.');
        }
      }
      // A sheet marked offline on its own day may sync up to 2 days later, if nobody submitted it meanwhile
      const offlineSameDay = b.source === 'offline_sync' && !submitted && !!b.clientMarkedAt && date >= addDays(today, -2)
        && new Date(b.clientMarkedAt).toLocaleDateString('en-CA', { timeZone: a.timezone }) === date;
      if (date < today && submitted) throw locked('Use a correction request to change past attendance.');
      if (date < today && a.perms['attendance.mark'] !== 'school' && !offlineSameDay) throw locked('Only the office can enter attendance for a past day.');

      const byId = new Map(b.records.map(r => [r.enrolmentId, r]));
      for (const id of byId.keys()) if (!roster.some(r => r.enrolmentId === id)) throw Errors.field('records', 'A student in the list is not in this section on this date');
      const missing = b.mode === 'list' ? roster.filter(r => !byId.has(r.enrolmentId) && !r.onLeave) : [];
      if (missing.length) throw Errors.field('records', `${missing.length} student(s) are still unmarked`, 'UNMARKED');

      const changes: { enrolmentId: string; from: string | null; to: string }[] = [];
      const newlyAbsent: string[] = [];
      for (const r of roster) {
        const want: AttStatus = r.onLeave ? 'leave' : (byId.get(r.enrolmentId)?.status ?? 'present');
        const remark = byId.get(r.enrolmentId)?.remark ?? r.remark ?? null;
        const source = r.onLeave ? 'leave_auto' : (b.source ?? 'web');
        if (!r.recordId) {
          await q.exec(`INSERT INTO attendance_record (tenant_id, enrolment_id, on_date, status, remark, source, marked_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [a.tenantId, r.enrolmentId, date, want, remark, source, a.userId]);
          changes.push({ enrolmentId: r.enrolmentId, from: null, to: want });
          if (want === 'absent') newlyAbsent.push(r.enrolmentId);
        } else if (r.status !== want || (remark ?? null) !== (r.remark ?? null)) {
          await q.exec(`UPDATE attendance_record SET status = $2, remark = $3, version = version + 1, marked_by = $4, marked_at = now(), source = $5 WHERE id = $1`,
            [r.recordId, want, remark, a.userId, source]);
          if (r.status !== want) changes.push({ enrolmentId: r.enrolmentId, from: r.status, to: want });
          if (want === 'absent' && r.status !== 'absent') newlyAbsent.push(r.enrolmentId);
        }
      }
      const c = counts(roster.map(r => ({ status: r.onLeave ? 'leave' : (byId.get(r.enrolmentId)?.status ?? 'present') })));
      await audit(q, actor(a), submitted ? 'attendance.corrected' : 'attendance.submitted', 'section', sectionId, undefined,
        { date, counts: c, changes: changes.filter(x => x.from !== null) });

      // After the 10:00 run, later absences are sent on submission (FR-ATT-04).
      const lp = localParts(a.timezone);
      let alertsSent = 0;
      if (date === today && lp.hour >= CUTOFF_HOUR && newlyAbsent.length) {
        alertsSent = await sendAbsenceAlerts(q, this.notifications, a.tenantId, date, newlyAbsent);
      }
      return { date, sectionId, counts: c, changed: changes.length, absenceAlerts: date === today && lp.hour < CUTOFF_HOUR ? 'scheduled for 10:00' : `${alertsSent} sent` };
    });
  }

  // ---------------------------------------------------- corrections (FR-ATT-09)
  async requestCorrection(a: AuthCtx, b: { enrolmentId: string; date: string; newStatus: AttStatus; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const rec = await q.one(
        `SELECT ar.id, ar.status, e.section_id FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id WHERE ar.enrolment_id = $1 AND ar.on_date = $2`,
        [b.enrolmentId, b.date]);
      if (!rec) throw Errors.notFound('Attendance record');
      await assertSection(q, a, rec.section_id, 'attendance.mark');
      if (rec.status === b.newStatus) throw Errors.field('newStatus', 'The status is already ' + b.newStatus);
      const pending = await q.one(`SELECT 1 FROM attendance_correction WHERE attendance_id = $1 AND status = 'pending'`, [rec.id]);
      if (pending) throw Errors.conflict('A correction for this record is already waiting for approval.');
      const row = await q.one(
        `INSERT INTO attendance_correction (tenant_id, attendance_id, old_status, new_status, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [a.tenantId, rec.id, rec.status, b.newStatus, b.reason, a.userId]);
      await audit(q, actor(a), 'attendance.correction_requested', 'attendance_record', rec.id, { status: rec.status }, { status: b.newStatus, reason: b.reason });
      return { id: row.id, status: 'pending' };
    });
  }

  listCorrections(a: AuthCtx, status = 'pending') {
    return this.db.tx(a.tenantId, async q => {
      const mine = a.perms['attendance.approve'] ? null : a.userId;
      return q.many(
        `SELECT ac.id, ac.old_status AS "oldStatus", ac.new_status AS "newStatus", ac.reason, ac.status, ac.created_at AS "createdAt",
                ar.on_date AS "date", s.full_name AS "studentName", c.name || '-' || sec.name AS "sectionLabel", u.full_name AS "requestedBy",
                d.full_name AS "decidedBy", ac.decided_at AS "decidedAt"
           FROM attendance_correction ac JOIN attendance_record ar ON ar.id = ac.attendance_id JOIN enrolment e ON e.id = ar.enrolment_id
           JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN app_user u ON u.id = ac.requested_by LEFT JOIN app_user d ON d.id = ac.decided_by
          WHERE ($1 = 'all' OR ac.status = $1) AND ($2::uuid IS NULL OR ac.requested_by = $2)
          ORDER BY ac.created_at DESC LIMIT 200`, [status, mine]);
    });
  }

  async decideCorrection(a: AuthCtx, id: string, decision: 'approved' | 'rejected') {
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one(`SELECT * FROM attendance_correction WHERE id = $1 FOR UPDATE`, [id]);
      if (!c) throw Errors.notFound('Correction');
      if (c.status !== 'pending') throw Errors.conflict('This correction has already been decided.');
      if (c.requested_by === a.userId) throw Errors.forbidden('Another person must approve your own correction request.');
      await q.exec(`UPDATE attendance_correction SET status = $2, decided_by = $3, decided_at = now() WHERE id = $1`, [id, decision, a.userId]);
      if (decision === 'approved') {
        await q.exec(`UPDATE attendance_record SET status = $2, version = version + 1, marked_by = $3, marked_at = now() WHERE id = $1`,
          [c.attendance_id, c.new_status, a.userId]);
      }
      await audit(q, actor(a), `attendance.correction_${decision}`, 'attendance_record', c.attendance_id, { status: c.old_status }, { status: decision === 'approved' ? c.new_status : c.old_status });
      return { id, status: decision };
    });
  }

  // -------------------------------------------------- unmarked (FR-ATT-07)
  async unmarked(a: AuthCtx, date?: string) {
    const d = date ?? todayIn(a.timezone);
    return this.db.tx(a.tenantId, q => unmarkedSections(q, a.tenantId, d, a.perms['attendance.mark'] === 'assigned' ? a.staffId : null));
  }

  // ------------------------------------------------- reports (FR-ATT-06/13)
  async report(a: AuthCtx, f: { scope: 'student' | 'section' | 'class' | 'school'; id?: string; from: string; to: string }) {
    return this.db.tx(a.tenantId, async q => {
      const vs = a.perms['attendance.view'];
      if (!vs) throw Errors.forbidden();
      if (f.scope === 'student') {
        await assertStudent(q, a, f.id!, 'attendance.view');
        const days = await q.many(
          `SELECT ar.on_date AS "date", ar.status, ar.remark, c.name || '-' || sec.name AS "sectionLabel"
             FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
            WHERE e.student_id = $1 AND ar.on_date BETWEEN $2 AND $3 ORDER BY ar.on_date`, [f.id, f.from, f.to]);
        const st = await q.one(`SELECT full_name, gr_no FROM student WHERE id = $1`, [f.id]);
        const c = counts(days);
        const marked = days.length;
        return { scope: 'student', title: `${st.full_name} (${st.gr_no})`, from: f.from, to: f.to, counts: c,
          percentage: marked ? Math.round(((c.present + c.late + c.half_day * 0.5) / (marked - c.leave || 1)) * 1000) / 10 : null, days, threshold: LOW_THRESHOLD };
      }
      if (f.scope === 'section') {
        if (vs !== 'school') {
          if (vs !== 'assigned' || !(await teacherSectionIds(q, a.staffId)).includes(f.id!)) throw Errors.forbidden();
        }
        const sec = await this.sectionCampus(q, f.id!);
        const rows = await q.many(
          `SELECT s.id AS "studentId", e.roll_no AS "rollNo", s.full_name AS "fullName",
                  count(*) FILTER (WHERE ar.status = 'present')::int AS present, count(*) FILTER (WHERE ar.status = 'absent')::int AS absent,
                  count(*) FILTER (WHERE ar.status = 'late')::int AS late, count(*) FILTER (WHERE ar.status = 'leave')::int AS leave,
                  count(*) FILTER (WHERE ar.status = 'half_day')::int AS half_day, count(ar.id)::int AS marked,
                  COALESCE(json_object_agg(ar.on_date, ar.status) FILTER (WHERE ar.id IS NOT NULL), '{}') AS days
             FROM enrolment e JOIN student s ON s.id = e.student_id
             LEFT JOIN attendance_record ar ON ar.enrolment_id = e.id AND ar.on_date BETWEEN $2 AND $3
            WHERE e.section_id = $1 AND e.valid_from <= $3 AND (e.valid_to IS NULL OR e.valid_to >= $2)
            GROUP BY s.id, e.roll_no, s.full_name ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`, [f.id, f.from, f.to]);
        for (const r of rows) r.percentage = r.marked - r.leave > 0 ? Math.round(((r.present + r.late + r.half_day * 0.5) / (r.marked - r.leave)) * 1000) / 10 : null;
        const dates = (await q.many(`SELECT DISTINCT ar.on_date AS d FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id
                                      WHERE e.section_id = $1 AND ar.on_date BETWEEN $2 AND $3 ORDER BY 1`, [f.id, f.from, f.to])).map(x => x.d);
        return { scope: 'section', title: sec.label, from: f.from, to: f.to, dates, rows, threshold: LOW_THRESHOLD,
          lowCount: rows.filter(r => r.percentage !== null && r.percentage < LOW_THRESHOLD).length };
      }
      if (vs !== 'school') throw Errors.forbidden();
      const rows = await q.many(
        `SELECT sec.id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel", c.id AS "classId",
                count(*) FILTER (WHERE ar.status = 'present')::int AS present, count(*) FILTER (WHERE ar.status = 'absent')::int AS absent,
                count(*) FILTER (WHERE ar.status = 'late')::int AS late, count(*) FILTER (WHERE ar.status = 'leave')::int AS leave,
                count(*) FILTER (WHERE ar.status = 'half_day')::int AS half_day, count(ar.id)::int AS marked
           FROM section sec JOIN school_class c ON c.id = sec.class_id JOIN academic_session se ON se.id = sec.session_id AND se.is_active
           LEFT JOIN enrolment e ON e.section_id = sec.id LEFT JOIN attendance_record ar ON ar.enrolment_id = e.id AND ar.on_date BETWEEN $1 AND $2
          WHERE ($3::uuid IS NULL OR c.id = $3)
          GROUP BY sec.id, c.id, c.name, sec.name, c.sort_order ORDER BY c.sort_order, sec.name`, [f.from, f.to, f.scope === 'class' ? f.id : null]);
      for (const r of rows) r.percentage = r.marked - r.leave > 0 ? Math.round(((r.present + r.late + r.half_day * 0.5) / (r.marked - r.leave)) * 1000) / 10 : null;
      return { scope: f.scope, title: f.scope === 'class' ? 'Class summary' : 'Whole school', from: f.from, to: f.to, rows, threshold: LOW_THRESHOLD };
    });
  }

  async reportFile(a: AuthCtx, f: { scope: 'student' | 'section' | 'class' | 'school'; id?: string; from: string; to: string }, format: 'pdf' | 'csv') {
    const r: any = await this.report(a, f);
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    const L = { present: 'P', absent: 'A', late: 'L', leave: 'LV', half_day: 'H' } as Record<string, string>;
    let columns: { label: string; width: number; align?: 'left' | 'center' | 'right' }[], rows: any[][];
    if (r.scope === 'student') {
      columns = [{ label: 'Date', width: 2 }, { label: 'Status', width: 2 }, { label: 'Section', width: 2 }, { label: 'Remark', width: 4 }];
      rows = r.days.map((d: any) => [d.date, d.status, d.sectionLabel, d.remark ?? '']);
      rows.push(['Total', `P ${r.counts.present} · A ${r.counts.absent} · L ${r.counts.late} · LV ${r.counts.leave}`, `${r.percentage ?? '—'}%`, '']);
    } else if (r.scope === 'section') {
      const dates: string[] = r.dates.slice(0, 31);
      columns = [{ label: 'Roll', width: 1 }, { label: 'Student', width: 5 }, ...dates.map(d => ({ label: d.slice(8), width: 0.9, align: 'center' as const })),
        { label: 'P', width: 1, align: 'right' }, { label: 'A', width: 1, align: 'right' }, { label: '%', width: 1.3, align: 'right' }];
      rows = r.rows.map((s: any) => [s.rollNo ?? '', s.fullName, ...dates.map(d => L[s.days[d]] ?? ''), s.present + s.late, s.absent, s.percentage ?? '']);
    } else {
      columns = [{ label: 'Section', width: 3 }, { label: 'Present', width: 1.5, align: 'right' }, { label: 'Absent', width: 1.5, align: 'right' },
        { label: 'Late', width: 1.5, align: 'right' }, { label: 'Leave', width: 1.5, align: 'right' }, { label: '%', width: 1.5, align: 'right' }];
      rows = r.rows.map((s: any) => [s.sectionLabel, s.present, s.absent, s.late, s.leave, s.percentage ?? '']);
    }
    if (format === 'csv') return { body: csv(columns.map(c => c.label), rows), type: 'text/csv; charset=utf-8', ext: 'csv' };
    return {
      body: await tablePdf({ school: school.name, title: `Attendance — ${r.title}`, subtitle: `${r.from} to ${r.to} · P present, A absent, L late, LV leave, H half day`,
        columns, rows, landscape: r.scope === 'section', footnote: `Low attendance threshold ${LOW_THRESHOLD}%` }),
      type: 'application/pdf', ext: 'pdf',
    };
  }

  // -------------------------------------------- staff attendance (FR-STF-02)
  async staffSheet(a: AuthCtx, date: string, campusId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const hol = await holidayOn(q, date, campusId ?? null);
      const rows = await q.many(
        `SELECT s.id AS "staffId", s.full_name AS "fullName", s.designation, s.campus_id AS "campusId", c.name AS "campusName",
                sa.status, sa.source, sa.check_in_at AS "checkInAt", sa.check_out_at AS "checkOutAt", sa.outside_geofence AS "outsideGeofence",
                EXISTS (SELECT 1 FROM leave_application l WHERE l.staff_id = s.id AND l.status = 'approved' AND $1::date BETWEEN l.from_date AND l.to_date) AS "onLeave"
           FROM staff s JOIN campus c ON c.id = s.campus_id LEFT JOIN staff_attendance sa ON sa.staff_id = s.id AND sa.on_date = $1
          WHERE s.status <> 'left' AND ($2::uuid IS NULL OR s.campus_id = $2) ORDER BY c.name, s.full_name`, [date, campusId ?? null]);
      return { date, holiday: hol?.title ?? null, rows, counts: counts(rows.map(r => ({ status: r.status ?? (r.onLeave ? 'leave' : null) }))) };
    });
  }

  async markStaff(a: AuthCtx, b: { date: string; records: { staffId: string; status: AttStatus }[] }) {
    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      if (b.date > today) throw Errors.field('date', 'Cannot mark a future date');
      let cancelled = 0;
      for (const r of b.records) {
        const old = await q.one(`SELECT status FROM staff_attendance WHERE staff_id = $1 AND on_date = $2`, [r.staffId, b.date]);
        const onLeave = await q.one(`SELECT 1 FROM leave_application WHERE staff_id = $1 AND status = 'approved' AND $2::date BETWEEN from_date AND to_date`, [r.staffId, b.date]);
        const status = onLeave ? 'leave' : r.status;
        await q.exec(
          `INSERT INTO staff_attendance (tenant_id, staff_id, on_date, status, source, marked_by) VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (staff_id, on_date) DO UPDATE SET status = EXCLUDED.status, version = staff_attendance.version + 1, marked_by = EXCLUDED.marked_by, marked_at = now(),
             source = CASE WHEN staff_attendance.source = 'self_checkin' THEN 'self_checkin' ELSE EXCLUDED.source END`,
          [a.tenantId, r.staffId, b.date, status, onLeave ? 'leave_auto' : 'admin', a.userId]);
        // FR-SUB-07: a teacher marked present again cancels their substitutions.
        if (old && ['absent', 'leave'].includes(old.status) && ['present', 'late', 'half_day'].includes(status)) {
          cancelled += await cancelSubstitutionsFor(q, this.notifications, a.tenantId, r.staffId, b.date, b.date, 'teacher is present');
        }
      }
      await audit(q, actor(a), 'staff_attendance.marked', 'staff_attendance', null, undefined, { date: b.date, records: b.records.length });
      // Prompt from Appendix E.8: how many periods need cover?
      const absent = b.records.filter(r => ['absent', 'leave'].includes(r.status)).map(r => r.staffId);
      let periods = 0;
      for (const id of absent) periods += (await slotsOn(q, b.date, { staffId: id })).filter(s => s.kind === 'regular').length;
      return { saved: b.records.length, absentTeachers: absent.length, periodsNeedingCover: periods, substitutionsCancelled: cancelled };
    });
  }

  /** Self check-in with optional location; outside the campus geofence is flagged, not blocked (FR-STF-07). */
  async checkIn(a: AuthCtx, b: { latitude?: number; longitude?: number; out?: boolean }) {
    if (!a.staffId) throw Errors.forbidden('Only staff members can check in.');
    return this.db.tx(a.tenantId, async q => {
      const date = todayIn(a.timezone);
      const st = await q.one(
        `SELECT s.campus_id, c.latitude, c.longitude, c.geofence_m, t.settings->'calendar'->>'schoolStart' AS start
           FROM staff s JOIN campus c ON c.id = s.campus_id JOIN tenant t ON t.id = s.tenant_id WHERE s.id = $1`, [a.staffId]);
      if (await holidayOn(q, date, st.campus_id)) throw holiday('Today is a holiday');
      let outside = false;
      if (b.latitude != null && b.longitude != null && st.latitude && st.geofence_m) {
        const R = 6371000, rad = (x: number) => (x * Math.PI) / 180;
        const dLat = rad(b.latitude - Number(st.latitude)), dLng = rad(b.longitude - Number(st.longitude));
        const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(st.latitude))) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
        outside = 2 * R * Math.asin(Math.sqrt(h)) > st.geofence_m;
      } else if (st.latitude && st.geofence_m) outside = true; // location refused: allowed but flagged (Appendix E.8)
      if (b.out) {
        const n = await q.exec(`UPDATE staff_attendance SET check_out_at = now() WHERE staff_id = $1 AND on_date = $2 AND check_in_at IS NOT NULL`, [a.staffId, date]);
        if (!n) throw Errors.conflict('Check in first.');
        return { checkedOut: true };
      }
      const lp = localParts(a.timezone);
      const [sh, sm] = String(st.start || '08:00').split(':').map(Number);
      const late = lp.hour * 60 + Number(lp.hm.slice(3)) > sh * 60 + sm + 10;
      const r = await q.one(
        `INSERT INTO staff_attendance (tenant_id, staff_id, on_date, status, check_in_at, source, geo_lat, geo_lng, outside_geofence, marked_by)
         VALUES ($1,$2,$3,$4, now(), 'self_checkin', $5, $6, $7, $8)
         ON CONFLICT (staff_id, on_date) DO UPDATE SET check_in_at = COALESCE(staff_attendance.check_in_at, now()),
           status = CASE WHEN staff_attendance.status IN ('absent') THEN EXCLUDED.status ELSE staff_attendance.status END,
           geo_lat = EXCLUDED.geo_lat, geo_lng = EXCLUDED.geo_lng, outside_geofence = EXCLUDED.outside_geofence, version = staff_attendance.version + 1
         RETURNING status, check_in_at AS "checkInAt", outside_geofence AS "outsideGeofence"`,
        [a.tenantId, a.staffId, date, late ? 'late' : 'present', b.latitude ?? null, b.longitude ?? null, outside, a.userId]);
      await cancelSubstitutionsFor(q, this.notifications, a.tenantId, a.staffId!, date, date, 'teacher checked in');
      await audit(q, actor(a), 'staff_attendance.check_in', 'staff', a.staffId, undefined, { outside });
      return r;
    });
  }

  myStaffAttendance(a: AuthCtx, from: string, to: string) {
    if (!a.staffId) throw Errors.forbidden();
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT on_date AS "date", status, check_in_at AS "checkInAt", check_out_at AS "checkOutAt", outside_geofence AS "outsideGeofence", source
         FROM staff_attendance WHERE staff_id = $1 AND on_date BETWEEN $2 AND $3 ORDER BY on_date DESC`, [a.staffId, from, to]));
  }

  async staffReport(a: AuthCtx, f: { from: string; to: string; campusId?: string; staffId?: string }, format?: 'pdf' | 'csv') {
    const data = await this.db.tx(a.tenantId, async q => ({
      school: (await q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId])).name,
      rows: await q.many(
        `SELECT s.full_name AS "fullName", s.designation, c.name AS "campusName",
                count(*) FILTER (WHERE sa.status = 'present')::int AS present, count(*) FILTER (WHERE sa.status = 'absent')::int AS absent,
                count(*) FILTER (WHERE sa.status = 'late')::int AS late, count(*) FILTER (WHERE sa.status = 'leave')::int AS leave,
                count(*) FILTER (WHERE sa.status = 'half_day')::int AS half_day, count(sa.id) FILTER (WHERE sa.outside_geofence)::int AS flagged
           FROM staff s JOIN campus c ON c.id = s.campus_id LEFT JOIN staff_attendance sa ON sa.staff_id = s.id AND sa.on_date BETWEEN $1 AND $2
          WHERE s.status <> 'left' AND ($3::uuid IS NULL OR s.campus_id = $3) AND ($4::uuid IS NULL OR s.id = $4)
          GROUP BY s.id, s.full_name, s.designation, c.name ORDER BY c.name, s.full_name`, [f.from, f.to, f.campusId ?? null, f.staffId ?? null]),
    }));
    if (!format) return { from: f.from, to: f.to, rows: data.rows };
    const columns = [{ label: 'Staff', width: 4 }, { label: 'Designation', width: 3 }, { label: 'Present', width: 1.2, align: 'right' as const },
      { label: 'Absent', width: 1.2, align: 'right' as const }, { label: 'Late', width: 1.2, align: 'right' as const }, { label: 'Leave', width: 1.2, align: 'right' as const },
      { label: 'Half day', width: 1.2, align: 'right' as const }];
    const rows = data.rows.map(r => [r.fullName, r.designation, r.present, r.absent, r.late, r.leave, r.half_day]);
    if (format === 'csv') return { body: csv(columns.map(c => c.label), rows), type: 'text/csv; charset=utf-8', ext: 'csv' };
    return { body: await tablePdf({ school: data.school, title: 'Staff attendance', subtitle: `${f.from} to ${f.to}`, columns, rows }), type: 'application/pdf', ext: 'pdf' };
  }
}

/** Sections with active students and no attendance on a working day (optionally a teacher's own). */
export async function unmarkedSections(q: Q, tenantId: string, date: string, staffId: string | null) {
  if (!(await isWorkingDay(q, tenantId, date))) return [];
  return q.many(
    `SELECT sec.id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel", cp.name AS "campusName", st.full_name AS "classTeacher", st.user_id AS "classTeacherUserId",
            (SELECT count(*)::int FROM enrolment e WHERE e.section_id = sec.id AND e.status = 'active') AS students
       FROM section sec JOIN school_class c ON c.id = sec.class_id JOIN campus cp ON cp.id = c.campus_id
       JOIN academic_session se ON se.id = sec.session_id AND se.is_active LEFT JOIN staff st ON st.id = sec.class_teacher_id
      WHERE EXISTS (SELECT 1 FROM enrolment e WHERE e.section_id = sec.id AND e.status = 'active')
        AND NOT EXISTS (SELECT 1 FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id WHERE e.section_id = sec.id AND ar.on_date = $1)
        AND NOT EXISTS (SELECT 1 FROM holiday h WHERE $1::date BETWEEN h.starts_on AND h.ends_on AND (h.campus_id IS NULL OR h.campus_id = c.campus_id))
        AND ($2::uuid IS NULL OR sec.class_teacher_id = $2)
      ORDER BY c.sort_order, sec.name`, [date, staffId]);
}

/** FR-ATT-08: students absent on each of the last N school days with records. */
export async function consecutiveAbsences(q: Q, date: string, days = 3) {
  return q.many(
    `WITH last_days AS (SELECT DISTINCT on_date FROM attendance_record WHERE on_date <= $1 ORDER BY on_date DESC LIMIT $2)
     SELECT s.id, s.full_name, c.name || '-' || sec.name AS label, sec.class_teacher_id
       FROM enrolment e JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
      WHERE e.status = 'active' AND (SELECT count(*) FROM attendance_record ar WHERE ar.enrolment_id = e.id AND ar.status = 'absent'
                                       AND ar.on_date IN (SELECT on_date FROM last_days)) = $2
        AND (SELECT count(*) FROM last_days) = $2`, [date, days]);
}
