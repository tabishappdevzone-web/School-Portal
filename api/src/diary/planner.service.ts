import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { addDays, dowOf, teachesSubject } from '../common/academic-scope';
import { tablePdf } from '../common/pdf';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { DiaryService } from './diary.service';

export type PeriodType = 'daily' | 'weekly' | 'monthly';
export interface ItemInput {
  id?: string; plannedDate?: string | null; topic: string; objectives?: string | null; activities?: string | null; resources?: string | null;
  assessment?: string | null; homework?: string | null; coverage?: 'planned' | 'done' | 'partly' | 'not_done'; coverageNote?: string | null;
}

/** Date range from planner type (Appendix E.7): week Mon–Sat, month 1st–last. */
export function plannerRange(type: PeriodType, date: string) {
  if (type === 'daily') return { start: date, end: date };
  if (type === 'weekly') { const mon = addDays(date, 1 - dowOf(date)); return { start: mon, end: addDays(mon, 5) }; }
  const start = date.slice(0, 8) + '01';
  const d = new Date(start + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + 1); d.setUTCDate(0);
  return { start, end: d.toISOString().slice(0, 10) };
}

/** SRS 1.8 deadlines: weekly Saturday 12:00 before the week, monthly the 25th of previous month, daily 07:30 same day. */
export function plannerDeadline(type: PeriodType, start: string) {
  if (type === 'daily') return `${start}T07:30`;
  if (type === 'weekly') return `${addDays(start, -2)}T12:00`;
  const d = new Date(start + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() - 1); d.setUTCDate(25);
  return `${d.toISOString().slice(0, 10)}T00:00`;
}

const coverageOf = (items: { coverage: string }[]) => {
  if (!items.length) return null;
  const pts = items.reduce((n, i) => n + (i.coverage === 'done' ? 1 : i.coverage === 'partly' ? 0.5 : 0), 0);
  const assessed = items.filter(i => i.coverage !== 'planned').length;
  return assessed ? Math.round((pts / items.length) * 100) : 0;
};

