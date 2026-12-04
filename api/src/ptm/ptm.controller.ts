import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { PtmService } from './ptm.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const dt = z.string().datetime({ offset: true, message: 'Use an ISO date-time' });
const event = z.object({
  title: str(3, 120), instructions: opt(str(1, 1000)), eventDate: zDate, startTime: time, endTime: time,
  slotMinutes: z.number().int().min(5).max(30).default(10), breakStart: opt(time), breakEnd: opt(time),
  mode: z.enum(['in_person', 'online']).default('in_person'), bookingOpensAt: opt(dt), bookingClosesAt: dt,
  sectionIds: z.array(zUuid).min(1, 'Choose at least one section').max(60),
});

/**
 * Parent-teacher meeting days (SRS 15 "advanced PTM"). The office plans the day; teachers run their slots;
 * guardians book one time with each of their child's teachers.
 */
@Controller('ptm')
export class PtmController {
  constructor(private readonly svc: PtmService) {}

  // ------------------------------------------------ days
  @Get('events') @Perm('ptm.manage', 'ptm.conduct', 'ptm.book')
  list(@Auth() a: AuthCtx) { return this.svc.list(a); }

  @Get('options') @Perm('ptm.manage')
  options(@Auth() a: AuthCtx) { return this.svc.options(a); }

  @Post('events') @Perm('ptm.manage')
  create(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.create(a, parse(event, body)); }

  @Get('events/:id') @Perm('ptm.manage', 'ptm.conduct', 'ptm.book')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.get(a, parse(zUuid, id)); }

  @Put('events/:id') @Perm('ptm.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.update(a, parse(zUuid, id), parse(event, body)); }

  @Post('events/:id/publish') @Perm('ptm.manage') @HttpCode(200)
  publish(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.publish(a, parse(zUuid, id)); }

  @Post('events/:id/cancel') @Perm('ptm.manage') @HttpCode(200)
  cancel(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.cancel(a, parse(zUuid, id), parse(z.object({ reason: str(3, 300) }), body).reason);
  }

  @Post('events/:id/teachers') @Perm('ptm.manage') @HttpCode(200)
  addTeacher(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.addTeacher(a, parse(zUuid, id), parse(z.object({ staffId: zUuid }), body).staffId);
  }

  @Post('events/:id/remind') @Perm('ptm.manage') @HttpCode(200)
  remind(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.remindUnbooked(a, parse(zUuid, id)); }

  @Get('events/:id/bookings') @Perm('ptm.manage')
  bookings(@Auth() a: AuthCtx, @Param('id') id: string, @Query('teacher') teacher?: string, @Query('q') search?: string) {
    return this.svc.bookings(a, parse(zUuid, id), { ptmTeacherId: teacher ? parse(zUuid, teacher) : undefined, search: search?.slice(0, 60) });
  }

  @Get('events/:id/students') @Perm('ptm.manage')
  students(@Auth() a: AuthCtx, @Param('id') id: string, @Query('q') search?: string) { return this.svc.students(a, parse(zUuid, id), search?.slice(0, 60)); }

  @Get('events/:id/students/:studentId') @Perm('ptm.manage')
  studentSlots(@Auth() a: AuthCtx, @Param('id') id: string, @Param('studentId') studentId: string) {
    return this.svc.studentSlots(a, parse(zUuid, id), parse(zUuid, studentId));
  }

  @Get('events/:id/report') @Perm('ptm.manage')
  async report(@Auth() a: AuthCtx, @Param('id') id: string, @Query('format') format: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="ptm-report.csv"');
      return this.svc.reportCsv(a, parse(zUuid, id));
    }
    return this.svc.report(a, parse(zUuid, id));
  }

  @Post('events/:id/bookings') @Perm('ptm.manage', 'ptm.book') @HttpCode(200)
  book(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.book(a, parse(zUuid, id), parse(z.object({ slotId: zUuid, studentId: zUuid, guardianId: opt(zUuid) }), body));
  }

  // ------------------------------------------------ teachers and slots
  @Patch('teachers/:id') @Perm('ptm.manage', 'ptm.conduct')
  updateTeacher(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.updateTeacher(a, parse(zUuid, id), parse(z.object({
      venue: opt(str(1, 200)), active: z.boolean().optional(), delayMinutes: z.number().int().min(0).max(120).optional(),
    }), body));
  }

  @Get('teachers/:id/schedule.pdf') @Perm('ptm.manage', 'ptm.conduct')
  async schedule(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    const buf = await this.svc.schedulePdf(a, parse(zUuid, id));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="ptm-schedule.pdf"');
    res.send(buf);
  }

  @Post('slots/:id/block') @Perm('ptm.manage', 'ptm.conduct') @HttpCode(200)
  block(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.blockSlot(a, parse(zUuid, id), parse(z.object({ blocked: z.boolean() }), body).blocked);
  }

  // ------------------------------------------------ bookings
  @Post('bookings/:id/cancel') @Perm('ptm.manage', 'ptm.book') @HttpCode(200)
  cancelBooking(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.cancelBooking(a, parse(zUuid, id), parse(z.object({ reason: opt(str(3, 300)) }), body ?? {}).reason);
  }

  @Post('bookings/:id/mark') @Perm('ptm.manage', 'ptm.conduct') @HttpCode(200)
  mark(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.mark(a, parse(zUuid, id), parse(z.object({ status: z.enum(['attended', 'no_show', 'booked']) }), body).status);
  }

  @Put('bookings/:id/notes') @Perm('ptm.manage', 'ptm.conduct')
  notes(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.notes(a, parse(zUuid, id), parse(z.object({ notesStaff: opt(str(1, 2000)), notesShared: opt(str(1, 2000)), actionPoints: opt(str(1, 1000)) }), body));
  }

  @Post('bookings/:id/feedback') @Perm('ptm.book') @HttpCode(200)
  feedback(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.feedback(a, parse(zUuid, id), parse(z.object({ rating: z.number().int().min(1).max(5), comment: opt(str(1, 1000)) }), body));
  }

  @Get('bookings/:id/ics') @Perm('ptm.manage', 'ptm.conduct', 'ptm.book')
  async ics(@Auth() a: AuthCtx, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ptm.ics"');
    return this.svc.bookingIcs(a, parse(zUuid, id));
  }
}
