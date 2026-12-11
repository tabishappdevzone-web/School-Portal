import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors, FieldError } from '../common/errors';
import { audit } from '../common/audit';
import { addDays, assertStudent, activeEnrolment, dowOf, teacherSectionIds } from '../common/academic-scope';
import { tablePdf } from '../common/pdf';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

export type Slot = {
  date: string; dow: number; periodNo: number; startsAt: string; endsAt: string; periodId: string;
  sectionId: string; sectionLabel: string; subjectId: string; subjectName: string; staffId: string; teacherName: string; room: string | null;
  kind: 'regular' | 'substitution'; coveredBy?: string | null; substitutionStatus?: string | null; absentTeacher?: string | null;
};

const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export type Break = { afterPeriod: number; startsAt: string; endsAt: string; duties: { id: string; staffId: string; teacherName: string; area: string; note: string | null }[] };

/** Breaks of a campus, per weekday: the gaps between one period's end and the next one's start in the bell schedule. */
async function breaksByDay(q: Q, campusId: string): Promise<Map<number, Break[]>> {
  const ps = await q.many<{ dow: number; no: number; s: string; e: string }>(
    `SELECT day_of_week AS dow, period_no AS no, to_char(starts_at,'HH24:MI') AS s, to_char(ends_at,'HH24:MI') AS e
       FROM period WHERE campus_id = $1 ORDER BY day_of_week, period_no`, [campusId]);
  const out = new Map<number, Break[]>();
  for (let i = 1; i < ps.length; i++) {
    const a = ps[i - 1], b = ps[i];
    if (a.dow === b.dow && b.s > a.e) {
      if (!out.has(a.dow)) out.set(a.dow, []);
      out.get(a.dow)!.push({ afterPeriod: a.no, startsAt: a.e, endsAt: b.s, duties: [] });
    }
  }
  return out;
}

/** One teacher's weekly break duties with the break times from their campus bell schedule (teacher dashboard). */
export async function breakDutiesOf(q: Q, staffId: string) {
  const ds = await q.many<{ campusId: string; dayOfWeek: number; afterPeriod: number; area: string; note: string | null }>(
    `SELECT bd.campus_id AS "campusId", bd.day_of_week AS "dayOfWeek", bd.after_period AS "afterPeriod", bd.area, bd.note
       FROM break_duty bd WHERE bd.staff_id = $1 ORDER BY bd.day_of_week, bd.after_period, bd.area`, [staffId]);
  const campuses = new Map<string, Map<number, Break[]>>();
  const out: { campusId: string; dayOfWeek: number; day: string; afterPeriod: number; startsAt: string; endsAt: string; area: string; note: string | null }[] = [];
  for (const d of ds) {
    if (!campuses.has(d.campusId)) campuses.set(d.campusId, await breaksByDay(q, d.campusId));
    const b = campuses.get(d.campusId)!.get(d.dayOfWeek)?.find(x => x.afterPeriod === d.afterPeriod);
    if (b) out.push({ campusId: d.campusId, dayOfWeek: d.dayOfWeek, day: DAYS[d.dayOfWeek], afterPeriod: d.afterPeriod, startsAt: b.startsAt, endsAt: b.endsAt, area: d.area, note: d.note });
  }
  return out;
}

/** Puts the roster's duties (only active staff) into the breaks; `staffId` limits them to one teacher. */
async function withDuties(q: Q, campusId: string | null, breaks: Map<number, Break[]>, staffId?: string) {
  const ds = await q.many(
    `SELECT bd.id, bd.day_of_week AS dow, bd.after_period AS "afterPeriod", bd.staff_id AS "staffId", st.full_name AS "teacherName", bd.area, bd.note
       FROM break_duty bd JOIN staff st ON st.id = bd.staff_id AND st.status <> 'left'
      WHERE ($1::uuid IS NULL OR bd.campus_id = $1) AND ($2::uuid IS NULL OR bd.staff_id = $2)
      ORDER BY bd.day_of_week, bd.after_period, bd.area, st.full_name`, [campusId, staffId ?? null]);
  for (const d of ds) {
    const b = breaks.get(d.dow)?.find(x => x.afterPeriod === d.afterPeriod);
    if (b) b.duties.push({ id: d.id, staffId: d.staffId, teacherName: d.teacherName, area: d.area, note: d.note });
  }
  return breaks;
}

