import type { AuthCtx } from '../auth/auth.context';

const NIL = '00000000-0000-0000-0000-000000000000';

/**
 * Record-level scope for students (FR-ACL-03, FR-ACL-04). The returned SQL
 * expression uses placeholders $1–$5, so callers put scopeParams(a) first.
 *   school/campus → all students of the tenant (campus-scoped roles: that campus)
 *   assigned      → active enrolment in a section the teacher teaches or is class teacher of
 *   linked        → active guardian link to the caller
 *   own           → the caller's own student record
 */
export function scopeSql(alias = 's'): string {
  return `(
    ($1 = 'school')
    OR ($1 = 'campus' AND EXISTS (SELECT 1 FROM enrolment e_ JOIN section sc_ ON sc_.id = e_.section_id JOIN school_class c_ ON c_.id = sc_.class_id
                                  WHERE e_.student_id = ${alias}.id AND e_.status = 'active' AND c_.campus_id = $5))
    OR ($1 = 'own' AND ${alias}.id = $4)
    OR ($1 = 'linked' AND EXISTS (SELECT 1 FROM student_guardian sg_ WHERE sg_.student_id = ${alias}.id AND sg_.guardian_id = $3 AND sg_.access_status = 'active'))
    OR ($1 = 'assigned' AND EXISTS (
          SELECT 1 FROM enrolment e_ JOIN section sc_ ON sc_.id = e_.section_id
           WHERE e_.student_id = ${alias}.id AND e_.status = 'active'
             AND (sc_.class_teacher_id = $2 OR EXISTS (
                   SELECT 1 FROM teacher_assignment ta_ WHERE ta_.section_id = sc_.id AND ta_.staff_id = $2
                      AND ta_.valid_from <= current_date AND (ta_.valid_to IS NULL OR ta_.valid_to >= current_date)))))
  )`;
}

export function scopeParams(a: AuthCtx, perm = 'students.view'): unknown[] {
  return [a.perms[perm] ?? 'none', a.staffId ?? NIL, a.guardianId ?? NIL, a.studentId ?? NIL, a.campusId ?? NIL];
}

/**
 * Basic view (4.2.1): school-wide viewers without a reason to see contact data
 * (e.g. accountant, librarian) get name, GR number, class and status only.
 */
export function isBasicViewer(a: AuthCtx): boolean {
  const s = a.perms['students.view'];
  if (s !== 'school' && s !== 'campus') return false;
  return !a.perms['students.manage'] && !a.perms['students.restricted'] && !a.perms['admissions.manage'];
}
