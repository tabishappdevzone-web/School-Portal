import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { ProgressService } from './progress.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const item = z.object({ code: z.string().regex(/^[a-z0-9_]{2,30}$/), label: z.string().trim().min(2).max(80) });

@Controller()
export class ProgressController {
  constructor(private readonly svc: ProgressService) {}

  @Get('progress-templates') @Perm('progress.review', 'progress.write')
  templates(@Auth() a: AuthCtx) { return this.svc.templates(a); }

  @Put('progress-templates/:code') @Perm('progress.review')
  saveTemplate(@Auth() a: AuthCtx, @Param('code') code: string, @Body() body: unknown) {
    return this.svc.saveTemplate(a, parse(z.string().regex(/^[A-Z0-9_]{3,30}$/), code), parse(z.object({
      name: z.string().trim().min(3).max(80), reportType: z.enum(['student', 'teacher_work']), active: z.boolean().default(true),
      config: z.object({ scale: z.array(z.string().trim().min(1).max(30)).max(6).optional(), skills: z.array(item).max(15).optional(),
        behaviour: z.array(item).max(10).optional(), subjectRemarks: z.boolean().optional(), fields: z.array(item).max(10).optional() }),
    }), body));
  }

  @Get('progress-periods') @Perm('progress.review', 'progress.write')
  periods(@Auth() a: AuthCtx, @Query('type') type?: string) { return this.svc.periods(a, parse(opt(z.enum(['student', 'teacher_work'])), type)); }

  @Post('progress-periods') @Perm('progress.review')
  createPeriod(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.createPeriod(a, parse(z.object({
      reportType: z.enum(['student', 'teacher_work']), label: z.string().trim().min(3).max(60), templateCode: z.string().min(3).max(30),
      startsOn: zDate, endsOn: zDate, deadline: zDate,
    }), body));
  }

  @Get('progress-periods/:id/tracker') @Perm('progress.review')
  tracker(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.tracker(a, parse(zUuid, id)); }

  @Get('progress-periods/:id/sheet') @Perm('progress.write', 'progress.review')
  sheet(@Auth() a: AuthCtx, @Param('id') id: string, @Query('sectionId') sectionId: string) { return this.svc.sheet(a, parse(zUuid, id), parse(zUuid, sectionId)); }

  @Put('progress-periods/:id/sheet') @Perm('progress.write')
  saveSheet(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ sectionId: zUuid, reports: z.array(z.object({ enrolmentId: zUuid, content: z.record(z.string(), z.any()) })).min(1).max(80) }), body);
    return this.svc.saveSheet(a, parse(zUuid, id), b.sectionId, b.reports);
  }

  @Get('progress-periods/:id/work-report') @Perm('progress.write', 'progress.review')
  workReport(@Auth() a: AuthCtx, @Param('id') id: string, @Query('staffId') staffId?: string) { return this.svc.myWorkReport(a, parse(zUuid, id), parse(opt(zUuid), staffId)); }

  @Put('progress-periods/:id/work-report') @Perm('progress.write')
  saveWork(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.saveWorkReport(a, parse(zUuid, id), parse(z.object({ fields: z.record(z.string(), z.string().max(1500)) }), body).fields);
  }

  @Post('progress-reports/submit') @Perm('progress.write') @HttpCode(200)
  submit(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.submit(a, parse(z.object({ ids: z.array(zUuid).min(1).max(80) }), body).ids); }

  @Get('progress-reports') @Perm('progress.review', 'progress.write')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    return this.svc.list(a, parse(z.object({ periodId: opt(zUuid), status: opt(z.enum(['draft', 'submitted', 'returned', 'approved'])), sectionId: opt(zUuid),
      type: opt(z.enum(['student', 'teacher_work'])) }), qs));
  }

  @Post('progress-reports/review') @Perm('progress.review') @HttpCode(200)
  review(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ ids: z.array(zUuid).min(1).max(200), action: z.enum(['approve', 'return']), comment: opt(z.string().trim().max(500)) }), body);
    return this.svc.review(a, b.ids, b.action, b.comment);
  }

  @Get('progress-reports/:id') @Perm('progress.view', 'progress.write', 'progress.review')
  detail(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.detail(a, parse(zUuid, id)); }

  @Post('progress-reports/:id/correct') @Perm('progress.review') @HttpCode(200)
  correct(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ content: z.record(z.string(), z.any()), reason: z.string().trim().min(5).max(300) }), body);
    return this.svc.correct(a, parse(zUuid, id), b.content, b.reason);
  }

  @Get('progress-reports/:id/pdf') @Perm('progress.view', 'progress.write', 'progress.review')
  async pdf(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    const buf = await this.svc.pdf(a, parse(zUuid, id));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="progress-report.pdf"');
    res.send(buf);
  }

  @Get('students/:id/progress-reports') @Perm('progress.view', 'progress.review')
  student(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.studentReports(a, parse(zUuid, id)); }
}
