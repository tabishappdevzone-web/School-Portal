import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { todayIn } from '../common/util';
import { addDays } from '../common/academic-scope';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { AttendanceService } from './attendance.service';
import { LeaveService } from './leave.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const status = z.enum(['present', 'absent', 'late', 'leave', 'half_day'], { message: 'Status must be one of present, absent, late, leave, half_day' });

@Controller()
export class AttendanceController {
  constructor(private readonly att: AttendanceService, private readonly leave: LeaveService) {}

  // ----------------------------------------------------- student attendance
  @Get('sections/:id/attendance/:date') @Perm('attendance.mark', 'attendance.view')
  sheet(@Auth() a: AuthCtx, @Param('id') id: string, @Param('date') date: string) {
    return this.att.sheet(a, parse(zUuid, id), parse(zDate, date));
  }

  @Put('sections/:id/attendance/:date') @Perm('attendance.mark')
  submit(@Auth() a: AuthCtx, @Param('id') id: string, @Param('date') date: string, @Body() body: unknown) {
    const raw = (body ?? {}) as any;
    // Accept the Appendix D.4 shape ({mode, exceptions}) as well as {mode, records}.
    const b = parse(z.object({
      mode: z.enum(['all_present_except', 'list']).default('list'),
      records: z.array(z.object({ enrolmentId: zUuid, status, remark: opt(z.string().trim().max(120)) })).max(200).default([]),
      source: z.enum(['web', 'app', 'offline_sync']).optional(),
      clientMarkedAt: z.string().datetime({ offset: true }).optional(), baseSubmitted: z.boolean().optional(),
    }), { ...raw, records: raw.records ?? raw.exceptions ?? [] });
    return this.att.submit(a, parse(zUuid, id), parse(zDate, date), b);
  }

  @Get('attendance/unmarked') @Perm('attendance.mark', 'attendance.view')
  unmarked(@Auth() a: AuthCtx, @Query('date') date?: string) { return this.att.unmarked(a, parse(opt(zDate), date)); }

  @Post('attendance/corrections') @Perm('attendance.mark')
  requestCorrection(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.att.requestCorrection(a, parse(z.object({ enrolmentId: zUuid, date: zDate, newStatus: status, reason: z.string().trim().min(3).max(300) }), body));
  }

  @Get('attendance/corrections') @Perm('attendance.approve', 'attendance.mark')
  corrections(@Auth() a: AuthCtx, @Query('status') s?: string) { return this.att.listCorrections(a, s || 'pending'); }

  @Post('attendance/corrections/:id/decision') @Perm('attendance.approve') @HttpCode(200)
  decideCorrection(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.att.decideCorrection(a, parse(zUuid, id), parse(z.object({ decision: z.enum(['approved', 'rejected']) }), body).decision);
  }

  @Get('attendance/reports') @Perm('attendance.view', 'staff_attendance.manage')
  async report(@Auth() a: AuthCtx, @Query() qs: Record<string, string>, @Res({ passthrough: true }) res: Response) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({
      kind: z.enum(['students', 'staff']).default('students'),
      scope: z.enum(['student', 'section', 'class', 'school']).default('section'),
      id: opt(zUuid), campusId: opt(zUuid), staffId: opt(zUuid),
      from: zDate.default(today.slice(0, 8) + '01'), to: zDate.default(today),
      format: z.enum(['json', 'pdf', 'csv', 'excel']).default('json'),
    }).refine(v => v.kind === 'staff' || v.scope === 'school' || v.id, { message: 'Choose the student, section or class', path: ['id'] })
      .refine(v => v.to >= v.from && v.to <= addDays(v.from, 370), { message: 'Choose a range of up to one year', path: ['to'] }), qs);
    const format = f.format === 'excel' ? 'csv' : f.format;
    if (f.kind === 'staff') {
      if (!a.perms['staff_attendance.manage']) return this.att.myStaffAttendance(a, f.from, f.to);
      const r: any = await this.att.staffReport(a, f, format === 'json' ? undefined : format);
      if (format === 'json') return r;
      return this.file(res, `staff-attendance-${f.from}`, r);
    }
    if (format === 'json') return this.att.report(a, f as any);
    return this.file(res, `attendance-${f.scope}-${f.from}`, await this.att.reportFile(a, f as any, format));
  }

  /** Sends the file directly (returning a Buffer would make Nest serialise it as JSON). */
  private file(res: Response, name: string, r: { body: Buffer | string; type: string; ext: string }) {
    res.setHeader('Content-Type', r.type);
    res.setHeader('Content-Disposition', `attachment; filename="${name}.${r.ext}"`);
    res.send(r.body);
  }

  // ------------------------------------------------------- staff attendance
  @Get('staff-attendance') @Perm('staff_attendance.manage')
  staffSheet(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ date: opt(zDate), campusId: opt(zUuid) }), qs);
    return this.att.staffSheet(a, f.date ?? todayIn(a.timezone), f.campusId);
  }

  @Put('staff-attendance') @Perm('staff_attendance.manage')
  markStaff(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.att.markStaff(a, parse(z.object({ date: zDate, records: z.array(z.object({ staffId: zUuid, status })).min(1).max(500) }), body));
  }

  @Post('staff-attendance') @Perm('staff_attendance.self', 'staff_attendance.manage') @HttpCode(200)
  checkIn(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.att.checkIn(a, parse(z.object({ latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(), out: z.boolean().optional() }), body));
  }

  @Get('staff-attendance/me') @Perm('staff_attendance.self', 'staff_attendance.manage')
  mine(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({ from: zDate.default(addDays(today, -30)), to: zDate.default(today) }), qs);
    return this.att.myStaffAttendance(a, f.from, f.to);
  }

  // ------------------------------------------------------------------ leave
  @Post('leave-applications') @Perm('leave.apply')
  apply(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.leave.apply(a, parse(z.object({
      applicantType: z.enum(['student', 'staff']).default('student'), studentId: opt(zUuid),
      fromDate: zDate, toDate: zDate, leaveType: z.enum(['sick', 'family', 'other']),
      reason: z.string().trim().min(3, 'At least 3 characters').max(500), attachmentId: opt(zUuid),
    }), body));
  }

  @Get('leave-applications') @Perm('leave.apply', 'leave.review')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ status: opt(z.enum(['pending', 'approved', 'not_approved', 'cancelled'])), studentId: opt(zUuid),
      mine: z.enum(['true', 'false']).optional().transform(v => v === 'true'), kind: opt(z.enum(['student', 'staff'])) }), qs);
    return this.leave.list(a, f);
  }

  @Post('leave-applications/:id/decision') @Perm('leave.review') @HttpCode(200)
  decide(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.leave.decide(a, parse(zUuid, id), parse(z.object({ decision: z.enum(['approved', 'not_approved']), remark: opt(z.string().trim().max(300)) }), body));
  }

  @Post('leave-applications/:id/cancel') @Perm('leave.apply', 'leave.review') @HttpCode(200)
  cancel(@Auth() a: AuthCtx, @Param('id') id: string) { return this.leave.cancel(a, parse(zUuid, id)); }
}