/** Published version in force for each campus on a date (latest effective_from ≤ date, inside its session). */
const VERSION_CTE = `
  v AS (SELECT DISTINCT ON (tv.campus_id) tv.id, tv.campus_id, tv.effective_from FROM timetable_version tv
          JOIN academic_session se ON se.id = tv.session_id
         WHERE tv.status = 'published' AND tv.effective_from <= $1::date AND $1::date BETWEEN se.starts_on AND se.ends_on
         ORDER BY tv.campus_id, tv.effective_from DESC, tv.published_at DESC)`;

/** Timetable slots on one date for a teacher and/or section, with substitutions applied (FR-TT-06, FR-SUB-05). */
export async function slotsOn(q: Q, date: string, f: { staffId?: string; sectionId?: string }): Promise<Slot[]> {
  const dow = dowOf(date);
  const base = await q.many(
    `WITH ${VERSION_CTE}
     SELECT te.id AS entry_id, p.id AS "periodId", p.period_no AS "periodNo", to_char(p.starts_at, 'HH24:MI') AS "startsAt", to_char(p.ends_at, 'HH24:MI') AS "endsAt",
            te.section_id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel", te.subject_id AS "subjectId", sb.name AS "subjectName",
            te.staff_id AS "staffId", st.full_name AS "teacherName", te.room,
            sub.status AS sub_status, sub.substitute_staff_id, ss.full_name AS substitute_name
       FROM timetable_entry te JOIN v ON v.id = te.version_id
       JOIN period p ON p.id = te.period_id AND p.day_of_week = $2
       JOIN section sec ON sec.id = te.section_id JOIN school_class c ON c.id = sec.class_id
       JOIN subject sb ON sb.id = te.subject_id JOIN staff st ON st.id = te.staff_id
       LEFT JOIN substitution sub ON sub.timetable_entry_id = te.id AND sub.on_date = $1 AND sub.status IN ('approved','merged','free_period')
       LEFT JOIN staff ss ON ss.id = sub.substitute_staff_id
      WHERE ($3::uuid IS NULL OR te.staff_id = $3 OR sub.substitute_staff_id = $3) AND ($4::uuid IS NULL OR te.section_id = $4)
      ORDER BY p.period_no`, [date, dow, f.staffId ?? null, f.sectionId ?? null]);
  const out: Slot[] = [];
  for (const r of base) {
    const common = { date, dow, periodNo: r.periodNo, startsAt: r.startsAt, endsAt: r.endsAt, periodId: r.periodId, sectionId: r.sectionId,
      sectionLabel: r.sectionLabel, subjectId: r.subjectId, subjectName: r.subjectName, room: r.room };
    if (f.staffId && r.substitute_staff_id === f.staffId && r.staffId !== f.staffId) {
      out.push({ ...common, staffId: f.staffId, teacherName: r.substitute_name, kind: 'substitution', absentTeacher: r.teacherName, substitutionStatus: r.sub_status });
    } else {
      out.push({ ...common, staffId: r.staffId, teacherName: r.teacherName, kind: 'regular',
        coveredBy: r.sub_status === 'approved' ? r.substitute_name : null, substitutionStatus: r.sub_status ?? null });
    }
  }
  return out;
}

type GridCol = { kind: 'period'; periodNo: number; startsAt: string; endsAt: string } | { kind: 'break'; afterPeriod: number; startsAt: string; endsAt: string };

