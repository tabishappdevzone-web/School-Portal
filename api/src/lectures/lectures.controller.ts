import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm, Public } from '../auth/auth.context';
import { rateLimit, todayIn } from '../common/util';
import { addDays } from '../common/academic-scope';
import { config } from '../config';
import { LecturesService } from './lectures.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const localDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Use date and time, e.g. 2026-12-10T09:00');

@Controller()
export class LecturesController {
  constructor(private readonly svc: LecturesService) {}

  @Get('lectures') @Perm('lectures.view', 'lectures.schedule')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    return this.svc.list(a, parse(z.object({
      from: zDate.default(addDays(today, -7)), to: zDate.default(addDays(today, 21)), sectionId: opt(zUuid), studentId: opt(zUuid),
      status: opt(z.enum(['scheduled', 'live', 'completed', 'cancelled', 'not_held'])),
    }), qs));
  }

  @Post('lectures') @Perm('lectures.schedule', 'lectures.observe')
  create(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.create(a, parse(z.object({
      sectionId: zUuid, subjectId: zUuid, title: z.string().trim().min(3).max(120), description: opt(z.string().trim().max(1000)),
      startsAt: localDateTime, durationMin: z.number().int().min(10).max(240), repeatWeeks: z.number().int().min(0).max(15).default(0),
      record: z.boolean().default(false), force: z.boolean().default(false), hostStaffId: opt(zUuid),
    }), body));
  }

  @Patch('lectures/:id') @Perm('lectures.schedule', 'lectures.observe')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.update(a, parse(zUuid, id), parse(z.object({
      title: opt(z.string().trim().min(3).max(120)), startsAt: opt(localDateTime), durationMin: z.number().int().min(10).max(240).optional(),
      cancel: z.boolean().optional(), reason: opt(z.string().trim().max(300)), scope: z.enum(['one', 'series']).default('one'),
    }), body));
  }

  @Post('lectures/:id/join') @Perm('lectures.view', 'lectures.schedule') @HttpCode(200)
  join(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.join(a, parse(zUuid, id), parse(z.object({ audioOnly: z.boolean().default(false) }), body ?? {}).audioOnly);
  }

  @Post('lectures/:id/end') @Perm('lectures.schedule', 'lectures.observe') @HttpCode(200)
  end(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.end(a, parse(zUuid, id)); }

  @Get('lectures/:id/attendance') @Perm('lectures.schedule', 'lectures.observe')
  attendance(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.attendance(a, parse(zUuid, id)); }

  @Patch('lectures/:id/attendance') @Perm('lectures.schedule', 'lectures.observe')
  adjust(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.adjust(a, parse(zUuid, id), parse(z.object({
      items: z.array(z.object({ userId: zUuid, attendance: z.enum(['present', 'partial', 'absent']), reason: z.string().trim().min(3).max(200) })).min(1).max(200),
    }), body).items);
  }

  @Get('lectures/:id/recordings') @Perm('lectures.view', 'lectures.schedule')
  recordings(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.recordings(a, parse(zUuid, id)); }

  @Get('lecture-reports') @Perm('lectures.observe')
  report(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({ from: zDate.default(today.slice(0, 8) + '01'), to: zDate.default(today) }), qs);
    return this.svc.report(a, f.from, f.to);
  }

  // single-use join link (public; the token is the credential)
  @Public() @Get('lectures/go/:tenantId/:token')
  async go(@Param('tenantId') tenantId: string, @Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    await rateLimit(`lgo:${req.ip}`, 60, 60);
    try {
      res.redirect(302, await this.svc.go(parse(zUuid, tenantId), parse(z.string().min(20).max(64), token)));
    } catch (e: any) {
      res.redirect(302, `${config.publicWebUrl}/lectures?error=${encodeURIComponent(e?.detail ?? e?.message ?? 'Could not join')}`);
    }
  }

  // built-in practice room (dev video provider) — authorised by a per-user room key
  @Public() @Get('lecture-room/:id')
  room(@Param('id') id: string, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ t: zUuid, u: zUuid, k: z.string().length(64) }), qs);
    return this.svc.room(f.t, parse(zUuid, id), f.u, f.k);
  }

  @Public() @Post('lecture-room/:id/presence') @HttpCode(200)
  async presence(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    await rateLimit(`lroom:${req.ip}`, 600, 60);
    const f = parse(z.object({ t: zUuid, u: zUuid, k: z.string().length(64), event: z.enum(['heartbeat', 'leave']) }), body);
    return this.svc.presence(f.t, parse(zUuid, id), f.u, f.k, f.event);
  }

  @Public() @Post('lecture-room/:id/end') @HttpCode(200)
  roomEnd(@Param('id') id: string, @Body() body: unknown) {
    const f = parse(z.object({ t: zUuid, u: zUuid, k: z.string().length(64) }), body);
    return this.svc.roomEnd(f.t, parse(zUuid, id), f.u, f.k);
  }

  // BigBlueButton callbacks
  @Public() @Post('webhooks/video/bigbluebutton') @HttpCode(200)
  bbbAnalytics(@Query('t') t: string, @Headers('authorization') auth: string, @Req() req: Request) {
    const body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8') || '{}') : req.body;
    return this.svc.bbbAnalytics(parse(zUuid, t), auth, body);
  }

  @Public() @Get('webhooks/video/bigbluebutton/end')
  bbbEnd(@Query() qs: Record<string, string>) {
    const f = parse(z.object({ t: zUuid, l: zUuid, s: z.string().length(64) }), qs);
    return this.svc.bbbEnd(f.t, f.l, f.s);
  }
}
