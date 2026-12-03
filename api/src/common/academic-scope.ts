import type { Q } from '../db/db.service';
import type { AuthCtx } from '../auth/auth.context';
import { Errors } from './errors';
import { scopeParams, scopeSql } from '../students/student-scope';

const NIL = '00000000-0000-0000-0000-000000000000';

/** Sections a teacher may work with: class teacher of, or currently assigned a subject in (FR-ACL-03). */
export async function teacherSectionIds(q: Q, staffId: string | null): Promise<string[]> {
  if (!staffId) return [];
  const rows = await q.many<{ id: string }>(
    `SELECT s.id FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active
      WHERE s.class_teacher_id = $1 OR EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = s.id AND ta.staff_id = $1
              AND ta.valid_from <= current_date AND (ta.valid_to IS NULL OR ta.valid_to >= current_date))`, [staffId]);
  return rows.map(r => r.id);
}

/** Throws 403 unless the caller's scope for `perm` covers the section. */
export async function assertSection(q: Q, a: AuthCtx, sectionId: string, perm: string, opts: { classTeacherOnly?: boolean } = {}) {
  const scope = a.perms[perm];
  if (!scope) throw Errors.forbidden();
  const sec = await q.one<{ class_teacher_id: string | null }>('SELECT class_teacher_id FROM section WHERE id = $1', [sectionId]);
  if (!sec) throw Errors.notFound('Section');
  if (scope === 'school') return sec;
  if (scope === 'assigned') {
    if (opts.classTeacherOnly ? sec.class_teacher_id === a.staffId : (await teacherSectionIds(q, a.staffId)).includes(sectionId)) return sec;
  }
  throw Errors.forbidden('This section is not assigned to you.');
}

/** Throws 404 unless the caller may see the student under `perm` (own / linked / assigned / school). */
export async function assertStudent(q: Q, a: AuthCtx, studentId: string, perm: string) {
  const ok = await q.one(`SELECT 1 FROM student s WHERE s.id = $6 AND ${scopeSql('s')}`, [...scopeParams(a, perm), studentId]);
  if (!ok) throw Errors.notFound('Student');
}

/** Teachers who are subject teachers of the section for this subject, or class teacher. */
export async function teachesSubject(q: Q, staffId: string | null, sectionId: string, subjectId: string | null) {
  if (!staffId) return false;
  const r = await q.one(
    `SELECT 1 FROM section s WHERE s.id = $1 AND (s.class_teacher_id = $2 OR EXISTS (
       SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = s.id AND ta.staff_id = $2 AND ($3::uuid IS NULL OR ta.subject_id = $3)
          AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))`, [sectionId, staffId, subjectId]);
  return !!r;
}

/** Active enrolment (and section) of a student. */
export async function activeEnrolment(q: Q, studentId: string) {
  return q.one<{ id: string; section_id: string; session_id: string; class_teacher_id: string | null; label: string }>(
    `SELECT e.id, e.section_id, e.session_id, sec.class_teacher_id, c.name || '-' || sec.name AS label
       FROM enrolment e JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
      WHERE e.student_id = $1 AND e.status = 'active' ORDER BY e.valid_from DESC LIMIT 1`, [studentId]);
}

/** Is the date a holiday for the campus (or school-wide)? */
export async function holidayOn(q: Q, date: string, campusId: string | null) {
  return q.one<{ title: string }>(
    `SELECT title FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on AND (campus_id IS NULL OR campus_id = $2) LIMIT 1`, [date, campusId ?? NIL]);
}

/** Working day per school calendar settings (1 = Monday … 7 = Sunday). */
export async function isWorkingDay(q: Q, tenantId: string, date: string) {
  const t = await q.one(`SELECT settings->'calendar'->'workingDays' AS d FROM tenant WHERE id = $1`, [tenantId]);
  const days: number[] = Array.isArray(t?.d) ? t.d : [1, 2, 3, 4, 5, 6];
  const dow = ((new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1;
  return days.includes(dow);
}

export const dowOf = (date: string) => ((new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7) + 1;
export function addDays(date: string, n: number) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
