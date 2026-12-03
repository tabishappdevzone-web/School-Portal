import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { todayIn } from '../common/util';
import { addDays } from '../common/academic-scope';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { DiaryService } from './diary.service';
import { PlannerService } from './planner.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const nul = <T extends z.ZodTypeAny>(s: T) => z.preprocess(v => (v === '' ? null : v), s.nullable().optional());
// Plain text with simple formatting; HTML tags are stripped (Appendix E.5 "no HTML" for titles)
const plain = (max: number) => z.string().transform(s => s.replace(/<[^>]*>/g, '').trim()).pipe(z.string().max(max));
const longText = nul(z.string().trim().max(1000));
const item = z.object({
  id: opt(zUuid), plannedDate: nul(zDate), topic: z.string().trim().min(1, 'Topic is required').max(200),
  objectives: longText, activities: longText, resources: longText, assessment: longText, homework: longText,
  coverage: z.enum(['planned', 'done', 'partly', 'not_done']).optional(), coverageNote: nul(z.string().trim().max(300)),
});

@Controller()
export class DiaryController {
  constructor(private readonly diary: DiaryService, private readonly planners: PlannerService) {}

  // ------------------------------------------------------------- diary
  @Post('diary-entries') @Perm('diary.write')
  create(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.diary.create(a, parse(z.object({
      sectionIds: z.array(zUuid).min(1, 'Choose at least one section').max(20),
      subjectId: nul(zUuid), entryDate: zDate,
      entryType: z.enum(['homework', 'classwork', 'activity', 'instruction', 'reminder']),
      title: plain(120).pipe(z.string().min(3, 'At least 3 characters')), details: nul(z.string().trim().max(2000)),
      dueOn: nul(zDate), allowSubmission: z.boolean().optional(), attachmentIds: z.array(zUuid).max(5).optional(),
      publish: z.enum(['now', 'schedule', 'draft']).default('now'), publishAt: nul(z.string().datetime({ offset: true })),
    }), body));
  }

  @Patch('diary-entries/:id') @Perm('diary.write')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.diary.update(a, parse(zUuid, id), parse(z.object({
      title: plain(120).pipe(z.string().min(3)).optional(), details: nul(z.string().trim().max(2000)), dueOn: nul(zDate),
      allowSubmission: z.boolean().optional(), action: z.enum(['publish', 'withdraw']).optional(),
    }), body));
  }

  @Get('sections/:id/diary') @Perm('diary.write', 'diary.view')
  sectionDiary(@Auth() a: AuthCtx, @Param('id') id: string, @Query('date') date?: string) {
    return this.diary.sectionDiary(a, parse(zUuid, id), parse(opt(zDate), date) ?? todayIn(a.timezone));
  }

  @Get('students/:id/diary') @Perm('diary.view')
  studentDiary(@Auth() a: AuthCtx, @Param('id') id: string, @Query('date') date?: string) {
    return this.diary.studentDiary(a, parse(zUuid, id), parse(opt(zDate), date) ?? todayIn(a.timezone));
  }

  @Post('students/:id/diary/seen') @Perm('diary.view') @HttpCode(200)
  seen(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ date: opt(zDate) }), body);
    return this.diary.markSeen(a, parse(zUuid, id), b.date ?? todayIn(a.timezone));
  }

  @Get('diary/completeness') @Perm('diary.view')
  completeness(@Auth() a: AuthCtx, @Query('date') date?: string) {
    return this.diary.completeness(a, parse(opt(zDate), date) ?? todayIn(a.timezone));
  }

  // ------------------------------------------------------------ homework
  @Get('students/:id/homework') @Perm('diary.view')
  homework(@Auth() a: AuthCtx, @Param('id') id: string, @Query('status') s?: string) {
    return this.diary.studentHomework(a, parse(zUuid, id), { status: parse(opt(z.enum(['pending', 'submitted', 'all'])), s) });
  }

  @Post('homework/:id/submissions') @Perm('homework.submit')
  submit(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.diary.submit(a, parse(zUuid, id), parse(z.object({ body: opt(z.string().trim().max(4000)), fileId: opt(zUuid) }), body));
  }

  @Get('homework/:id/submissions') @Perm('diary.write', 'diary.view')
  submissions(@Auth() a: AuthCtx, @Param('id') id: string) { return this.diary.submissions(a, parse(zUuid, id)); }

  @Patch('homework-submissions/:id') @Perm('diary.write')
  review(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.diary.review(a, parse(zUuid, id), parse(z.object({ checked: z.boolean(), grade: nul(z.string().trim().max(10)), feedback: nul(z.string().trim().max(500)) }), body));
  }

  // ------------------------------------------------------------ planners
  @Post('planners') @Perm('planner.write')
  createPlanner(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.planners.create(a, parse(z.object({
      periodType: z.enum(['daily', 'weekly', 'monthly']), sectionId: zUuid, subjectId: zUuid, date: zDate,
      copyFromId: opt(zUuid), items: z.array(item).max(60).optional(),
    }), body));
  }

  @Get('planners') @Perm('planner.write', 'planner.review')
  listPlanners(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    return this.planners.list(a, parse(z.object({
      view: z.enum(['mine', 'review']).default(a.perms['planner.review'] ? 'review' : 'mine'),
      from: zDate.default(addDays(today, -28)), to: zDate.default(addDays(today, 31)),
      staffId: opt(zUuid), sectionId: opt(zUuid), periodType: opt(z.enum(['daily', 'weekly', 'monthly'])),
    }), qs));
  }

  @Get('planners/:id') @Perm('planner.write', 'planner.review', 'substitutions.view')
  async getPlanner(@Auth() a: AuthCtx, @Param('id') id: string, @Query('format') format: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (format === 'pdf') {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="planner.pdf"');
      res.send(await this.planners.pdf(a, parse(zUuid, id)));
      return;
    }
    return this.planners.get(a, parse(zUuid, id));
  }

  @Patch('planners/:id') @Perm('planner.write')
  updatePlanner(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.planners.update(a, parse(zUuid, id), parse(z.object({ items: z.array(item).max(60) }), body));
  }

  @Post('planners/:id/submit') @Perm('planner.write') @HttpCode(200)
  submitPlanner(@Auth() a: AuthCtx, @Param('id') id: string) { return this.planners.submit(a, parse(zUuid, id)); }

  @Post('planners/:id/review') @Perm('planner.review') @HttpCode(200)
  reviewPlanner(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.planners.review(a, parse(zUuid, id), parse(z.object({ action: z.enum(['reviewed', 'returned']), comment: opt(z.string().trim().max(1000)) }), body));
  }

  @Post('planner-items/:id/publish-to-diary') @Perm('planner.write') @HttpCode(200)
  publishItem(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ entryType: z.enum(['classwork', 'homework']).optional() }), body);
    return this.planners.publishItem(a, parse(zUuid, id), b.entryType);
  }
}
