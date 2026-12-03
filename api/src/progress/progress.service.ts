import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { Db, Q } from '../db/db.service';
import { AuthCtx } from '../auth/auth.context';
import { audit } from '../common/audit';
import { Errors } from '../common/errors';
import { addDays, assertStudent, dowOf, isWorkingDay } from '../common/academic-scope';
import { NotificationsService } from '../notifications/notifications.service';

const actor = (a: AuthCtx) => ({ tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId });

export interface TemplateConfig {
  scale?: string[];
  skills?: { code: string; label: string }[];
  behaviour?: { code: string; label: string }[];
  subjectRemarks?: boolean;
  fields?: { code: string; label: string }[];
}

export const DEFAULT_TEMPLATES: { code: string; reportType: 'student' | 'teacher_work'; name: string; config: TemplateConfig }[] = [
  { code: 'STUDENT_TERM', reportType: 'student', name: 'Student progress report (term)', config: {
    scale: ['Excellent', 'Good', 'Satisfactory', 'Needs improvement'],
    skills: [{ code: 'reading', label: 'Reading' }, { code: 'writing', label: 'Writing' }, { code: 'numeracy', label: 'Numeracy' },
      { code: 'speaking', label: 'Speaking and listening' }, { code: 'homework', label: 'Homework completion' }],
    behaviour: [{ code: 'discipline', label: 'Discipline' }, { code: 'punctuality', label: 'Punctuality' }, { code: 'teamwork', label: 'Works well with others' }],
    subjectRemarks: true } },
  { code: 'TEACHER_MONTH', reportType: 'teacher_work', name: 'Teacher work progress (monthly)', config: {
    fields: [{ code: 'syllabus', label: 'Syllabus coverage notes' }, { code: 'assessments', label: 'Assessments and results' },
      { code: 'highlights', label: 'Highlights' }, { code: 'issues', label: 'Issues and support needed' }] } },
];

const REPORT_SELECT = `
  SELECT pr.id, pr.report_type AS "reportType", pr.period_id AS "periodId", pp.label AS "periodLabel", pr.status, pr.current_version AS version,
         pr.enrolment_id AS "enrolmentId", s.id AS "studentId", s.full_name AS "studentName", e.roll_no AS "rollNo", c.name || '-' || sec.name AS "sectionLabel",
         pr.staff_id AS "staffId", ts.full_name AS "teacherName", au.full_name AS "authorName", pr.author_staff_id AS "authorStaffId",
         pr.submitted_at AS "submittedAt", pr.approved_at AS "approvedAt", ap.full_name AS "approvedBy", pr.updated_at AS "updatedAt",
         v.content, v.review_comment AS "reviewComment", v.correction_reason AS "correctionReason"
    FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id
    JOIN progress_report_version v ON v.report_id = pr.id AND v.version = pr.current_version
    LEFT JOIN enrolment e ON e.id = pr.enrolment_id LEFT JOIN student s ON s.id = e.student_id
    LEFT JOIN section sec ON sec.id = e.section_id LEFT JOIN school_class c ON c.id = sec.class_id
    LEFT JOIN staff ts ON ts.id = pr.staff_id JOIN staff au ON au.id = pr.author_staff_id LEFT JOIN app_user ap ON ap.id = pr.approved_by`;

