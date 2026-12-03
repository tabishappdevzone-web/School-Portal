import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { ResultsService } from './results.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const nul = <T extends z.ZodTypeAny>(s: T) => z.preprocess(v => (v === '' ? null : v), s.nullable().optional());
const pdf = (res: Response, name: string, buf: Buffer) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
  res.send(buf);
};

@Controller()
export class ResultsController {
  constructor(private readonly results: ResultsService) {}

  // grading
  @Get('grading-bands') @Perm('exams.manage', 'results.publish', 'results.view')
  bands(@Auth() a: AuthCtx) { return this.results.bands(a); }

  @Put('grading-bands') @Perm('exams.manage')
  setBands(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ bands: z.array(z.object({ grade: z.string().trim().min(1).max(4), minPercent: z.number().min(0).max(100), maxPercent: z.number().min(0).max(100), isPass: z.boolean() })).min(1).max(15) }), body);
    return this.results.setBands(a, b.bands);
  }

  // exams
  @Get('exams') @Perm('exams.manage', 'marks.enter', 'results.publish', 'results.view')
  exams(@Auth() a: AuthCtx, @Query('sessionId') s?: string) { return this.results.listExams(a, parse(opt(zUuid), s)); }

  @Post('exams') @Perm('exams.manage')
  createExam(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.results.createExam(a, parse(z.object({
      sessionId: opt(zUuid), name: z.string().trim().min(2).max(80), examType: z.enum(['monthly', 'mid_term', 'final', 'other']),
      weightage: z.number().min(0).max(100).optional(), startsOn: nul(zDate), endsOn: nul(zDate),
    }), body));
  }

  @Patch('exams/:id') @Perm('exams.manage', 'results.publish')
  updateExam(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.results.updateExam(a, parse(zUuid, id), parse(z.object({
      name: z.string().trim().min(2).max(80).optional(), startsOn: nul(zDate), endsOn: nul(zDate), weightage: z.number().min(0).max(100).optional(),
      status: z.enum(['setup', 'marks_entry', 'review']).optional(),
    }), body));
  }

  @Get('exams/:id/subjects') @Perm('exams.manage', 'marks.enter', 'results.publish')
  subjects(@Auth() a: AuthCtx, @Param('id') id: string) { return this.results.examSubjects(a, parse(zUuid, id)); }

  @Post('exams/:id/subjects') @Perm('exams.manage')
  addSubjects(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.results.addSubjects(a, parse(zUuid, id), parse(z.object({
      classIds: z.array(zUuid).optional(), sectionIds: z.array(zUuid).optional(),
      subjects: z.array(z.object({ subjectId: zUuid, maxMarks: z.number().positive().max(1000), passMarks: z.number().min(0).max(1000), examDate: nul(zDate) })).min(1).max(20),
    }), body));
  }

  @Delete('exam-subjects/:id') @Perm('exams.manage') @HttpCode(204)
  async removeSubject(@Auth() a: AuthCtx, @Param('id') id: string) { await this.results.removeSubject(a, parse(zUuid, id)); }

  @Get('exams/:id/date-sheet') @Perm('results.view', 'exams.manage', 'marks.enter')
  dateSheet(@Auth() a: AuthCtx, @Param('id') id: string, @Query('sectionId') sectionId: string) { return this.results.dateSheet(a, parse(zUuid, id), parse(zUuid, sectionId)); }

  // marks
  @Get('exam-subjects/:id/marks') @Perm('marks.enter', 'results.publish', 'exams.manage')
  marks(@Auth() a: AuthCtx, @Param('id') id: string) { return this.results.marksSheet(a, parse(zUuid, id)); }

  @Put('exam-subjects/:id/marks') @Perm('marks.enter')
  saveMarks(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.results.saveMarks(a, parse(zUuid, id), parse(z.object({
      entries: z.array(z.object({
        enrolmentId: zUuid, obtained: z.number().min(0).max(1000).nullable(), attendance: z.enum(['present', 'absent', 'exempt']).default('present'),
        grace: z.number().min(0).max(100).optional(), remark: nul(z.string().trim().max(200)),
      })).max(200),
      submit: z.boolean().default(false),
    }), body));
  }

  @Post('exam-subjects/:id/return') @Perm('results.publish') @HttpCode(200)
  returnMarks(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.results.returnMarks(a, parse(zUuid, id), parse(z.object({ reason: z.string().trim().min(3).max(300) }), body).reason);
  }

  // review, publish, correct
  @Get('exams/:id/review') @Perm('results.publish', 'exams.manage')
  review(@Auth() a: AuthCtx, @Param('id') id: string, @Query('sectionId') sectionId?: string) { return this.results.review(a, parse(zUuid, id), parse(opt(zUuid), sectionId)); }

  @Post('exams/:id/publish') @Perm('results.publish') @HttpCode(200)
  publish(@Auth() a: AuthCtx, @Param('id') id: string) { return this.results.publish(a, parse(zUuid, id)); }

  @Post('exams/:id/republish') @Perm('results.publish') @HttpCode(200)
  republish(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.results.republish(a, parse(zUuid, id), parse(z.object({ reason: z.string().trim().min(5).max(300) }), body).reason);
  }

  @Get('exams/:id/results') @Perm('results.view', 'results.publish')
  examResults(@Auth() a: AuthCtx, @Param('id') id: string, @Query('sectionId') sectionId?: string) { return this.results.examResults(a, parse(zUuid, id), parse(opt(zUuid), sectionId)); }

  @Get('exams/:id/analytics') @Perm('results.view', 'results.publish')
  analytics(@Auth() a: AuthCtx, @Param('id') id: string) { return this.results.analytics(a, parse(zUuid, id)); }

  @Get('exams/:id/report-cards.pdf') @Perm('results.publish', 'results.view')
  async sectionCards(@Auth() a: AuthCtx, @Param('id') id: string, @Query('sectionId') sectionId: string, @Res() res: Response) {
    pdf(res, 'report-cards', await this.results.sectionReportCards(a, parse(zUuid, id), parse(zUuid, sectionId)));
  }

  @Get('exams/:id/admit-cards.pdf') @Perm('exams.manage')
  async admitCards(@Auth() a: AuthCtx, @Param('id') id: string, @Query('sectionId') sectionId: string, @Res() res: Response) {
    pdf(res, 'admit-cards', await this.results.admitCards(a, parse(zUuid, id), parse(zUuid, sectionId)));
  }

  // student / guardian
  @Get('students/:id/results') @Perm('results.view')
  studentResults(@Auth() a: AuthCtx, @Param('id') id: string) { return this.results.studentResults(a, parse(zUuid, id)); }

  @Get('students/:id/results/:examId') @Perm('results.view')
  studentResult(@Auth() a: AuthCtx, @Param('id') id: string, @Param('examId') examId: string) { return this.results.studentResult(a, parse(zUuid, id), parse(zUuid, examId)); }

  @Get('students/:id/results/:examId/report-card.pdf') @Perm('results.view')
  async reportCard(@Auth() a: AuthCtx, @Param('id') id: string, @Param('examId') examId: string, @Res() res: Response) {
    pdf(res, 'report-card', await this.results.reportCard(a, parse(zUuid, id), parse(zUuid, examId)));
  }

  // holds
  @Get('result-holds') @Perm('results.release', 'fees.manage')
  holds(@Auth() a: AuthCtx, @Query('status') s?: string) { return this.results.holds(a, (s as any) || 'active'); }

  @Post('result-holds/:id/release') @Perm('results.release') @HttpCode(200)
  release(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.results.releaseHold(a, parse(zUuid, id), parse(z.object({ reason: z.string().trim().min(5).max(300) }), body).reason);
  }
}
