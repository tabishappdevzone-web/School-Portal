import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { Errors } from '../common/errors';
import { RecordsService } from './records.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const text = (max: number) => z.string().trim().min(2).max(max);

function sendPdf(res: Response, name: string, body: Buffer) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
  res.send(body);
}

@Controller()
export class RecordsController {
  constructor(private readonly svc: RecordsService) {}

  // ------------------------------------------------ correction requests (FR-STU-06)
  /** Guardian (for a linked child or their own guardian record) or the student asks the office to correct a detail. */
  @Post('students/:id/corrections')
  submit(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.submitCorrection(a, parse(zUuid, id), parse(z.object({
      target: z.enum(['student', 'guardian']),
      field: z.enum(['full_name', 'date_of_birth', 'gender', 'email', 'whatsapp_no']),
      newValue: z.string().trim().min(1).max(254),
      reason: z.string().trim().min(5, 'Tell the school why this needs correcting').max(500),
      evidenceFileId: opt(zUuid),
    }), body));
  }

  /** Reviewers see every request; families see their own. */
  @Get('corrections')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    return this.svc.listCorrections(a, parse(z.object({
      status: opt(z.enum(['pending', 'approved', 'rejected', 'withdrawn'])), studentId: opt(zUuid),
    }), qs) as { status?: string; studentId?: string });
  }

  @Post('corrections/:id/withdraw') @HttpCode(200)
  withdraw(@Auth() a: AuthCtx, @Param('id') id: string) {
    return this.svc.withdrawCorrection(a, parse(zUuid, id));
  }

  @Post('corrections/:id/decision') @Perm('corrections.review') @HttpCode(200)
  decide(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.decideCorrection(a, parse(zUuid, id), parse(z.object({
      decision: z.enum(['approve', 'reject']), note: opt(z.string().trim().max(500)),
    }), body));
  }

  // ------------------------------------------------ certificates (FR-STU-05, FR-STU-09)
  @Get('certificates/settings') @Perm('certificates.issue', 'school.configure')
  settings(@Auth() a: AuthCtx) { return this.svc.settings(a); }

  @Put('certificates/settings') @Perm('school.configure')
  saveSettings(@Auth() a: AuthCtx, @Body() body: unknown) {
    const tpl = z.string().trim().min(20).max(3000);
    return this.svc.saveSettings(a, parse(z.object({
      templates: z.object({ leaving: tpl.optional(), character: tpl.optional(), bonafide: tpl.optional() }).optional(),
      signatories: z.array(z.object({ title: text(60), name: z.string().trim().max(80).default('') })).min(1).max(3).optional(),
    }), body));
  }

  @Get('students/:id/clearance') @Perm('certificates.issue', 'students.manage')
  clearance(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.clearance(a, parse(zUuid, id)); }

  @Get('students/:id/certificates') @Perm('certificates.issue', 'students.manage')
  certificates(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.listCertificates(a, parse(zUuid, id)); }

  @Post('students/:id/certificates') @Perm('certificates.issue')
  issue(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.issue(a, parse(zUuid, id), parse(z.object({
      kind: z.enum(['leaving', 'character', 'bonafide']),
      issuedOn: opt(zDate), conduct: opt(z.string().trim().max(60)), reasonForLeaving: opt(z.string().trim().max(200)),
      purpose: opt(z.string().trim().max(120)), remarks: opt(z.string().trim().max(300)), waiverReason: opt(z.string().trim().min(5).max(300)),
    }), body));
  }

  @Get('certificates/:id/pdf') @Perm('certificates.issue')
  async pdf(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    sendPdf(res, 'certificate', await this.svc.certificatePdf(a, parse(zUuid, id)));
  }

  @Post('certificates/:id/cancel') @Perm('certificates.issue') @HttpCode(200)
  cancel(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.cancel(a, parse(zUuid, id), parse(z.object({ reason: z.string().trim().min(5).max(300) }), body).reason);
  }

  // ------------------------------------------------ ID cards (FR-STU-04)
  @Get('id-cards') @Perm('certificates.issue')
  async idCards(@Auth() a: AuthCtx, @Query() qs: Record<string, string>, @Res() res: Response) {
    const f = parse(z.object({ studentId: opt(zUuid), sectionId: opt(zUuid) }), qs);
    if (!f.studentId && !f.sectionId) throw Errors.field('sectionId', 'Choose a section or a student');
    sendPdf(res, 'id-cards', await this.svc.idCards(a, { studentId: f.studentId ?? undefined, sectionId: f.sectionId ?? undefined }));
  }

  @Get('id/:token') @Perm('students.view')
  byCard(@Auth() a: AuthCtx, @Param('token') token: string) {
    return this.svc.byCard(a, parse(z.string().regex(/^[0-9a-f]{32}$/, 'Unknown card'), token));
  }
}