@Injectable()
export class PlannerService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService, private readonly diary: DiaryService) {}

  private validateItems(items: ItemInput[]) {
    items.forEach((it, i) => {
      if ((it.coverage === 'partly' || it.coverage === 'not_done') && !it.coverageNote?.trim()) {
        throw Errors.field(`items[${i}].coverageNote`, 'Add a note for Partly done / Not done', 'REQUIRED');
      }
    });
  }

  private async saveItems(q: Q, tenantId: string, plannerId: string, items: ItemInput[]) {
    const keep = items.filter(i => i.id).map(i => i.id!);
    await q.exec(`DELETE FROM planner_item WHERE planner_id = $1 AND NOT (id = ANY($2::uuid[]))
                    AND NOT EXISTS (SELECT 1 FROM diary_entry de WHERE de.planner_item_id = planner_item.id)`, [plannerId, keep]);
    for (const [i, it] of items.entries()) {
      const vals = [it.plannedDate ?? null, it.topic, it.objectives ?? null, it.activities ?? null, it.resources ?? null, it.assessment ?? null,
        it.homework ?? null, it.coverage ?? 'planned', it.coverageNote ?? null, i];
      if (it.id) {
        await q.exec(`UPDATE planner_item SET planned_date = $2, topic = $3, objectives = $4, activities = $5, resources = $6, assessment = $7, homework = $8,
                        coverage = $9, coverage_note = $10, sort_order = $11 WHERE id = $1 AND planner_id = $12`, [it.id, ...vals, plannerId]);
      } else {
        await q.exec(`INSERT INTO planner_item (tenant_id, planner_id, planned_date, topic, objectives, activities, resources, assessment, homework, coverage, coverage_note, sort_order)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [tenantId, plannerId, ...vals]);
      }
    }
  }

  async create(a: AuthCtx, b: { periodType: PeriodType; sectionId: string; subjectId: string; date: string; copyFromId?: string | null; items?: ItemInput[] }) {
    if (!a.staffId) throw Errors.forbidden('Only teachers write planners.');
    this.validateItems(b.items ?? []);
    return this.db.tx(a.tenantId, async q => {
      if (!(await teachesSubject(q, a.staffId, b.sectionId, b.subjectId))) throw Errors.field('subjectId', 'You do not teach this subject in this section');
      const r = plannerRange(b.periodType, b.date);
      const exists = await q.one(`SELECT id FROM planner WHERE staff_id = $1 AND section_id = $2 AND subject_id = $3 AND period_type = $4 AND start_date = $5`,
        [a.staffId, b.sectionId, b.subjectId, b.periodType, r.start]);
      if (exists) throw Errors.conflict('A planner for this period already exists. Open it instead.');
      let items = b.items ?? [];
      if (b.copyFromId) {
        const src = await q.one(`SELECT staff_id, start_date FROM planner WHERE id = $1`, [b.copyFromId]);
        if (!src || src.staff_id !== a.staffId) throw Errors.field('copyFromId', 'You can only copy your own planners');
        const shift = Math.round((Date.parse(r.start) - Date.parse(src.start_date)) / 86400_000);
        const old = await q.many(`SELECT planned_date, topic, objectives, activities, resources, assessment, homework FROM planner_item WHERE planner_id = $1 ORDER BY sort_order`, [b.copyFromId]);
        items = old.map(o => ({ plannedDate: o.planned_date ? addDays(o.planned_date, shift) : null, topic: o.topic, objectives: o.objectives, activities: o.activities,
          resources: o.resources, assessment: o.assessment, homework: o.homework }));
      }
      const p = await q.one(
        `INSERT INTO planner (tenant_id, staff_id, section_id, subject_id, period_type, start_date, end_date, copied_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, a.staffId, b.sectionId, b.subjectId, b.periodType, r.start, r.end, b.copyFromId ?? null]);
      await this.saveItems(q, a.tenantId, p.id, items);
      await audit(q, actor(a), 'planner.created', 'planner', p.id, undefined, { ...b, items: items.length });
      return { id: p.id, startDate: r.start, endDate: r.end };
    });
  }

  async get(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const p = await q.one(
        `SELECT p.id, p.staff_id AS "staffId", st.full_name AS "teacherName", p.section_id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel",
                p.subject_id AS "subjectId", sb.name AS "subjectName", p.period_type AS "periodType", p.start_date AS "startDate", p.end_date AS "endDate",
                p.status, p.version, p.copied_from AS "copiedFrom", p.submitted_at AS "submittedAt", p.review_comment AS "reviewComment",
                ru.full_name AS "reviewedBy", p.reviewed_at AS "reviewedAt"
           FROM planner p JOIN staff st ON st.id = p.staff_id JOIN section sec ON sec.id = p.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN subject sb ON sb.id = p.subject_id LEFT JOIN app_user ru ON ru.id = p.reviewed_by WHERE p.id = $1`, [id]);
      if (!p) throw Errors.notFound('Planner');
      const canReview = !!a.perms['planner.review'];
      // FR-SUB-06: a substitute may read the absent teacher's planner (read-only).
      const isSubstitute = a.staffId ? !!(await q.one(
        `SELECT 1 FROM substitution WHERE substitute_staff_id = $1 AND absent_staff_id = $2 AND section_id = $3 AND status = 'approved'
            AND on_date BETWEEN $4 AND $5`, [a.staffId, p.staffId, p.sectionId, p.startDate, p.endDate])) : false;
      if (p.staffId !== a.staffId && !canReview && !isSubstitute) throw Errors.notFound('Planner');
      p.items = await q.many(
        `SELECT pi.id, pi.planned_date AS "plannedDate", pi.topic, pi.objectives, pi.activities, pi.resources, pi.assessment, pi.homework,
                pi.coverage, pi.coverage_note AS "coverageNote", (SELECT id FROM diary_entry de WHERE de.planner_item_id = pi.id LIMIT 1) AS "diaryEntryId"
           FROM planner_item pi WHERE pi.planner_id = $1 ORDER BY pi.sort_order, pi.planned_date`, [id]);
      p.revisions = await q.many(
        `SELECT r.version, r.changed_at AS "changedAt", u.full_name AS "changedBy" FROM planner_revision r JOIN app_user u ON u.id = r.changed_by
          WHERE r.planner_id = $1 ORDER BY r.version DESC`, [id]);
      p.coverage = coverageOf(p.items);
      p.deadline = plannerDeadline(p.periodType, p.startDate);
      p.readOnly = p.staffId !== a.staffId;
      return p;
    });
  }

  /** Updates items/coverage; after submission each change saves a snapshot of the previous version (FR-PLN-08). */
  async update(a: AuthCtx, id: string, b: { items: ItemInput[] }) {
    this.validateItems(b.items);
    return this.db.tx(a.tenantId, async q => {
      const p = await q.one(`SELECT * FROM planner WHERE id = $1 FOR UPDATE`, [id]);
      if (!p) throw Errors.notFound('Planner');
      if (p.staff_id !== a.staffId) throw Errors.forbidden('Only the planner\'s teacher can edit it.');
      if (p.status !== 'draft' && p.status !== 'returned') {
        const before = await q.many(`SELECT planned_date, topic, objectives, activities, resources, assessment, homework, coverage, coverage_note FROM planner_item WHERE planner_id = $1 ORDER BY sort_order`, [id]);
        await q.exec(`INSERT INTO planner_revision (tenant_id, planner_id, version, snapshot, changed_by) VALUES ($1,$2,$3,$4,$5)`,
          [a.tenantId, id, p.version, JSON.stringify(before), a.userId]);
        await q.exec(`UPDATE planner SET version = version + 1 WHERE id = $1`, [id]);
      }
      await this.saveItems(q, a.tenantId, id, b.items);
      await audit(q, actor(a), 'planner.updated', 'planner', id, undefined, { items: b.items.length, status: p.status });
      return { id };
    });
  }

  async submit(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const p = await q.one(`SELECT * FROM planner WHERE id = $1 FOR UPDATE`, [id]);
      if (!p) throw Errors.notFound('Planner');
      if (p.staff_id !== a.staffId) throw Errors.forbidden();
      if (!['draft', 'returned'].includes(p.status)) throw Errors.conflict('This planner is already submitted.');
      const n = (await q.one(`SELECT count(*)::int AS n FROM planner_item WHERE planner_id = $1 AND length(trim(topic)) > 0`, [id])).n;
      if (!n) throw Errors.field('items', 'Add at least one item with a topic before submitting', 'REQUIRED');
      await q.exec(`UPDATE planner SET status = 'submitted', submitted_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'planner.submitted', 'planner', id);
      return { id, status: 'submitted' };
    });
  }

  async review(a: AuthCtx, id: string, b: { action: 'reviewed' | 'returned'; comment?: string }) {
    if (b.action === 'returned' && !b.comment?.trim()) throw Errors.field('comment', 'Say what needs to change', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      const p = await q.one(`SELECT p.*, st.user_id, sb.name AS subject FROM planner p JOIN staff st ON st.id = p.staff_id JOIN subject sb ON sb.id = p.subject_id WHERE p.id = $1 FOR UPDATE OF p`, [id]);
      if (!p) throw Errors.notFound('Planner');
      if (p.status !== 'submitted') throw Errors.conflict('Only submitted planners can be reviewed.');
      await q.exec(`UPDATE planner SET status = $2, review_comment = $3, reviewed_by = $4, reviewed_at = now() WHERE id = $1`, [id, b.action, b.comment ?? null, a.userId]);
      if (p.user_id) await this.notifications.notify(q, a.tenantId, {
        event: 'PLANNER_REVIEWED', dedupeKey: `planner:${id}:${b.action}:${p.version}`, toUsers: [p.user_id],
        title: b.action === 'returned' ? 'Planner returned for changes' : 'Planner reviewed',
        body: `${p.subject} ${p.period_type} planner from ${p.start_date}${b.comment ? `: ${b.comment}` : ''}`, link: `/planners/${id}`,
      });
      await audit(q, actor(a), `planner.${b.action}`, 'planner', id, { status: 'submitted' }, b);
      return { id, status: b.action };
    });
  }

  /** FR-PLN-04/06: own planners, or for reviewers submitted vs missing plus coverage %. */
  async list(a: AuthCtx, f: { view: 'mine' | 'review'; from: string; to: string; staffId?: string; sectionId?: string; periodType?: PeriodType }) {
    return this.db.tx(a.tenantId, async q => {
      const review = f.view === 'review';
      if (review && !a.perms['planner.review']) throw Errors.forbidden();
      if (!review && !a.staffId) throw Errors.forbidden();
      const rows = await q.many(
        `SELECT p.id, st.full_name AS "teacherName", p.staff_id AS "staffId", c.name || '-' || sec.name AS "sectionLabel", sb.name AS "subjectName",
                p.period_type AS "periodType", p.start_date AS "startDate", p.end_date AS "endDate", p.status, p.version, p.submitted_at AS "submittedAt",
                (SELECT count(*)::int FROM planner_item pi WHERE pi.planner_id = p.id) AS items,
                COALESCE((SELECT json_agg(pi.coverage) FROM planner_item pi WHERE pi.planner_id = p.id), '[]') AS cov
           FROM planner p JOIN staff st ON st.id = p.staff_id JOIN section sec ON sec.id = p.section_id JOIN school_class c ON c.id = sec.class_id
           JOIN subject sb ON sb.id = p.subject_id
          WHERE p.start_date <= $2 AND p.end_date >= $1 AND ($3::uuid IS NULL OR p.staff_id = $3) AND ($4::uuid IS NULL OR p.section_id = $4)
            AND ($5::text IS NULL OR p.period_type = $5) AND ($6 OR p.status <> 'draft')
          ORDER BY p.start_date DESC, st.full_name`,
        [f.from, f.to, review ? (f.staffId ?? null) : a.staffId, f.sectionId ?? null, f.periodType ?? null, !review]);
      const now = new Date().toISOString().slice(0, 16);
      for (const r of rows) {
        r.coverage = coverageOf(r.cov.map((c: string) => ({ coverage: c }))); delete r.cov;
        r.deadline = plannerDeadline(r.periodType, r.startDate);
        r.overdue = r.status === 'draft' && r.deadline < now;
      }
      let missing: any[] = [];
      if (review && (f.periodType ?? 'weekly') === 'weekly') {
        // Expected: one weekly planner per current assignment for the week of `from`.
        const wk = plannerRange('weekly', f.from);
        missing = await q.many(
          `SELECT st.full_name AS "teacherName", ta.staff_id AS "staffId", c.name || '-' || sec.name AS "sectionLabel", sb.name AS "subjectName"
             FROM teacher_assignment ta JOIN staff st ON st.id = ta.staff_id JOIN section sec ON sec.id = ta.section_id JOIN school_class c ON c.id = sec.class_id
             JOIN academic_session se ON se.id = sec.session_id AND se.is_active JOIN subject sb ON sb.id = ta.subject_id
            WHERE (ta.valid_to IS NULL OR ta.valid_to >= $1) AND ($2::uuid IS NULL OR ta.staff_id = $2)
              AND NOT EXISTS (SELECT 1 FROM planner p WHERE p.staff_id = ta.staff_id AND p.section_id = ta.section_id AND p.subject_id = ta.subject_id
                                AND p.period_type = 'weekly' AND p.start_date = $1 AND p.status <> 'draft')
            ORDER BY st.full_name, c.sort_order, sec.name`, [wk.start, f.staffId ?? null]);
        for (const m of missing) { m.deadline = plannerDeadline('weekly', wk.start); m.overdue = m.deadline < now; }
      }
      const perTeacher = review ? Object.values(rows.reduce((acc: any, r: any) => {
        const k = r.teacherName;
        acc[k] ??= { teacherName: k, planners: 0, coverageSum: 0, assessed: 0 };
        acc[k].planners++;
        if (r.coverage !== null) { acc[k].coverageSum += r.coverage; acc[k].assessed++; }
        return acc;
      }, {})).map((t: any) => ({ teacherName: t.teacherName, planners: t.planners, coverage: t.assessed ? Math.round(t.coverageSum / t.assessed) : null })) : [];
      return { rows, missing, perTeacher, week: plannerRange('weekly', f.from) };
    });
  }

  /** FR-PLN-07: one action creates a linked diary entry for the item's date. */
  async publishItem(a: AuthCtx, itemId: string, entryType: 'classwork' | 'homework' = 'classwork') {
    const it = await this.db.tx(a.tenantId, q => q.one(
      `SELECT pi.*, p.staff_id, p.section_id, p.subject_id, p.start_date FROM planner_item pi JOIN planner p ON p.id = pi.planner_id WHERE pi.id = $1`, [itemId]));
    if (!it) throw Errors.notFound('Planner item');
    if (it.staff_id !== a.staffId) throw Errors.forbidden();
    const existing = await this.db.tx(a.tenantId, q => q.one(`SELECT id FROM diary_entry WHERE planner_item_id = $1`, [itemId]));
    if (existing) throw Errors.conflict('This item is already in the diary.');
    const date = it.planned_date ?? todayIn(a.timezone);
    const details = [it.objectives && `Objectives: ${it.objectives}`, it.activities && `Activities: ${it.activities}`, entryType === 'homework' ? null : it.homework && `Homework: ${it.homework}`]
      .filter(Boolean).join('\n').slice(0, 2000) || null;
    return this.diary.create(a, {
      sectionIds: [it.section_id], subjectId: it.subject_id, entryDate: date, entryType,
      title: (entryType === 'homework' && it.homework ? it.homework : it.topic).slice(0, 120).padEnd(3, '.'),
      details, publish: 'now', plannerItemId: itemId,
    });
  }

  async pdf(a: AuthCtx, id: string) {
    const p = await this.get(a, id);
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    return tablePdf({
      school: school.name, title: `${p.periodType[0].toUpperCase()}${p.periodType.slice(1)} planner — ${p.subjectName}, ${p.sectionLabel}`,
      subtitle: `${p.teacherName} · ${p.startDate} to ${p.endDate} · ${p.status} · coverage ${p.coverage ?? 0}%`, landscape: true,
      columns: [{ label: 'Date', width: 1.2 }, { label: 'Topic', width: 3 }, { label: 'Objectives', width: 3 }, { label: 'Activities', width: 3 },
        { label: 'Resources', width: 2 }, { label: 'Assessment', width: 2 }, { label: 'Homework', width: 2 }, { label: 'Coverage', width: 1.6 }],
      rows: p.items.map((i: any) => [i.plannedDate ?? '', i.topic, i.objectives ?? '', i.activities ?? '', i.resources ?? '', i.assessment ?? '', i.homework ?? '',
        `${i.coverage.replace('_', ' ')}${i.coverageNote ? ` — ${i.coverageNote}` : ''}`]),
      footnote: p.reviewComment ? `Review: ${p.reviewComment}` : undefined,
    });
  }
}