@Injectable()
export class ProgressService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------ templates
  async ensureTemplates(q: Q, tenantId: string) {
    for (const t of DEFAULT_TEMPLATES) {
      await q.exec(`INSERT INTO progress_template (tenant_id, code, report_type, name, config) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, code) DO NOTHING`,
        [tenantId, t.code, t.reportType, t.name, JSON.stringify(t.config)]);
    }
  }

  templates(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureTemplates(q, a.tenantId);
      return q.many(`SELECT code, report_type AS "reportType", name, config, active, updated_at AS "updatedAt" FROM progress_template ORDER BY report_type, name`);
    });
  }

  /** FR-PRG-01: templates configured by Admin. */
  saveTemplate(a: AuthCtx, code: string, b: { name: string; reportType: 'student' | 'teacher_work'; config: TemplateConfig; active: boolean }) {
    if (b.reportType === 'student' && !(b.config.scale?.length && (b.config.skills?.length || b.config.behaviour?.length || b.config.subjectRemarks))) {
      throw Errors.field('config', 'A student template needs a rating scale and at least one skill, behaviour item or subject remarks');
    }
    if (b.reportType === 'teacher_work' && !b.config.fields?.length) throw Errors.field('config', 'A teacher work template needs at least one field');
    return this.db.tx(a.tenantId, async q => {
      await q.exec(`INSERT INTO progress_template (tenant_id, code, report_type, name, config, active) VALUES ($1,$2,$3,$4,$5,$6)
                    ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name, config = EXCLUDED.config, active = EXCLUDED.active, updated_at = now()`,
        [a.tenantId, code, b.reportType, b.name, JSON.stringify(b.config), b.active]);
      await audit(q, actor(a), 'progress.template_saved', 'progress_template', a.tenantId, undefined, { code, ...b });
      return { code };
    });
  }

  // ------------------------------------------------------------ periods
  periods(a: AuthCtx, type?: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT pp.id, pp.report_type AS "reportType", pp.label, pp.template_code AS "templateCode", pp.starts_on AS "startsOn", pp.ends_on AS "endsOn", pp.deadline,
              (SELECT count(*)::int FROM progress_report pr WHERE pr.period_id = pp.id AND pr.status = 'approved') AS approved,
              (SELECT count(*)::int FROM progress_report pr WHERE pr.period_id = pp.id AND pr.status = 'submitted') AS submitted
         FROM progress_period pp JOIN academic_session se ON se.id = pp.session_id
        WHERE ($1::text IS NULL OR pp.report_type = $1) ORDER BY pp.starts_on DESC`, [type ?? null]));
  }

  createPeriod(a: AuthCtx, b: { reportType: 'student' | 'teacher_work'; label: string; templateCode: string; startsOn: string; endsOn: string; deadline: string }) {
    if (b.endsOn < b.startsOn) throw Errors.field('endsOn', 'The end date is before the start date');
    return this.db.tx(a.tenantId, async q => {
      await this.ensureTemplates(q, a.tenantId);
      const t = await q.one(`SELECT report_type FROM progress_template WHERE code = $1 AND active`, [b.templateCode]);
      if (!t || t.report_type !== b.reportType) throw Errors.field('templateCode', 'Choose an active template of the same report type');
      const se = await q.one(`SELECT id FROM academic_session WHERE is_active`);
      try {
        const r = await q.one(`INSERT INTO progress_period (tenant_id, session_id, report_type, label, template_code, starts_on, ends_on, deadline, created_by)
                               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`, [a.tenantId, se.id, b.reportType, b.label, b.templateCode, b.startsOn, b.endsOn, b.deadline, a.userId]);
        await audit(q, actor(a), 'progress.period_created', 'progress_period', r.id, undefined, b);
        return { id: r.id };
      } catch (e: any) {
        if (e?.code === '23505') throw Errors.conflict(`A ${b.reportType === 'student' ? 'student' : 'teacher work'} period called "${b.label}" already exists.`);
        throw e;
      }
    });
  }

  private async period(q: Q, id: string) {
    const p = await q.one(`SELECT pp.*, pt.config, pt.name AS template_name FROM progress_period pp JOIN progress_template pt ON pt.code = pp.template_code WHERE pp.id = $1`, [id]);
    if (!p) throw Errors.notFound('Report period');
    return p;
  }

  // ------------------------------------------------------- auto-filled data
  private async attendanceSummary(q: Q, enrolmentId: string, from: string, to: string) {
    const r = await q.one(`SELECT count(*) FILTER (WHERE status IN ('present','late'))::int AS present, count(*) FILTER (WHERE status = 'late')::int AS late,
                                  count(*) FILTER (WHERE status = 'absent')::int AS absent, count(*) FILTER (WHERE status = 'leave')::int AS leave,
                                  count(*) FILTER (WHERE status <> 'leave')::int AS days
                             FROM attendance_record WHERE enrolment_id = $1 AND on_date BETWEEN $2 AND $3`, [enrolmentId, from, to]);
    return { ...r, percentage: r.days ? Math.round((r.present / r.days) * 1000) / 10 : null };
  }

  /** FR-PRG-01(b): syllabus coverage from planners, classes taken, assessments held. */
  private async teacherWorkAuto(q: Q, tenantId: string, staffId: string, from: string, to: string) {
    const planner = await q.one(
      `SELECT count(DISTINCT p.id)::int AS planners, count(DISTINCT p.id) FILTER (WHERE p.status IN ('submitted','reviewed'))::int AS submitted,
              count(i.id)::int AS items, count(i.id) FILTER (WHERE i.coverage = 'done')::int AS done, count(i.id) FILTER (WHERE i.coverage = 'partly')::int AS partly
         FROM planner p LEFT JOIN planner_item i ON i.planner_id = p.id WHERE p.staff_id = $1 AND p.start_date <= $3 AND p.end_date >= $2`, [staffId, from, to]);
    const perDow = new Map((await q.many(
      `SELECT p.day_of_week AS dow, count(*)::int AS n FROM timetable_entry te JOIN period p ON p.id = te.period_id JOIN timetable_version tv ON tv.id = te.version_id
        WHERE te.staff_id = $1 AND tv.status = 'published' GROUP BY p.day_of_week`, [staffId])).map(r => [Number(r.dow), r.n]));
    const off = new Set((await q.many(`SELECT on_date::text AS d FROM staff_attendance WHERE staff_id = $1 AND status IN ('absent','leave') AND on_date BETWEEN $2 AND $3`, [staffId, from, to])).map(r => r.d));
    let scheduled = 0, taken = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (!(await isWorkingDay(q, tenantId, d)) || await q.one(`SELECT 1 FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on AND campus_id IS NULL`, [d])) continue;
      const n = perDow.get(dowOf(d)) ?? 0;
      scheduled += n;
      if (!off.has(d)) taken += n;
    }
    const subs = await q.one(`SELECT count(*)::int AS n FROM substitution WHERE substitute_staff_id = $1 AND status = 'approved' AND on_date BETWEEN $2 AND $3`, [staffId, from, to]);
    const hw = await q.one(`SELECT count(*)::int AS n FROM diary_entry WHERE created_by = $1 AND entry_type = 'homework' AND status = 'published' AND entry_date BETWEEN $2 AND $3`, [staffId, from, to]);
    const exams = await q.one(
      `SELECT count(*)::int AS n FROM exam_subject es WHERE es.exam_date BETWEEN $2 AND $3
          AND EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = $1 AND ta.section_id = es.section_id AND ta.subject_id = es.subject_id)`, [staffId, from, to]);
    const lectures = await q.one(`SELECT count(*) FILTER (WHERE status = 'completed')::int AS held, count(*)::int AS scheduled FROM online_lecture
                                   WHERE host_staff_id = $1 AND (starts_at AT TIME ZONE 'UTC')::date BETWEEN $2 AND $3`, [staffId, from, to]);
    return {
      planner: { ...planner, coveragePercent: planner.items ? Math.round(((planner.done + planner.partly * 0.5) / planner.items) * 1000) / 10 : null },
      classes: { scheduled, taken, substitutionsTaken: subs.n }, assessments: { homework: hw.n, examPapers: exams.n }, onlineLectures: lectures,
    };
  }

  // -------------------------------------------------------- student reports
  /** Sections the caller writes student reports for: class teacher (or school scope = all). */
  private async assertAuthorOfSection(q: Q, a: AuthCtx, sectionId: string) {
    if (a.perms['progress.write'] === 'school' || a.perms['progress.review'] === 'school') return;
    const s = await q.one(`SELECT class_teacher_id FROM section WHERE id = $1`, [sectionId]);
    if (!s) throw Errors.notFound('Section');
    if (!a.perms['progress.write'] || s.class_teacher_id !== a.staffId) throw Errors.forbidden('Student progress reports are prepared by the class teacher.');
  }

  /** FR-PRG-02: bulk entry for a whole section; auto-filled fields read-only. */
  sheet(a: AuthCtx, periodId: string, sectionId: string) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.period(q, periodId);
      if (p.report_type !== 'student') throw Errors.field('periodId', 'This is a teacher work report period');
      await this.assertAuthorOfSection(q, a, sectionId);
      const subjects = await q.many(`SELECT DISTINCT sb.id, sb.name FROM teacher_assignment ta JOIN subject sb ON sb.id = ta.subject_id WHERE ta.section_id = $1 ORDER BY sb.name`, [sectionId]);
      const students = await q.many(
        `SELECT e.id AS "enrolmentId", s.id AS "studentId", s.full_name AS "studentName", e.roll_no AS "rollNo",
                pr.id AS "reportId", pr.status, pr.current_version AS version, v.content, v.review_comment AS "reviewComment"
           FROM enrolment e JOIN student s ON s.id = e.student_id
           LEFT JOIN progress_report pr ON pr.enrolment_id = e.id AND pr.period_id = $2 AND pr.report_type = 'student'
           LEFT JOIN progress_report_version v ON v.report_id = pr.id AND v.version = pr.current_version
          WHERE e.section_id = $1 AND e.status = 'active' ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`, [sectionId, periodId]);
      for (const st of students) st.auto = { attendance: await this.attendanceSummary(q, st.enrolmentId, p.starts_on, p.ends_on) };
      const sec = await q.one(`SELECT c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [sectionId]);
      return { period: { id: p.id, label: p.label, deadline: p.deadline, startsOn: p.starts_on, endsOn: p.ends_on, templateName: p.template_name }, template: p.config,
        sectionLabel: sec.label, subjects, students };
    });
  }

  saveSheet(a: AuthCtx, periodId: string, sectionId: string, reports: { enrolmentId: string; content: any }[]) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.period(q, periodId);
      if (p.report_type !== 'student') throw Errors.field('periodId', 'This is a teacher work report period');
      await this.assertAuthorOfSection(q, a, sectionId);
      if (!a.staffId) throw Errors.forbidden('Only staff can prepare reports.');
      let saved = 0;
      for (const r of reports) {
        const en = await q.one(`SELECT id FROM enrolment WHERE id = $1 AND section_id = $2 AND status = 'active'`, [r.enrolmentId, sectionId]);
        if (!en) throw Errors.field('reports', 'A student in the list is not in this section');
        const content = this.cleanStudentContent(p.config, r.content);
        await this.upsertDraft(q, a, { reportType: 'student', periodId, periodLabel: p.label, templateCode: p.template_code, enrolmentId: r.enrolmentId, content });
        saved++;
      }
      return { saved };
    });
  }

  private cleanStudentContent(cfg: TemplateConfig, c: any) {
    const scale = cfg.scale ?? [];
    const pick = (items: { code: string }[] | undefined, src: any) => Object.fromEntries((items ?? []).map(i => [i.code, scale.includes(src?.[i.code]) ? src[i.code] : null]));
    return {
      skills: pick(cfg.skills, c?.skills), behaviour: pick(cfg.behaviour, c?.behaviour),
      subjects: cfg.subjectRemarks ? (Array.isArray(c?.subjects) ? c.subjects.slice(0, 20).map((s: any) => ({ subjectId: String(s.subjectId ?? ''), subject: String(s.subject ?? '').slice(0, 60), remark: String(s.remark ?? '').slice(0, 300) })) : []) : [],
      strengths: String(c?.strengths ?? '').slice(0, 600), improve: String(c?.improve ?? '').slice(0, 600), comment: String(c?.comment ?? '').slice(0, 600),
    };
  }

  private async upsertDraft(q: Q, a: AuthCtx, b: { reportType: 'student' | 'teacher_work'; periodId: string; periodLabel: string; templateCode: string; enrolmentId?: string; staffId?: string; content: any }) {
    const ex = await q.one(`SELECT id, status, current_version FROM progress_report WHERE period_id = $1 AND ${b.reportType === 'student' ? 'enrolment_id' : 'staff_id'} = $2 FOR UPDATE`,
      [b.periodId, b.enrolmentId ?? b.staffId]);
    if (ex && !['draft', 'returned'].includes(ex.status)) throw Errors.conflict(ex.status === 'approved' ? 'Approved reports are locked; ask the Principal for a correction.' : 'Submitted reports are read-only until returned.');
    if (!ex) {
      const r = await q.one(
        `INSERT INTO progress_report (tenant_id, report_type, enrolment_id, staff_id, author_staff_id, period_label, template_code, period_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, b.reportType, b.enrolmentId ?? null, b.staffId ?? null, a.staffId, b.periodLabel, b.templateCode, b.periodId]);
      await q.exec(`INSERT INTO progress_report_version (tenant_id, report_id, version, content, created_by) VALUES ($1,$2,1,$3,$4)`, [a.tenantId, r.id, JSON.stringify(b.content), a.userId]);
      return r.id;
    }
    await q.exec(`UPDATE progress_report_version SET content = $3, created_by = $4 WHERE report_id = $1 AND version = $2`, [ex.id, ex.current_version, JSON.stringify(b.content), a.userId]);
    await q.exec(`UPDATE progress_report SET updated_at = now(), author_staff_id = $2 WHERE id = $1`, [ex.id, a.staffId]);
    return ex.id;
  }

  // ------------------------------------------------------ teacher work report
  myWorkReport(a: AuthCtx, periodId: string, staffId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.period(q, periodId);
      if (p.report_type !== 'teacher_work') throw Errors.field('periodId', 'This is a student report period');
      const sid = staffId && a.perms['progress.review'] ? staffId : a.staffId;
      if (!sid) throw Errors.forbidden('Only staff have work reports.');
      const r = await q.one(`${REPORT_SELECT} WHERE pr.period_id = $1 AND pr.staff_id = $2`, [periodId, sid]);
      const t = await q.one(`SELECT full_name FROM staff WHERE id = $1`, [sid]);
      return { period: { id: p.id, label: p.label, deadline: p.deadline, startsOn: p.starts_on, endsOn: p.ends_on, templateName: p.template_name }, template: p.config,
        teacherName: t.full_name, report: r, auto: await this.teacherWorkAuto(q, a.tenantId, sid, p.starts_on, p.ends_on) };
    });
  }

  saveWorkReport(a: AuthCtx, periodId: string, fields: Record<string, string>) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.period(q, periodId);
      if (p.report_type !== 'teacher_work') throw Errors.field('periodId', 'This is a student report period');
      if (!a.staffId || !a.perms['progress.write']) throw Errors.forbidden();
      const cfg: TemplateConfig = p.config;
      const content = { fields: Object.fromEntries((cfg.fields ?? []).map(f => [f.code, String(fields[f.code] ?? '').slice(0, 1500)])) };
      const id = await this.upsertDraft(q, a, { reportType: 'teacher_work', periodId, periodLabel: p.label, templateCode: p.template_code, staffId: a.staffId, content });
      return { id };
    });
  }

  // ------------------------------------------------------------ workflow
  /** FR-PRG-03: submit to Admin/Principal. Auto fields are snapshotted at submission. */
  submit(a: AuthCtx, ids: string[]) {
    return this.db.tx(a.tenantId, async q => {
      let n = 0;
      for (const id of ids) {
        const r = await q.one(`SELECT pr.*, pp.starts_on, pp.ends_on FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id WHERE pr.id = $1 FOR UPDATE OF pr`, [id]);
        if (!r) throw Errors.notFound('Report');
        if (r.author_staff_id !== a.staffId && a.perms['progress.write'] !== 'school') throw Errors.forbidden('You can submit only your own reports.');
        if (!['draft', 'returned'].includes(r.status)) continue;
        const v = await q.one(`SELECT content FROM progress_report_version WHERE report_id = $1 AND version = $2`, [id, r.current_version]);
        if (r.report_type === 'student') {
          const empty = !Object.values(v.content.skills ?? {}).some(Boolean) && !Object.values(v.content.behaviour ?? {}).some(Boolean) && !v.content.comment && !v.content.strengths;
          if (empty) throw Errors.field('ids', 'One of the reports is still empty. Fill in ratings or comments before submitting.');
        }
        const auto = r.report_type === 'student' ? { attendance: await this.attendanceSummary(q, r.enrolment_id, r.starts_on, r.ends_on) }
          : await this.teacherWorkAuto(q, a.tenantId, r.staff_id, r.starts_on, r.ends_on);
        await q.exec(`UPDATE progress_report_version SET content = content || jsonb_build_object('auto', $3::jsonb) WHERE report_id = $1 AND version = $2`, [id, r.current_version, JSON.stringify(auto)]);
        await q.exec(`UPDATE progress_report SET status = 'submitted', submitted_at = now(), updated_at = now() WHERE id = $1`, [id]);
        n++;
      }
      await audit(q, actor(a), 'progress.submitted', 'progress_report', ids[0], undefined, { ids, submitted: n });
      return { submitted: n };
    });
  }

  list(a: AuthCtx, f: { periodId?: string; status?: string; sectionId?: string; type?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const reviewer = !!a.perms['progress.review'];
      if (!reviewer && !a.perms['progress.write']) throw Errors.forbidden();
      return q.many(
        `${REPORT_SELECT} WHERE ($1::uuid IS NULL OR pr.period_id = $1) AND ($2::text IS NULL OR pr.status = $2) AND ($3::uuid IS NULL OR e.section_id = $3)
            AND ($4::text IS NULL OR pr.report_type = $4) AND ($5 OR pr.author_staff_id = $6 OR pr.staff_id = $6)
          ORDER BY pr.status = 'submitted' DESC, pp.starts_on DESC, "sectionLabel", "rollNo" LIMIT 500`,
        [f.periodId ?? null, f.status ?? null, f.sectionId ?? null, f.type ?? null, reviewer, a.staffId ?? '00000000-0000-0000-0000-000000000000']);
    });
  }

  /** FR-PRG-04: nothing visible to families before approval; teacher work reports only to Admin/Principal (and the author). */
  private async loadVisible(q: Q, a: AuthCtx, id: string) {
    const r = await q.one(`${REPORT_SELECT} WHERE pr.id = $1`, [id]);
    if (!r) throw Errors.notFound('Report');
    if (a.perms['progress.review']) return r;
    if (a.staffId && (r.authorStaffId === a.staffId || r.staffId === a.staffId)) return r;
    if (r.reportType === 'student' && r.status === 'approved' && a.perms['progress.view']) {
      await assertStudent(q, a, r.studentId, 'progress.view');
      if (['own', 'linked'].includes(a.perms['progress.view'] ?? '')) delete r.reviewComment;
      return r;
    }
    throw Errors.notFound('Report');
  }

  detail(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.loadVisible(q, a, id);
      const p = await this.period(q, r.periodId);
      const history = a.perms['progress.review'] || (a.staffId && r.authorStaffId === a.staffId)
        ? await q.many(`SELECT v.version, v.review_action AS "reviewAction", v.review_comment AS "reviewComment", v.correction_reason AS "correctionReason",
                               u.full_name AS "reviewedBy", v.reviewed_at AS "reviewedAt", v.created_at AS "createdAt"
                          FROM progress_report_version v LEFT JOIN app_user u ON u.id = v.reviewed_by WHERE v.report_id = $1 ORDER BY v.version`, [id])
        : await q.many(`SELECT version, correction_reason AS "correctionReason", created_at AS "createdAt" FROM progress_report_version WHERE report_id = $1 AND (review_action = 'approved' OR correction_reason IS NOT NULL) ORDER BY version`, [id]);
      return { ...r, template: p.config, period: { label: p.label, startsOn: p.starts_on, endsOn: p.ends_on }, history };
    });
  }

  /** FR-PRG-03/04: approve (family notified) or return with comments; decision time and reviewer recorded. */
  review(a: AuthCtx, ids: string[], action: 'approve' | 'return', comment?: string) {
    if (action === 'return' && !comment?.trim()) throw Errors.field('comment', 'Say what needs changing', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      let n = 0;
      for (const id of ids) {
        const r = await q.one(`SELECT pr.*, pp.label FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id WHERE pr.id = $1 FOR UPDATE OF pr`, [id]);
        if (!r) throw Errors.notFound('Report');
        if (r.status !== 'submitted') { if (ids.length === 1) throw Errors.conflict('Only submitted reports can be reviewed.'); continue; }
        await q.exec(`UPDATE progress_report_version SET review_action = $3, review_comment = $4, reviewed_by = $5, reviewed_at = now() WHERE report_id = $1 AND version = $2`,
          [id, r.current_version, action === 'approve' ? 'approved' : 'returned', comment ?? null, a.userId]);
        await q.exec(`UPDATE progress_report SET status = $2, approved_at = CASE WHEN $2 = 'approved' THEN now() ELSE approved_at END,
                        approved_by = CASE WHEN $2 = 'approved' THEN $3::uuid ELSE approved_by END, updated_at = now() WHERE id = $1`, [id, action === 'approve' ? 'approved' : 'returned', a.userId]);
        if (action === 'approve') await this.notifyPublished(q, a.tenantId, r, false);
        else {
          const author = (await q.one(`SELECT user_id FROM staff WHERE id = $1`, [r.author_staff_id]))?.user_id;
          if (author) await this.notifications.notify(q, a.tenantId, { event: 'PROGRESS_REPORT_RETURNED', dedupeKey: `progress:${id}:returned:${r.current_version}:${Date.now()}`,
            toUsers: [author], title: `Progress report returned (${r.label})`, body: comment!, link: `/progress?period=${r.period_id}` });
        }
        n++;
      }
      await audit(q, actor(a), `progress.${action === 'approve' ? 'approved' : 'returned'}`, 'progress_report', ids[0], undefined, { ids, comment });
      return { reviewed: n };
    });
  }

  private async notifyPublished(q: Q, tenantId: string, r: any, corrected: boolean) {
    if (r.report_type !== 'student') return;
    const st = await q.one(`SELECT s.id, s.full_name, s.user_id FROM enrolment e JOIN student s ON s.id = e.student_id WHERE e.id = $1`, [r.enrolment_id]);
    const gs = (await q.many(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [st.id])).map(x => x.guardian_id);
    await this.notifications.notify(q, tenantId, { event: 'PROGRESS_REPORT_PUBLISHED', dedupeKey: `progress:${r.id}:v${r.current_version}`, toGuardians: gs, toUsers: st.user_id ? [st.user_id] : [],
      title: `${corrected ? 'Corrected progress report' : 'Progress report'}: ${st.full_name}`, body: `${r.label ?? r.period_label} progress report is available.`,
      link: `/progress?student=${st.id}&report=${r.id}`,
      text: { en: `${st.full_name}'s ${r.label ?? r.period_label} progress report is ${corrected ? 'corrected and ' : ''}available in the school portal.`,
        ur: `${st.full_name} کی ${r.label ?? r.period_label} کی پیش رفت رپورٹ ${corrected ? 'درست کر کے ' : ''}اسکول پورٹل میں دستیاب ہے۔` },
      vars: { title: `Progress report: ${st.full_name}` } });
  }

  /** FR-PRG-05: approved reports are locked; a correction creates a new version with a reason and re-notifies. */
  correct(a: AuthCtx, id: string, content: any, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(`SELECT pr.*, pp.label, pt.config FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id JOIN progress_template pt ON pt.code = pp.template_code
                              WHERE pr.id = $1 FOR UPDATE OF pr`, [id]);
      if (!r) throw Errors.notFound('Report');
      if (r.status !== 'approved') throw Errors.conflict('Only approved reports are corrected; edit drafts directly.');
      const prev = await q.one(`SELECT content FROM progress_report_version WHERE report_id = $1 AND version = $2`, [id, r.current_version]);
      const clean = r.report_type === 'student' ? this.cleanStudentContent(r.config, content)
        : { fields: Object.fromEntries((r.config.fields ?? []).map((f: any) => [f.code, String(content?.fields?.[f.code] ?? '').slice(0, 1500)])) };
      const next = r.current_version + 1;
      await q.exec(`INSERT INTO progress_report_version (tenant_id, report_id, version, content, review_action, reviewed_by, reviewed_at, correction_reason, created_by)
                    VALUES ($1,$2,$3,$4,'approved',$5, now(), $6, $5)`, [a.tenantId, id, next, JSON.stringify({ ...clean, auto: prev.content.auto }), a.userId, reason]);
      await q.exec(`UPDATE progress_report SET current_version = $2, approved_at = now(), approved_by = $3, updated_at = now() WHERE id = $1`, [id, next, a.userId]);
      await this.notifyPublished(q, a.tenantId, { ...r, current_version: next }, true);
      await audit(q, actor(a), 'progress.corrected', 'progress_report', id, { version: r.current_version }, { version: next, reason });
      return { id, version: next };
    });
  }

  // ------------------------------------------------------ family view, history, PDF
  /** FR-PRG-06: history across sessions with a trend of ratings. */
  studentReports(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, studentId, 'progress.view');
      const family = ['own', 'linked'].includes(a.perms['progress.view'] ?? '');
      const rows = await q.many(
        `${REPORT_SELECT} WHERE s.id = $1 AND pr.report_type = 'student' AND ($2 = false OR pr.status = 'approved') ORDER BY pp.starts_on`, [studentId, family]);
      const scale = (await q.one(`SELECT config FROM progress_template WHERE report_type = 'student' AND active ORDER BY updated_at DESC LIMIT 1`))?.config?.scale ?? [];
      const score = (v: string) => (scale.indexOf(v) >= 0 ? scale.length - scale.indexOf(v) : null);
      const trend = rows.filter(r => r.status === 'approved').map(r => {
        const vals = [...Object.values(r.content.skills ?? {}), ...Object.values(r.content.behaviour ?? {})].map(v => score(String(v))).filter((x): x is number => x != null);
        return { period: r.periodLabel, average: vals.length ? Math.round((vals.reduce((s, x) => s + x, 0) / vals.length) * 100) / 100 : null, max: scale.length,
          attendance: r.content.auto?.attendance?.percentage ?? null };
      });
      if (family) rows.forEach(r => delete r.reviewComment);
      return { reports: rows, trend, scale };
    });
  }

  async pdf(a: AuthCtx, id: string): Promise<Buffer> {
    const d = await this.detail(a, id);
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    return new Promise(resolve => {
      const doc = new PDFDocument({ size: 'A4', margin: 44 });
      const chunks: Buffer[] = [];
      doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.fontSize(16).text(school.name, { align: 'center' }).moveDown(0.2);
      doc.fontSize(12).text(d.reportType === 'student' ? 'Student Progress Report' : 'Teacher Work Progress Report', { align: 'center' });
      doc.fontSize(10).fillColor('#555').text(`${d.periodLabel} (${d.period.startsOn} to ${d.period.endsOn})${d.version > 1 ? ` · version ${d.version}` : ''}`, { align: 'center' }).fillColor('#000').moveDown();
      if (d.reportType === 'student') {
        doc.fontSize(11).text(`Student: ${d.studentName}    Class: ${d.sectionLabel}    Roll: ${d.rollNo ?? '—'}`).moveDown(0.5);
        const at = d.content.auto?.attendance;
        if (at) doc.fontSize(10).text(`Attendance: ${at.present} of ${at.days} days (${at.percentage ?? '—'}%) · late ${at.late} · leave ${at.leave}`).moveDown(0.5);
        const section = (title: string, items: any[] | undefined, vals: any) => {
          if (!items?.length) return;
          doc.fontSize(11).text(title, { underline: true }).moveDown(0.2);
          for (const i of items) doc.fontSize(10).text(`${i.label}: ${vals?.[i.code] ?? '—'}`);
          doc.moveDown(0.5);
        };
        section('Skills', d.template.skills, d.content.skills);
        section('Behaviour', d.template.behaviour, d.content.behaviour);
        if (d.content.subjects?.length) {
          doc.fontSize(11).text('Subject remarks', { underline: true }).moveDown(0.2);
          for (const s of d.content.subjects) if (s.remark) doc.fontSize(10).text(`${s.subject}: ${s.remark}`);
          doc.moveDown(0.5);
        }
        for (const [k, label] of [['strengths', 'Strengths'], ['improve', 'Areas to improve'], ['comment', 'Class teacher\'s comment']] as const) {
          if (d.content[k]) doc.fontSize(11).text(label, { underline: true }).fontSize(10).text(d.content[k]).moveDown(0.5);
        }
      } else {
        doc.fontSize(11).text(`Teacher: ${d.teacherName}`).moveDown(0.5);
        const au = d.content.auto;
        if (au) {
          doc.fontSize(10).text(`Classes taken: ${au.classes.taken} of ${au.classes.scheduled} (+${au.classes.substitutionsTaken} substitutions)`);
          doc.text(`Planners: ${au.planner.submitted} of ${au.planner.planners} submitted · syllabus coverage ${au.planner.coveragePercent ?? '—'}%`);
          doc.text(`Assessments: ${au.assessments.homework} homework, ${au.assessments.examPapers} exam papers · online lectures held ${au.onlineLectures.held} of ${au.onlineLectures.scheduled}`).moveDown(0.5);
        }
        for (const f of d.template.fields ?? []) if (d.content.fields?.[f.code]) doc.fontSize(11).text(f.label, { underline: true }).fontSize(10).text(d.content.fields[f.code]).moveDown(0.5);
      }
      doc.moveDown().fontSize(9).fillColor('#555').text(`Approved ${d.approvedAt ? new Date(d.approvedAt).toLocaleDateString('en-GB') : '—'}${d.approvedBy ? ` by ${d.approvedBy}` : ''}${d.correctionReason ? ` · Correction: ${d.correctionReason}` : ''}`);
      doc.end();
    });
  }

  // ------------------------------------------------------------ tracker
  /** FR-PRG-07: completion tracker per section (student) or per teacher (work reports). */
  tracker(a: AuthCtx, periodId: string) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.period(q, periodId);
      if (p.report_type === 'student') {
        const rows = await q.many(
          `SELECT sec.id AS "sectionId", c.name || '-' || sec.name AS label, ct.full_name AS "classTeacher", count(e.id)::int AS students,
                  count(pr.id) FILTER (WHERE pr.status IN ('draft','returned'))::int AS draft, count(pr.id) FILTER (WHERE pr.status = 'submitted')::int AS submitted,
                  count(pr.id) FILTER (WHERE pr.status = 'approved')::int AS approved
             FROM section sec JOIN school_class c ON c.id = sec.class_id JOIN academic_session se ON se.id = sec.session_id AND se.id = $2
             LEFT JOIN staff ct ON ct.id = sec.class_teacher_id
             JOIN enrolment e ON e.section_id = sec.id AND e.status = 'active'
             LEFT JOIN progress_report pr ON pr.enrolment_id = e.id AND pr.period_id = $1
            GROUP BY sec.id, c.name, sec.name, c.sort_order, ct.full_name ORDER BY c.sort_order, sec.name`, [periodId, p.session_id]);
        return { period: { id: p.id, label: p.label, deadline: p.deadline, reportType: p.report_type }, rows };
      }
      const rows = await q.many(
        `SELECT st.id AS "staffId", st.full_name AS label, pr.status, pr.submitted_at AS "submittedAt", pr.id AS "reportId"
           FROM staff st LEFT JOIN progress_report pr ON pr.staff_id = st.id AND pr.period_id = $1
          WHERE st.status <> 'left' AND st.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = st.id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date))
          ORDER BY st.full_name`, [periodId]);
      return { period: { id: p.id, label: p.label, deadline: p.deadline, reportType: p.report_type }, rows };
    });
  }

  /** FR-PRG-07 reminders 3 days and 1 day before the deadline (daily job). */
  async remind(q: Q, tenantId: string, today: string) {
    let n = 0;
    for (const p of await q.many(`SELECT id, label, report_type, deadline::text AS deadline FROM progress_period WHERE deadline IN ($1::date + 3, $1::date + 1)`, [today])) {
      const authors = p.report_type === 'student'
        ? await q.many(`SELECT DISTINCT st.user_id FROM section sec JOIN staff st ON st.id = sec.class_teacher_id JOIN academic_session se ON se.id = sec.session_id AND se.is_active
                         WHERE st.user_id IS NOT NULL AND EXISTS (SELECT 1 FROM enrolment e WHERE e.section_id = sec.id AND e.status = 'active'
                           AND NOT EXISTS (SELECT 1 FROM progress_report pr WHERE pr.enrolment_id = e.id AND pr.period_id = $1 AND pr.status IN ('submitted','approved')))`, [p.id])
        : await q.many(`SELECT st.user_id FROM staff st WHERE st.status <> 'left' AND st.user_id IS NOT NULL
                          AND EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = st.id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date))
                          AND NOT EXISTS (SELECT 1 FROM progress_report pr WHERE pr.staff_id = st.id AND pr.period_id = $1 AND pr.status IN ('submitted','approved'))`, [p.id]);
      for (const u of authors) {
        await this.notifications.notify(q, tenantId, { event: 'PROGRESS_REPORT_DUE', dedupeKey: `progress-due:${p.id}:${today}`, toUsers: [u.user_id],
          title: `Progress reports due ${p.deadline}`, body: `${p.label}: please complete and submit your ${p.report_type === 'student' ? 'student' : 'work'} progress report(s).`, link: '/progress' });
        n++;
      }
    }
    return n;
  }

  /** Dashboard: completion of current periods. */
  async completion(q: Q, today: string) {
    return q.many(
      `SELECT pp.id, pp.label, pp.report_type AS "reportType", pp.deadline,
              CASE WHEN pp.report_type = 'student' THEN (SELECT count(*)::int FROM enrolment e JOIN section sec ON sec.id = e.section_id WHERE sec.session_id = pp.session_id AND e.status = 'active')
                   ELSE (SELECT count(DISTINCT ta.staff_id)::int FROM teacher_assignment ta WHERE ta.valid_to IS NULL OR ta.valid_to >= current_date) END AS expected,
              (SELECT count(*)::int FROM progress_report pr WHERE pr.period_id = pp.id AND pr.status = 'approved') AS approved,
              (SELECT count(*)::int FROM progress_report pr WHERE pr.period_id = pp.id AND pr.status = 'submitted') AS submitted
         FROM progress_period pp WHERE pp.deadline >= $1::date - 14 ORDER BY pp.deadline LIMIT 4`, [today]);
  }
}

