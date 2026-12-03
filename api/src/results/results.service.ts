import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { assertStudent, teacherSectionIds, teachesSubject } from '../common/academic-scope';
import { tablePdf } from '../common/pdf';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { applyHoldIfDue, notifyResultAvailable, notifyResultHeld, overdueDues } from './hold';

type Band = { grade: string; min_percent: string; max_percent: string; is_pass: boolean };
type SubjectLine = { examSubjectId: string; subject: string; maxMarks: number; passMarks: number; obtained: number | null; grace: number; attendance: string; passed: boolean; remark: string | null };
type Computed = { enrolmentId: string; studentId: string; sectionId: string; studentName: string; rollNo: string | null; total: number; maxTotal: number; percentage: number; grade: string; passed: boolean; position?: number; subjects: SubjectLine[] };

const r2 = (n: number) => Math.round(n * 100) / 100;

function gradeFor(bands: Band[], pct: number, passed: boolean) {
  const sorted = [...bands].sort((x, y) => Number(y.min_percent) - Number(x.min_percent));
  const b = sorted.find(x => pct >= Number(x.min_percent)) ?? sorted[sorted.length - 1];
  if (!b) return pct >= 33 ? 'Pass' : 'F';
  if (!passed && b.is_pass) return sorted.filter(x => !x.is_pass).pop()?.grade ?? b.grade;
  return b.grade;
}

