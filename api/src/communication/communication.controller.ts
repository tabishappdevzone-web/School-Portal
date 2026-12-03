import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Errors } from '../common/errors';
import { todayIn } from '../common/util';
import { addDays } from '../common/academic-scope';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { NoticesService } from './notices.service';
import { MeetingsService } from './meetings.service';
import { MessagesService } from './messages.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const nul = <T extends z.ZodTypeAny>(s: T) => z.preprocess(v => (v === '' ? null : v), s.nullable().optional());
const dt = z.string().datetime({ offset: true, message: 'Use an ISO date-time' });
const audience = z.object({
  all: z.boolean().optional(),
  roles: z.array(z.enum(['parent', 'student', 'teacher', 'staff'])).max(4).optional(),
  classIds: z.array(zUuid).max(50).optional(), sectionIds: z.array(zUuid).max(100).optional(), userIds: z.array(zUuid).max(500).optional(),
});
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const sendIcs = (res: Response, name: string, body: string) => {
  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.ics"`);
  return body;
};

@Controller()
export class CommunicationController {
  constructor(private readonly notices: NoticesService, private readonly meetings: MeetingsService, private readonly messages: MessagesService) {}

  // --------------------------------------------------------------- notices
  @Post('notices') @Perm('notices.create')
  createNotice(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.notices.createNotice(a, parse(z.object({
      title: z.string().trim().min(3).max(120), body: z.string().trim().min(1).max(5000), audience,
      publishAt: nul(dt), category: z.enum(['general', 'holiday', 'event', 'exam', 'urgent']).optional(), attachmentId: nul(zUuid),
    }), body));
  }

  @Patch('notices/:id') @Perm('notices.create')
  updateNotice(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.notices.updateNotice(a, parse(zUuid, id), parse(z.object({
      title: z.string().trim().min(3).max(120).optional(), body: z.string().trim().min(1).max(5000).optional(),
      action: z.enum(['cancel', 'archive']).optional(), reason: opt(z.string().max(300)),
    }), body));
  }

  @Get('notices') @Perm('notices.view', 'notices.create')
  board(@Auth() a: AuthCtx, @Query('manage') manage?: string) { return this.notices.board(a, { manage: manage === 'true' }); }

  @Post('notices/:id/read') @Perm('notices.view', 'notices.create') @HttpCode(204)
  async read(@Auth() a: AuthCtx, @Param('id') id: string) { await this.notices.markNoticeRead(a, parse(zUuid, id)); }

