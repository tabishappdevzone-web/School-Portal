import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { slotsOn } from './timetable.service';

const MAX_SUBS_PER_DAY = 2; // SRS 1.8: max 7 periods per teacher per day including max 2 substitutions

/** Teachers absent on a date: staff attendance Absent/Leave, or approved staff leave (FR-SUB-01). */
export async function absentStaff(q: Q, date: string) {
  return q.many<{ id: string; full_name: string; reason: string }>(
    `SELECT s.id, s.full_name, 'Marked ' || sa.status AS reason FROM staff_attendance sa JOIN staff s ON s.id = sa.staff_id
      WHERE sa.on_date = $1 AND sa.status IN ('absent','leave')
     UNION
     SELECT s.id, s.full_name, 'Approved leave' FROM leave_application l JOIN staff s ON s.id = l.staff_id
      WHERE l.applicant_type = 'staff' AND l.status = 'approved' AND $1::date BETWEEN l.from_date AND l.to_date
        AND NOT EXISTS (SELECT 1 FROM staff_attendance sa WHERE sa.staff_id = s.id AND sa.on_date = $1 AND sa.status IN ('present','late','half_day'))`,
    [date]);
}

/** Cancels open substitutions for a teacher who is no longer absent (FR-SUB-07). */
export async function cancelSubstitutionsFor(q: Q, notifications: NotificationsService, tenantId: string, staffId: string, from: string, to: string, reason: string) {
  const rows = await q.many(
    `UPDATE substitution SET status = 'cancelled', cancel_reason = $4
      WHERE absent_staff_id = $1 AND on_date BETWEEN $2 AND $3 AND status IN ('suggested','approved','uncovered','merged','free_period')
      RETURNING id, substitute_staff_id, on_date, status`, [staffId, from, to, reason]);
  const subs = rows.filter(r => r.substitute_staff_id);
  if (subs.length) {
    const users = await q.many<{ user_id: string }>(`SELECT user_id FROM staff WHERE id = ANY($1) AND user_id IS NOT NULL`, [subs.map(s => s.substitute_staff_id)]);
    await notifications.notify(q, tenantId, {
      event: 'SUBSTITUTION_CANCELLED', dedupeKey: `subcancel:${staffId}:${from}:${Date.now()}`, toUsers: users.map(u => u.user_id),
      title: 'Substitution cancelled', body: `Your substitution duty for ${from}${to !== from ? ` to ${to}` : ''} is cancelled: ${reason}.`, link: '/timetable',
    });
  }
  return rows.length;
}