@Injectable()
export class ResultsService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // --------------------------------------------------------- grading (FR-EXM-02)
  bands(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(`SELECT grade, min_percent AS "minPercent", max_percent AS "maxPercent", is_pass AS "isPass" FROM grading_band ORDER BY min_percent DESC`));
  }

  async setBands(a: AuthCtx, bands: { grade: string; minPercent: number; maxPercent: number; isPass: boolean }[]) {
    const sorted = [...bands].sort((x, y) => x.minPercent - y.minPercent);
    for (let i = 1; i < sorted.length; i++) if (sorted[i].minPercent <= sorted[i - 1].maxPercent) throw Errors.field('bands', `${sorted[i].grade} overlaps ${sorted[i - 1].grade}`);
    return this.db.tx(a.tenantId, async q => {
      const old = await q.many(`SELECT grade, min_percent, max_percent, is_pass FROM grading_band`);
      await q.exec(`DELETE FROM grading_band`);
      for (const b of bands) await q.exec(`INSERT INTO grading_band (tenant_id, grade, min_percent, max_percent, is_pass) VALUES ($1,$2,$3,$4,$5)`, [a.tenantId, b.grade, b.minPercent, b.maxPercent, b.isPass]);
      await audit(q, actor(a), 'exams.grading_changed', 'grading_band', null, old, bands);
      return { saved: bands.length };
    });
  }

  // ----------------------------------------------------------------- exams
  listExams(a: AuthCtx, sessionId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const family = ['own', 'linked'].includes(a.perms['results.view'] ?? '') && !a.perms['exams.manage'];
      return q.many(
        `SELECT ex.id, ex.name, ex.exam_type AS "examType", ex.weightage, ex.status, ex.starts_on AS "startsOn", ex.ends_on AS "endsOn", ex.published_at AS "publishedAt",
                se.name AS "sessionName", ex.session_id AS "sessionId",
                (SELECT count(*)::int FROM exam_subject es WHERE es.exam_id = ex.id) AS "subjects",
                (SELECT count(*)::int FROM marks_entry me JOIN exam_subject es ON es.id = me.exam_subject_id WHERE es.exam_id = ex.id AND me.state <> 'draft') AS "marksSubmitted",
                (SELECT count(*)::int FROM marks_entry me JOIN exam_subject es ON es.id = me.exam_subject_id WHERE es.exam_id = ex.id) AS "marksEntered",
                (SELECT count(*)::int FROM exam_subject es JOIN enrolment e ON e.section_id = es.section_id AND e.status = 'active' WHERE es.exam_id = ex.id) AS "marksExpected"
           FROM exam ex JOIN academic_session se ON se.id = ex.session_id
          WHERE (CASE WHEN $1::uuid IS NULL THEN se.is_active ELSE ex.session_id = $1 END) AND (NOT $2 OR ex.status <> 'setup')
          ORDER BY ex.starts_on NULLS LAST, ex.name`, [sessionId ?? null, family]);
    });
  }

  async createExam(a: AuthCtx, b: { sessionId?: string; name: string; examType: string; weightage?: number; startsOn?: string | null; endsOn?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const se = b.sessionId ?? (await q.one(`SELECT id FROM academic_session WHERE is_active`))?.id;
      if (!se) throw Errors.conflict('No active session.');
      const row = await q.one(`INSERT INTO exam (tenant_id, session_id, name, exam_type, weightage, starts_on, ends_on) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [a.tenantId, se, b.name, b.examType, b.weightage ?? 100, b.startsOn ?? null, b.endsOn ?? null]);
      await audit(q, actor(a), 'exam.created', 'exam', row.id, undefined, b);
      return row;
    });
  }

  async updateExam(a: AuthCtx, id: string, b: { name?: string; startsOn?: string | null; endsOn?: string | null; weightage?: number; status?: 'setup' | 'marks_entry' | 'review' }) {
    return this.db.tx(a.tenantId, async q => {
      const ex = await q.one(`SELECT * FROM exam WHERE id = $1 FOR UPDATE`, [id]);
      if (!ex) throw Errors.notFound('Exam');
      if (ex.status === 'published' && b.status) throw Errors.conflict('A published exam is corrected through the correction workflow.');
      if (b.status === 'marks_entry' && !(await q.one(`SELECT 1 FROM exam_subject WHERE exam_id = $1`, [id]))) throw Errors.conflict('Add exam subjects before opening marks entry.');
      await q.exec(`UPDATE exam SET name = COALESCE($2, name), starts_on = CASE WHEN $3::boolean THEN $4::date ELSE starts_on END, ends_on = CASE WHEN $5::boolean THEN $6::date ELSE ends_on END,
                      weightage = COALESCE($7, weightage), status = COALESCE($8, status) WHERE id = $1`,
        [id, b.name ?? null, b.startsOn !== undefined, b.startsOn ?? null, b.endsOn !== undefined, b.endsOn ?? null, b.weightage ?? null, b.status ?? null]);
      if (b.status === 'marks_entry' && ex.status !== 'marks_entry') {
        const teachers = await q.many<{ user_id: string }>(
          `SELECT DISTINCT st.user_id FROM exam_subject es JOIN teacher_assignment ta ON ta.section_id = es.section_id AND ta.subject_id = es.subject_id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)
             JOIN staff st ON st.id = ta.staff_id WHERE es.exam_id = $1 AND st.user_id IS NOT NULL`, [id]);
        await this.notifications.notify(q, a.tenantId, { event: 'MARKS_ENTRY_OPEN', dedupeKey: `exam:${id}:open`, toUsers: teachers.map(t => t.user_id),
          title: `Marks entry open: ${ex.name}`, body: 'Enter and submit marks for your subjects.', link: '/marks' });
      }
      await audit(q, actor(a), 'exam.updated', 'exam', id, { status: ex.status }, b);
      return { id };
    });
  }

  // --------------------------------------------------------- exam subjects
  async examSubjects(a: AuthCtx, examId: string) {
    return this.db.tx(a.tenantId, async q => {
      const scope = a.perms['marks.enter'] === 'assigned' && !a.perms['exams.manage'] && !a.perms['results.publish'] ? 'assigned' : 'all';
      const rows = await q.many(
        `SELECT es.id, es.section_id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel", es.subject_id AS "subjectId", sb.name AS "subjectName",
                es.max_marks AS "maxMarks", es.pass_marks AS "passMarks", es.exam_date AS "examDate",
                (SELECT st.full_name FROM teacher_assignment ta JOIN staff st ON st.id = ta.staff_id WHERE ta.section_id = es.section_id AND ta.subject_id = es.subject_id
                   AND (ta.valid_to IS NULL OR ta.valid_to >= current_date) LIMIT 1) AS "teacherName",
                (SELECT ta.staff_id FROM teacher_assignment ta WHERE ta.section_id = es.section_id AND ta.subject_id = es.subject_id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date) LIMIT 1) AS "teacherId",
                (SELECT count(*)::int FROM enrolment e WHERE e.section_id = es.section_id AND e.status = 'active') AS students,
                (SELECT count(*)::int FROM marks_entry me WHERE me.exam_subject_id = es.id) AS entered,
                (SELECT count(*)::int FROM marks_entry me WHERE me.exam_subject_id = es.id AND me.state <> 'draft') AS submitted
           FROM exam_subject es JOIN section sec ON sec.id = es.section_id JOIN school_class c ON c.id = sec.class_id JOIN subject sb ON sb.id = es.subject_id
          WHERE es.exam_id = $1 ORDER BY c.sort_order, sec.name, es.exam_date NULLS LAST, sb.name`, [examId]);
      return scope === 'assigned' ? rows.filter(r => r.teacherId === a.staffId) : rows;
    });
  }

  async addSubjects(a: AuthCtx, examId: string, b: { classIds?: string[]; sectionIds?: string[]; subjects: { subjectId: string; maxMarks: number; passMarks: number; examDate?: string | null }[] }) {
    return this.db.tx(a.tenantId, async q => {
      const ex = await q.one(`SELECT session_id, status FROM exam WHERE id = $1`, [examId]);
      if (!ex) throw Errors.notFound('Exam');
      if (ex.status === 'published') throw Errors.conflict('This exam is already published.');
      const sections = await q.many<{ id: string }>(
        `SELECT s.id FROM section s WHERE s.session_id = $1 AND (s.class_id = ANY($2::uuid[]) OR s.id = ANY($3::uuid[]))`, [ex.session_id, b.classIds ?? [], b.sectionIds ?? []]);
      if (!sections.length) throw Errors.field('classIds', 'Choose at least one class or section of the exam session');
      let n = 0;
      for (const s of sections) for (const sub of b.subjects) {
        if (sub.passMarks > sub.maxMarks) throw Errors.field('subjects', 'Pass marks cannot exceed maximum marks');
        n += await q.exec(
          `INSERT INTO exam_subject (tenant_id, exam_id, section_id, subject_id, max_marks, pass_marks, exam_date) VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (exam_id, section_id, subject_id) DO UPDATE SET max_marks = EXCLUDED.max_marks, pass_marks = EXCLUDED.pass_marks, exam_date = EXCLUDED.exam_date
           WHERE NOT EXISTS (SELECT 1 FROM marks_entry me WHERE me.exam_subject_id = exam_subject.id AND me.state <> 'draft')`,
          [a.tenantId, examId, s.id, sub.subjectId, sub.maxMarks, sub.passMarks, sub.examDate ?? null]);
      }
      await audit(q, actor(a), 'exam.subjects_set', 'exam', examId, undefined, { sections: sections.length, subjects: b.subjects.length });
      return { saved: n };
    });
  }

  async removeSubject(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      if (await q.one(`SELECT 1 FROM marks_entry WHERE exam_subject_id = $1`, [id])) throw Errors.conflict('Marks have been entered for this subject.');
      const n = await q.exec(`DELETE FROM exam_subject WHERE id = $1`, [id]);
      if (!n) throw Errors.notFound('Exam subject');
      await audit(q, actor(a), 'exam.subject_removed', 'exam_subject', id);
    });
  }

  /** Date sheet / exam timetable for a section (FR-TT-04, FR-EXM-08). */
  async dateSheet(a: AuthCtx, examId: string, sectionId: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT sb.name AS subject, es.exam_date AS "examDate", es.max_marks AS "maxMarks" FROM exam_subject es JOIN subject sb ON sb.id = es.subject_id
        WHERE es.exam_id = $1 AND es.section_id = $2 ORDER BY es.exam_date NULLS LAST, sb.name`, [examId, sectionId]));
  }

  // ----------------------------------------------------------------- marks
  private async examSubjectFor(q: Q, a: AuthCtx, id: string, write: boolean) {
    const es = await q.one(
      `SELECT es.*, ex.status AS exam_status, ex.name AS exam_name, c.name || '-' || sec.name AS section_label, sb.name AS subject_name
         FROM exam_subject es JOIN exam ex ON ex.id = es.exam_id JOIN section sec ON sec.id = es.section_id JOIN school_class c ON c.id = sec.class_id JOIN subject sb ON sb.id = es.subject_id
        WHERE es.id = $1`, [id]);
    if (!es) throw Errors.notFound('Exam subject');
    const school = a.perms['exams.manage'] || a.perms['results.publish'];
    // FR-EXM-03: only the assigned subject teacher enters marks
    if (!school && !(await teachesSubject(q, a.staffId, es.section_id, es.subject_id))) throw Errors.forbidden('This subject is not assigned to you.');
    if (write && !a.perms['marks.enter']) throw Errors.forbidden();
    return es;
  }

  async marksSheet(a: AuthCtx, examSubjectId: string) {
    return this.db.tx(a.tenantId, async q => {
      const es = await this.examSubjectFor(q, a, examSubjectId, false);
      const rows = await q.many(
        `SELECT e.id AS "enrolmentId", e.roll_no AS "rollNo", s.full_name AS "studentName", me.obtained, me.grace, me.attendance, me.state, me.remark, me.updated_at AS "updatedAt"
           FROM enrolment e JOIN student s ON s.id = e.student_id LEFT JOIN marks_entry me ON me.enrolment_id = e.id AND me.exam_subject_id = $2
          WHERE e.section_id = $1 AND (e.status = 'active' OR me.id IS NOT NULL)
          ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`, [es.section_id, examSubjectId]);
      const maxGrace = Number((await q.one(`SELECT settings->'exams'->>'maxGrace' AS g FROM tenant WHERE id = $1`, [a.tenantId]))?.g ?? 0);
      const states = new Set(rows.map(r => r.state ?? 'none'));
      return {
        id: es.id, examId: es.exam_id, examName: es.exam_name, examStatus: es.exam_status, sectionLabel: es.section_label, subjectName: es.subject_name,
        maxMarks: Number(es.max_marks), passMarks: Number(es.pass_marks), maxGrace, rows,
        state: states.has('locked') ? 'locked' : states.size === 1 && states.has('submitted') ? 'submitted' : 'draft',
        editable: es.exam_status === 'marks_entry' && !states.has('locked') && !(states.size === 1 && states.has('submitted')) && !!a.perms['marks.enter'],
      };
    });
  }

  /** Save draft or submit (FR-EXM-03); obtained cannot exceed maximum (FR-EXM-01); absent/exempt explicit (FR-EXM-10). */
  async saveMarks(a: AuthCtx, examSubjectId: string, b: { entries: { enrolmentId: string; obtained: number | null; attendance: 'present' | 'absent' | 'exempt'; grace?: number; remark?: string | null }[]; submit: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const es = await this.examSubjectFor(q, a, examSubjectId, true);
      if (es.exam_status !== 'marks_entry') throw Errors.conflict(es.exam_status === 'setup' ? 'Marks entry has not opened yet.' : 'Marks entry is closed for this exam.');
      const locked = await q.one(`SELECT 1 FROM marks_entry WHERE exam_subject_id = $1 AND state IN ('submitted','locked') LIMIT 1`, [examSubjectId]);
      if (locked) throw new ApiError(409, 'CONFLICT', 'Marks already submitted', 'These marks are submitted. Ask the reviewer to return them for correction.');
      const maxGrace = Number((await q.one(`SELECT settings->'exams'->>'maxGrace' AS g FROM tenant WHERE id = $1`, [a.tenantId]))?.g ?? 0);
      const roster = new Set((await q.many<{ id: string }>(`SELECT id FROM enrolment WHERE section_id = $1 AND status = 'active'`, [es.section_id])).map(r => r.id));
      const errors: { field: string; code: string; message: string }[] = [];
      b.entries.forEach((e, i) => {
        if (!roster.has(e.enrolmentId)) errors.push({ field: `entries[${i}].enrolmentId`, code: 'INVALID_VALUE', message: 'Student is not in this section' });
        if (e.attendance === 'present' && e.obtained == null && b.submit) errors.push({ field: `entries[${i}].obtained`, code: 'REQUIRED', message: 'Enter marks or mark absent / exempt' });
        if (e.obtained != null && e.obtained > Number(es.max_marks)) errors.push({ field: `entries[${i}].obtained`, code: 'INVALID_VALUE', message: `Cannot exceed ${Number(es.max_marks)}` });
        if ((e.grace ?? 0) > maxGrace) errors.push({ field: `entries[${i}].grace`, code: 'INVALID_VALUE', message: maxGrace ? `Grace marks are limited to ${maxGrace}` : 'Grace marks are not enabled' });
        if (e.obtained != null && (e.grace ?? 0) + e.obtained > Number(es.max_marks)) errors.push({ field: `entries[${i}].grace`, code: 'INVALID_VALUE', message: 'Marks with grace cannot exceed the maximum' });
      });
      if (b.submit && roster.size > new Set(b.entries.map(e => e.enrolmentId)).size) errors.push({ field: 'entries', code: 'UNMARKED', message: 'Every student needs marks or absent / exempt before submitting' });
      if (errors.length) throw Errors.validation(errors);
      for (const e of b.entries) {
        await q.exec(
          `INSERT INTO marks_entry (tenant_id, exam_subject_id, enrolment_id, obtained, attendance, grace, remark, state, entered_by, submitted_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (exam_subject_id, enrolment_id) DO UPDATE SET obtained = EXCLUDED.obtained, attendance = EXCLUDED.attendance, grace = EXCLUDED.grace,
             remark = EXCLUDED.remark, state = EXCLUDED.state, entered_by = EXCLUDED.entered_by, updated_at = now(), submitted_at = EXCLUDED.submitted_at`,
          [a.tenantId, examSubjectId, e.enrolmentId, e.attendance === 'present' ? e.obtained : null, e.attendance, e.grace ?? 0, e.remark ?? null,
            b.submit ? 'submitted' : 'draft', a.userId, b.submit ? new Date() : null]);
      }
      await audit(q, actor(a), b.submit ? 'marks.submitted' : 'marks.saved', 'exam_subject', examSubjectId, undefined, { entries: b.entries.length });
      return { saved: b.entries.length, state: b.submit ? 'submitted' : 'draft' };
    });
  }

  /** Reviewer returns submitted (or, after publication, locked) marks for correction. */
  async returnMarks(a: AuthCtx, examSubjectId: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const es = await this.examSubjectFor(q, a, examSubjectId, false);
      const n = await q.exec(`UPDATE marks_entry SET state = 'draft', submitted_at = NULL WHERE exam_subject_id = $1 AND state IN ('submitted','locked')`, [examSubjectId]);
      if (!n) throw Errors.conflict('Nothing to return.');
      if (es.exam_status === 'published' || es.exam_status === 'review') await q.exec(`UPDATE exam SET status = CASE WHEN status = 'review' THEN 'marks_entry' ELSE status END WHERE id = $1`, [es.exam_id]);
      const t = await q.one(`SELECT st.user_id FROM teacher_assignment ta JOIN staff st ON st.id = ta.staff_id WHERE ta.section_id = $1 AND ta.subject_id = $2 AND (ta.valid_to IS NULL OR ta.valid_to >= current_date) LIMIT 1`,
        [es.section_id, es.subject_id]);
      if (t?.user_id) await this.notifications.notify(q, a.tenantId, { event: 'MARKS_RETURNED', dedupeKey: `marks:${examSubjectId}:returned:${Date.now()}`, toUsers: [t.user_id],
        title: `Marks returned: ${es.subject_name} ${es.section_label}`, body: reason, link: `/marks/${examSubjectId}` });
      await audit(q, actor(a), 'marks.returned', 'exam_subject', examSubjectId, undefined, { reason });
      return { returned: n };
    });
  }

  // --------------------------------------------------- computation & review
  private async compute(q: Q, tenantId: string, examId: string, sectionId?: string): Promise<Computed[]> {
    const bands = await q.many<Band>(`SELECT grade, min_percent, max_percent, is_pass FROM grading_band`);
    const rows = await q.many(
      `SELECT e.id AS enrolment_id, e.student_id, e.section_id, s.full_name, e.roll_no, es.id AS exam_subject_id, sb.name AS subject, es.max_marks, es.pass_marks,
              me.obtained, me.grace, me.attendance, me.remark
         FROM exam_subject es JOIN subject sb ON sb.id = es.subject_id JOIN enrolment e ON e.section_id = es.section_id
         JOIN student s ON s.id = e.student_id LEFT JOIN marks_entry me ON me.exam_subject_id = es.id AND me.enrolment_id = e.id
        WHERE es.exam_id = $1 AND ($2::uuid IS NULL OR es.section_id = $2) AND (e.status = 'active' OR me.id IS NOT NULL)
        ORDER BY e.section_id, e.id, sb.name`, [examId, sectionId ?? null]);
    const by = new Map<string, Computed>();
    for (const r of rows) {
      const c: Computed = by.get(r.enrolment_id) ?? { enrolmentId: r.enrolment_id, studentId: r.student_id, sectionId: r.section_id, studentName: r.full_name, rollNo: r.roll_no,
        total: 0, maxTotal: 0, percentage: 0, grade: '', passed: true, subjects: [] };
      const att = r.attendance ?? 'present';
      const got = r.obtained == null ? null : Number(r.obtained);
      const grace = Number(r.grace ?? 0);
      const max = Number(r.max_marks), pass = Number(r.pass_marks);
      const scored = att === 'present' ? (got ?? 0) + grace : 0;
      const subjectPassed = att === 'exempt' ? true : att === 'present' && got != null && scored >= pass;
      if (att !== 'exempt') { c.total += scored; c.maxTotal += max; }
      if (!subjectPassed) c.passed = false;
      c.subjects.push({ examSubjectId: r.exam_subject_id, subject: r.subject, maxMarks: max, passMarks: pass, obtained: got, grace, attendance: att, passed: subjectPassed, remark: r.remark });
      by.set(r.enrolment_id, c);
    }
    const out = [...by.values()];
    for (const c of out) {
      c.total = r2(c.total);
      c.percentage = c.maxTotal ? r2((c.total / c.maxTotal) * 100) : 0;
      c.grade = gradeFor(bands, c.percentage, c.passed);
    }
    // Position within section by percentage (competition ranking)
    const sections = new Map<string, Computed[]>();
    out.forEach(c => sections.set(c.sectionId, [...(sections.get(c.sectionId) ?? []), c]));
    for (const list of sections.values()) {
      list.sort((x, y) => y.percentage - x.percentage);
      list.forEach((c, i) => { c.position = i > 0 && list[i - 1].percentage === c.percentage ? list[i - 1].position : i + 1; });
    }
    return out;
  }

  /** Reviewer view: completeness, anomalies and a result preview (FR-EXM-04). */
  async review(a: AuthCtx, examId: string, sectionId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const subjects = (await this.examSubjects(a, examId)).filter(s => !sectionId || s.sectionId === sectionId);
      const preview = await this.compute(q, a.tenantId, examId, sectionId);
      const anomalies: string[] = [];
      for (const s of subjects) {
        if (s.submitted < s.students) anomalies.push(`${s.sectionLabel} ${s.subjectName}: ${s.students - s.submitted} student(s) not submitted`);
        const absent = await q.one(`SELECT count(*)::int AS n FROM marks_entry WHERE exam_subject_id = $1 AND attendance = 'absent'`, [s.id]);
        if (s.students && absent.n === s.students) anomalies.push(`${s.sectionLabel} ${s.subjectName}: everyone marked absent`);
        const zero = await q.one(`SELECT count(*)::int AS n FROM marks_entry WHERE exam_subject_id = $1 AND attendance = 'present' AND obtained = 0`, [s.id]);
        if (zero.n >= 3) anomalies.push(`${s.sectionLabel} ${s.subjectName}: ${zero.n} students present with 0 marks`);
      }
      const ex = await q.one(`SELECT name, status FROM exam WHERE id = $1`, [examId]);
      return { examId, examName: ex.name, status: ex.status, subjects, anomalies, ready: subjects.length > 0 && subjects.every(s => s.submitted >= s.students && s.students > 0),
        preview: preview.sort((x, y) => x.sectionId.localeCompare(y.sectionId) || (x.position ?? 0) - (y.position ?? 0)).map(c => ({ ...c, subjects: undefined })) };
    });
  }

  /** FR-EXM-04/06 + FR-HOLD-01/04: publish, apply the fee hold, notify (one message per guardian). */
  async publish(a: AuthCtx, examId: string) {
    return this.db.tx(a.tenantId, async q => {
      const ex = await q.one(`SELECT * FROM exam WHERE id = $1 FOR UPDATE`, [examId]);
      if (!ex) throw Errors.notFound('Exam');
      if (ex.status === 'published') throw Errors.conflict('Already published. Use correction to change results.');
      const incomplete = await q.many(
        `SELECT c.name || '-' || sec.name AS section, sb.name AS subject FROM exam_subject es JOIN section sec ON sec.id = es.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN subject sb ON sb.id = es.subject_id
          WHERE es.exam_id = $1 AND EXISTS (SELECT 1 FROM enrolment e WHERE e.section_id = es.section_id AND e.status = 'active'
                  AND NOT EXISTS (SELECT 1 FROM marks_entry me WHERE me.exam_subject_id = es.id AND me.enrolment_id = e.id AND me.state <> 'draft'))`, [examId]);
      if (incomplete.length) throw new ApiError(409, 'CONFLICT', 'Marks not complete', `Waiting for: ${incomplete.slice(0, 8).map(i => `${i.section} ${i.subject}`).join(', ')}${incomplete.length > 8 ? ` and ${incomplete.length - 8} more` : ''}.`);
      const computed = await this.compute(q, a.tenantId, examId);
      const attendance = await this.attendanceFor(q, computed.map(c => c.enrolmentId));
      const held: Computed[] = [];
      for (const c of computed) {
        const res = await q.one(
          `INSERT INTO result (tenant_id, exam_id, enrolment_id, version, total, max_total, percentage, grade, position, status, published_at, details, passed, published_by)
           VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8,'published', now(), $9, $10, $11) RETURNING id`,
          [a.tenantId, examId, c.enrolmentId, c.total, c.maxTotal, c.percentage, c.grade, c.position, JSON.stringify({ subjects: c.subjects, attendance: attendance.get(c.enrolmentId) ?? null }), c.passed, a.userId]);
        const hold = await applyHoldIfDue(q, a.tenantId, a.timezone, res.id, c.studentId);
        if (hold) held.push(c);
      }
      await q.exec(`UPDATE marks_entry SET state = 'locked' WHERE exam_subject_id IN (SELECT id FROM exam_subject WHERE exam_id = $1)`, [examId]);
      await q.exec(`UPDATE exam SET status = 'published', published_at = now(), published_by = $2 WHERE id = $1`, [examId, a.userId]);
      const heldIds = new Set(held.map(h => h.studentId));
      for (const c of computed) {
        if (heldIds.has(c.studentId)) {
          const d = await overdueDues(q, a.tenantId, c.studentId, a.timezone);
          await notifyResultHeld(q, this.notifications, a.tenantId, c.studentId, examId, ex.name, d?.amountDue ?? '0', d?.oldest.voucher_no ?? '');
        } else {
          await notifyResultAvailable(q, this.notifications, a.tenantId, c.studentId, examId, ex.name, 'published');
        }
      }
      await audit(q, actor(a), 'exam.published', 'exam', examId, { status: ex.status }, { status: 'published', results: computed.length, held: held.length });
      return { published: computed.length, held: held.length };
    });
  }

  /** FR-EXM-09: after returned marks are fixed, republish changed results as a new version with a reason. */
  async republish(a: AuthCtx, examId: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const ex = await q.one(`SELECT * FROM exam WHERE id = $1 FOR UPDATE`, [examId]);
      if (!ex || ex.status !== 'published') throw Errors.conflict('Only published exams can be corrected.');
      const draft = await q.one(`SELECT 1 FROM marks_entry me JOIN exam_subject es ON es.id = me.exam_subject_id WHERE es.exam_id = $1 AND me.state = 'draft' LIMIT 1`, [examId]);
      if (draft) throw Errors.conflict('Some returned marks are not resubmitted yet.');
      const computed = await this.compute(q, a.tenantId, examId);
      const attendance = await this.attendanceFor(q, computed.map(c => c.enrolmentId));
      let changed = 0;
      for (const c of computed) {
        const cur = await q.one(`SELECT id, version, total, percentage, grade, position, passed, details FROM result WHERE exam_id = $1 AND enrolment_id = $2 AND status = 'published'`, [examId, c.enrolmentId]);
        const same = cur && Number(cur.total) === c.total && Number(cur.percentage) === c.percentage && cur.grade === c.grade && cur.position === c.position
          && JSON.stringify(cur.details.subjects) === JSON.stringify(c.subjects);
        if (same) continue;
        if (cur) await q.exec(`UPDATE result SET status = 'superseded' WHERE id = $1`, [cur.id]);
        const res = await q.one(
          `INSERT INTO result (tenant_id, exam_id, enrolment_id, version, total, max_total, percentage, grade, position, status, published_at, details, passed, published_by, correction_reason)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'published', now(), $10, $11, $12, $13) RETURNING id`,
          [a.tenantId, examId, c.enrolmentId, (cur?.version ?? 0) + 1, c.total, c.maxTotal, c.percentage, c.grade, c.position,
            JSON.stringify({ subjects: c.subjects, attendance: attendance.get(c.enrolmentId) ?? null }), c.passed, a.userId, reason]);
        if (cur) await q.exec(`UPDATE result_hold SET result_id = $2 WHERE result_id = $1 AND released_at IS NULL`, [cur.id, res.id]);
        if (!(await applyHoldIfDue(q, a.tenantId, a.timezone, res.id, c.studentId))) {
          await notifyResultAvailable(q, this.notifications, a.tenantId, c.studentId, examId, ex.name, 'corrected');
        }
        changed++;
      }
      await q.exec(`UPDATE marks_entry SET state = 'locked' WHERE exam_subject_id IN (SELECT id FROM exam_subject WHERE exam_id = $1)`, [examId]);
      await audit(q, actor(a), 'exam.republished', 'exam', examId, undefined, { reason, changed });
      return { changed };
    });
  }

  private async attendanceFor(q: Q, enrolmentIds: string[]) {
    const rows = await q.many(
      `SELECT enrolment_id, count(*) FILTER (WHERE status IN ('present','late'))::int AS present, count(*) FILTER (WHERE status <> 'leave')::int AS counted
         FROM attendance_record WHERE enrolment_id = ANY($1) GROUP BY enrolment_id`, [enrolmentIds]);
    return new Map(rows.map(r => [r.enrolment_id, { present: r.present, days: r.counted, percentage: r.counted ? r2((r.present / r.counted) * 100) : null }]));
  }

  // --------------------------------------------------------- viewing results
  /** Staff list of results for an exam (marks visible to authorised staff even when held). */
  async examResults(a: AuthCtx, examId: string, sectionId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const scope = a.perms['results.view'];
      const mine = scope === 'assigned' ? await teacherSectionIds(q, a.staffId) : null;
      if (scope !== 'school' && scope !== 'assigned') throw Errors.forbidden();
      return q.many(
        `SELECT r.id, e.student_id AS "studentId", s.full_name AS "studentName", e.roll_no AS "rollNo", c.name || '-' || sec.name AS "sectionLabel",
                r.total, r.max_total AS "maxTotal", r.percentage, r.grade, r.position, r.passed, r.version, r.correction_reason AS "correctionReason",
                h.id AS "holdId", h.amount_due AS "amountDue"
           FROM result r JOIN enrolment e ON e.id = r.enrolment_id JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
           LEFT JOIN result_hold h ON h.result_id = r.id AND h.released_at IS NULL
          WHERE r.exam_id = $1 AND r.status = 'published' AND ($2::uuid IS NULL OR e.section_id = $2) AND ($3::uuid[] IS NULL OR e.section_id = ANY($3))
          ORDER BY c.sort_order, sec.name, r.position NULLS LAST`, [examId, sectionId ?? null, mine]);
    });
  }

  /** Student / guardian list of published exams with status (visible or on hold). */
  async studentResults(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, studentId, 'results.view');
      return q.many(
        `SELECT ex.id AS "examId", ex.name AS "examName", ex.exam_type AS "examType", ex.published_at AS "publishedAt", r.version,
                EXISTS (SELECT 1 FROM result_hold h WHERE h.result_id = r.id AND h.released_at IS NULL) AS held
           FROM result r JOIN exam ex ON ex.id = r.exam_id JOIN enrolment e ON e.id = r.enrolment_id
          WHERE e.student_id = $1 AND r.status = 'published' ORDER BY ex.published_at DESC`, [studentId]);
    });
  }

  /**
   * GET /students/{id}/results/{examId} (Appendix D.4): the result, or the fee
   * notice while held — no marks, grades or report card link are returned then.
   * Fee status is checked on every request for students and guardians (FR-HOLD-01).
   */
  async studentResult(a: AuthCtx, studentId: string, examId: string) {
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, studentId, 'results.view');
      const r = await q.one(
        `SELECT r.*, ex.name AS exam_name, s.full_name, s.gr_no, c.name || '-' || sec.name AS section_label, e.roll_no
           FROM result r JOIN exam ex ON ex.id = r.exam_id JOIN enrolment e ON e.id = r.enrolment_id JOIN student s ON s.id = e.student_id
           JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE e.student_id = $1 AND r.exam_id = $2 AND r.status = 'published'`, [studentId, examId]);
      if (!r) throw Errors.notFound('Published result');
      const family = ['own', 'linked'].includes(a.perms['results.view'] ?? '');
      if (family && !r.details?.holdOverride) {
        let hold = await q.one(`SELECT id FROM result_hold WHERE result_id = $1 AND released_at IS NULL`, [r.id]);
        const dues = await overdueDues(q, a.tenantId, studentId, a.timezone);
        if (hold && !dues) {
          await q.exec(`UPDATE result_hold SET released_at = now(), release_type = 'payment' WHERE id = $1`, [hold.id]);
          hold = null;
        } else if (!hold && dues) {
          hold = { id: await applyHoldIfDue(q, a.tenantId, a.timezone, r.id, studentId) };
        }
        if (hold && dues) {
          const t = await q.one(`SELECT settings->'accounts' AS acc FROM tenant WHERE id = $1`, [a.tenantId]);
          const open = await q.one(`SELECT ticket_no, status FROM payment_dispute WHERE invoice_id = ANY($1) AND status IN ('open','in_review') LIMIT 1`, [dues.invoices.map(i => i.id)]);
          return {
            status: 'on_hold', examName: r.exam_name, studentName: r.full_name,
            feeNotice: {
              amountDue: { amount: dues.amountDue, currency: 'PKR' }, voucherNo: dues.oldest.voucher_no, invoiceId: dues.oldest.id, dueDate: dues.oldest.due_date,
              fine: { amount: Number(dues.oldest.fine_amount).toFixed(2), currency: 'PKR' }, invoices: dues.invoices.map(i => ({ id: i.id, voucherNo: i.voucher_no, dueDate: i.due_date, balance: i.balance })),
              payUrl: `/fees?student=${studentId}`, challanPdf: `/api/v1/invoices/${dues.oldest.id}/challan.pdf`,
              accountsContact: { phone: t.acc?.phone ?? '', whatsapp: t.acc?.whatsapp ?? '', hours: t.acc?.hours ?? '' },
              disputeUrl: `/fees/dispute?invoice=${dues.oldest.id}`, openDisputeTicket: open ? `${open.ticket_no} (${open.status.replace('_', ' ')})` : null,
            },
          };
        }
      }
      const prev = await q.many(`SELECT version, correction_reason AS "correctionReason", published_at AS "publishedAt" FROM result WHERE exam_id = $1 AND enrolment_id = $2 AND status = 'superseded' ORDER BY version`, [examId, r.enrolment_id]);
      return {
        status: 'visible', resultId: r.id, examName: r.exam_name, studentName: r.full_name, grNo: r.gr_no, sectionLabel: r.section_label, rollNo: r.roll_no,
        total: r.total, maxTotal: r.max_total, percentage: r.percentage, grade: r.grade, position: r.position, passed: r.passed, version: r.version,
        correctionReason: r.correction_reason, subjects: r.details.subjects, attendance: r.details.attendance, publishedAt: r.published_at, previousVersions: prev,
        reportCardPdf: `/api/v1/students/${studentId}/results/${examId}/report-card.pdf`,
      };
    });
  }

  // -------------------------------------------------------------- PDFs
  private renderReportCards(doc: PDFKit.PDFDocument, school: string, cards: any[]) {
    cards.forEach((c, idx) => {
      if (idx > 0) doc.addPage();
      const left = 40, width = doc.page.width - 80;
      doc.font('Helvetica-Bold').fontSize(16).fillColor('#243B53').text(school, left, 40, { width, align: 'center' });
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#1B2733').text(`Report card — ${c.examName}`, { width, align: 'center' });
      doc.moveDown(0.8).font('Helvetica').fontSize(10).fillColor('#1B2733');
      const info = [['Student', c.studentName], ['GR number', c.grNo], ['Class', c.sectionLabel], ['Roll number', c.rollNo ?? '—']];
      info.forEach(([k, v]) => { doc.font('Helvetica').fillColor('#4B5B6B').text(`${k}: `, { continued: true }).font('Helvetica-Bold').fillColor('#1B2733').text(String(v)); });
      doc.moveDown(0.6);
      const cols = [['Subject', 3], ['Max', 1], ['Pass', 1], ['Obtained', 1.3], ['Result', 1.3]] as const;
      const total = cols.reduce((n, c2) => n + c2[1], 0);
      const widths = cols.map(c2 => (c2[1] / total) * width);
      let y = doc.y;
      doc.rect(left, y, width, 18).fill('#E6F1F4').fillColor('#243B53').font('Helvetica-Bold').fontSize(9);
      let x = left; cols.forEach((c2, i) => { doc.text(c2[0], x + 4, y + 5, { width: widths[i] - 8 }); x += widths[i]; });
      y += 18; doc.font('Helvetica').fillColor('#1B2733');
      for (const s of c.subjects) {
        const cells = [s.subject, String(s.maxMarks), String(s.passMarks),
          s.attendance === 'absent' ? 'Absent' : s.attendance === 'exempt' ? 'Exempt' : `${s.obtained ?? '—'}${s.grace ? ` (+${s.grace})` : ''}`,
          s.attendance === 'exempt' ? '—' : s.passed ? 'Pass' : 'Fail'];
        x = left; cells.forEach((v, i) => { doc.text(v, x + 4, y + 4, { width: widths[i] - 8 }); x += widths[i]; });
        y += 18; doc.moveTo(left, y).lineTo(left + width, y).stroke('#DCE3E9');
      }
      doc.y = y + 12;
      const summary = [['Total', `${c.total} / ${c.maxTotal}`], ['Percentage', `${c.percentage}%`], ['Grade', c.grade], ['Position in class', c.position ?? '—'],
        ['Result', c.passed ? 'PASS' : 'FAIL'], ['Attendance', c.attendance?.percentage != null ? `${c.attendance.percentage}% (${c.attendance.present}/${c.attendance.days} days)` : '—']];
      summary.forEach(([k, v]) => { doc.font('Helvetica').fillColor('#4B5B6B').text(`${k}: `, left, doc.y, { continued: true }).font('Helvetica-Bold').fillColor('#1B2733').text(String(v)); });
      if (c.correctionReason) doc.moveDown(0.4).font('Helvetica-Oblique').fontSize(9).fillColor('#B26A00').text(`Corrected (version ${c.version}): ${c.correctionReason}`);
      const sy = doc.page.height - 110;
      doc.font('Helvetica').fontSize(9).fillColor('#1B2733');
      doc.moveTo(left, sy).lineTo(left + 160, sy).stroke('#4B5B6B'); doc.text('Class teacher', left, sy + 4);
      doc.moveTo(left + width - 160, sy).lineTo(left + width, sy).stroke('#4B5B6B'); doc.text('Principal', left + width - 160, sy + 4);
      doc.fontSize(7.5).fillColor('#66788A').text(`Published ${new Date(c.publishedAt).toLocaleDateString('en-GB')} · School Portal`, left, doc.page.height - 60, { width, align: 'center' });
    });
  }

  private pdf(render: (doc: PDFKit.PDFDocument) => void): Promise<Buffer> {
    return new Promise(resolve => {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      const chunks: Buffer[] = [];
      doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks)));
      render(doc); doc.end();
    });
  }

  /** FR-EXM-05; refused while the result is on hold (FR-HOLD-03 — "no report card through UI, API or PDF"). */
  async reportCard(a: AuthCtx, studentId: string, examId: string) {
    const r = await this.studentResult(a, studentId, examId);
    if (r.status !== 'visible') throw Errors.forbidden('The result is on hold until the pending fee is paid.');
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    return this.pdf(doc => this.renderReportCards(doc, school.name, [r]));
  }

  /** Bulk report cards for a section (NFR-PERF-03 sized: one multi-page PDF). */
  async sectionReportCards(a: AuthCtx, examId: string, sectionId: string) {
    const rows = await this.examResults(a, examId, sectionId);
    const cards = await this.db.tx(a.tenantId, async q => {
      const ex = await q.one(`SELECT name FROM exam WHERE id = $1`, [examId]);
      const out = [];
      for (const row of rows) {
        const r = await q.one(`SELECT r.*, s.gr_no FROM result r JOIN enrolment e ON e.id = r.enrolment_id JOIN student s ON s.id = e.student_id WHERE r.id = $1`, [row.id]);
        out.push({ examName: ex.name, studentName: row.studentName, grNo: r.gr_no, sectionLabel: row.sectionLabel, rollNo: row.rollNo, total: r.total, maxTotal: r.max_total,
          percentage: r.percentage, grade: r.grade, position: r.position, passed: r.passed, subjects: r.details.subjects, attendance: r.details.attendance,
          version: r.version, correctionReason: r.correction_reason, publishedAt: r.published_at });
      }
      return out;
    });
    if (!cards.length) throw Errors.notFound('Published results for this section');
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    return this.pdf(doc => this.renderReportCards(doc, school.name, cards));
  }

  /** FR-EXM-08: admit cards / roll number slips with the date sheet. */
  async admitCards(a: AuthCtx, examId: string, sectionId: string) {
    return this.db.tx(a.tenantId, async q => {
      const ex = await q.one(`SELECT name FROM exam WHERE id = $1`, [examId]);
      const school = await q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]);
      const sheet = await this.dateSheet(a, examId, sectionId);
      const students = await q.many(
        `SELECT s.full_name, s.gr_no, e.roll_no, c.name || '-' || sec.name AS label FROM enrolment e JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id
           JOIN school_class c ON c.id = sec.class_id WHERE e.section_id = $1 AND e.status = 'active' ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST`, [sectionId]);
      return this.pdf(doc => {
        students.forEach((s, i) => {
          if (i > 0 && i % 2 === 0) doc.addPage();
          const top = i % 2 === 0 ? 40 : doc.page.height / 2 + 10;
          const left = 40, width = doc.page.width - 80;
          doc.rect(left, top, width, doc.page.height / 2 - 60).stroke('#DCE3E9');
          doc.font('Helvetica-Bold').fontSize(13).fillColor('#243B53').text(school.name, left, top + 12, { width, align: 'center' });
          doc.font('Helvetica-Bold').fontSize(10).fillColor('#1B2733').text(`Admit card — ${ex.name}`, { width, align: 'center' });
          doc.font('Helvetica').fontSize(10).text(`${s.full_name} · GR ${s.gr_no} · ${s.label} · Roll ${s.roll_no ?? '—'}`, left + 14, doc.y + 10);
          doc.moveDown(0.5);
          for (const d of sheet) doc.fontSize(9).text(`${d.examDate ?? 'Date to be announced'}   ${d.subject}   (max ${Number(d.maxMarks)})`, left + 14);
          doc.fontSize(8).fillColor('#66788A').text('Bring this card to every paper.', left + 14, top + doc.page.height / 2 - 82);
        });
        if (!students.length) doc.text('No students in this section.');
      });
    });
  }

  /** FR-EXM-07: subject averages, pass percentage, section comparison. */
  async analytics(a: AuthCtx, examId: string) {
    return this.db.tx(a.tenantId, async q => {
      if (a.perms['results.view'] !== 'school' && !a.perms['results.publish']) throw Errors.forbidden();
      const sections = await q.many(
        `SELECT c.name || '-' || sec.name AS "sectionLabel", count(*)::int AS students, round(avg(r.percentage), 1) AS "averagePercent",
                round(100.0 * count(*) FILTER (WHERE r.passed) / count(*), 1) AS "passPercent", max(r.percentage) AS "topPercent"
           FROM result r JOIN enrolment e ON e.id = r.enrolment_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE r.exam_id = $1 AND r.status = 'published' GROUP BY c.name, sec.name, c.sort_order ORDER BY c.sort_order, sec.name`, [examId]);
      const subjects = await q.many(
        `SELECT sb.name AS subject, round(avg(100.0 * (COALESCE(me.obtained,0) + me.grace) / es.max_marks) FILTER (WHERE me.attendance = 'present'), 1) AS "averagePercent",
                round(100.0 * count(*) FILTER (WHERE me.attendance = 'present' AND COALESCE(me.obtained,0) + me.grace >= es.pass_marks) / NULLIF(count(*) FILTER (WHERE me.attendance <> 'exempt'), 0), 1) AS "passPercent"
           FROM marks_entry me JOIN exam_subject es ON es.id = me.exam_subject_id JOIN subject sb ON sb.id = es.subject_id
          WHERE es.exam_id = $1 GROUP BY sb.name ORDER BY sb.name`, [examId]);
      return { sections, subjects };
    });
  }

  // ----------------------------------------------------- holds (FR-HOLD-10/11)
  holds(a: AuthCtx, status: 'active' | 'released' | 'all' = 'active') {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT h.id, s.id AS "studentId", s.full_name AS "studentName", s.gr_no AS "grNo", c.name || '-' || sec.name AS "sectionLabel", ex.name AS "examName",
              h.amount_due AS "amountDue", i.voucher_no AS "voucherNo", h.held_at AS "heldAt", h.released_at AS "releasedAt", h.release_type AS "releaseType",
              h.override_reason AS "overrideReason", u.full_name AS "releasedBy",
              (SELECT d.ticket_no || ' · ' || d.status FROM payment_dispute d WHERE d.result_hold_id = h.id ORDER BY d.created_at DESC LIMIT 1) AS ticket
         FROM result_hold h JOIN result r ON r.id = h.result_id JOIN exam ex ON ex.id = r.exam_id JOIN enrolment e ON e.id = r.enrolment_id JOIN student s ON s.id = e.student_id
         JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id JOIN invoice i ON i.id = h.reason_invoice_id LEFT JOIN app_user u ON u.id = h.released_by
        WHERE ($1 = 'all' OR ($1 = 'active' AND h.released_at IS NULL) OR ($1 = 'released' AND h.released_at IS NOT NULL))
        ORDER BY h.held_at DESC LIMIT 500`, [status]));
  }

  async releaseHold(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const h = await q.one(`SELECT h.*, r.exam_id, e.student_id, ex.name AS exam_name FROM result_hold h JOIN result r ON r.id = h.result_id JOIN enrolment e ON e.id = r.enrolment_id
                              JOIN exam ex ON ex.id = r.exam_id WHERE h.id = $1 FOR UPDATE OF h`, [id]);
      if (!h) throw Errors.notFound('Hold');
      if (h.released_at) throw Errors.conflict('Already released.');
      await q.exec(`UPDATE result_hold SET released_at = now(), release_type = 'override', released_by = $2, override_reason = $3 WHERE id = $1`, [id, a.userId, reason]);
      // Without this the next request would re-apply the hold while dues remain; overrides are per result.
      await q.exec(`UPDATE result SET details = details || jsonb_build_object('holdOverride', true) WHERE id = $1`, [h.result_id]);
      await notifyResultAvailable(q, this.notifications, a.tenantId, h.student_id, h.exam_id, h.exam_name, 'released');
      await audit(q, actor(a), 'result_hold.override', 'result_hold', id, undefined, { reason });
      return { id, releaseType: 'override' };
    });
  }
}
