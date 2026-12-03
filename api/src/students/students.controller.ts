import { Body, Controller, Get, Param, Patch, Post, Put, Query, HttpCode } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zCnic, zDate, zEmail, zMobileIn, zPersonName, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { StudentsService } from './students.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const nul = <T extends z.ZodTypeAny>(s: T) => z.preprocess(v => (v === '' ? null : v), s.nullable().optional());
const zBform = z.string().regex(/^\d{5}-\d{7}-\d$/, 'Format 00000-0000000-0');
const relationship = z.enum(['father', 'mother', 'guardian', 'other']);
const emergency = z.array(z.object({ name: z.string().trim().min(2).max(80), relationship: z.string().max(40).optional(), phone: z.string().trim().min(7).max(20) })).max(5);

export const guardianSchema = z.object({
  fullName: zPersonName,
  relationship,
  mobile: zMobileIn,
  whatsappNo: opt(zMobileIn),
  email: opt(zEmail),
  cnicNo: opt(zCnic),
  preferredLanguage: z.enum(['en', 'ur']).optional(),
  receivesAlerts: z.boolean().optional(),
  messagingConsent: z.boolean().optional(),
});

export const studentCreateSchema = z.object({
  fullName: zPersonName,
  dateOfBirth: zDate,
  gender: z.enum(['male', 'female']),
  grNo: opt(z.string().trim().regex(/^[A-Za-z0-9/-]{1,20}$/, 'Up to 20 letters, digits, / or -')),
  sectionId: zUuid,
  rollNo: opt(z.string().trim().regex(/^[A-Za-z0-9-]{1,10}$/, 'Up to 10 letters or digits')),
  bformNo: opt(zBform),
  medicalNotes: opt(z.string().max(1000)),
  address: opt(z.string().max(300)),
  previousSchool: opt(z.string().max(120)),
  emergencyContacts: emergency.optional(),
  photoFileId: opt(zUuid),
  guardians: z.array(guardianSchema).min(1, 'Add at least one guardian').max(4),
});

@Controller()
export class StudentsController {
  constructor(private readonly students: StudentsService) {}

  @Get('students') @Perm('students.view')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    parse(z.object({ sectionId: opt(zUuid), classId: opt(zUuid), sessionId: opt(zUuid) }).passthrough(), qs);
    return this.students.list(a, qs);
  }

  @Get('students/:id') @Perm('students.view')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.students.get(a, parse(zUuid, id)); }

  @Post('students') @Perm('students.manage')
  create(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(studentCreateSchema, body);
    return this.students.create(a, { ...b, guardians: b.guardians.map(g => ({ ...g, consentSource: 'office' as const })) });
  }

  @Patch('students/:id') @Perm('students.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.students.update(a, parse(zUuid, id), parse(z.object({
      fullName: zPersonName.optional(), dateOfBirth: zDate.optional(), gender: z.enum(['male', 'female']).optional(),
      grNo: opt(z.string().trim().regex(/^[A-Za-z0-9/-]{1,20}$/)), bformNo: nul(zBform), medicalNotes: nul(z.string().max(1000)),
      address: nul(z.string().max(300)), previousSchool: nul(z.string().max(120)), emergencyContacts: emergency.optional(),
      photoFileId: nul(zUuid),
    }), body));
  }

  @Post('students/:id/guardians') @Perm('students.manage')
  addGuardian(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.students.addGuardian(a, parse(zUuid, id), parse(guardianSchema, body));
  }

  @Patch('students/:id/guardians/:guardianId') @Perm('students.manage')
  updateGuardian(@Auth() a: AuthCtx, @Param('id') id: string, @Param('guardianId') gid: string, @Body() body: unknown) {
    return this.students.updateGuardianLink(a, parse(zUuid, id), parse(zUuid, gid), parse(z.object({
      relationship: relationship.optional(), contactPriority: z.number().int().min(1).max(5).optional(),
      receivesAlerts: z.boolean().optional(), accessStatus: z.enum(['active', 'revoked']).optional(),
      fullName: zPersonName.optional(), whatsappNo: nul(zMobileIn), email: nul(zEmail), preferredLanguage: z.enum(['en', 'ur']).optional(),
    }), body));
  }

  @Post('students/:id/transfer') @Perm('students.manage') @HttpCode(200)
  transfer(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.students.transfer(a, parse(zUuid, id), parse(z.object({ sectionId: zUuid, effectiveDate: zDate, reason: z.string().trim().min(3).max(300) }), body));
  }

  @Post('students/:id/withdraw') @Perm('students.manage') @HttpCode(200)
  withdraw(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.students.withdraw(a, parse(zUuid, id), parse(z.object({ leftOn: zDate, reason: z.string().trim().min(3).max(300) }), body));
  }

  @Post('students/:id/re-enrol') @Perm('students.manage') @HttpCode(200)
  reenrol(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.students.reenrol(a, parse(zUuid, id), parse(z.object({ sectionId: zUuid, effectiveDate: zDate, reason: z.string().trim().min(3).max(300) }), body));
  }

  @Post('promotions/preview') @Perm('promotions.run') @HttpCode(200)
  promotionPreview(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.students.promotionPreview(a, parse(z.object({ fromSectionId: zUuid, toSectionId: nul(zUuid), graduate: z.boolean().optional() }), body));
  }

  @Post('promotions/commit') @Perm('promotions.run') @HttpCode(200)
  promotionCommit(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.students.promotionCommit(a, parse(z.object({
      fromSectionId: zUuid, toSectionId: nul(zUuid), graduate: z.boolean().optional(), excludeStudentIds: z.array(zUuid).optional(),
    }), body));
  }

  @Get('guardians/me/consents')
  consents(@Auth() a: AuthCtx) { return this.students.myConsents(a); }

  @Put('guardians/me/consents')
  setConsent(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.students.setMyConsent(a, parse(z.object({
      channel: z.enum(['whatsapp', 'sms', 'email']), status: z.enum(['opted_in', 'opted_out']), consentTextVersion: z.string().min(1).max(40),
    }), body));
  }
}