@Injectable()
export class SubstitutionsService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  /** Free candidates for one slot, ranked by FR-SUB-03, with the reason shown to the approver. */
  private async candidates(q: Q, date: string, slot: { periodId: string; sectionId: string; subjectId: string; absentId: string }, absentIds: string[]) {
    const rows = await q.many(
      `WITH v AS (SELECT DISTINCT ON (tv.campus_id) tv.id, tv.campus_id FROM timetable_version tv JOIN academic_session se ON se.id = tv.session_id
                   WHERE tv.status = 'published' AND tv.effective_from <= $1::date AND $1::date BETWEEN se.starts_on AND se.ends_on
                   ORDER BY tv.campus_id, tv.effective_from DESC, tv.published_at DESC),
            p AS (SELECT id, campus_id, day_of_week FROM period WHERE id = $2)
       SELECT s.id, s.full_name AS "fullName", s.max_periods_day AS max,
              EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = s.id AND ta.subject_id = $4 AND (ta.valid_to IS NULL OR ta.valid_to >= $1::date)) AS same_subject,
              EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = s.id AND ta.section_id = $3 AND (ta.valid_to IS NULL OR ta.valid_to >= $1::date))
                OR EXISTS (SELECT 1 FROM section sc WHERE sc.id = $3 AND sc.class_teacher_id = s.id) AS same_section,
              (SELECT count(*)::int FROM substitution x WHERE x.substitute_staff_id = s.id AND x.status = 'approved'
                  AND date_trunc('month', x.on_date) = date_trunc('month', $1::date)) AS subs_month,
              (SELECT count(*)::int FROM substitution x WHERE x.substitute_staff_id = s.id AND x.status = 'approved' AND x.on_date = $1) AS subs_today,
              (SELECT count(*)::int FROM timetable_entry te JOIN v ON v.id = te.version_id JOIN period pp ON pp.id = te.period_id
                 WHERE te.staff_id = s.id AND pp.day_of_week = (SELECT day_of_week FROM p)) AS periods_today
         FROM staff s, p
        WHERE s.status = 'active' AND s.campus_id = p.campus_id AND s.id <> ALL($5::uuid[])
          AND (s.designation ILIKE '%teacher%' OR EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = s.id))
          AND NOT EXISTS (SELECT 1 FROM staff_attendance sa WHERE sa.staff_id = s.id AND sa.on_date = $1 AND sa.status IN ('absent','leave'))
          AND NOT EXISTS (SELECT 1 FROM timetable_entry te JOIN v ON v.id = te.version_id WHERE te.staff_id = s.id AND te.period_id = $2)
          AND NOT EXISTS (SELECT 1 FROM substitution x WHERE x.substitute_staff_id = s.id AND x.on_date = $1 AND x.period_id = $2 AND x.status = 'approved')`,
      [date, slot.periodId, slot.sectionId, slot.subjectId, absentIds]);
    return rows
      .filter(r => r.subs_today < MAX_SUBS_PER_DAY && r.periods_today + r.subs_today < r.max)
      .sort((x, y) => Number(y.same_subject) - Number(x.same_subject) || Number(y.same_section) - Number(x.same_section)
        || x.subs_month - y.subs_month || (x.periods_today + x.subs_today) - (y.periods_today + y.subs_today) || x.fullName.localeCompare(y.fullName))
      .map((r, i) => ({
        staffId: r.id, fullName: r.fullName, rank: i + 1,
        reason: [r.same_subject && 'teaches this subject', r.same_section && 'teaches this section',
          `${r.subs_month} substitution${r.subs_month === 1 ? '' : 's'} this month`, `${r.periods_today + r.subs_today} periods today`].filter(Boolean).join(' · '),
      }));
  }

  /** Affected periods for a date with ranked suggestions; creates/refreshes 'suggested' rows (FR-SUB-01..03). */
  async forDate(a: AuthCtx, dateIn?: string) {
    const date = dateIn ?? todayIn(a.timezone);
    return this.db.tx(a.tenantId, async q => {
      const absent = await absentStaff(q, date);
      const absentIds = absent.map(x => x.id);
      // Teachers no longer absent: cancel their pending suggestions.
      await q.exec(`UPDATE substitution SET status = 'cancelled', cancel_reason = 'Teacher is present'
                     WHERE on_date = $1 AND status IN ('suggested','uncovered') AND NOT (absent_staff_id = ANY($2::uuid[]))`, [date, absentIds]);
      const periods: any[] = [];
      for (const t of absent) {
        const slots = (await slotsOn(q, date, { staffId: t.id })).filter(s => s.kind === 'regular' && s.staffId === t.id);
        for (const s of slots) {
          let row = await q.one(
            `SELECT sub.id, sub.status, sub.substitute_staff_id, ss.full_name AS substitute_name, u.full_name AS approved_by, sub.approved_at
               FROM substitution sub LEFT JOIN staff ss ON ss.id = sub.substitute_staff_id LEFT JOIN app_user u ON u.id = sub.approved_by
              WHERE sub.on_date = $1 AND sub.period_id = $2 AND sub.section_id = $3 AND sub.status <> 'cancelled'`, [date, s.periodId, s.sectionId]);
          const cands = await this.candidates(q, date, { periodId: s.periodId, sectionId: s.sectionId, subjectId: s.subjectId, absentId: t.id }, absentIds);
          if (!row) {
            const entry = await q.one(
              `WITH v AS (SELECT DISTINCT ON (tv.campus_id) tv.id, tv.campus_id FROM timetable_version tv JOIN academic_session se ON se.id = tv.session_id
                           WHERE tv.status = 'published' AND tv.effective_from <= $1::date AND $1::date BETWEEN se.starts_on AND se.ends_on
                           ORDER BY tv.campus_id, tv.effective_from DESC, tv.published_at DESC)
               SELECT te.id FROM timetable_entry te JOIN v ON v.id = te.version_id WHERE te.period_id = $2 AND te.section_id = $3`, [date, s.periodId, s.sectionId]);
            row = await q.one(
              `INSERT INTO substitution (tenant_id, on_date, period_id, section_id, timetable_entry_id, absent_staff_id, status, suggestions)
               VALUES ($1,$2,$3,$4,$5,$6,'suggested',$7) RETURNING id, status, substitute_staff_id`,
              [a.tenantId, date, s.periodId, s.sectionId, entry.id, t.id, JSON.stringify(cands.slice(0, 3))]);
          } else if (row.status === 'suggested') {
            await q.exec(`UPDATE substitution SET suggestions = $2 WHERE id = $1`, [row.id, JSON.stringify(cands.slice(0, 3))]);
          }
          periods.push({
            id: row.id, status: row.status, periodNo: s.periodNo, startsAt: s.startsAt, endsAt: s.endsAt, sectionLabel: s.sectionLabel,
            subjectName: s.subjectName, absentStaffId: t.id, absentTeacher: t.full_name,
            substituteStaffId: row.substitute_staff_id ?? null, substituteName: row.substitute_name ?? null, approvedBy: row.approved_by ?? null,
            suggestions: cands.slice(0, 3), others: cands.slice(3),
          });
        }
      }
      return {
        date,
        absentTeachers: absent.map(x => ({ staffId: x.id, fullName: x.full_name, reason: x.reason })),
        periods: periods.sort((x, y) => x.periodNo - y.periodNo || x.sectionLabel.localeCompare(y.sectionLabel)),
      };
    });
  }

  /** FR-SUB-04/05: approve a substitute, or record merged class / free period / uncovered. */
  async decide(a: AuthCtx, id: string, b: { outcome: 'substitute' | 'merged' | 'free_period' | 'uncovered'; staffId?: string }) {
    if (b.outcome === 'substitute' && !b.staffId) throw Errors.field('staffId', 'Choose the substitute teacher', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one(
        `SELECT sub.*, c.name || '-' || sec.name AS section_label, to_char(p.starts_at,'HH24:MI') AS starts_at, p.period_no, sb.name AS subject_name
           FROM substitution sub JOIN section sec ON sec.id = sub.section_id JOIN school_class c ON c.id = sec.class_id JOIN period p ON p.id = sub.period_id
           JOIN timetable_entry te ON te.id = sub.timetable_entry_id JOIN subject sb ON sb.id = te.subject_id
          WHERE sub.id = $1 FOR UPDATE OF sub`, [id]);
      if (!s) throw Errors.notFound('Substitution');
      if (s.status === 'cancelled') throw Errors.conflict('This substitution was cancelled because the teacher is present.');
      if (b.outcome === 'substitute') {
        const absentIds = (await absentStaff(q, s.on_date)).map(x => x.id);
        const ok = (await this.candidates(q, s.on_date, { periodId: s.period_id, sectionId: s.section_id, subjectId: '00000000-0000-0000-0000-000000000000', absentId: s.absent_staff_id }, absentIds))
          .some(c => c.staffId === b.staffId) || s.substitute_staff_id === b.staffId;
        if (!ok) throw Errors.conflict('Already assigned — this teacher is no longer free in that period. Pick another.');
      }
      const status = b.outcome === 'substitute' ? 'approved' : b.outcome;
      await q.exec(
        `UPDATE substitution SET status = $2, substitute_staff_id = $3, approved_by = $4, approved_at = now() WHERE id = $1`,
        [id, status, b.outcome === 'substitute' ? b.staffId : null, a.userId]);
      if (b.outcome === 'substitute') {
        const u = await q.one(`SELECT user_id FROM staff WHERE id = $1`, [b.staffId]);
        if (u?.user_id) await this.notifications.notify(q, a.tenantId, {
          event: 'SUBSTITUTION_ASSIGNED', dedupeKey: `sub:${id}:${b.staffId}`, toUsers: [u.user_id],
          title: 'Substitution assigned', body: `${s.on_date}, period ${s.period_no} (${s.starts_at}): ${s.section_label} — ${s.subject_name}.`, link: '/timetable',
        });
      }
      await audit(q, actor(a), `substitution.${status}`, 'substitution', id, { status: s.status, substitute: s.substitute_staff_id }, b);
      return { id, status };
    });
  }

  /** "Approve all suggested": takes the top-ranked candidate for every open period of the date. */
  async approveAll(a: AuthCtx, date: string) {
    const data = await this.forDate(a, date);
    let approved = 0, uncovered = 0;
    for (const p of data.periods.filter(x => x.status === 'suggested' || x.status === 'uncovered')) {
      const top = p.suggestions[0];
      try {
        if (top) { await this.decide(a, p.id, { outcome: 'substitute', staffId: top.staffId }); approved++; }
        else { await this.decide(a, p.id, { outcome: 'uncovered' }); uncovered++; }
      } catch { uncovered++; }
    }
    return { approved, uncovered };
  }

  /** FR-SUB-08: history and monthly totals per teacher. */
  async history(a: AuthCtx, f: { from: string; to: string; staffId?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const own = a.perms['substitutions.manage'] ? (f.staffId ?? null) : a.staffId;
      if (!a.perms['substitutions.manage'] && !a.staffId) throw Errors.forbidden();
      const rows = await q.many(
        `SELECT sub.id, sub.on_date AS "date", p.period_no AS "periodNo", c.name || '-' || sec.name AS "sectionLabel", sb.name AS "subjectName",
                ab.full_name AS "absentTeacher", ss.full_name AS "substitute", sub.status, u.full_name AS "approvedBy", sub.cancel_reason AS "cancelReason"
           FROM substitution sub JOIN period p ON p.id = sub.period_id JOIN section sec ON sec.id = sub.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN timetable_entry te ON te.id = sub.timetable_entry_id JOIN subject sb ON sb.id = te.subject_id
           JOIN staff ab ON ab.id = sub.absent_staff_id LEFT JOIN staff ss ON ss.id = sub.substitute_staff_id LEFT JOIN app_user u ON u.id = sub.approved_by
          WHERE sub.on_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR sub.substitute_staff_id = $3 OR sub.absent_staff_id = $3)
          ORDER BY sub.on_date DESC, p.period_no`, [f.from, f.to, own]);
      const perTeacher = await q.many(
        `SELECT ss.full_name AS "teacher", count(*)::int AS "substitutions"
           FROM substitution sub JOIN staff ss ON ss.id = sub.substitute_staff_id
          WHERE sub.status = 'approved' AND sub.on_date BETWEEN $1 AND $2 AND ($3::uuid IS NULL OR ss.id = $3)
          GROUP BY ss.full_name ORDER BY 2 DESC, 1`, [f.from, f.to, own]);
      return { rows, perTeacher };
    });
  }
}
