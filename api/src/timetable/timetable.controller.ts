import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { TimetableService } from './timetable.service';
import { SubstitutionsService } from './substitutions.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const viewQuery = z.object({ staffId: opt(zUuid), sectionId: opt(zUuid), studentId: opt(zUuid), date: opt(zDate), view: z.enum(['day', 'week']).optional(), format: z.enum(['json', 'pdf']).optional() });

const sendPdf = (res: Response, name: string, buf: Buffer) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
  res.send(buf);
};

@Controller()
export class TimetableController {
  constructor(private readonly tt: TimetableService, private readonly subs: SubstitutionsService) {}

  // Periods (bell schedule)
  @Get('periods') @Perm('timetable.view', 'timetable.manage')
  periods(@Auth() a: AuthCtx, @Query('campusId') campusId: string) { return this.tt.listPeriods(a, parse(zUuid, campusId)); }

  @Put('periods') @Perm('timetable.manage')
  setPeriods(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.tt.setPeriods(a, parse(z.object({
      campusId: zUuid, days: z.array(z.number().int().min(1).max(7)).min(1),
      periods: z.array(z.object({ periodNo: z.number().int().min(0).max(15), startsAt: time, endsAt: time })).min(1).max(16),
    }), body));
  }

  // Versions and editing
  @Get('timetable-versions') @Perm('timetable.manage')
  versions(@Auth() a: AuthCtx, @Query('campusId') campusId?: string) { return this.tt.listVersions(a, parse(opt(zUuid), campusId)); }

  @Post('timetable-versions') @Perm('timetable.manage')
  createVersion(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.tt.createVersion(a, parse(z.object({ campusId: zUuid, effectiveFrom: zDate, copyFromVersionId: opt(zUuid) }), body));
  }

  @Get('timetable-versions/:id') @Perm('timetable.manage')
  version(@Auth() a: AuthCtx, @Param('id') id: string) { return this.tt.getVersion(a, parse(zUuid, id)); }

  @Put('timetable-versions/:id/entries') @Perm('timetable.manage')
  entries(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.tt.setEntries(a, parse(zUuid, id), parse(z.object({
      set: z.array(z.object({ periodId: zUuid, sectionId: zUuid, subjectId: zUuid, staffId: zUuid, room: opt(z.string().trim().max(20)) })).max(500).default([]),
      clear: z.array(z.object({ periodId: zUuid, sectionId: zUuid })).max(500).default([]),
    }), body));
  }

  @Post('timetable-versions/:id/publish') @Perm('timetable.manage') @HttpCode(200)
  publish(@Auth() a: AuthCtx, @Param('id') id: string) { return this.tt.publish(a, parse(zUuid, id)); }

  @Delete('timetable-versions/:id') @Perm('timetable.manage') @HttpCode(204)
  async deleteDraft(@Auth() a: AuthCtx, @Param('id') id: string) { await this.tt.deleteDraft(a, parse(zUuid, id)); }

  // Break duty roster (weekly)
  @Get('break-duties') @Perm('timetable.manage')
  duties(@Auth() a: AuthCtx, @Query('campusId') campusId: string) { return this.tt.listDuties(a, parse(zUuid, campusId)); }

  @Post('break-duties') @Perm('timetable.manage')
  addDuty(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.tt.addDuty(a, parse(z.object({
      campusId: zUuid, dayOfWeek: z.number().int().min(1).max(7), afterPeriod: z.number().int().min(0).max(15), staffId: zUuid,
      area: z.string().trim().min(1, 'Say where the duty is').max(60), note: opt(z.string().trim().max(200)),
    }), body));
  }

  @Delete('break-duties/:id') @Perm('timetable.manage') @HttpCode(204)
  async removeDuty(@Auth() a: AuthCtx, @Param('id') id: string) { await this.tt.removeDuty(a, parse(zUuid, id)); }

  // Views (JSON or PDF)
  @Get('timetable') @Perm('timetable.view')
  async view(@Auth() a: AuthCtx, @Query() qs: Record<string, string>, @Res({ passthrough: true }) res: Response) {
    const f = parse(viewQuery, qs);
    if (f.format === 'pdf') return sendPdf(res, 'timetable', await this.tt.pdf(a, f));
    return this.tt.view(a, f);
  }

  @Get('teachers/:id/timetable') @Perm('timetable.view')
  async teacher(@Auth() a: AuthCtx, @Param('id') id: string, @Query() qs: Record<string, string>, @Res({ passthrough: true }) res: Response) {
    const f = { ...parse(viewQuery, qs), staffId: parse(zUuid, id) };
    if (f.format === 'pdf') return sendPdf(res, 'teacher-timetable', await this.tt.pdf(a, f));
    return this.tt.view(a, f);
  }

  @Get('sections/:id/timetable') @Perm('timetable.view')
  async section(@Auth() a: AuthCtx, @Param('id') id: string, @Query() qs: Record<string, string>, @Res({ passthrough: true }) res: Response) {
    const f = { ...parse(viewQuery, qs), sectionId: parse(zUuid, id) };
    if (f.format === 'pdf') return sendPdf(res, 'section-timetable', await this.tt.pdf(a, f));
    return this.tt.view(a, f);
  }

  @Get('timetable/school.pdf') @Perm('timetable.manage')
  async schoolPdf(@Auth() a: AuthCtx, @Query() qs: Record<string, string>, @Res() res: Response) {
    const f = parse(z.object({ campusId: zUuid, date: opt(zDate) }), qs);
    sendPdf(res, 'school-timetable', await this.tt.schoolPdf(a, f.campusId, f.date));
  }

  // Substitutions
  @Get('substitutions/suggestions') @Perm('substitutions.manage')
  suggestions(@Auth() a: AuthCtx, @Query('date') date?: string) { return this.subs.forDate(a, parse(opt(zDate), date)); }

  @Post('substitutions/:id/approve') @Perm('substitutions.manage') @HttpCode(200)
  approve(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.subs.decide(a, parse(zUuid, id), parse(z.object({ outcome: z.enum(['substitute', 'merged', 'free_period', 'uncovered']), staffId: opt(zUuid) }), body));
  }

  @Post('substitutions/approve-all') @Perm('substitutions.manage') @HttpCode(200)
  approveAll(@Auth() a: AuthCtx, @Body() body: unknown) { return this.subs.approveAll(a, parse(z.object({ date: zDate }), body).date); }

  @Get('substitutions') @Perm('substitutions.manage', 'substitutions.view')
  history(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    return this.subs.history(a, parse(z.object({ from: zDate, to: zDate, staffId: opt(zUuid) }), qs));
  }
}
