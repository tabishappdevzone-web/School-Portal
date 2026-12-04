import { Injectable } from '@nestjs/common';
import { randomInt } from 'crypto';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { activeEnrolment, assertStudent, teacherSectionIds, teachesSubject } from '../common/academic-scope';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { sectionAudience } from '../diary/diary.service';

export type QuestionKind = 'single' | 'multiple' | 'true_false' | 'short' | 'long';
export interface QuizInput {
  subjectId: string; sectionIds: string[]; title: string; instructions?: string | null;
  opensAt: string; closesAt: string; timeLimitMin?: number | null; maxAttempts: number;
  shuffleQuestions: boolean; shuffleOptions: boolean; releaseResults: 'after_submit' | 'after_close'; showAnswers: boolean;
}
export interface QuestionInput {
  kind: QuestionKind; prompt: string; marks: number; explanation?: string | null;
  options?: string[];          // single / multiple: option texts
  correct?: number[];          // single / multiple: indexes into options
  answer?: boolean;            // true_false
  accepted?: string[];         // short: accepted answers
}

/** Saves and submits up to this long after the deadline still count (slow networks, clock drift). */
const GRACE_SEC = 20;
const NIL = '00000000-0000-0000-0000-000000000000';
const OPTION_IDS = 'abcdefgh';

const STATE_SQL = `CASE WHEN z.status = 'draft' THEN 'draft' WHEN z.status = 'archived' THEN 'archived'
  WHEN now() < z.opens_at THEN 'scheduled' WHEN now() < z.closes_at THEN 'open' ELSE 'closed' END`;

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/**
 * Online quizzes (Release 2). Teachers build and mark quizzes for the sections and subject they teach;
 * students attempt them in the open window with a server-enforced deadline; results go to the student and
 * guardians after submission or after the quiz closes. Answer keys are never sent to students before release.
 */
