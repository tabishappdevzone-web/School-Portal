import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { activeEnrolment, addDays, assertSection, assertStudent, holidayOn, teacherSectionIds, teachesSubject } from '../common/academic-scope';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

export type EntryType = 'homework' | 'classwork' | 'activity' | 'instruction' | 'reminder';
export interface EntryInput {
  sectionIds: string[]; subjectId?: string | null; entryDate: string; entryType: EntryType; title: string; details?: string | null;
  dueOn?: string | null; allowSubmission?: boolean; attachmentIds?: string[]; publish: 'now' | 'schedule' | 'draft'; publishAt?: string | null;
  plannerItemId?: string | null;
}

/** Portal users who should see a section's diary: students with logins and their active guardians (6.7 "Daily diary published"). */
export async function sectionAudience(q: Q, sectionId: string): Promise<string[]> {
  const rows = await q.many<{ user_id: string }>(
    `SELECT s.user_id FROM enrolment e JOIN student s ON s.id = e.student_id WHERE e.section_id = $1 AND e.status = 'active' AND s.user_id IS NOT NULL
     UNION
     SELECT g.user_id FROM enrolment e JOIN student_guardian sg ON sg.student_id = e.student_id AND sg.access_status = 'active'
       JOIN guardian g ON g.id = sg.guardian_id WHERE e.section_id = $1 AND e.status = 'active' AND g.user_id IS NOT NULL`, [sectionId]);
  return rows.map(r => r.user_id);
}

/** Publishes an entry: status, linked homework, and push to the section audience. */
export async function publishEntry(q: Q, notifications: NotificationsService, tenantId: string, entryId: string, renotifyKey = '') {
  const e = await q.one(
    `UPDATE diary_entry SET status = 'published', publish_at = COALESCE(publish_at, now()), updated_at = now() WHERE id = $1
     RETURNING id, section_id, entry_type, title, entry_date, homework_id,
       (SELECT name FROM subject WHERE id = diary_entry.subject_id) AS subject_name`, [entryId]);
  if (e.homework_id) await q.exec(`UPDATE homework SET status = 'published', publish_at = COALESCE(publish_at, now()) WHERE id = $1`, [e.homework_id]);
  await notifications.notify(q, tenantId, {
    event: e.entry_type === 'homework' ? 'HOMEWORK_POSTED' : 'DIARY_PUBLISHED', dedupeKey: `diary:${entryId}${renotifyKey}`,
    toUsers: await sectionAudience(q, e.section_id),
    title: `${e.subject_name ? e.subject_name + ': ' : ''}${e.entry_type === 'homework' ? 'New homework' : 'Daily diary'}`,
    body: `${e.title} (${e.entry_date})`, link: `/diary?date=${e.entry_date}`,
  });
}

