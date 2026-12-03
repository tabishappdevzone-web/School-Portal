import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zEmail, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { SetupService } from './setup.service';

const name = (max = 80) => z.string().trim().min(1, 'Required').max(max);
const optUuid = z.preprocess(emptyToUndef, zUuid.optional());
const nullableUuid = z.preprocess(v => (v === '' ? null : v), zUuid.nullable().optional());
const isTimezone = (tz: string) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');

const settingsSchema = z.object({
  profile: z.object({ address: z.string().max(300), phone: z.string().max(40), email: z.union([zEmail, z.literal('')]), website: z.string().max(200), city: z.string().max(80) }).partial().optional(),
  branding: z.object({ logoFileId: zUuid.nullable(), letterheadText: z.string().max(300) }).partial().optional(),
  numbering: z.object({
    applicationPrefix: z.string().regex(/^[A-Z0-9]{2,6}$/, '2–6 capital letters or digits'),
    grPrefix: z.string().regex(/^[A-Z0-9]{1,6}$/, '1–6 capital letters or digits'),
    employeePrefix: z.string().regex(/^[A-Z0-9]{1,6}$/, '1–6 capital letters or digits'),
  }).partial().optional(),
  calendar: z.object({ workingDays: z.array(z.number().int().min(1).max(7)).min(1).max(7), schoolStart: time, schoolEnd: time }).partial().optional(),
  admissions: z.object({ open: z.boolean(), requireBform: z.boolean() }).partial().optional(),
  accounts: z.object({ phone: z.string().max(40), whatsapp: z.string().max(40), hours: z.string().max(80) }).partial().optional(),
}).strict();

@Controller()
export class SetupController {
  constructor(private readonly setup: SetupService) {}

  @Get('school/profile') @Perm('school.view', 'school.configure', 'dashboard.view')
  profile(@Auth() a: AuthCtx) { return this.setup.getProfile(a); }

