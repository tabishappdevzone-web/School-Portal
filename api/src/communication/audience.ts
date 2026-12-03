import type { Q } from '../db/db.service';
import type { AuthCtx } from '../auth/auth.context';
import { Errors } from '../common/errors';
import { teacherSectionIds } from '../common/academic-scope';

export interface Audience { all?: boolean; roles?: ('parent' | 'student' | 'teacher' | 'staff')[]; classIds?: string[]; sectionIds?: string[]; userIds?: string[] }

/** Teachers may only target parents/students of their own sections (4.2 "Scoped create"). */
export async function checkAudience(q: Q, a: AuthCtx, perm: string, aud: Audience) {
  const empty = !aud.all && !aud.roles?.length && !aud.classIds?.length && !aud.sectionIds?.length && !aud.userIds?.length;
  if (empty) throw Errors.field('audience', 'Choose who should receive this', 'REQUIRED');
  if (a.perms[perm] === 'school') return;
  const mine = await teacherSectionIds(q, a.staffId);
  if (aud.all || aud.classIds?.length || aud.userIds?.length || !aud.sectionIds?.length || aud.sectionIds.some(s => !mine.includes(s))
    || aud.roles?.some(r => r !== 'parent' && r !== 'student')) {
    throw Errors.forbidden('Teachers can send only to parents and students of their own sections.');
  }
}

/** Resolves an audience to portal user ids (active accounts only). */
export async function resolveAudience(q: Q, aud: Audience): Promise<string[]> {
  const roles = aud.roles?.length ? aud.roles : (aud.classIds?.length || aud.sectionIds?.length ? ['parent', 'student'] : []);
  const scoped = !!(aud.classIds?.length || aud.sectionIds?.length);
  const rows = await q.many<{ id: string }>(
    `WITH secs AS (
       SELECT s.id FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active
        WHERE NOT $2 OR s.id = ANY($3::uuid[]) OR s.class_id = ANY($4::uuid[])),
     kids AS (SELECT e.student_id FROM enrolment e WHERE e.status = 'active' AND e.section_id IN (SELECT id FROM secs))
     SELECT u.id FROM app_user u WHERE u.status IN ('active','invited') AND (
          $1
       OR u.id = ANY($5::uuid[])
       OR ('parent' = ANY($6) AND u.id IN (SELECT g.user_id FROM guardian g JOIN student_guardian sg ON sg.guardian_id = g.id AND sg.access_status = 'active'
                                            WHERE sg.student_id IN (SELECT student_id FROM kids)))
       OR ('student' = ANY($6) AND u.id IN (SELECT s.user_id FROM student s WHERE s.id IN (SELECT student_id FROM kids)))
       OR ('teacher' = ANY($6) AND u.id IN (SELECT st.user_id FROM staff st WHERE st.status <> 'left' AND (
              (NOT $2 AND EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = st.user_id AND r.code = 'teacher'
                                   AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)))
              OR EXISTS (SELECT 1 FROM section s WHERE s.id IN (SELECT id FROM secs) AND $2 AND (s.class_teacher_id = st.id OR EXISTS (
                   SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = s.id AND ta.staff_id = st.id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))))))
       OR ('staff' = ANY($6) AND u.id IN (SELECT user_id FROM staff WHERE status <> 'left'))
     )`,
    [!!aud.all, scoped, aud.sectionIds ?? [], aud.classIds ?? [], aud.userIds ?? [], roles]);
  return rows.map(r => r.id);
}

/** What the caller "is", for matching audiences on read (notice board). */
export async function myAudienceKeys(q: Q, a: AuthCtx) {
  const roles: string[] = [];
  const sections = new Set<string>();
  if (a.staffId) {
    roles.push('staff');
    const teach = await teacherSectionIds(q, a.staffId);
    if (teach.length || a.role === 'teacher') roles.push('teacher');
    teach.forEach(s => sections.add(s));
  }
  if (a.guardianId) {
    roles.push('parent');
    (await q.many<{ section_id: string }>(
      `SELECT e.section_id FROM student_guardian sg JOIN enrolment e ON e.student_id = sg.student_id AND e.status = 'active'
        WHERE sg.guardian_id = $1 AND sg.access_status = 'active'`, [a.guardianId])).forEach(r => sections.add(r.section_id));
  }
  if (a.studentId) {
    roles.push('student');
    (await q.many<{ section_id: string }>(`SELECT section_id FROM enrolment WHERE student_id = $1 AND status = 'active'`, [a.studentId])).forEach(r => sections.add(r.section_id));
  }
  const secs = [...sections];
  const classes = secs.length ? (await q.many<{ class_id: string }>(`SELECT DISTINCT class_id FROM section WHERE id = ANY($1)`, [secs])).map(r => r.class_id) : [];
  return { roles, sections: secs, classes };
}

/** SQL predicate: does audience column `col` include the caller? Placeholders $1 user, $2 roles, $3 sections, $4 classes. */
export const AUDIENCE_MATCH = (col: string) => `(
  COALESCE((${col}->>'all')::boolean, false)
  OR COALESCE(${col}->'userIds', '[]'::jsonb) ? $1::text
  OR (EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(${col}->'roles', '["parent","student"]'::jsonb)) r WHERE r = ANY($2::text[]))
      AND ((jsonb_array_length(COALESCE(${col}->'sectionIds', '[]')) = 0 AND jsonb_array_length(COALESCE(${col}->'classIds', '[]')) = 0
            AND jsonb_array_length(COALESCE(${col}->'roles', '[]')) > 0)
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(${col}->'sectionIds', '[]')) s WHERE s::uuid = ANY($3::uuid[]))
           OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(${col}->'classIds', '[]')) c WHERE c::uuid = ANY($4::uuid[])))))`;

export function describeAudience(aud: Audience, names: { classes: Record<string, string>; sections: Record<string, string> }) {
  if (aud.all) return 'Everyone';
  const parts: string[] = [];
  if (aud.roles?.length) parts.push(aud.roles.map(r => ({ parent: 'parents', student: 'students', teacher: 'teachers', staff: 'all staff' }[r])).join(', '));
  if (aud.classIds?.length) parts.push(aud.classIds.map(c => names.classes[c] ?? 'class').join(', '));
  if (aud.sectionIds?.length) parts.push(aud.sectionIds.map(s => names.sections[s] ?? 'section').join(', '));
  if (aud.userIds?.length) parts.push(`${aud.userIds.length} selected user(s)`);
  return parts.join(' · ');
}
