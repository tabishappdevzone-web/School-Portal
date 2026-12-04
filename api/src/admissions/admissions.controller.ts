import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Errors } from '../common/errors';
import { emptyToUndef, parse, zDate, zEmail, zMobileIn, zPersonName, zPkMobileIn, zUuid } from '../common/validate';
import { requireIdempotencyKey } from '../common/util';
import { Auth, AuthCtx, MaybeAuth, OptionalAuth, Perm, Public } from '../auth/auth.context';
import { verifyPurpose } from '../auth/tokens';
import { AdmissionsService } from './admissions.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());

const applicationSchema = z.object({
  classId: zUuid,
  inquiryId: opt(zUuid),
  student: z.object({
    fullName: zPersonName,
    dateOfBirth: zDate,
    gender: z.enum(['male', 'female']),
    bformNo: opt(z.string().regex(/^\d{5}-\d{7}-\d$/, 'Format 00000-0000000-0')),
    previousSchool: opt(z.string().trim().max(120)),
  }),
  guardian: z.object({
    fullName: zPersonName,
    relationship: z.enum(['father', 'mother', 'guardian', 'other']),
    mobile: zPkMobileIn,
    email: opt(zEmail),
    messagingConsent: z.boolean({ message: 'Please answer the messaging consent question' }),
    otpToken: z.string().optional(),
  }),
  documents: z.array(z.object({ fileId: zUuid, docType: z.enum(['photo', 'bform', 'birth_certificate', 'last_result', 'other']) })).max(10).optional(),
  documentIds: z.array(zUuid).max(10).optional(),
});

@Controller()
export class AdmissionsController {
  constructor(private readonly admissions: AdmissionsService) {}

  @Public() @Get('public/schools/:code/admission-form')
  form(@Param('code') code: string) {
    return this.admissions.publicForm(parse(z.string().regex(/^[a-z0-9-]{3,32}$/i), code));
  }

  @Public() @Get('admissions/track')
  track(@Query() qs: Record<string, string>, @Req() req: Request) {
    const b = parse(z.object({ school: z.string().min(3).max(32), applicationNo: z.string().trim().min(5).max(30), mobile: zMobileIn }), qs);
    return this.admissions.track(b.school, b.applicationNo, b.mobile, req.ip || null);
  }

  /** Acknowledgement PDF for the family: same proof as tracking (application number + guardian mobile). */
  @Public() @Get('admissions/acknowledgement')
  async acknowledgement(@Query() qs: Record<string, string>, @Req() req: Request, @Res() res: Response) {
    const b = parse(z.object({ school: z.string().min(3).max(32), applicationNo: z.string().trim().min(5).max(30), mobile: zMobileIn }), qs);
    const pdf = await this.admissions.acknowledgement({ tenantCode: b.school, applicationNo: b.applicationNo, mobile: b.mobile, ip: req.ip || null });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="admission-${b.applicationNo}.pdf"`);
    res.send(pdf);
  }

  @Get('admissions/applications/:id/acknowledgement') @Perm('admissions.view')
  async staffAcknowledgement(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    const pdf = await this.admissions.acknowledgement({ a, id: parse(zUuid, id) });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="admission-acknowledgement.pdf"');
    res.send(pdf);
  }

  /** Public (with verified-mobile token) or admissions staff entering a walk-in application. */
  @OptionalAuth() @Post('admissions/applications')
  submit(@MaybeAuth() a: AuthCtx | null, @Headers('idempotency-key') idem: string, @Headers('x-otp-token') otpHeader: string | undefined,
    @Body() body: unknown, @Req() req: Request & { requestId?: string }) {
    const key = requireIdempotencyKey(idem);
    const b = parse(applicationSchema, body);
    const documents = [...(b.documents ?? []), ...(b.documentIds ?? []).map(fileId => ({ fileId, docType: 'other' as const }))];
    let tenantId: string, verifiedMobile: string | null = null;
    if (a) {
      if (!a.perms['admissions.manage']) throw Errors.forbidden();
      tenantId = a.tenantId;
    } else {
      const t = verifyPurpose<{ tid: string; mobile: string }>(otpHeader ?? b.guardian.otpToken, 'admission_otp');
      tenantId = t.tid;
      verifiedMobile = t.mobile;
    }
    const { otpToken: _drop, ...guardian } = b.guardian;
    return this.admissions.submit({ tenantId, staff: a, verifiedMobile, ip: req.ip || null, requestId: req.requestId! }, key,
      { classId: b.classId, inquiryId: b.inquiryId, student: b.student, guardian, documents });
  }

  @Get('admissions/applications') @Perm('admissions.view')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    parse(z.object({ classId: opt(zUuid) }).passthrough(), qs);
    return this.admissions.list(a, qs);
  }

  @Get('admissions/applications/:id') @Perm('admissions.view')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.admissions.get(a, parse(zUuid, id)); }

  @Post('admissions/applications/:id/decision') @Perm('admissions.manage', 'admissions.decide') @HttpCode(200)
  decide(@Auth() a: AuthCtx, @Param('id') id: string, @Headers('idempotency-key') idem: string, @Body() body: unknown) {
    const key = requireIdempotencyKey(idem);
    const b = parse(z.object({
      decision: z.enum(['under_review', 'request_info', 'schedule_test', 'waitlist', 'approve', 'reject', 'withdraw']),
      reason: opt(z.string().trim().max(500)),
      sectionId: opt(zUuid),
      testAt: opt(z.string().datetime({ offset: true, message: 'Use an ISO date-time' })),
      grNo: opt(z.string().trim().regex(/^[A-Za-z0-9/-]{1,20}$/, 'Up to 20 letters, digits, / or -')),
      rollNo: opt(z.string().trim().regex(/^[A-Za-z0-9-]{1,10}$/)),
    }), body);
    return this.admissions.decide(a, parse(zUuid, id), key, b);
  }

  @Get('admissions/inquiries') @Perm('admissions.view')
  inquiries(@Auth() a: AuthCtx) { return this.admissions.listInquiries(a); }

  @Post('admissions/inquiries') @Perm('admissions.manage')
  createInquiry(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.admissions.createInquiry(a, parse(z.object({
      source: z.enum(['walk_in', 'phone', 'web']), guardianName: zPersonName, mobile: zMobileIn,
      classWanted: opt(z.string().max(40)), notes: opt(z.string().max(500)),
    }), body));
  }

  @Get('admissions/funnel') @Perm('admissions.view')
  funnel(@Auth() a: AuthCtx) { return this.admissions.funnel(a); }
}