  @Put('school/profile') @Perm('school.configure')
  updateProfile(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ name: name(120).optional(), timezone: z.string().max(64).refine(isTimezone, 'Unknown timezone').optional(), settings: settingsSchema.optional() }), body);
    return this.setup.updateProfile(a, b);
  }

  // campuses
  @Get('campuses') @Perm('school.view', 'school.configure')
  campuses(@Auth() a: AuthCtx, @Query('includeArchived') inc?: string) { return this.setup.listCampuses(a, inc === 'true'); }

  @Post('campuses') @Perm('school.configure')
  createCampus(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.createCampus(a, parse(z.object({
      name: name(), address: z.string().max(300).optional(),
      latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(),
      geofenceM: z.number().int().min(50).max(5000).optional(),
    }), body));
  }

  @Patch('campuses/:id') @Perm('school.configure')
  updateCampus(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.setup.updateCampus(a, parse(zUuid, id), parse(z.object({
      name: name().optional(), address: z.string().max(300).nullable().optional(),
      latitude: z.number().min(-90).max(90).nullable().optional(), longitude: z.number().min(-180).max(180).nullable().optional(),
      geofenceM: z.number().int().min(50).max(5000).nullable().optional(), archived: z.boolean().optional(),
    }), body));
  }

  // sessions
  @Get('sessions') @Perm('school.view', 'school.configure')
  sessions(@Auth() a: AuthCtx) { return this.setup.listSessions(a); }

  @Post('sessions') @Perm('school.configure')
  createSession(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.createSession(a, parse(z.object({ name: name(20), startsOn: zDate, endsOn: zDate, makeActive: z.boolean().optional() }), body));
  }

  @Patch('sessions/:id') @Perm('school.configure')
  updateSession(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.setup.updateSession(a, parse(zUuid, id), parse(z.object({ name: name(20).optional(), startsOn: zDate.optional(), endsOn: zDate.optional() }), body));
  }

  @Post('sessions/:id/activate') @Perm('school.configure') @HttpCode(200)
  activateSession(@Auth() a: AuthCtx, @Param('id') id: string) { return this.setup.activateSession(a, parse(zUuid, id)); }

  // classes
  @Get('classes') @Perm('school.view', 'school.configure')
  classes(@Auth() a: AuthCtx, @Query('campusId') campusId?: string) { return this.setup.listClasses(a, parse(optUuid, campusId)); }

  @Post('classes') @Perm('school.configure')
  createClass(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.createClass(a, parse(z.object({
      campusId: zUuid, name: name(40), sortOrder: z.number().int().min(0).max(100).optional(), admissionOpen: z.boolean().optional(),
      minAge: z.number().int().min(2).max(25).optional(), maxAge: z.number().int().min(2).max(25).optional(),
      studentLoginEnabled: z.boolean().optional(),
    }), body));
  }

  @Patch('classes/:id') @Perm('school.configure')
  updateClass(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.setup.updateClass(a, parse(zUuid, id), parse(z.object({
      name: name(40).optional(), sortOrder: z.number().int().min(0).max(100).optional(), admissionOpen: z.boolean().optional(),
      minAge: z.number().int().min(2).max(25).nullable().optional(), maxAge: z.number().int().min(2).max(25).nullable().optional(),
      studentLoginEnabled: z.boolean().optional(),
    }), body));
  }

  // sections
  @Get('sections') @Perm('school.view', 'school.configure')
  sections(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    return this.setup.listSections(a, parse(z.object({ sessionId: optUuid, classId: optUuid, campusId: optUuid }), qs));
  }

  @Post('sections') @Perm('school.configure')
  createSection(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.createSection(a, parse(z.object({ classId: zUuid, sessionId: zUuid, name: name(10), classTeacherId: nullableUuid }), body));
  }

  @Patch('sections/:id') @Perm('school.configure')
  updateSection(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.setup.updateSection(a, parse(zUuid, id), parse(z.object({ name: name(10).optional(), classTeacherId: nullableUuid }), body));
  }

  // subjects
  @Get('subjects') @Perm('school.view', 'school.configure')
  subjects(@Auth() a: AuthCtx) { return this.setup.listSubjects(a); }

  @Post('subjects') @Perm('school.configure')
  createSubject(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.createSubject(a, parse(z.object({
      code: z.string().trim().regex(/^[A-Za-z0-9-]{2,12}$/, '2–12 letters, digits or -'), name: name(60),
      kind: z.enum(['theory', 'practical', 'activity']).optional(),
    }), body));
  }

  @Patch('subjects/:id') @Perm('school.configure')
  updateSubject(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.setup.updateSubject(a, parse(zUuid, id), parse(z.object({
      code: z.string().trim().regex(/^[A-Za-z0-9-]{2,12}$/).optional(), name: name(60).optional(),
      kind: z.enum(['theory', 'practical', 'activity']).optional(),
    }), body));
  }

  // teacher assignments
  @Get('teacher-assignments') @Perm('school.view', 'school.configure')
  assignments(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    return this.setup.listAssignments(a, parse(z.object({ sectionId: optUuid, staffId: optUuid, includeEnded: z.enum(['true', 'false']).optional().transform(v => v === 'true') }), qs));
  }

  @Post('teacher-assignments') @Perm('school.configure')
  assign(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.assign(a, parse(z.object({ sectionId: zUuid, subjectId: zUuid, staffId: zUuid, validFrom: zDate.optional() }), body));
  }

  @Delete('teacher-assignments/:id') @Perm('school.configure')
  endAssignment(@Auth() a: AuthCtx, @Param('id') id: string) { return this.setup.endAssignment(a, parse(zUuid, id)); }

  // holidays
  @Get('holidays') @Perm('school.view', 'school.configure', 'dashboard.view')
  holidays(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ from: zDate.optional(), to: zDate.optional() }), qs);
    return this.setup.listHolidays(a, f.from, f.to);
  }

  @Post('holidays') @Perm('school.configure')
  createHoliday(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.setup.createHoliday(a, parse(z.object({ title: name(120), startsOn: zDate, endsOn: zDate, campusId: nullableUuid }), body));
  }

  @Delete('holidays/:id') @Perm('school.configure') @HttpCode(204)
  async deleteHoliday(@Auth() a: AuthCtx, @Param('id') id: string) { await this.setup.deleteHoliday(a, parse(zUuid, id)); }
}