  @Post('audience/preview') @Perm('notices.create', 'announcements.manage') @HttpCode(200)
  preview(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ audience, for: z.enum(['notice', 'announcement']).default('notice') }), body);
    return this.notices.audiencePreview(a, b.audience, b.for === 'announcement' ? 'announcements.manage' : 'notices.create');
  }

  // --------------------------------------------------------- announcements
  @Post('announcements') @Perm('announcements.manage')
  createAnnouncement(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.notices.createAnnouncement(a, parse(z.object({
      title: z.string().trim().min(3).max(80), message: z.string().trim().min(1).max(1000), priority: z.enum(['urgent', 'important']),
      audience, startsAt: dt, endsAt: dt, linkUrl: nul(z.string().url().startsWith('https://', 'Links must start with https://')), attachmentId: nul(zUuid),
    }), body));
  }

  @Get('announcements') @Perm('announcements.manage')
  announcements(@Auth() a: AuthCtx) { return this.notices.listAnnouncements(a); }

  @Get('announcements/active')
  active(@Auth() a: AuthCtx) { return this.notices.activeForMe(a); }

  @Post('announcements/:id/ack') @HttpCode(200)
  ack(@Auth() a: AuthCtx, @Param('id') id: string) { return this.notices.acknowledge(a, parse(zUuid, id)); }

  @Get('announcements/:id/acknowledgements') @Perm('announcements.manage')
  async acks(@Auth() a: AuthCtx, @Param('id') id: string, @Query('format') format: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="announcement-acknowledgements.csv"');
      return this.notices.acknowledgements(a, parse(zUuid, id), 'csv');
    }
    return this.notices.acknowledgements(a, parse(zUuid, id));
  }

  @Post('announcements/:id/remind') @Perm('announcements.manage') @HttpCode(200)
  remind(@Auth() a: AuthCtx, @Param('id') id: string) { return this.notices.remind(a, parse(zUuid, id)); }

  @Post('announcements/:id/withdraw') @Perm('announcements.manage') @HttpCode(200)
  withdraw(@Auth() a: AuthCtx, @Param('id') id: string) { return this.notices.withdraw(a, parse(zUuid, id)); }

  // -------------------------------------------------------------- calendar
  @Get('calendar') @Perm('notices.view', 'notices.create')
  calendar(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({ from: zDate.default(today.slice(0, 8) + '01'), to: zDate.default(addDays(today, 40)) }), qs);
    return this.notices.calendar(a, f.from, f.to);
  }

  @Post('calendar-events') @Perm('notices.create')
  createEvent(@Auth() a: AuthCtx, @Body() body: unknown) {
    if (a.perms['notices.create'] !== 'school') throw Errors.forbidden('Only the office adds school calendar events.');
    return this.notices.createEvent(a, parse(z.object({
      title: z.string().trim().min(3).max(120), kind: z.enum(['event', 'ptm', 'exam', 'other']).default('event'),
      startsOn: zDate, endsOn: zDate, details: nul(z.string().max(1000)), campusId: nul(zUuid), notify: z.boolean().optional(),
    }), body));
  }

  @Delete('calendar-events/:id') @Perm('notices.create') @HttpCode(204)
  async deleteEvent(@Auth() a: AuthCtx, @Param('id') id: string) { await this.notices.deleteEvent(a, parse(zUuid, id)); }

  // -------------------------------------------------------------- meetings
  @Post('meetings') @Perm('meetings.manage')
  createMeeting(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.meetings.createMeeting(a, parse(z.object({
      title: z.string().trim().min(3).max(120), purpose: z.string().trim().min(3).max(1000), startsAt: dt,
      durationMinutes: z.number().int().min(10).max(240).default(30), mode: z.enum(['in_person', 'online']), venue: nul(z.string().trim().max(200)),
      guardianIds: z.array(zUuid).max(500).optional(), studentIds: z.array(zUuid).max(500).optional(),
      sectionId: nul(zUuid), classId: nul(zUuid), relatedStudentId: nul(zUuid),
    }), body));
  }

  @Get('meetings') @Perm('meetings.manage', 'meetings.view')
  listMeetings(@Auth() a: AuthCtx, @Query('when') when?: string) {
    return this.meetings.listMeetings(a, { when: when === 'past' ? 'past' : 'upcoming' });
  }

  @Get('meetings/:id') @Perm('meetings.manage')
  meeting(@Auth() a: AuthCtx, @Param('id') id: string) { return this.meetings.meetingDetail(a, parse(zUuid, id)); }

  @Patch('meetings/:id') @Perm('meetings.manage')
  updateMeeting(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.meetings.updateMeeting(a, parse(zUuid, id), parse(z.object({
      startsAt: opt(dt), durationMinutes: z.number().int().min(10).max(240).optional(), venue: opt(z.string().trim().max(200)),
      cancel: z.boolean().optional(), reason: opt(z.string().trim().max(300)),
      notesStaff: nul(z.string().max(2000)), notesShared: nul(z.string().max(2000)), held: z.boolean().optional(),
    }), body));
  }

  @Post('meetings/:id/responses') @Perm('meetings.view') @HttpCode(200)
  respond(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.meetings.respond(a, parse(zUuid, id), parse(z.object({ response: z.enum(['attend', 'cannot', 'other_time']), note: nul(z.string().trim().max(300)) }), body));
  }

  @Get('meetings/:id/ics') @Perm('meetings.manage', 'meetings.view')
  async meetingIcs(@Auth() a: AuthCtx, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    return sendIcs(res, 'meeting', await this.meetings.meetingIcs(a, parse(zUuid, id)));
  }

  // ---------------------------------------------------------- appointments
  @Put('appointments/availability') @Perm('appointments.manage')
  setAvailability(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.meetings.setAvailability(a, parse(z.object({
      rules: z.array(z.object({ dayOfWeek: z.number().int().min(1).max(7), startTime: time, endTime: time,
        slotMinutes: z.union([z.literal(10), z.literal(15), z.literal(20), z.literal(30), z.literal(45), z.literal(60)]).default(15),
        maxPerDay: z.number().int().min(1).max(40).nullable().optional() })).max(14),
      blockedDates: z.array(zDate).max(60).optional(),
    }), body));
  }

  @Get('appointments/availability') @Perm('appointments.manage')
  availability(@Auth() a: AuthCtx) { return this.meetings.getAvailability(a); }

  @Get('appointments/hosts') @Perm('appointments.book', 'appointments.manage')
  hosts(@Auth() a: AuthCtx) { return this.meetings.hosts(a); }

  @Get('appointments/slots') @Perm('appointments.book', 'appointments.manage')
  slots(@Auth() a: AuthCtx, @Query('hostId') hostId: string) { return this.meetings.freeSlots(a, parse(zUuid, hostId)); }

  @Post('appointments') @Perm('appointments.book')
  request(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.meetings.requestAppointment(a, parse(z.object({
      slotId: zUuid, studentId: zUuid, purposeCategory: z.enum(['academic', 'behaviour', 'fees', 'admission', 'other']),
      purposeText: z.string().trim().min(10, 'At least 10 characters').max(500), mode: z.enum(['in_person', 'online']),
    }), body));
  }

  @Get('appointments') @Perm('appointments.book', 'appointments.manage')
  appointments(@Auth() a: AuthCtx, @Query('status') s?: string) { return this.meetings.listAppointments(a, { status: s }); }

  @Post('appointments/:id/decision') @Perm('appointments.manage') @HttpCode(200)
  decide(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.meetings.decide(a, parse(zUuid, id), parse(z.object({
      action: z.enum(['approve', 'reject', 'reschedule', 'attended', 'no_show']), reason: opt(z.string().trim().max(300)), proposedSlotId: opt(zUuid),
    }), body));
  }

  @Post('appointments/:id/reschedule-response') @Perm('appointments.book') @HttpCode(200)
  reschedule(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.meetings.rescheduleResponse(a, parse(zUuid, id), parse(z.object({ accept: z.boolean() }), body).accept);
  }

  @Post('appointments/:id/cancel') @Perm('appointments.book') @HttpCode(200)
  cancelAppointment(@Auth() a: AuthCtx, @Param('id') id: string) { return this.meetings.cancel(a, parse(zUuid, id)); }

  @Get('appointments/:id/ics') @Perm('appointments.book', 'appointments.manage')
  async apptIcs(@Auth() a: AuthCtx, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    return sendIcs(res, 'appointment', await this.meetings.appointmentIcs(a, parse(zUuid, id)));
  }

  // ---------------------------------------------------------- messages
  @Get('conversations') @Perm('messages.use')
  conversations(@Auth() a: AuthCtx) { return this.messages.list(a); }

  @Get('conversations/contacts') @Perm('messages.use')
  contacts(@Auth() a: AuthCtx) { return this.messages.contacts(a); }

  @Post('conversations') @Perm('messages.use')
  startConversation(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.messages.start(a, parse(z.object({
      kind: z.enum(['guardian_teacher', 'guardian_office']), studentId: zUuid, otherUserId: opt(zUuid),
      subject: z.string().trim().min(3).max(120), body: z.string().trim().min(1).max(4000),
    }), body));
  }

  @Get('conversations/:id/messages') @Perm('messages.use')
  thread(@Auth() a: AuthCtx, @Param('id') id: string) { return this.messages.messages(a, parse(zUuid, id)); }

  @Post('conversations/:id/messages') @Perm('messages.use')
  send(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.messages.send(a, parse(zUuid, id), parse(z.object({ body: opt(z.string().trim().max(4000)), fileId: opt(zUuid) }), body));
  }

  // ---------------------------------------------------------- complaints
  @Post('complaints') @Perm('complaints.raise', 'complaints.manage')
  raise(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.messages.raise(a, parse(z.object({
      category: z.enum(['academic', 'transport', 'fees', 'facilities', 'behaviour', 'staff', 'other']), subject: z.string().trim().min(3).max(120),
      description: z.string().trim().min(10, 'At least 10 characters').max(2000), priority: z.enum(['low', 'normal', 'high']).optional(), studentId: nul(zUuid),
    }), body));
  }

  @Get('complaints') @Perm('complaints.raise', 'complaints.manage')
  complaints(@Auth() a: AuthCtx, @Query('status') s?: string) { return this.messages.complaints(a, { status: s }); }

  @Patch('complaints/:id') @Perm('complaints.raise', 'complaints.manage')
  updateComplaint(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.messages.updateComplaint(a, parse(zUuid, id), parse(z.object({
      status: z.enum(['open', 'assigned', 'resolved', 'closed']).optional(), assignedTo: nul(zUuid),
      resolution: opt(z.string().trim().max(2000)), note: opt(z.string().trim().max(1000)),
    }), body));
  }
}