@Injectable()
export class QuizzesService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ access
  private async quizRow(q: Q, id: string) {
    const z = await q.one<any>(
      `SELECT z.*, ${STATE_SQL} AS state, sub.name AS subject_name,
              ARRAY(SELECT qs.section_id FROM quiz_section qs WHERE qs.quiz_id = z.id) AS section_ids
         FROM quiz z JOIN subject sub ON sub.id = z.subject_id WHERE z.id = $1`, [id]);
    if (!z) throw Errors.notFound('Quiz');
    return z;
  }

  private async canManage(q: Q, a: AuthCtx, z: any) {
    if (!a.perms['quizzes.manage']) return false;
    if (a.perms['quizzes.manage'] === 'school') return true;
    if (z.owner_staff_id && z.owner_staff_id === a.staffId) return true;
    for (const s of z.section_ids as string[]) if (await teachesSubject(q, a.staffId, s, z.subject_id)) return true;
    return false;
  }

  private async assertManage(q: Q, a: AuthCtx, id: string) {
    const z = await this.quizRow(q, id);
    if (!(await this.canManage(q, a, z))) {
      if (await this.canView(q, a, z)) throw Errors.forbidden('Only the subject teacher can change this quiz.');
      throw Errors.notFound('Quiz');
    }
    return z;
  }

  private async canView(q: Q, a: AuthCtx, z: any) {
    const scope = a.perms['quizzes.view'];
    if (scope === 'school') return true;
    if (scope === 'assigned' || a.perms['quizzes.manage']) {
      if (z.owner_staff_id && z.owner_staff_id === a.staffId) return true;
      const mine = await teacherSectionIds(q, a.staffId);
      return (z.section_ids as string[]).some(s => mine.includes(s));
    }
    return false;
  }

  private async assertView(q: Q, a: AuthCtx, id: string) {
    const z = await this.quizRow(q, id);
    if (!(await this.canView(q, a, z))) throw Errors.notFound('Quiz');
    return z;
  }

  private assertDraft(z: any) {
    if (z.status !== 'draft') throw new ApiError(409, 'QUIZ_LOCKED', 'Quiz is published',
      'Questions and sections can be changed only while the quiz is a draft. Unpublish it first (possible until a student starts), or duplicate it.');
  }

  // ================================================================ teacher: options and list
  /** Sections and subjects the teacher may set quizzes for (subject teacher, or class teacher for the section's subjects). */
  options(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      if (a.perms['quizzes.manage'] === 'school') {
        return q.many(
          `SELECT DISTINCT s.id AS "sectionId", c.name || '-' || s.name AS label, sub.id AS "subjectId", sub.name AS "subjectName", c.sort_order
             FROM teacher_assignment ta JOIN section s ON s.id = ta.section_id JOIN academic_session se ON se.id = s.session_id AND se.is_active
             JOIN school_class c ON c.id = s.class_id JOIN subject sub ON sub.id = ta.subject_id
            WHERE ta.valid_to IS NULL OR ta.valid_to >= current_date ORDER BY c.sort_order, label, "subjectName"`);
      }
      return q.many(
        `SELECT DISTINCT s.id AS "sectionId", c.name || '-' || s.name AS label, sub.id AS "subjectId", sub.name AS "subjectName", c.sort_order
           FROM teacher_assignment ta JOIN section s ON s.id = ta.section_id JOIN academic_session se ON se.id = s.session_id AND se.is_active
           JOIN school_class c ON c.id = s.class_id JOIN subject sub ON sub.id = ta.subject_id
          WHERE (ta.staff_id = $1 OR s.class_teacher_id = $1) AND ta.valid_from <= current_date AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)
          ORDER BY c.sort_order, label, "subjectName"`, [a.staffId ?? NIL]);
    });
  }

  list(a: AuthCtx, f: { state?: string; sectionId?: string }) {
    return this.db.tx(a.tenantId, async q => {
      if (!a.perms['quizzes.manage'] && !['school', 'assigned'].includes(a.perms['quizzes.view'] ?? '')) throw Errors.forbidden('Use My quizzes.');
      await this.finalizeExpired(q);
      const school = a.perms['quizzes.view'] === 'school' || a.perms['quizzes.manage'] === 'school';
      const mine = school ? [] : await teacherSectionIds(q, a.staffId);
      const rows = await q.many<any>(
        `SELECT z.id, z.title, sub.name AS "subjectName", z.opens_at AS "opensAt", z.closes_at AS "closesAt", z.time_limit_min AS "timeLimitMin",
                z.max_attempts AS "maxAttempts", z.status, ${STATE_SQL} AS state, z.release_results AS "releaseResults",
                (z.owner_staff_id IS NOT DISTINCT FROM $3::uuid) AS mine,
                (SELECT string_agg(c.name || '-' || s.name, ', ' ORDER BY c.sort_order, s.name) FROM quiz_section qs JOIN section s ON s.id = qs.section_id
                   JOIN school_class c ON c.id = s.class_id WHERE qs.quiz_id = z.id) AS sections,
                (SELECT count(*)::int FROM quiz_question qq WHERE qq.quiz_id = z.id AND qq.active) AS "questionCount",
                (SELECT COALESCE(sum(qq.marks), 0)::float FROM quiz_question qq WHERE qq.quiz_id = z.id AND qq.active) AS "totalMarks",
                (SELECT count(DISTINCT at.student_id)::int FROM quiz_attempt at WHERE at.quiz_id = z.id AND at.status <> 'in_progress') AS submitted,
                (SELECT count(*)::int FROM quiz_attempt at WHERE at.quiz_id = z.id AND at.status = 'submitted') AS "toMark",
                st.full_name AS "teacherName"
           FROM quiz z JOIN subject sub ON sub.id = z.subject_id LEFT JOIN staff st ON st.id = z.owner_staff_id
          WHERE ($1::boolean OR z.owner_staff_id = $3::uuid OR EXISTS (SELECT 1 FROM quiz_section qs WHERE qs.quiz_id = z.id AND qs.section_id = ANY($2::uuid[])))
            AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM quiz_section qs WHERE qs.quiz_id = z.id AND qs.section_id = $4))
          ORDER BY CASE ${STATE_SQL} WHEN 'open' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'draft' THEN 2 WHEN 'closed' THEN 3 ELSE 4 END, z.closes_at DESC
          LIMIT 300`, [school, mine, a.staffId ?? NIL, f.sectionId ?? null]);
      return f.state ? rows.filter(r => r.state === f.state) : rows;
    });
  }

  // ================================================================ teacher: build
  private async checkSections(q: Q, a: AuthCtx, subjectId: string, sectionIds: string[]) {
    const ids = [...new Set(sectionIds)];
    const ok = await q.many<{ id: string }>(
      `SELECT s.id FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active WHERE s.id = ANY($1::uuid[])`, [ids]);
    if (ok.length !== ids.length) throw Errors.field('sectionIds', 'Choose sections of the current session');
    if (a.perms['quizzes.manage'] !== 'school') {
      for (const s of ids) if (!(await teachesSubject(q, a.staffId, s, subjectId))) throw Errors.field('sectionIds', 'You do not teach this subject in one of the chosen sections');
    }
    if (!(await q.one(`SELECT 1 FROM subject WHERE id = $1`, [subjectId]))) throw Errors.field('subjectId', 'Unknown subject');
    return ids;
  }

  private checkWindow(b: Pick<QuizInput, 'opensAt' | 'closesAt' | 'timeLimitMin'>) {
    const o = Date.parse(b.opensAt), c = Date.parse(b.closesAt);
    if (!(c > o)) throw Errors.field('closesAt', 'Closing time must be after the opening time');
    if (c - o > 60 * 86400_000) throw Errors.field('closesAt', 'A quiz can stay open for at most 60 days');
    if (b.timeLimitMin && b.timeLimitMin * 60_000 > c - o) throw Errors.field('timeLimitMin', 'The time limit is longer than the quiz window');
  }

  create(a: AuthCtx, b: QuizInput) {
    return this.db.tx(a.tenantId, async q => {
      this.checkWindow(b);
      const sections = await this.checkSections(q, a, b.subjectId, b.sectionIds);
      const sess = await q.one<{ id: string }>(`SELECT id FROM academic_session WHERE is_active`);
      const z = await q.one<{ id: string }>(
        `INSERT INTO quiz (tenant_id, session_id, subject_id, title, instructions, opens_at, closes_at, time_limit_min, max_attempts,
                           shuffle_questions, shuffle_options, release_results, show_answers, created_by, owner_staff_id)
         VALUES (current_setting('app.tenant_id')::uuid,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [sess!.id, b.subjectId, b.title, b.instructions ?? null, b.opensAt, b.closesAt, b.timeLimitMin ?? null, b.maxAttempts,
          b.shuffleQuestions, b.shuffleOptions, b.releaseResults, b.showAnswers, a.userId, a.staffId]);
      for (const s of sections) await q.exec(`INSERT INTO quiz_section (tenant_id, quiz_id, section_id) VALUES (current_setting('app.tenant_id')::uuid,$1,$2)`, [z!.id, s]);
      await audit(q, actor(a), 'quiz.created', 'quiz', z!.id, undefined, { title: b.title, sections });
      return { id: z!.id };
    });
  }

  /** Drafts: everything. Published: title, instructions, closing time and whether answers are shown. */
  update(a: AuthCtx, id: string, b: Partial<QuizInput>) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, id);
      if (z.status === 'archived') throw Errors.conflict('This quiz is archived.');
      if (z.status === 'published') {
        const locked = (['subjectId', 'sectionIds', 'opensAt', 'timeLimitMin', 'maxAttempts', 'shuffleQuestions', 'shuffleOptions', 'releaseResults'] as const)
          .filter(k => b[k] !== undefined && JSON.stringify(b[k]) !== JSON.stringify(this.currentValue(z, k)));
        if (locked.length) throw new ApiError(409, 'QUIZ_LOCKED', 'Quiz is published',
          'After publishing you can change the title, instructions, closing time and whether answers are shown. Unpublish it to change the rest.');
        if (b.closesAt && Date.parse(b.closesAt) <= Date.now()) throw Errors.field('closesAt', 'Choose a closing time in the future, or use Close now');
      }
      const next = {
        subjectId: b.subjectId ?? z.subject_id, opensAt: b.opensAt ?? z.opens_at.toISOString(), closesAt: b.closesAt ?? z.closes_at.toISOString(),
        timeLimitMin: b.timeLimitMin === undefined ? z.time_limit_min : b.timeLimitMin,
      };
      this.checkWindow(next);
      if (z.status === 'draft' && (b.sectionIds || b.subjectId)) {
        const sections = await this.checkSections(q, a, next.subjectId, b.sectionIds ?? z.section_ids);
        await q.exec(`DELETE FROM quiz_section WHERE quiz_id = $1`, [id]);
        for (const s of sections) await q.exec(`INSERT INTO quiz_section (tenant_id, quiz_id, section_id) VALUES (current_setting('app.tenant_id')::uuid,$1,$2)`, [id, s]);
      }
      await q.exec(
        `UPDATE quiz SET subject_id = $2, title = COALESCE($3, title), instructions = CASE WHEN $4::boolean THEN $5 ELSE instructions END,
                opens_at = $6, closes_at = $7, time_limit_min = $8, max_attempts = COALESCE($9, max_attempts),
                shuffle_questions = COALESCE($10, shuffle_questions), shuffle_options = COALESCE($11, shuffle_options),
                release_results = COALESCE($12, release_results), show_answers = COALESCE($13, show_answers), updated_at = now()
          WHERE id = $1`,
        [id, next.subjectId, b.title ?? null, b.instructions !== undefined, b.instructions ?? null, next.opensAt, next.closesAt, next.timeLimitMin,
          b.maxAttempts ?? null, b.shuffleQuestions ?? null, b.shuffleOptions ?? null, b.releaseResults ?? null, b.showAnswers ?? null]);
      // A later closing time also moves open attempts' deadlines that were cut by the old close.
      if (z.status === 'published' && b.closesAt) {
        await q.exec(
          `UPDATE quiz_attempt SET deadline_at = CASE WHEN $3::int IS NULL THEN $2::timestamptz ELSE LEAST(started_at + make_interval(mins => $3::int), $2::timestamptz) END
            WHERE quiz_id = $1 AND status = 'in_progress'`, [id, b.closesAt, z.time_limit_min]);
      }
      await audit(q, actor(a), 'quiz.updated', 'quiz', id, undefined, b);
      return { id };
    });
  }

  private currentValue(z: any, k: string) {
    switch (k) {
      case 'subjectId': return z.subject_id;
      case 'sectionIds': return [...z.section_ids].sort();
      case 'opensAt': return z.opens_at.toISOString();
      case 'timeLimitMin': return z.time_limit_min;
      case 'maxAttempts': return z.max_attempts;
      case 'shuffleQuestions': return z.shuffle_questions;
      case 'shuffleOptions': return z.shuffle_options;
      case 'releaseResults': return z.release_results;
    }
    return undefined;
  }

  /** Staff view of a quiz with questions and answer keys. */
  get(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertView(q, a, id);
      const questions = await q.many<any>(
        `SELECT id, seq, kind, prompt, options, answer_key AS "answerKey", marks::float, explanation FROM quiz_question
          WHERE quiz_id = $1 AND active ORDER BY seq, created_at`, [id]);
      const sections = await q.many(
        `SELECT s.id, c.name || '-' || s.name AS label FROM quiz_section qs JOIN section s ON s.id = qs.section_id JOIN school_class c ON c.id = s.class_id
          WHERE qs.quiz_id = $1 ORDER BY c.sort_order, s.name`, [id]);
      const attempts = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM quiz_attempt WHERE quiz_id = $1`, [id]))!.n;
      return {
        id: z.id, title: z.title, instructions: z.instructions, subjectId: z.subject_id, subjectName: z.subject_name, sections,
        opensAt: z.opens_at, closesAt: z.closes_at, timeLimitMin: z.time_limit_min, maxAttempts: z.max_attempts,
        shuffleQuestions: z.shuffle_questions, shuffleOptions: z.shuffle_options, releaseResults: z.release_results, showAnswers: z.show_answers,
        status: z.status, state: z.state, publishedAt: z.published_at, attempts, canManage: await this.canManage(q, a, z),
        totalMarks: questions.reduce((s, x) => s + x.marks, 0), questions,
      };
    });
  }

  private buildQuestion(b: QuestionInput): { options: { id: string; text: string }[]; key: unknown } {
    switch (b.kind) {
      case 'single': case 'multiple': {
        const texts = (b.options ?? []).map(t => t.trim()).filter(Boolean);
        if (texts.length < 2) throw Errors.field('options', 'Add at least 2 options');
        if (texts.length > OPTION_IDS.length) throw Errors.field('options', `At most ${OPTION_IDS.length} options`);
        if (new Set(texts.map(norm)).size !== texts.length) throw Errors.field('options', 'Two options are the same');
        const correct = [...new Set(b.correct ?? [])].filter(i => i >= 0 && i < texts.length).sort();
        if (b.kind === 'single' && correct.length !== 1) throw Errors.field('correct', 'Mark exactly one correct option');
        if (b.kind === 'multiple' && correct.length < 1) throw Errors.field('correct', 'Mark at least one correct option');
        return { options: texts.map((text, i) => ({ id: OPTION_IDS[i], text })), key: correct.map(i => OPTION_IDS[i]) };
      }
      case 'true_false':
        if (typeof b.answer !== 'boolean') throw Errors.field('answer', 'Choose True or False as the correct answer');
        return { options: [{ id: 'true', text: 'True' }, { id: 'false', text: 'False' }], key: [String(b.answer)] };
      case 'short': {
        const acc = [...new Set((b.accepted ?? []).map(s => s.trim()).filter(Boolean))];
        if (!acc.length) throw Errors.field('accepted', 'Add at least one accepted answer');
        return { options: [], key: acc };
      }
      default:
        return { options: [], key: null };
    }
  }

  addQuestion(a: AuthCtx, quizId: string, b: QuestionInput) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, quizId);
      this.assertDraft(z);
      const count = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM quiz_question WHERE quiz_id = $1 AND active`, [quizId]))!.n;
      if (count >= 100) throw Errors.conflict('A quiz can have at most 100 questions.');
      const built = this.buildQuestion(b);
      const seq = (await q.one<{ n: number }>(`SELECT COALESCE(max(seq), 0)::int + 1 AS n FROM quiz_question WHERE quiz_id = $1 AND active`, [quizId]))!.n;
      const r = await q.one<{ id: string }>(
        `INSERT INTO quiz_question (tenant_id, quiz_id, seq, kind, prompt, options, answer_key, marks, explanation)
         VALUES (current_setting('app.tenant_id')::uuid,$1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [quizId, seq, b.kind, b.prompt, JSON.stringify(built.options), JSON.stringify(built.key), b.marks, b.explanation ?? null]);
      await q.exec(`UPDATE quiz SET updated_at = now() WHERE id = $1`, [quizId]);
      return { id: r!.id, seq };
    });
  }

  editQuestion(a: AuthCtx, quizId: string, questionId: string, b: QuestionInput) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, quizId);
      this.assertDraft(z);
      const built = this.buildQuestion(b);
      const n = await q.exec(
        `UPDATE quiz_question SET kind = $3, prompt = $4, options = $5, answer_key = $6, marks = $7, explanation = $8
          WHERE id = $2 AND quiz_id = $1 AND active`,
        [quizId, questionId, b.kind, b.prompt, JSON.stringify(built.options), JSON.stringify(built.key), b.marks, b.explanation ?? null]);
      if (!n) throw Errors.notFound('Question');
      await q.exec(`UPDATE quiz SET updated_at = now() WHERE id = $1`, [quizId]);
      return { id: questionId };
    });
  }

  removeQuestion(a: AuthCtx, quizId: string, questionId: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, quizId);
      this.assertDraft(z);
      const n = await q.exec(`UPDATE quiz_question SET active = false WHERE id = $2 AND quiz_id = $1 AND active`, [quizId, questionId]);
      if (!n) throw Errors.notFound('Question');
      await this.renumber(q, quizId);
      return { id: questionId };
    });
  }

  reorder(a: AuthCtx, quizId: string, ids: string[]) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, quizId);
      this.assertDraft(z);
      const current = (await q.many<{ id: string }>(`SELECT id FROM quiz_question WHERE quiz_id = $1 AND active`, [quizId])).map(r => r.id);
      if (ids.length !== current.length || !ids.every(i => current.includes(i))) throw Errors.field('ids', 'Send every question of the quiz once');
      for (const [i, qid] of ids.entries()) await q.exec(`UPDATE quiz_question SET seq = $2 WHERE id = $1`, [qid, i + 1]);
      return { ok: true };
    });
  }

  private async renumber(q: Q, quizId: string) {
    await q.exec(
      `UPDATE quiz_question qq SET seq = r.n FROM (SELECT id, row_number() OVER (ORDER BY seq, created_at) AS n FROM quiz_question WHERE quiz_id = $1 AND active) r
        WHERE qq.id = r.id`, [quizId]);
  }

  // ================================================================ teacher: lifecycle
  publish(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, id);
      if (z.status !== 'draft') throw Errors.conflict('Only a draft can be published.');
      const qs = await q.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM quiz_question WHERE quiz_id = $1 AND active`, [id]);
      if (!qs!.n) throw new ApiError(409, 'QUIZ_EMPTY', 'No questions', 'Add at least one question before publishing.');
      if (z.closes_at.getTime() <= Date.now()) throw Errors.field('closesAt', 'The closing time has passed. Change it before publishing.');
      await this.checkSections(q, a, z.subject_id, z.section_ids);
      await q.exec(`UPDATE quiz SET status = 'published', published_at = now(), updated_at = now() WHERE id = $1`, [id]);
      const when = (d: Date) => d.toLocaleString('en-GB', { timeZone: a.timezone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      const opensLater = z.opens_at.getTime() > Date.now();
      for (const s of z.section_ids as string[]) {
        await this.notifications.notify(q, a.tenantId, {
          event: 'QUIZ_PUBLISHED', dedupeKey: `quiz:${id}:${s}`, toUsers: await sectionAudience(q, s),
          title: `${z.subject_name}: New quiz`,
          body: `${z.title}. ${opensLater ? `Opens ${when(z.opens_at)}, closes` : 'Open now, closes'} ${when(z.closes_at)}.`, link: '/quizzes',
        });
      }
      await audit(q, actor(a), 'quiz.published', 'quiz', id);
      return { id, status: 'published' };
    });
  }

  unpublish(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, id);
      if (z.status !== 'published') throw Errors.conflict('This quiz is not published.');
      if (await q.one(`SELECT 1 FROM quiz_attempt WHERE quiz_id = $1 LIMIT 1`, [id])) {
        throw new ApiError(409, 'QUIZ_STARTED', 'Students have started', 'Students have already attempted this quiz, so it cannot go back to draft. Duplicate it to make changes.');
      }
      await q.exec(`UPDATE quiz SET status = 'draft', published_at = NULL, updated_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'quiz.unpublished', 'quiz', id);
      return { id, status: 'draft' };
    });
  }

  /** Closes an open quiz now; open attempts are submitted as they are. */
  close(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, id);
      if (z.state !== 'open' && z.state !== 'scheduled') throw Errors.conflict('Only an open or scheduled quiz can be closed.');
      await q.exec(`UPDATE quiz SET closes_at = now(), opens_at = LEAST(opens_at, now() - interval '1 second'), updated_at = now() WHERE id = $1`, [id]);
      await q.exec(`UPDATE quiz_attempt SET deadline_at = LEAST(deadline_at, now()) WHERE quiz_id = $1 AND status = 'in_progress'`, [id]);
      for (const at of await q.many<{ id: string }>(`SELECT id FROM quiz_attempt WHERE quiz_id = $1 AND status = 'in_progress'`, [id])) {
        await this.grade(q, at.id, true);
      }
      await this.sendResults(q, a.tenantId);
      await audit(q, actor(a), 'quiz.closed', 'quiz', id);
      return { id, state: 'closed' };
    });
  }

  archive(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, id);
      if (z.state === 'open') throw Errors.conflict('Close the quiz before archiving it.');
      await q.exec(`UPDATE quiz SET status = 'archived', updated_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'quiz.archived', 'quiz', id);
      return { id, status: 'archived' };
    });
  }

  /** Copies settings and questions into a new draft (reuse for another section or next year). */
  duplicate(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const z = await this.assertManage(q, a, id);
      const sess = await q.one<{ id: string }>(`SELECT id FROM academic_session WHERE is_active`);
      const len = z.closes_at.getTime() - z.opens_at.getTime();
      const opens = z.opens_at.getTime() > Date.now() ? z.opens_at : new Date(Math.ceil((Date.now() + 86400_000) / 3600_000) * 3600_000);
      const closes = new Date(opens.getTime() + len);
      const sections = (await q.many<{ id: string }>(
        `SELECT qs.section_id AS id FROM quiz_section qs JOIN section s ON s.id = qs.section_id WHERE qs.quiz_id = $1 AND s.session_id = $2`, [id, sess!.id])).map(r => r.id);
      const n = await q.one<{ id: string }>(
        `INSERT INTO quiz (tenant_id, session_id, subject_id, title, instructions, opens_at, closes_at, time_limit_min, max_attempts,
                           shuffle_questions, shuffle_options, release_results, show_answers, created_by, owner_staff_id)
         SELECT tenant_id, $2, subject_id, left(title || ' (copy)', 120), instructions, $3, $4, time_limit_min, max_attempts,
                shuffle_questions, shuffle_options, release_results, show_answers, $5, $6 FROM quiz WHERE id = $1 RETURNING id`,
        [id, sess!.id, opens, closes, a.userId, a.staffId]);
      for (const s of sections) await q.exec(`INSERT INTO quiz_section (tenant_id, quiz_id, section_id) VALUES (current_setting('app.tenant_id')::uuid,$1,$2)`, [n!.id, s]);
      await q.exec(
        `INSERT INTO quiz_question (tenant_id, quiz_id, seq, kind, prompt, options, answer_key, marks, explanation)
         SELECT tenant_id, $2, seq, kind, prompt, options, answer_key, marks, explanation FROM quiz_question WHERE quiz_id = $1 AND active`, [id, n!.id]);
      await audit(q, actor(a), 'quiz.duplicated', 'quiz', n!.id, undefined, { from: id });
      return { id: n!.id };
    });
  }

  // ================================================================ teacher: results and marking
  results(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      await this.finalizeExpired(q);
      const z = await this.assertView(q, a, id);
      const max = (await q.one<{ m: number }>(`SELECT COALESCE(sum(marks), 0)::float AS m FROM quiz_question WHERE quiz_id = $1 AND active`, [id]))!.m;
      const students = await q.many<any>(
        `SELECT st.id AS "studentId", st.full_name AS "studentName", e.roll_no AS "rollNo", c.name || '-' || s.name AS section,
                (SELECT count(*)::int FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id) AS attempts,
                (SELECT at.id FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id AND at.status <> 'in_progress'
                  ORDER BY at.score DESC NULLS LAST, at.attempt_no LIMIT 1) AS "bestAttemptId",
                (SELECT max(at.score)::float FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id AND at.status <> 'in_progress') AS score,
                (SELECT max(at.max_score)::float FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id) AS "maxScore",
                EXISTS (SELECT 1 FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id AND at.status = 'in_progress') AS "inProgress",
                EXISTS (SELECT 1 FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id AND at.status = 'submitted') AS "toMark",
                (SELECT max(at.submitted_at) FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id) AS "submittedAt",
                EXISTS (SELECT 1 FROM quiz_attempt at WHERE at.quiz_id = $1 AND at.student_id = st.id AND at.auto_submitted) AS "autoSubmitted"
           FROM quiz_section qs JOIN section s ON s.id = qs.section_id JOIN school_class c ON c.id = s.class_id
           JOIN enrolment e ON e.section_id = s.id AND e.status = 'active' JOIN student st ON st.id = e.student_id
          WHERE qs.quiz_id = $1
          ORDER BY c.sort_order, s.name, NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, st.full_name`, [id]);
      const done = students.filter(s => s.score !== null);
      const pct = done.map(s => (s.maxScore ? (100 * s.score) / s.maxScore : 0));
      const questions = await q.many<any>(
        `SELECT qq.id, qq.seq, qq.kind, qq.prompt, qq.marks::float,
                count(ans.question_id) FILTER (WHERE ans.response IS NOT NULL)::int AS answered,
                count(ans.question_id) FILTER (WHERE ans.is_correct)::int AS correct,
                count(ans.question_id)::int AS seen,
                avg(ans.marks_awarded)::float AS "avgMarks",
                count(ans.question_id) FILTER (WHERE ans.marks_awarded IS NULL)::int AS "toMark"
           FROM quiz_question qq
           LEFT JOIN quiz_answer ans ON ans.question_id = qq.id AND EXISTS (SELECT 1 FROM quiz_attempt at WHERE at.id = ans.attempt_id AND at.status <> 'in_progress')
          WHERE qq.quiz_id = $1 AND qq.active GROUP BY qq.id ORDER BY qq.seq`, [id]);
      return {
        quiz: { id: z.id, title: z.title, subjectName: z.subject_name, state: z.state, closesAt: z.closes_at, totalMarks: max, canManage: await this.canManage(q, a, z) },
        summary: {
          enrolled: students.length, submitted: done.length, inProgress: students.filter(s => s.inProgress).length,
          notStarted: students.filter(s => !s.attempts).length, toMark: students.filter(s => s.toMark).length,
          averagePct: pct.length ? Math.round((pct.reduce((x, y) => x + y, 0) / pct.length) * 10) / 10 : null,
          highestPct: pct.length ? Math.round(Math.max(...pct) * 10) / 10 : null, lowestPct: pct.length ? Math.round(Math.min(...pct) * 10) / 10 : null,
        },
        students, questions,
      };
    });
  }

  /** Teacher marks long answers (and may override any auto-marked answer). */
  mark(a: AuthCtx, attemptId: string, items: { questionId: string; marks: number; feedback?: string | null }[]) {
    return this.db.tx(a.tenantId, async q => {
      const at = await q.one<any>(`SELECT * FROM quiz_attempt WHERE id = $1`, [attemptId]);
      if (!at) throw Errors.notFound('Attempt');
      await this.assertManage(q, a, at.quiz_id);
      if (at.status === 'in_progress') throw Errors.conflict('This attempt has not been submitted yet.');
      for (const it of items) {
        const qq = await q.one<{ marks: string }>(
          `SELECT qq.marks FROM quiz_answer ans JOIN quiz_question qq ON qq.id = ans.question_id WHERE ans.attempt_id = $1 AND ans.question_id = $2`, [attemptId, it.questionId]);
        if (!qq) throw Errors.field('questionId', 'That question is not part of this attempt');
        if (it.marks > Number(qq.marks)) throw Errors.field('marks', `At most ${Number(qq.marks)} marks for this question`);
        await q.exec(
          `UPDATE quiz_answer SET marks_awarded = $3, is_correct = ($3::numeric >= (SELECT marks FROM quiz_question WHERE id = $2)), feedback = $4,
                  marked_by = $5, marked_at = now() WHERE attempt_id = $1 AND question_id = $2`,
          [attemptId, it.questionId, it.marks, it.feedback ?? null, a.userId]);
      }
      const r = await this.recompute(q, attemptId);
      await audit(q, actor(a), 'quiz.marked', 'quiz_attempt', attemptId, { score: num(at.score) }, { score: r.score, items: items.length });
      await this.sendResults(q, a.tenantId);
      return r;
    });
  }

  // ================================================================ students and parents
  /** Quizzes for the student (or each linked child of a parent), with attempts and released results. */
  mine(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      await this.finalizeExpired(q);
      const targets: string[] = [];
      if (a.studentId) targets.push(a.studentId);
      if (a.guardianId) {
        for (const r of await q.many<{ student_id: string }>(
          `SELECT sg.student_id FROM student_guardian sg JOIN student s ON s.id = sg.student_id
            WHERE sg.guardian_id = $1 AND sg.access_status = 'active' AND s.status = 'active' ORDER BY s.full_name`, [a.guardianId])) targets.push(r.student_id);
      }
      const out: any[] = [];
      for (const sid of targets) {
        const st = await q.one<{ full_name: string }>(`SELECT full_name FROM student WHERE id = $1`, [sid]);
        const enr = await activeEnrolment(q, sid);
        if (!enr) { out.push({ studentId: sid, name: st!.full_name, classSection: null, quizzes: [] }); continue; }
        const rows = await q.many<any>(
          `SELECT z.id, z.title, sub.name AS "subjectName", z.instructions, z.opens_at AS "opensAt", z.closes_at AS "closesAt",
                  z.time_limit_min AS "timeLimitMin", z.max_attempts AS "maxAttempts", z.release_results AS "releaseResults", ${STATE_SQL} AS state,
                  (SELECT count(*)::int FROM quiz_question qq WHERE qq.quiz_id = z.id AND qq.active) AS "questionCount",
                  (SELECT COALESCE(sum(qq.marks), 0)::float FROM quiz_question qq WHERE qq.quiz_id = z.id AND qq.active) AS "totalMarks"
             FROM quiz z JOIN quiz_section qs ON qs.quiz_id = z.id AND qs.section_id = $1 JOIN subject sub ON sub.id = z.subject_id
            WHERE z.status = 'published' AND z.closes_at > now() - interval '90 days'
            ORDER BY CASE WHEN now() BETWEEN z.opens_at AND z.closes_at THEN 0 WHEN now() < z.opens_at THEN 1 ELSE 2 END,
                     CASE WHEN now() <= z.closes_at THEN z.closes_at END ASC, z.closes_at DESC LIMIT 100`, [enr.section_id]);
        for (const r of rows) {
          const atts = await q.many<any>(
            `SELECT id, attempt_no AS "attemptNo", status, score::float, max_score::float AS "maxScore", started_at AS "startedAt",
                    submitted_at AS "submittedAt", deadline_at AS "deadlineAt", auto_submitted AS "autoSubmitted"
               FROM quiz_attempt WHERE quiz_id = $1 AND student_id = $2 ORDER BY attempt_no`, [r.id, sid]);
          const released = r.releaseResults === 'after_submit' || r.state === 'closed';
          const finished = atts.filter(x => x.status !== 'in_progress');
          const best = released && finished.length ? finished.reduce((m, x) => ((x.score ?? -1) > (m.score ?? -1) ? x : m)) : null;
          r.attempts = atts.map(x => ({ ...x, score: released ? x.score : null }));
          r.inProgressId = atts.find(x => x.status === 'in_progress')?.id ?? null;
          r.attemptsLeft = Math.max(0, r.maxAttempts - atts.length);
          r.canStart = !!a.studentId && sid === a.studentId && r.state === 'open' && (r.inProgressId || r.attemptsLeft > 0);
          r.resultsReleased = released;
          r.best = best ? { attemptId: best.id, score: best.score, maxScore: best.maxScore, status: best.status } : null;
          r.awaitingMarking = finished.some(x => x.status === 'submitted');
        }
        out.push({ studentId: sid, name: st!.full_name, classSection: enr.label, quizzes: rows });
      }
      return out;
    });
  }

  /** Starts a new attempt or resumes the open one. Returns the question paper (no answer keys). */
  start(a: AuthCtx, quizId: string) {
    return this.db.tx(a.tenantId, async q => {
      if (!a.studentId) throw Errors.forbidden('Only students can attempt quizzes.');
      await this.finalizeExpired(q);
      const z = await this.quizRow(q, quizId);
      const enr = await activeEnrolment(q, a.studentId);
      if (z.status !== 'published' || !enr || !(z.section_ids as string[]).includes(enr.section_id)) throw Errors.notFound('Quiz');
      const open = await q.one<{ id: string }>(`SELECT id FROM quiz_attempt WHERE quiz_id = $1 AND student_id = $2 AND status = 'in_progress'`, [quizId, a.studentId]);
      if (open) return this.paper(q, open.id);
      if (z.state === 'scheduled') throw new ApiError(409, 'QUIZ_NOT_OPEN', 'Not open yet', 'This quiz has not opened yet.');
      if (z.state !== 'open') throw new ApiError(409, 'QUIZ_CLOSED', 'Quiz closed', 'This quiz has closed.');
      const used = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM quiz_attempt WHERE quiz_id = $1 AND student_id = $2`, [quizId, a.studentId]))!.n;
      if (used >= z.max_attempts) throw new ApiError(409, 'NO_ATTEMPTS_LEFT', 'No attempts left', `You have used all ${z.max_attempts} attempt(s) for this quiz.`);
      const qs = await q.many<{ id: string; options: { id: string }[]; marks: string }>(
        `SELECT id, options, marks FROM quiz_question WHERE quiz_id = $1 AND active ORDER BY seq, created_at`, [quizId]);
      if (!qs.length) throw Errors.conflict('This quiz has no questions.');
      const ordered = z.shuffle_questions ? shuffle(qs) : qs;
      const layout = ordered.map(x => ({ q: x.id, o: (z.shuffle_options ? shuffle(x.options) : x.options).map(o => o.id) }));
      const maxScore = qs.reduce((s, x) => s + Number(x.marks), 0);
      const at = await q.one<{ id: string }>(
        `INSERT INTO quiz_attempt (tenant_id, quiz_id, student_id, section_id, attempt_no, layout, deadline_at, max_score)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5,
                 CASE WHEN $6::int IS NULL THEN $7::timestamptz ELSE LEAST(now() + make_interval(mins => $6::int), $7::timestamptz) END, $8)
         RETURNING id`,
        [quizId, a.studentId, enr.section_id, used + 1, JSON.stringify(layout), z.time_limit_min, z.closes_at, maxScore]);
      return this.paper(q, at!.id);
    });
  }

  private async paper(q: Q, attemptId: string) {
    const at = await q.one<any>(
      `SELECT at.*, z.title, z.instructions, z.time_limit_min, sub.name AS subject_name FROM quiz_attempt at JOIN quiz z ON z.id = at.quiz_id
         JOIN subject sub ON sub.id = z.subject_id WHERE at.id = $1`, [attemptId]);
    const qs = new Map((await q.many<any>(`SELECT id, kind, prompt, options, marks::float FROM quiz_question WHERE quiz_id = $1`, [at.quiz_id])).map(x => [x.id, x]));
    const answers = new Map((await q.many<any>(`SELECT question_id, response FROM quiz_answer WHERE attempt_id = $1`, [attemptId])).map(x => [x.question_id, x.response]));
    const questions = (at.layout as { q: string; o: string[] }[]).map((l, i) => {
      const x = qs.get(l.q);
      const byId = new Map((x.options as { id: string; text: string }[]).map(o => [o.id, o]));
      return { id: x.id, n: i + 1, kind: x.kind, prompt: x.prompt, marks: x.marks, options: l.o.map(id => byId.get(id)).filter(Boolean), response: answers.get(x.id) ?? null };
    });
    return {
      attempt: { id: at.id, quizId: at.quiz_id, attemptNo: at.attempt_no, status: at.status, startedAt: at.started_at, deadlineAt: at.deadline_at, serverNow: new Date() },
      quiz: { title: at.title, instructions: at.instructions, subjectName: at.subject_name, timeLimitMin: at.time_limit_min, totalMarks: Number(at.max_score) },
      questions,
    };
  }

  private cleanResponse(kind: QuestionKind, options: { id: string }[], raw: unknown): unknown {
    if (raw === null || raw === undefined) return null;
    if (kind === 'short' || kind === 'long') {
      if (typeof raw !== 'string') throw Errors.field('response', 'Type your answer as text');
      const t = raw.trim();
      if (t.length > (kind === 'short' ? 300 : 5000)) throw Errors.field('response', kind === 'short' ? 'Keep short answers under 300 characters' : 'Keep the answer under 5000 characters');
      return t || null;
    }
    const ids = Array.isArray(raw) ? raw : [raw];
    const valid = new Set(options.map(o => o.id));
    const picked = [...new Set(ids.map(String))].filter(i => valid.has(i));
    if (kind !== 'multiple' && picked.length > 1) throw Errors.field('response', 'Choose one option');
    return picked.length ? picked.sort() : null;
  }

  private async ownAttempt(q: Q, a: AuthCtx, attemptId: string) {
    const at = await q.one<any>(`SELECT * FROM quiz_attempt WHERE id = $1`, [attemptId]);
    if (!at || !a.studentId || at.student_id !== a.studentId) throw Errors.notFound('Attempt');
    return at;
  }

  private async saveAnswers(q: Q, at: any, answers: { questionId: string; response: unknown }[]) {
    const inLayout = new Set((at.layout as { q: string }[]).map(l => l.q));
    for (const ans of answers) {
      if (!inLayout.has(ans.questionId)) throw Errors.field('questionId', 'That question is not part of this attempt');
      const x = await q.one<{ kind: QuestionKind; options: { id: string }[] }>(`SELECT kind, options FROM quiz_question WHERE id = $1`, [ans.questionId]);
      const resp = this.cleanResponse(x!.kind, x!.options, ans.response);
      await q.exec(
        `INSERT INTO quiz_answer (tenant_id, attempt_id, question_id, response) VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3)
         ON CONFLICT (attempt_id, question_id) DO UPDATE SET response = EXCLUDED.response, saved_at = now()`,
        [at.id, ans.questionId, resp === null ? null : JSON.stringify(resp)]);
    }
  }

  private expired(at: any) { return Date.now() > new Date(at.deadline_at).getTime() + GRACE_SEC * 1000; }

  /** Autosave while answering. After the deadline the attempt is submitted with what was saved. */
  save(a: AuthCtx, attemptId: string, answers: { questionId: string; response: unknown }[]) {
    return this.db.tx(a.tenantId, async q => {
      const at = await this.ownAttempt(q, a, attemptId);
      if (at.status !== 'in_progress') throw new ApiError(409, 'ATTEMPT_SUBMITTED', 'Already submitted', 'This attempt has already been submitted.');
      if (this.expired(at)) {
        await this.grade(q, attemptId, true);
        await this.sendResults(q, a.tenantId);
        throw new ApiError(409, 'TIME_UP', 'Time is up', 'Time is up. Your saved answers were submitted.');
      }
      await this.saveAnswers(q, at, answers);
      return { saved: answers.length, savedAt: new Date(), deadlineAt: at.deadline_at };
    });
  }

  submit(a: AuthCtx, attemptId: string, answers: { questionId: string; response: unknown }[]) {
    return this.db.tx(a.tenantId, async q => {
      const at = await this.ownAttempt(q, a, attemptId);
      if (at.status !== 'in_progress') throw new ApiError(409, 'ATTEMPT_SUBMITTED', 'Already submitted', 'This attempt has already been submitted.');
      const late = this.expired(at);
      if (!late) await this.saveAnswers(q, at, answers);
      await this.grade(q, attemptId, late);
      await this.sendResults(q, a.tenantId);
      return { ...(await this.review(q, attemptId, 'student')), late };
    });
  }

  /** One attempt: the paper while in progress (student), otherwise the result as far as the release rules allow. */
  attempt(a: AuthCtx, attemptId: string) {
    return this.db.tx(a.tenantId, async q => {
      await this.finalizeExpired(q);
      const at = await q.one<any>(`SELECT at.*, ARRAY(SELECT qs.section_id FROM quiz_section qs WHERE qs.quiz_id = at.quiz_id) AS section_ids FROM quiz_attempt at WHERE at.id = $1`, [attemptId]);
      if (!at) throw Errors.notFound('Attempt');
      if (a.studentId && at.student_id === a.studentId) {
        return at.status === 'in_progress' ? { inProgress: true, ...(await this.paper(q, attemptId)) } : this.review(q, attemptId, 'student');
      }
      if (a.perms['quizzes.view'] === 'linked') {
        await assertStudent(q, a, at.student_id, 'quizzes.view');
        if (at.status === 'in_progress') throw Errors.conflict('This attempt is still in progress.');
        return this.review(q, attemptId, 'student');
      }
      const z = await this.quizRow(q, at.quiz_id);
      if (!(await this.canView(q, a, z))) throw Errors.notFound('Attempt');
      return this.review(q, attemptId, 'staff');
    });
  }

  private async review(q: Q, attemptId: string, who: 'student' | 'staff') {
    const at = await q.one<any>(
      `SELECT at.*, z.title, z.release_results, z.show_answers, z.closes_at, z.max_attempts, sub.name AS subject_name, st.full_name AS student_name,
              (now() >= z.closes_at) AS closed,
              (SELECT count(*)::int FROM quiz_attempt x WHERE x.quiz_id = at.quiz_id AND x.student_id = at.student_id) AS used
         FROM quiz_attempt at JOIN quiz z ON z.id = at.quiz_id JOIN subject sub ON sub.id = z.subject_id JOIN student st ON st.id = at.student_id
        WHERE at.id = $1`, [attemptId]);
    const staff = who === 'staff';
    const released = staff || (at.status !== 'in_progress' && (at.release_results === 'after_submit' || at.closed));
    // Answers are shown when results are out and the student cannot try again (or the quiz has closed).
    const answersShown = staff || (released && at.show_answers && (at.closed || at.used >= at.max_attempts));
    const qs = new Map((await q.many<any>(`SELECT id, kind, prompt, options, answer_key, marks::float, explanation FROM quiz_question WHERE quiz_id = $1`, [at.quiz_id])).map(x => [x.id, x]));
    const answers = new Map((await q.many<any>(
      `SELECT question_id, response, is_correct, marks_awarded::float, feedback FROM quiz_answer WHERE attempt_id = $1`, [attemptId])).map(x => [x.question_id, x]));
    const questions = (at.layout as { q: string; o: string[] }[]).map((l, i) => {
      const x = qs.get(l.q);
      const ans = answers.get(l.q);
      const byId = new Map((x.options as { id: string; text: string }[]).map(o => [o.id, o]));
      return {
        id: x.id, n: i + 1, kind: x.kind, prompt: x.prompt, marks: x.marks, options: l.o.map(id => byId.get(id)).filter(Boolean),
        response: ans?.response ?? null,
        ...(released ? { isCorrect: ans?.is_correct ?? null, marksAwarded: ans?.marks_awarded ?? null, feedback: ans?.feedback ?? null } : {}),
        ...(answersShown ? { answerKey: x.answer_key, explanation: x.explanation } : {}),
      };
    });
    return {
      attempt: {
        id: at.id, quizId: at.quiz_id, attemptNo: at.attempt_no, status: at.status, startedAt: at.started_at, submittedAt: at.submitted_at,
        autoSubmitted: at.auto_submitted, score: released ? num(at.score) : null, maxScore: Number(at.max_score),
        studentId: at.student_id, studentName: at.student_name,
      },
      quiz: { title: at.title, subjectName: at.subject_name, closesAt: at.closes_at, releaseResults: at.release_results },
      released, answersShown, resultsAt: released ? null : at.closes_at, questions,
    };
  }

  // ================================================================ marking engine
  /** Marks every question of a submitted attempt. Long answers wait for the teacher unless left blank. */
  private async grade(q: Q, attemptId: string, auto: boolean) {
    const at = await q.one<any>(`SELECT * FROM quiz_attempt WHERE id = $1 FOR UPDATE`, [attemptId]);
    if (!at || at.status !== 'in_progress') return;
    const qs = new Map((await q.many<any>(`SELECT id, kind, answer_key, marks FROM quiz_question WHERE quiz_id = $1`, [at.quiz_id])).map(x => [x.id, x]));
    const saved = new Map((await q.many<any>(`SELECT question_id, response FROM quiz_answer WHERE attempt_id = $1`, [attemptId])).map(x => [x.question_id, x.response]));
    for (const l of at.layout as { q: string }[]) {
      const x = qs.get(l.q);
      const resp = saved.get(l.q) ?? null;
      let correct: boolean | null = false;
      let marks: number | null = 0;
      if (resp !== null) {
        const key = x.answer_key;
        switch (x.kind as QuestionKind) {
          case 'single': case 'true_false': case 'multiple': {
            const got = [...(resp as string[])].sort().join('|');
            correct = got === [...(key as string[])].sort().join('|');
            break;
          }
          case 'short': correct = (key as string[]).some(k => norm(k) === norm(String(resp))); break;
          case 'long': correct = null; marks = null; break;
        }
        if (correct) marks = Number(x.marks);
      }
      await q.exec(
        `INSERT INTO quiz_answer (tenant_id, attempt_id, question_id, response, is_correct, marks_awarded)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5)
         ON CONFLICT (attempt_id, question_id) DO UPDATE SET is_correct = EXCLUDED.is_correct, marks_awarded = EXCLUDED.marks_awarded`,
        [attemptId, l.q, resp === null ? null : JSON.stringify(resp), correct, marks]);
    }
    await q.exec(
      `UPDATE quiz_attempt SET submitted_at = CASE WHEN $2::boolean THEN LEAST(now(), deadline_at) ELSE now() END, auto_submitted = $2 WHERE id = $1`,
      [attemptId, auto]);
    await this.recompute(q, attemptId);
  }

  private async recompute(q: Q, attemptId: string) {
    const r = await q.one<{ score: number; pending: number }>(
      `SELECT COALESCE(sum(marks_awarded), 0)::float AS score, count(*) FILTER (WHERE marks_awarded IS NULL)::int AS pending
         FROM quiz_answer WHERE attempt_id = $1`, [attemptId]);
    const status = r!.pending ? 'submitted' : 'graded';
    await q.exec(`UPDATE quiz_attempt SET score = $2, status = $3 WHERE id = $1`, [attemptId, r!.score, status]);
    return { id: attemptId, score: r!.score, status, pending: r!.pending };
  }

  /** Submits attempts whose deadline passed (the student closed the app or lost connection). */
  async finalizeExpired(q: Q) {
    const rows = await q.many<{ id: string }>(
      `SELECT id FROM quiz_attempt WHERE status = 'in_progress' AND deadline_at < now() - make_interval(secs => $1) LIMIT 200`, [GRACE_SEC]);
    for (const r of rows) await this.grade(q, r.id, true);
    return rows.length;
  }

  /** Result notifications to the student and guardians once an attempt is fully marked and results are released. */
  async sendResults(q: Q, tenantId: string) {
    const rows = await q.many<any>(
      `SELECT at.id, at.score::float, at.max_score::float AS max, z.title, sub.name AS subject, s.user_id,
              (SELECT array_agg(sg.guardian_id) FROM student_guardian sg WHERE sg.student_id = s.id AND sg.access_status = 'active') AS guardians,
              s.full_name
         FROM quiz_attempt at JOIN quiz z ON z.id = at.quiz_id JOIN subject sub ON sub.id = z.subject_id JOIN student s ON s.id = at.student_id
        WHERE at.status = 'graded' AND NOT at.result_notified AND z.status <> 'draft'
          AND (z.release_results = 'after_submit' OR z.closes_at <= now()) LIMIT 300`);
    for (const r of rows) {
      const first = r.full_name.split(' ')[0];
      await this.notifications.notify(q, tenantId, {
        event: 'QUIZ_RESULT', dedupeKey: `quiz-result:${r.id}`, toUsers: r.user_id ? [r.user_id] : [], toGuardians: r.guardians ?? [],
        title: `${r.subject}: quiz result`, body: `${first} scored ${r.score}/${r.max} in "${r.title}".`, link: '/quizzes',
      });
      await q.exec(`UPDATE quiz_attempt SET result_notified = true WHERE id = $1`, [r.id]);
    }
    return rows.length;
  }

  /** Scheduler tick: finish expired attempts and send released results. */
  async tick(q: Q, tenantId: string) {
    const submitted = await this.finalizeExpired(q);
    const results = await this.sendResults(q, tenantId);
    return { submitted, results };
  }

  /** Dashboard: students see open quizzes; teachers see answers waiting to be marked. */
  async dashboardTiles(q: Q, a: AuthCtx) {
    if (a.studentId) {
      const enr = await activeEnrolment(q, a.studentId);
      if (!enr) return [];
      const r = await q.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM quiz z JOIN quiz_section qs ON qs.quiz_id = z.id AND qs.section_id = $1
          WHERE z.status = 'published' AND now() BETWEEN z.opens_at AND z.closes_at
            AND (SELECT count(*) FROM quiz_attempt at WHERE at.quiz_id = z.id AND at.student_id = $2 AND at.status <> 'in_progress') < z.max_attempts`,
        [enr.section_id, a.studentId]);
      return [{ key: 'quizOpen', label: 'Quizzes to take', value: r!.n, link: '/quizzes' }];
    }
    if (a.perms['quizzes.manage'] && a.staffId) {
      const r = await q.one<{ n: number }>(
        `SELECT count(*)::int AS n FROM quiz_attempt at JOIN quiz z ON z.id = at.quiz_id WHERE at.status = 'submitted' AND z.owner_staff_id = $1`, [a.staffId]);
      return [{ key: 'quizMark', label: 'Quiz answers to mark', value: r!.n, link: '/quizzes' }];
    }
    return [];
  }
}