/** Columns of the week grid: every period of the bell schedule (or with a class) on some day, with a break column after a period where a day has a break. */
function gridColumns(days: { slots: Slot[]; breaks: Break[]; periods?: { periodNo: number; startsAt: string; endsAt: string }[] }[]): GridCol[] {
  const periods = new Map<number, { startsAt: string; endsAt: string }>();
  for (const d of days) for (const x of [...(d.periods ?? []), ...d.slots]) if (!periods.has(x.periodNo)) periods.set(x.periodNo, x);
  const brks = new Map<number, Break>();
  for (const d of days) for (const b of d.breaks) if (!brks.has(b.afterPeriod)) brks.set(b.afterPeriod, b);
  const out: GridCol[] = [];
  for (const no of [...periods.keys()].sort((x, y) => x - y)) {
    const p = periods.get(no)!;
    out.push({ kind: 'period', periodNo: no, startsAt: p.startsAt, endsAt: p.endsAt });
    const b = brks.get(no);
    if (b) out.push({ kind: 'break', afterPeriod: no, startsAt: b.startsAt, endsAt: b.endsAt });
  }
  return out;
}

@Injectable()
export class TimetableService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------- periods
  listPeriods(a: AuthCtx, campusId: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT id, day_of_week AS "dayOfWeek", period_no AS "periodNo", to_char(starts_at,'HH24:MI') AS "startsAt", to_char(ends_at,'HH24:MI') AS "endsAt"
         FROM period WHERE campus_id = $1 ORDER BY day_of_week, period_no`, [campusId]));
  }

  /** Sets the bell schedule for the given days (same periods each day). Periods in use by a timetable are kept. */
  async setPeriods(a: AuthCtx, b: { campusId: string; days: number[]; periods: { periodNo: number; startsAt: string; endsAt: string }[] }) {
    const sorted = [...b.periods].sort((x, y) => x.periodNo - y.periodNo);
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].endsAt <= sorted[i].startsAt) throw Errors.field(`periods[${i}].endsAt`, 'End time must be after start time');
      if (i > 0 && sorted[i].startsAt < sorted[i - 1].endsAt) throw Errors.field(`periods[${i}].startsAt`, `Overlaps period ${sorted[i - 1].periodNo}`);
    }
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one('SELECT 1 FROM campus WHERE id = $1', [b.campusId]))) throw Errors.field('campusId', 'Campus not found');
      for (const d of b.days) {
        for (const p of sorted) {
          await q.exec(
            `INSERT INTO period (tenant_id, campus_id, day_of_week, period_no, starts_at, ends_at) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (campus_id, day_of_week, period_no) DO UPDATE SET starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at`,
            [a.tenantId, b.campusId, d, p.periodNo, p.startsAt, p.endsAt]);
        }
      }
      // Remove periods no longer wanted, unless a timetable or substitution uses them.
      const removed = await q.exec(
        `DELETE FROM period p WHERE p.campus_id = $1 AND (NOT (p.day_of_week = ANY($2)) OR NOT (p.period_no = ANY($3)))
            AND NOT EXISTS (SELECT 1 FROM timetable_entry te WHERE te.period_id = p.id)
            AND NOT EXISTS (SELECT 1 FROM substitution s WHERE s.period_id = p.id)`,
        [b.campusId, b.days, sorted.map(p => p.periodNo)]);
      await audit(q, actor(a), 'timetable.periods_set', 'campus', b.campusId, undefined, { ...b, removed });
      return { ok: true, removed };
    });
  }

  // ------------------------------------------------------------ versions
  listVersions(a: AuthCtx, campusId?: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT tv.id, tv.campus_id AS "campusId", c.name AS "campusName", tv.session_id AS "sessionId", se.name AS "sessionName",
              tv.status, tv.effective_from AS "effectiveFrom", tv.published_at AS "publishedAt", u.full_name AS "publishedBy",
              (SELECT count(*)::int FROM timetable_entry te WHERE te.version_id = tv.id) AS "entryCount"
         FROM timetable_version tv JOIN campus c ON c.id = tv.campus_id JOIN academic_session se ON se.id = tv.session_id
         LEFT JOIN app_user u ON u.id = tv.published_by
        WHERE ($1::uuid IS NULL OR tv.campus_id = $1) ORDER BY c.name, tv.effective_from DESC, tv.published_at DESC NULLS FIRST`, [campusId ?? null]));
  }

  async createVersion(a: AuthCtx, b: { campusId: string; effectiveFrom: string; copyFromVersionId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const se = await q.one(`SELECT id FROM academic_session WHERE $1::date BETWEEN starts_on AND ends_on ORDER BY is_active DESC LIMIT 1`, [b.effectiveFrom]);
      if (!se) throw Errors.field('effectiveFrom', 'No academic session covers this date');
      const draft = await q.one(`SELECT id FROM timetable_version WHERE campus_id = $1 AND status = 'draft'`, [b.campusId]);
      if (draft) throw Errors.conflict('This campus already has a draft timetable. Edit or publish it first.');
      const v = await q.one<{ id: string }>(
        `INSERT INTO timetable_version (tenant_id, campus_id, session_id, effective_from) VALUES ($1,$2,$3,$4) RETURNING id`,
        [a.tenantId, b.campusId, se.id, b.effectiveFrom]);
      // Start from the version in force (or the one asked for) so editors change only what moves.
      const source = b.copyFromVersionId ?? (await q.one(
        `SELECT id FROM timetable_version WHERE campus_id = $1 AND status = 'published' AND session_id = $2 ORDER BY effective_from DESC, published_at DESC LIMIT 1`,
        [b.campusId, se.id]))?.id;
      if (source) {
        await q.exec(
          `INSERT INTO timetable_entry (tenant_id, version_id, period_id, section_id, subject_id, staff_id, room)
           SELECT tenant_id, $2, period_id, section_id, subject_id, staff_id, room FROM timetable_entry WHERE version_id = $1`, [source, v!.id]);
      }
      await audit(q, actor(a), 'timetable.version_created', 'timetable_version', v!.id, undefined, { ...b, copiedFrom: source ?? null });
      return { id: v!.id };
    });
  }

  async getVersion(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const v = await q.one(
        `SELECT tv.id, tv.campus_id AS "campusId", c.name AS "campusName", tv.session_id AS "sessionId", se.name AS "sessionName", tv.status,
                tv.effective_from AS "effectiveFrom", tv.published_at AS "publishedAt"
           FROM timetable_version tv JOIN campus c ON c.id = tv.campus_id JOIN academic_session se ON se.id = tv.session_id WHERE tv.id = $1`, [id]);
      if (!v) throw Errors.notFound('Timetable version');
      v.periods = await q.many(
        `SELECT id, day_of_week AS "dayOfWeek", period_no AS "periodNo", to_char(starts_at,'HH24:MI') AS "startsAt", to_char(ends_at,'HH24:MI') AS "endsAt"
           FROM period WHERE campus_id = $1 ORDER BY day_of_week, period_no`, [v.campusId]);
      v.sections = await q.many(
        `SELECT s.id, c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id
          WHERE s.session_id = $1 AND c.campus_id = $2 ORDER BY c.sort_order, s.name`, [v.sessionId, v.campusId]);
      v.entries = await q.many(
        `SELECT te.id, te.period_id AS "periodId", te.section_id AS "sectionId", te.subject_id AS "subjectId", sb.name AS "subjectName",
                te.staff_id AS "staffId", st.full_name AS "teacherName", te.room
           FROM timetable_entry te JOIN subject sb ON sb.id = te.subject_id JOIN staff st ON st.id = te.staff_id WHERE te.version_id = $1`, [id]);
      return v;
    });
  }

  /** FR-TT-02: teacher, section and room clashes are refused with a reason per cell. */
  async setEntries(a: AuthCtx, id: string, b: { set: { periodId: string; sectionId: string; subjectId: string; staffId: string; room?: string | null }[]; clear: { periodId: string; sectionId: string }[] }) {
    return this.db.tx(a.tenantId, async q => {
      const v = await q.one(`SELECT status, campus_id FROM timetable_version WHERE id = $1 FOR UPDATE`, [id]);
      if (!v) throw Errors.notFound('Timetable version');
      if (v.status !== 'draft') throw Errors.conflict('Only a draft timetable can be edited. Create a new version to change a published one.');
      for (const c of b.clear) await q.exec('DELETE FROM timetable_entry WHERE version_id = $1 AND period_id = $2 AND section_id = $3', [id, c.periodId, c.sectionId]);
      for (const s of b.set) await q.exec('DELETE FROM timetable_entry WHERE version_id = $1 AND period_id = $2 AND section_id = $3', [id, s.periodId, s.sectionId]);

      const errors: FieldError[] = [];
      const seenStaff = new Map<string, number>(), seenRoom = new Map<string, number>();
      for (const [i, s] of b.set.entries()) {
        const p = await q.one(`SELECT campus_id FROM period WHERE id = $1`, [s.periodId]);
        if (!p || p.campus_id !== v.campus_id) { errors.push({ field: `set[${i}].periodId`, code: 'INVALID_VALUE', message: 'Period not in this campus' }); continue; }
        const staffKey = `${s.periodId}|${s.staffId}`;
        if (seenStaff.has(staffKey)) errors.push({ field: `set[${i}]`, code: 'CLASH', message: 'The same teacher is placed twice in this period' });
        seenStaff.set(staffKey, i);
        const busy = await q.one(
          `SELECT c.name || '-' || sec.name AS label FROM timetable_entry te JOIN section sec ON sec.id = te.section_id JOIN school_class c ON c.id = sec.class_id
            WHERE te.version_id = $1 AND te.period_id = $2 AND te.staff_id = $3`, [id, s.periodId, s.staffId]);
        if (busy) errors.push({ field: `set[${i}]`, code: 'CLASH', message: `Teacher already in ${busy.label}` });
        if (s.room) {
          const roomKey = `${s.periodId}|${s.room.toLowerCase()}`;
          if (seenRoom.has(roomKey)) errors.push({ field: `set[${i}].room`, code: 'CLASH', message: `Room ${s.room} is used twice in this period` });
          seenRoom.set(roomKey, i);
          const room = await q.one(
            `SELECT c.name || '-' || sec.name AS label FROM timetable_entry te JOIN section sec ON sec.id = te.section_id JOIN school_class c ON c.id = sec.class_id
              WHERE te.version_id = $1 AND te.period_id = $2 AND lower(te.room) = lower($3)`, [id, s.periodId, s.room]);
          if (room) errors.push({ field: `set[${i}].room`, code: 'CLASH', message: `Room ${s.room} already used by ${room.label}` });
        }
      }
      if (errors.length) throw new ApiError(409, 'CONFLICT', 'Timetable clash', 'Some periods clash. Nothing was saved.', errors);
      for (const s of b.set) {
        await q.exec(`INSERT INTO timetable_entry (tenant_id, version_id, period_id, section_id, subject_id, staff_id, room) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [a.tenantId, id, s.periodId, s.sectionId, s.subjectId, s.staffId, s.room || null]);
      }
      await audit(q, actor(a), 'timetable.entries_changed', 'timetable_version', id, undefined, { set: b.set.length, cleared: b.clear.length });
      return { ok: true };
    });
  }

  async publish(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const v = await q.one(`SELECT status, campus_id, effective_from FROM timetable_version WHERE id = $1 FOR UPDATE`, [id]);
      if (!v) throw Errors.notFound('Timetable version');
      if (v.status !== 'draft') throw Errors.conflict('This version is already published.');
      const n = (await q.one(`SELECT count(*)::int AS n FROM timetable_entry WHERE version_id = $1`, [id])).n;
      if (!n) throw Errors.conflict('Add at least one period before publishing.');
      await q.exec(`UPDATE timetable_version SET status = 'published', published_by = $2, published_at = now() WHERE id = $1`, [id, a.userId]);
      // Versions fully superseded on the same date are archived; history stays (FR-TT-05, FR-TT-08).
      await q.exec(`UPDATE timetable_version SET status = 'archived' WHERE campus_id = $1 AND status = 'published' AND id <> $2 AND effective_from >= $3`,
        [v.campus_id, id, v.effective_from]);
      const teachers = await q.many<{ user_id: string }>(
        `SELECT DISTINCT st.user_id FROM timetable_entry te JOIN staff st ON st.id = te.staff_id WHERE te.version_id = $1 AND st.user_id IS NOT NULL`, [id]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'TIMETABLE_CHANGED', dedupeKey: `timetable:${id}`, toUsers: teachers.map(t => t.user_id),
        title: 'Timetable changed', body: `A new timetable applies from ${v.effective_from}. Open My timetable to see your periods.`, link: '/timetable',
      });
      await audit(q, actor(a), 'timetable.published', 'timetable_version', id, { status: 'draft' }, { status: 'published', effectiveFrom: v.effective_from });
      return { id, status: 'published' };
    });
  }

  async deleteDraft(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.exec(`DELETE FROM timetable_version WHERE id = $1 AND status = 'draft'`, [id]);
      if (!n) throw Errors.conflict('Only drafts can be deleted.');
      await audit(q, actor(a), 'timetable.draft_deleted', 'timetable_version', id);
    });
  }

  // ------------------------------------------------------- break duties
  /** The campus's breaks for each weekday with the teachers on duty (office view). */
  async listDuties(a: AuthCtx, campusId: string) {
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one('SELECT 1 FROM campus WHERE id = $1', [campusId]))) throw Errors.notFound('Campus');
      const breaks = await withDuties(q, campusId, await breaksByDay(q, campusId));
      return { days: [...breaks.entries()].sort((x, y) => x[0] - y[0]).map(([dow, list]) => ({ dayOfWeek: dow, breaks: list })) };
    });
  }

  async addDuty(a: AuthCtx, b: { campusId: string; dayOfWeek: number; afterPeriod: number; staffId: string; area: string; note?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const brk = (await breaksByDay(q, b.campusId)).get(b.dayOfWeek)?.find(x => x.afterPeriod === b.afterPeriod);
      if (!brk) throw Errors.field('afterPeriod', 'There is no break after this period on that day in the bell schedule');
      const st = await q.one(`SELECT full_name, status, user_id FROM staff WHERE id = $1`, [b.staffId]);
      if (!st || st.status === 'left') throw Errors.field('staffId', 'Choose a current member of staff');
      const dup = await q.one(`SELECT area FROM break_duty WHERE campus_id = $1 AND day_of_week = $2 AND after_period = $3 AND staff_id = $4`,
        [b.campusId, b.dayOfWeek, b.afterPeriod, b.staffId]);
      if (dup) throw Errors.conflict(`${st.full_name} already has duty in this break (${dup.area}).`);
      const r = await q.one<{ id: string }>(
        `INSERT INTO break_duty (tenant_id, campus_id, day_of_week, after_period, staff_id, area, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, b.campusId, b.dayOfWeek, b.afterPeriod, b.staffId, b.area.trim(), b.note?.trim() || null, a.userId]);
      if (st.user_id) {
        await this.notifications.notify(q, a.tenantId, {
          event: 'TIMETABLE_CHANGED', dedupeKey: `break_duty:${r!.id}`, toUsers: [st.user_id], link: '/timetable',
          title: 'Break duty', body: `Break duty every ${DAYS[b.dayOfWeek]}, ${brk.startsAt}–${brk.endsAt}: ${b.area.trim()}. It shows in your timetable.`,
        });
      }
      await audit(q, actor(a), 'timetable.break_duty_added', 'break_duty', r!.id, undefined, b);
      return { id: r!.id };
    });
  }

  async removeDuty(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one(`SELECT campus_id AS "campusId", day_of_week AS "dayOfWeek", after_period AS "afterPeriod", staff_id AS "staffId", area FROM break_duty WHERE id = $1`, [id]);
      if (!old) throw Errors.notFound('Break duty');
      await q.exec(`DELETE FROM break_duty WHERE id = $1`, [id]);
      await audit(q, actor(a), 'timetable.break_duty_removed', 'break_duty', id, old);
    });
  }

  // -------------------------------------------------------------- views
  /** Resolves whose timetable is asked for and checks scope (FR-TT-03). */
  private async target(q: Q, a: AuthCtx, f: { staffId?: string; sectionId?: string; studentId?: string }): Promise<{ staffId?: string; sectionId?: string; label: string }> {
    const scope = a.perms['timetable.view'];
    if (!scope) throw Errors.forbidden();
    if (f.studentId) {
      await assertStudent(q, a, f.studentId, 'timetable.view');
      const e = await activeEnrolment(q, f.studentId);
      if (!e) throw Errors.notFound('Active enrolment');
      return { sectionId: e.section_id, label: e.label };
    }
    if (f.staffId) {
      if (scope !== 'school' && f.staffId !== a.staffId) throw Errors.forbidden('You can only see your own timetable.');
      const s = await q.one(`SELECT full_name FROM staff WHERE id = $1`, [f.staffId]);
      if (!s) throw Errors.notFound('Teacher');
      return { staffId: f.staffId, label: s.full_name };
    }
    if (f.sectionId) {
      if (scope === 'assigned' && !(await teacherSectionIds(q, a.staffId)).includes(f.sectionId)) throw Errors.forbidden();
      if (scope === 'own' || scope === 'linked') throw Errors.forbidden();
      const s = await q.one(`SELECT c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [f.sectionId]);
      if (!s) throw Errors.notFound('Section');
      return { sectionId: f.sectionId, label: s.label };
    }
    // Default: my own timetable
    if (a.staffId) return { staffId: a.staffId, label: 'My timetable' };
    if (a.studentId) return this.target(q, a, { studentId: a.studentId });
    throw Errors.field('studentId', 'Choose a child, teacher or section');
  }

  async view(a: AuthCtx, f: { staffId?: string; sectionId?: string; studentId?: string; date?: string; view?: 'day' | 'week' }) {
    return this.db.tx(a.tenantId, async q => {
      const t = await this.target(q, a, f);
      const date = f.date ?? todayIn(a.timezone);
      const start = f.view === 'day' ? date : addDays(date, 1 - dowOf(date)); // Monday of the week
      const days = f.view === 'day' ? [date] : Array.from({ length: 6 }, (_, i) => addDays(start, i));
      const out: { date: string; dow: number; holiday: string | null; slots: Slot[] }[] = [];
      for (const d of days) {
        const hol = await q.one(`SELECT title FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on LIMIT 1`, [d]);
        out.push({ date: d, dow: dowOf(d), holiday: hol?.title ?? null, slots: hol ? [] : await slotsOn(q, d, { staffId: t.staffId, sectionId: t.sectionId }) });
      }
      const eff = await q.one(
        `SELECT max(effective_from)::text AS d, max(published_at) AS p FROM timetable_version WHERE status = 'published' AND effective_from <= $1`, [days[days.length - 1]]);
      // Breaks from the bell schedule of the teacher's or section's campus; a teacher also sees their break duties.
      const campus = t.staffId
        ? (await q.one(`SELECT campus_id FROM staff WHERE id = $1`, [t.staffId]))?.campus_id
        : (await q.one(`SELECT c.campus_id FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [t.sectionId]))?.campus_id;
      const breaks = campus ? await breaksByDay(q, campus) : new Map<number, Break[]>();
      if (t.staffId) await withDuties(q, null, breaks, t.staffId);
      const bell = campus ? await q.many<{ dow: number; periodNo: number; startsAt: string; endsAt: string }>(
        `SELECT day_of_week AS dow, period_no AS "periodNo", to_char(starts_at,'HH24:MI') AS "startsAt", to_char(ends_at,'HH24:MI') AS "endsAt"
           FROM period WHERE campus_id = $1 ORDER BY day_of_week, period_no`, [campus]) : [];
      const withBreaks = out.map(d => ({ ...d, breaks: d.holiday ? [] : breaks.get(d.dow) ?? [],
        periods: bell.filter(p => p.dow === d.dow).map(({ dow: _d, ...p }) => p) }));
      return { label: t.label, staffId: t.staffId ?? null, sectionId: t.sectionId ?? null, view: f.view ?? 'week', from: days[0], to: days[days.length - 1],
        effectiveFrom: eff?.d ?? null, days: withBreaks };
    });
  }

  async pdf(a: AuthCtx, f: { staffId?: string; sectionId?: string; studentId?: string; date?: string }) {
    const w = await this.view(a, { ...f, view: 'week' });
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT t.name, (SELECT name FROM academic_session WHERE is_active) AS session FROM tenant t WHERE t.id = $1`, [a.tenantId]));
    // Days down the side, periods across the top, with a column for each break (and the teacher's duty in it).
    const cols = gridColumns(w.days);
    const rows = w.days.map(d => [`${DAYS[d.dow]} ${d.date.slice(8)}/${d.date.slice(5, 7)}`, ...cols.map(c => {
      if (d.holiday) return c === cols[0] ? d.holiday : '';
      if (c.kind === 'break') {
        const b = d.breaks.find(x => x.afterPeriod === c.afterPeriod);
        return b ? (b.duties.length ? b.duties.map(x => `Duty: ${x.area}`).join('\n') : 'Break') : '';
      }
      return d.slots.filter(s => s.periodNo === c.periodNo).map(s => `${w.staffId ? s.sectionLabel : s.teacherName}\n${s.subjectName}${s.room ? ` · ${s.room}` : ''}${s.kind === 'substitution' ? '\n(Substitution)' : s.coveredBy ? `\n(covered by ${s.coveredBy})` : ''}`).join('\n');
    })]);
    return tablePdf({
      school: school.name, title: `Timetable — ${w.label}`, landscape: true,
      subtitle: `Session ${school.session ?? ''} · Week ${w.from} to ${w.to}${w.effectiveFrom ? ` · Effective from ${w.effectiveFrom}` : ''}`,
      columns: [{ label: 'Day', width: 0.9 }, ...cols.map(c => c.kind === 'break'
        ? { label: `Break\n${c.startsAt}–${c.endsAt}`, width: 1.1 }
        : { label: `P${c.periodNo}\n${c.startsAt}–${c.endsAt}`, width: 1.6 })],
      rows,
    });
  }

  /** Whole-school (one campus) timetable PDF for Admin (FR-TT-07). */
  async schoolPdf(a: AuthCtx, campusId: string, date?: string) {
    return this.db.tx(a.tenantId, async q => {
      const d = date ?? todayIn(a.timezone);
      const sections = await q.many(
        `SELECT s.id, c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id
           JOIN academic_session se ON se.id = s.session_id AND se.is_active WHERE c.campus_id = $1 ORDER BY c.sort_order, s.name`, [campusId]);
      const school = await q.one(`SELECT t.name, cp.name AS campus FROM tenant t, campus cp WHERE t.id = $1 AND cp.id = $2`, [a.tenantId, campusId]);
      const rows: string[][] = [];
      for (const s of sections) {
        for (let dow = 1; dow <= 6; dow++) {
          const day = addDays(d, dow - dowOf(d));
          const slots = await slotsOn(q, day, { sectionId: s.id });
          if (slots.length) rows.push([s.label, DAYS[dow], slots.map(x => `P${x.periodNo} ${x.subjectName} (${x.teacherName.split(' ')[0]})`).join(' · ')]);
        }
      }
      return tablePdf({ school: school.name, title: `Whole-school timetable — ${school.campus}`, subtitle: `Week of ${d}`, landscape: true,
        columns: [{ label: 'Section', width: 1 }, { label: 'Day', width: 0.6 }, { label: 'Periods', width: 8 }], rows });
    });
  }
}
