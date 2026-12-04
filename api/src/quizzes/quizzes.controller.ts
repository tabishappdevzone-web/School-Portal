import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { QuizzesService } from './quizzes.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const when = z.string().datetime({ offset: true, message: 'Choose a date and time' });

const quizFields = {
  subjectId: zUuid, sectionIds: z.array(zUuid).min(1, 'Choose at least one section').max(20),
  title: str(3, 120), instructions: opt(str(1, 2000)), opensAt: when, closesAt: when,
  timeLimitMin: opt(z.coerce.number().int().min(1).max(300)), maxAttempts: z.coerce.number().int().min(1).max(5).default(1),
  shuffleQuestions: z.boolean().default(false), shuffleOptions: z.boolean().default(false),
  releaseResults: z.enum(['after_submit', 'after_close']).default('after_submit'), showAnswers: z.boolean().default(true),
};
const question = z.object({
  kind: z.enum(['single', 'multiple', 'true_false', 'short', 'long']), prompt: str(2, 2000),
  marks: z.coerce.number().positive().max(100).multipleOf(0.25, 'Use steps of 0.25'), explanation: opt(str(1, 1000)),
  options: z.array(z.string().trim().max(300)).max(8).optional(), correct: z.array(z.number().int().min(0).max(7)).max(8).optional(),
  answer: z.boolean().optional(), accepted: z.array(z.string().trim().max(300)).max(10).optional(),
});
const answers = z.object({
  answers: z.array(z.object({ questionId: zUuid, response: z.union([z.string().max(6000), z.array(z.string().max(20)).max(8), z.null()]) })).max(100).default([]),
});

/**
 * Online quizzes (Release 2, scope defined in the README). Teachers build, publish and mark quizzes for the sections
 * and subject they teach; students attempt them with a server-side deadline; students and guardians see results
 * after submission or after the quiz closes; Principal and School Admin can view every quiz.
 */
@Controller('quizzes')
export class QuizzesController {
  constructor(private readonly svc: QuizzesService) {}

  // ------------------------------------------------ students and parents
  /** Student: own quizzes. Parent: each linked child's quizzes and released results. */
  @Get('mine') @Perm('quizzes.take', 'quizzes.view')
  mine(@Auth() a: AuthCtx) { return this.svc.mine(a); }

  @Post(':id/attempts') @Perm('quizzes.take') @HttpCode(200)
  start(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.start(a, parse(zUuid, id)); }

  @Get('attempts/:attemptId') @Perm('quizzes.take', 'quizzes.view', 'quizzes.manage')
  attempt(@Auth() a: AuthCtx, @Param('attemptId') id: string) { return this.svc.attempt(a, parse(zUuid, id)); }

  @Put('attempts/:attemptId/answers') @Perm('quizzes.take')
  save(@Auth() a: AuthCtx, @Param('attemptId') id: string, @Body() body: unknown) {
    return this.svc.save(a, parse(zUuid, id), parse(answers, body).answers);
  }

  @Post('attempts/:attemptId/submit') @Perm('quizzes.take') @HttpCode(200)
  submit(@Auth() a: AuthCtx, @Param('attemptId') id: string, @Body() body: unknown) {
    return this.svc.submit(a, parse(zUuid, id), parse(answers, body ?? {}).answers);
  }

  @Post('attempts/:attemptId/mark') @Perm('quizzes.manage') @HttpCode(200)
  mark(@Auth() a: AuthCtx, @Param('attemptId') id: string, @Body() body: unknown) {
    return this.svc.mark(a, parse(zUuid, id), parse(z.object({
      marks: z.array(z.object({ questionId: zUuid, marks: z.coerce.number().min(0).max(100), feedback: opt(str(1, 1000)) })).min(1).max(100),
    }), body).marks);
  }

  // ------------------------------------------------ teachers and oversight
  @Get('options') @Perm('quizzes.manage')
  options(@Auth() a: AuthCtx) { return this.svc.options(a); }

  @Get() @Perm('quizzes.manage', 'quizzes.view')
  list(@Auth() a: AuthCtx, @Query('state') state?: string, @Query('sectionId') sectionId?: string) {
    return this.svc.list(a, {
      state: state ? parse(z.enum(['draft', 'scheduled', 'open', 'closed', 'archived']), state) : undefined,
      sectionId: sectionId ? parse(zUuid, sectionId) : undefined,
    });
  }

  @Post() @Perm('quizzes.manage')
  create(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.create(a, parse(z.object(quizFields), body) as any); }

  @Get(':id') @Perm('quizzes.manage', 'quizzes.view')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.get(a, parse(zUuid, id)); }

  @Patch(':id') @Perm('quizzes.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const partial = z.object({
      subjectId: zUuid.optional(), sectionIds: quizFields.sectionIds.optional(), title: str(3, 120).optional(),
      instructions: z.preprocess(v => (v === '' ? null : v), str(1, 2000).nullable().optional()),
      opensAt: when.optional(), closesAt: when.optional(),
      timeLimitMin: z.preprocess(v => (v === '' ? null : v), z.coerce.number().int().min(1).max(300).nullable().optional()),
      maxAttempts: z.coerce.number().int().min(1).max(5).optional(), shuffleQuestions: z.boolean().optional(), shuffleOptions: z.boolean().optional(),
      releaseResults: z.enum(['after_submit', 'after_close']).optional(), showAnswers: z.boolean().optional(),
    });
    const b = parse(partial, body);
    if (b.sectionIds) b.sectionIds = [...new Set(b.sectionIds)].sort();
    return this.svc.update(a, parse(zUuid, id), b as any);
  }

  @Post(':id/questions') @Perm('quizzes.manage')
  addQuestion(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.addQuestion(a, parse(zUuid, id), parse(question, body) as any); }

  @Patch(':id/questions/:qid') @Perm('quizzes.manage')
  editQuestion(@Auth() a: AuthCtx, @Param('id') id: string, @Param('qid') qid: string, @Body() body: unknown) {
    return this.svc.editQuestion(a, parse(zUuid, id), parse(zUuid, qid), parse(question, body) as any);
  }

  @Post(':id/questions/:qid/remove') @Perm('quizzes.manage') @HttpCode(200)
  removeQuestion(@Auth() a: AuthCtx, @Param('id') id: string, @Param('qid') qid: string) { return this.svc.removeQuestion(a, parse(zUuid, id), parse(zUuid, qid)); }

  @Put(':id/questions/order') @Perm('quizzes.manage')
  reorder(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.reorder(a, parse(zUuid, id), parse(z.object({ ids: z.array(zUuid).min(1).max(100) }), body).ids);
  }

  @Post(':id/publish') @Perm('quizzes.manage') @HttpCode(200)
  publish(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.publish(a, parse(zUuid, id)); }

  @Post(':id/unpublish') @Perm('quizzes.manage') @HttpCode(200)
  unpublish(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.unpublish(a, parse(zUuid, id)); }

  @Post(':id/close') @Perm('quizzes.manage') @HttpCode(200)
  close(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.close(a, parse(zUuid, id)); }

  @Post(':id/archive') @Perm('quizzes.manage') @HttpCode(200)
  archive(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.archive(a, parse(zUuid, id)); }

  @Post(':id/duplicate') @Perm('quizzes.manage') @HttpCode(200)
  duplicate(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.duplicate(a, parse(zUuid, id)); }

  @Get(':id/results') @Perm('quizzes.manage', 'quizzes.view')
  results(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.results(a, parse(zUuid, id)); }
}