@Injectable()
export class DiaryService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  /** FR-DRY-01 / FR-HW-01: one entry per chosen section; homework entries are the homework records. */
  async create(a: AuthCtx, b: EntryInput) {
    if (!a.staffId) throw Errors.forbidden('Only teachers can write diary entries.');
    const today = todayIn(a.timezone);
    if (b.entryDate > addDays(today, 14)) throw Errors.field('entryDate', 'Choose a date up to 14 days ahead');
    if (b.entryDate < addDays(today, -7)) throw Errors.field('entryDate', 'Entries can be added for at most the last 7 days');
    if (b.entryType === 'homework' && b.dueOn && b.dueOn < b.entryDate) throw Errors.field('dueOn', 'Due date must be on or after the entry date');
    if (b.publish === 'schedule') {
      if (!b.publishAt) throw Errors.field('publishAt', 'Choose when to publish', 'REQUIRED');
      if (Date.parse(b.publishAt) < Date.now() + 4.5 * 60_000) throw Errors.field('publishAt', 'Schedule at least 5 minutes from now');
    }
    if ((b.attachmentIds?.length ?? 0) > 5) throw Errors.field('attachmentIds', 'Up to 5 attachments');
    return this.db.tx(a.tenantId, async q => {
      const mine = await teacherSectionIds(q, a.staffId);
      for (const s of b.sectionIds) {
        if (!mine.includes(s)) throw Errors.field('sectionIds', 'One of the sections is not assigned to you');
        if (b.subjectId && !(await teachesSubject(q, a.staffId, s, b.subjectId))) throw Errors.field('subjectId', 'You do not teach this subject in one of the chosen sections');
        const camp = await q.one(`SELECT c.campus_id FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [s]);
        const hol = await holidayOn(q, b.entryDate, camp.campus_id);
        if (hol) throw Errors.field('entryDate', `${b.entryDate} is a holiday (${hol.title})`);
      }
      for (const f of b.attachmentIds ?? []) {
        const file = await q.one('SELECT uploaded_by FROM stored_file WHERE id = $1', [f]);
        if (!file || file.uploaded_by !== a.userId) throw Errors.field('attachmentIds', 'Upload the attachment again');
      }
      const status = b.publish === 'now' ? 'draft' : b.publish === 'schedule' ? 'scheduled' : 'draft';
      const created: { id: string; sectionId: string }[] = [];
      for (const s of b.sectionIds) {
        let homeworkId: string | null = null;
        if (b.entryType === 'homework') {
          if (!b.subjectId) throw Errors.field('subjectId', 'Choose the subject for homework', 'REQUIRED');
          const hw = await q.one(
            `INSERT INTO homework (tenant_id, section_id, subject_id, created_by, title, details, due_on, allow_submission, status, publish_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
            [a.tenantId, s, b.subjectId, a.staffId, b.title, b.details ?? null, b.dueOn ?? null, !!b.allowSubmission, status === 'scheduled' ? 'scheduled' : 'draft', b.publishAt ?? null]);
          homeworkId = hw.id;
        }
        const e = await q.one(
          `INSERT INTO diary_entry (tenant_id, section_id, subject_id, entry_date, entry_type, title, details, homework_id, planner_item_id, status, publish_at, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
          [a.tenantId, s, b.subjectId, b.entryDate, b.entryType, b.title, b.details ?? null, homeworkId, b.plannerItemId ?? null, status, b.publishAt ?? null, a.staffId]);
        for (const f of b.attachmentIds ?? []) await q.exec('INSERT INTO diary_attachment (diary_entry_id, file_id) VALUES ($1,$2)', [e.id, f]);
        if (b.publish === 'now') await publishEntry(q, this.notifications, a.tenantId, e.id);
        created.push({ id: e.id, sectionId: s });
      }
      await audit(q, actor(a), `diary.${b.publish === 'now' ? 'published' : b.publish === 'schedule' ? 'scheduled' : 'drafted'}`, 'diary_entry', created[0]?.id ?? null, undefined,
        { ...b, entries: created.length });
      const labels = await q.many(`SELECT c.name || '-' || s.name AS l FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = ANY($1)`, [b.sectionIds]);
      return { created, sections: labels.map(x => x.l), status: b.publish === 'now' ? 'published' : status };
    });
  }

  /** Edit or withdraw; title or due-date changes on a published entry re-notify (Appendix E.5). */
  async update(a: AuthCtx, id: string, b: { title?: string; details?: string | null; dueOn?: string | null; allowSubmission?: boolean; action?: 'publish' | 'withdraw' }) {
    return this.db.tx(a.tenantId, async q => {
      const e = await q.one(`SELECT * FROM diary_entry WHERE id = $1 FOR UPDATE`, [id]);
      if (!e) throw Errors.notFound('Diary entry');
      if (e.created_by !== a.staffId) throw Errors.forbidden('Only the teacher who wrote this entry can change it.');
      if (e.status === 'withdrawn') throw Errors.conflict('This entry was withdrawn.');
      if (b.dueOn && b.dueOn < e.entry_date) throw Errors.field('dueOn', 'Due date must be on or after the entry date');
      await q.exec(`UPDATE diary_entry SET title = COALESCE($2, title), details = CASE WHEN $3::boolean THEN $4 ELSE details END, updated_at = now() WHERE id = $1`,
        [id, b.title ?? null, b.details !== undefined, b.details ?? null]);
      if (e.homework_id) {
        await q.exec(`UPDATE homework SET title = COALESCE($2, title), details = CASE WHEN $3::boolean THEN $4 ELSE details END,
                        due_on = CASE WHEN $5::boolean THEN $6::date ELSE due_on END, allow_submission = COALESCE($7, allow_submission) WHERE id = $1`,
          [e.homework_id, b.title ?? null, b.details !== undefined, b.details ?? null, b.dueOn !== undefined, b.dueOn ?? null, b.allowSubmission ?? null]);
      }
      if (b.action === 'withdraw') {
        await q.exec(`UPDATE diary_entry SET status = 'withdrawn', updated_at = now() WHERE id = $1`, [id]);
        if (e.homework_id) await q.exec(`UPDATE homework SET status = 'withdrawn' WHERE id = $1`, [e.homework_id]);
      } else if (b.action === 'publish' && e.status !== 'published') {
        await publishEntry(q, this.notifications, a.tenantId, id);
      } else if (e.status === 'published' && ((b.title && b.title !== e.title) || b.dueOn !== undefined)) {
        await publishEntry(q, this.notifications, a.tenantId, id, `:edit:${Date.now()}`);
      }
      await audit(q, actor(a), b.action ? `diary.${b.action}` : 'diary.updated', 'diary_entry', id, { title: e.title, status: e.status }, b);
      return { id };
    });
  }

  private entriesQuery(onlyPublished: boolean) {
    return `SELECT de.id, de.section_id AS "sectionId", de.subject_id AS "subjectId", sb.name AS "subjectName", de.entry_date AS "entryDate", de.entry_type AS "entryType",
                   de.title, de.details, de.status, de.publish_at AS "publishAt", st.full_name AS "teacherName", de.created_by AS "createdBy",
                   hw.id AS "homeworkId", hw.due_on AS "dueOn", hw.allow_submission AS "allowSubmission", de.planner_item_id AS "plannerItemId",
                   COALESCE((SELECT json_agg(json_build_object('id', f.id, 'fileName', f.file_name, 'mimeType', f.mime_type))
                      FROM diary_attachment da JOIN stored_file f ON f.id = da.file_id WHERE da.diary_entry_id = de.id), '[]') AS attachments
              FROM diary_entry de LEFT JOIN subject sb ON sb.id = de.subject_id JOIN staff st ON st.id = de.created_by LEFT JOIN homework hw ON hw.id = de.homework_id
             WHERE de.section_id = $1 AND de.entry_date = $2 AND ${onlyPublished ? `de.status = 'published'` : `(de.status = 'published' OR de.created_by = $3)`}
             ORDER BY sb.name NULLS FIRST, de.created_at`;
  }

  /** Teacher / Admin view of a section's diary for a date, with Seen status (FR-DRY-04). */
  async sectionDiary(a: AuthCtx, sectionId: string, date: string) {
    return this.db.tx(a.tenantId, async q => {
      await assertSection(q, a, sectionId, a.perms['diary.write'] ? 'diary.write' : 'diary.view');
      const entries = await q.many(this.entriesQuery(false), [sectionId, date, a.staffId ?? '00000000-0000-0000-0000-000000000000']);
      const seen = await q.one(
        `SELECT (SELECT count(DISTINCT sg.guardian_id)::int FROM enrolment e JOIN student_guardian sg ON sg.student_id = e.student_id AND sg.access_status = 'active'
                  WHERE e.section_id = $1 AND e.status = 'active') AS guardians,
                (SELECT count(DISTINCT guardian_id)::int FROM diary_seen WHERE section_id = $1 AND entry_date = $2) AS seen`, [sectionId, date]);
      const seenBy = await q.many(
        `SELECT g.full_name AS "guardianName", s.full_name AS "studentName", ds.seen_at AS "seenAt"
           FROM diary_seen ds JOIN guardian g ON g.id = ds.guardian_id JOIN student s ON s.id = ds.student_id
          WHERE ds.section_id = $1 AND ds.entry_date = $2 ORDER BY ds.seen_at`, [sectionId, date]);
      const label = await q.one(`SELECT c.name || '-' || s.name AS l FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [sectionId]);
      return { sectionId, sectionLabel: label.l, date, entries, seen: { ...seen, list: seenBy } };
    });
  }

  /** Parent / student view (Appendix E.6), with absent banner and month dots. */
  async studentDiary(a: AuthCtx, studentId: string, date: string) {
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, studentId, 'diary.view');
      const e = await activeEnrolment(q, studentId);
      if (!e) throw Errors.notFound('Active enrolment');
      const st = await q.one(`SELECT full_name FROM student WHERE id = $1`, [studentId]);
      const entries = await q.many(this.entriesQuery(true), [e.section_id, date]);
      for (const en of entries) {
        if (en.homeworkId) {
          en.submission = await q.one(
            `SELECT hs.id, hs.version, hs.submitted_at AS "submittedAt", hs.checked, hs.grade, hs.feedback FROM homework_submission hs
              WHERE hs.homework_id = $1 AND hs.enrolment_id = $2 ORDER BY hs.version DESC LIMIT 1`, [en.homeworkId, e.id]);
        }
      }
      const att = await q.one(`SELECT status FROM attendance_record WHERE enrolment_id = $1 AND on_date = $2`, [e.id, date]);
      const seen = a.guardianId ? await q.one(`SELECT seen_at FROM diary_seen WHERE student_id = $1 AND guardian_id = $2 AND entry_date = $3`, [studentId, a.guardianId, date]) : null;
      const month = date.slice(0, 7);
      const dots = await q.many(
        `SELECT DISTINCT entry_date AS d FROM diary_entry WHERE section_id = $1 AND status = 'published' AND to_char(entry_date, 'YYYY-MM') = $2 ORDER BY 1`, [e.section_id, month]);
      return {
        studentId, studentName: st.full_name, sectionLabel: e.label, date, entries,
        absent: att?.status === 'absent', attendance: att?.status ?? null,
        seenAt: seen?.seen_at ?? null, canMarkSeen: !!a.guardianId, daysWithEntries: dots.map(x => x.d),
      };
    });
  }

  async markSeen(a: AuthCtx, studentId: string, date: string) {
    if (!a.guardianId) throw Errors.forbidden('Only guardians mark the diary as seen.');
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, studentId, 'diary.view');
      const e = await activeEnrolment(q, studentId);
      if (!e) throw Errors.notFound('Active enrolment');
      const r = await q.one(
        `INSERT INTO diary_seen (tenant_id, section_id, entry_date, guardian_id, student_id) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (student_id, guardian_id, entry_date) DO UPDATE SET seen_at = diary_seen.seen_at RETURNING seen_at AS "seenAt"`,
        [a.tenantId, e.section_id, date, a.guardianId, studentId]);
      return r;
    });
  }

  /** FR-DRY-05: section/subject pairs (from teacher assignments) with no published entry for the date. */
  async completeness(a: AuthCtx, date: string) {
    return this.db.tx(a.tenantId, async q => {
      const scope = a.perms['diary.view'];
      const mine = scope === 'assigned' ? await teacherSectionIds(q, a.staffId) : null;
      return q.many(
        `SELECT ta.section_id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel", sb.name AS "subjectName", st.full_name AS "teacherName"
           FROM teacher_assignment ta JOIN section sec ON sec.id = ta.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN academic_session se ON se.id = sec.session_id AND se.is_active JOIN subject sb ON sb.id = ta.subject_id JOIN staff st ON st.id = ta.staff_id
          WHERE ta.valid_from <= $1 AND (ta.valid_to IS NULL OR ta.valid_to >= $1)
            AND NOT EXISTS (SELECT 1 FROM diary_entry de WHERE de.section_id = ta.section_id AND de.subject_id = ta.subject_id AND de.entry_date = $1 AND de.status = 'published')
            AND NOT EXISTS (SELECT 1 FROM holiday h WHERE $1::date BETWEEN h.starts_on AND h.ends_on AND (h.campus_id IS NULL OR h.campus_id = c.campus_id))
            AND ($2::uuid[] IS NULL OR ta.section_id = ANY($2))
          ORDER BY c.sort_order, sec.name, sb.name`, [date, mine]);
    });
  }

  // ------------------------------------------------------------ homework
  async studentHomework(a: AuthCtx, studentId: string, f: { status?: 'pending' | 'submitted' | 'all' }) {
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, studentId, 'diary.view');
      const e = await activeEnrolment(q, studentId);
      if (!e) return [];
      const rows = await q.many(
        `SELECT hw.id, hw.title, hw.details, hw.due_on AS "dueOn", hw.allow_submission AS "allowSubmission", sb.name AS "subjectName", st.full_name AS "teacherName",
                de.entry_date AS "postedOn", de.id AS "diaryEntryId",
                (SELECT json_build_object('id', hs.id, 'version', hs.version, 'submittedAt', hs.submitted_at, 'checked', hs.checked, 'grade', hs.grade, 'feedback', hs.feedback)
                   FROM homework_submission hs WHERE hs.homework_id = hw.id AND hs.enrolment_id = $2 ORDER BY hs.version DESC LIMIT 1) AS submission
           FROM homework hw JOIN subject sb ON sb.id = hw.subject_id JOIN staff st ON st.id = hw.created_by LEFT JOIN diary_entry de ON de.homework_id = hw.id
          WHERE hw.section_id = $1 AND hw.status = 'published' ORDER BY COALESCE(hw.due_on, de.entry_date) DESC LIMIT 100`, [e.section_id, e.id]);
      return f.status === 'pending' ? rows.filter(r => !r.submission) : f.status === 'submitted' ? rows.filter(r => r.submission) : rows;
    });
  }

  /** FR-HW-03 / FR-HW-07: online submission (text and/or file), versioned; late submissions flagged. */
  async submit(a: AuthCtx, homeworkId: string, b: { body?: string; fileId?: string }) {
    if (!a.studentId) throw Errors.forbidden('Only students submit homework.');
    if (!b.body?.trim() && !b.fileId) throw Errors.field('body', 'Write an answer or attach a file', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      const e = await activeEnrolment(q, a.studentId!);
      const hw = await q.one(`SELECT * FROM homework WHERE id = $1 AND status = 'published'`, [homeworkId]);
      if (!hw || !e || hw.section_id !== e.section_id) throw Errors.notFound('Homework');
      if (!hw.allow_submission) throw Errors.conflict('This homework is not submitted online.');
      if (b.fileId) {
        const f = await q.one('SELECT uploaded_by FROM stored_file WHERE id = $1', [b.fileId]);
        if (!f || f.uploaded_by !== a.userId) throw Errors.field('fileId', 'Upload the file again');
      }
      const v = (await q.one(`SELECT COALESCE(max(version), 0) + 1 AS v FROM homework_submission WHERE homework_id = $1 AND enrolment_id = $2`, [homeworkId, e.id])).v;
      const row = await q.one(
        `INSERT INTO homework_submission (tenant_id, homework_id, enrolment_id, body, file_id, version) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, submitted_at AS "submittedAt"`,
        [a.tenantId, homeworkId, e.id, b.body ?? null, b.fileId ?? null, v]);
      await audit(q, actor(a), 'homework.submitted', 'homework', homeworkId, undefined, { version: v });
      return { ...row, version: v, late: hw.due_on ? todayIn(a.timezone) > hw.due_on : false };
    });
  }

  async submissions(a: AuthCtx, homeworkId: string) {
    return this.db.tx(a.tenantId, async q => {
      const hw = await q.one(`SELECT h.*, sb.name AS subject_name FROM homework h JOIN subject sb ON sb.id = h.subject_id WHERE h.id = $1`, [homeworkId]);
      if (!hw) throw Errors.notFound('Homework');
      await assertSection(q, a, hw.section_id, a.perms['diary.write'] ? 'diary.write' : 'diary.view');
      const rows = await q.many(
        `SELECT e.id AS "enrolmentId", e.roll_no AS "rollNo", s.full_name AS "studentName", hs.id AS "submissionId", hs.version, hs.body, hs.file_id AS "fileId",
                hs.submitted_at AS "submittedAt", hs.checked, hs.grade, hs.feedback, ($2::date IS NOT NULL AND hs.submitted_at::date > $2::date) AS late
           FROM enrolment e JOIN student s ON s.id = e.student_id
           LEFT JOIN LATERAL (SELECT * FROM homework_submission x WHERE x.homework_id = $3 AND x.enrolment_id = e.id ORDER BY x.version DESC LIMIT 1) hs ON true
          WHERE e.section_id = $1 AND e.status = 'active'
          ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`, [hw.section_id, hw.due_on, homeworkId]);
      return { homework: { id: hw.id, title: hw.title, subjectName: hw.subject_name, dueOn: hw.due_on, allowSubmission: hw.allow_submission }, rows };
    });
  }

  /** FR-HW-04: only the assigned teacher (or class teacher) reviews. */
  async review(a: AuthCtx, submissionId: string, b: { checked: boolean; grade?: string | null; feedback?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one(
        `SELECT hs.id, h.section_id, h.subject_id, h.id AS homework_id, e.student_id FROM homework_submission hs JOIN homework h ON h.id = hs.homework_id
           JOIN enrolment e ON e.id = hs.enrolment_id WHERE hs.id = $1`, [submissionId]);
      if (!s) throw Errors.notFound('Submission');
      if (!(await teachesSubject(q, a.staffId, s.section_id, s.subject_id))) throw Errors.forbidden('Only the assigned teacher can review this homework.');
      await q.exec(`UPDATE homework_submission SET checked = $2, grade = $3, feedback = $4 WHERE id = $1`, [submissionId, b.checked, b.grade ?? null, b.feedback ?? null]);
      await audit(q, actor(a), 'homework.reviewed', 'homework', s.homework_id, undefined, b);
      return { id: submissionId };
    });
  }
}
