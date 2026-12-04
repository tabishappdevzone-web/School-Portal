import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zUuid } from '../common/validate';
import { Auth, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from './notifications.service';
import { SchedulerService } from './scheduler.service';
import { Db } from '../db/db.service';
import { Errors } from '../common/errors';

@Controller()
export class NotificationsController {
  constructor(private readonly n: NotificationsService, private readonly db: Db, private readonly scheduler: SchedulerService) {}

  /** My notification history (FR-POP-05). */
  @Get('notifications')
  inbox(@Auth() a: AuthCtx, @Query('limit') limit?: string) {
    return this.n.inbox(a.tenantId, a.userId, Math.min(Number(limit) || 50, 200));
  }

  @Post('notifications/read') @HttpCode(200)
  async read(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ id: z.preprocess(emptyToUndef, zUuid.optional()) }), body);
    return { updated: await this.n.markRead(a.tenantId, a.userId, b.id) };
  }

  /** Run a scheduled job now (Admin; used for support and testing). */
  @Post('admin/jobs/run') @HttpCode(200)
  async runJob(@Auth() a: AuthCtx, @Body() body: unknown) {
    if (!a.perms['school.configure']) throw Errors.forbidden();
    const b = parse(z.object({ job: z.enum(['absence_alerts', 'diary_check', 'fees_daily', 'dispatch', 'lectures', 'payments_verify', 'progress_reminders', 'retention', 'library_overdue', 'transport_daily', 'inventory_low']), date: z.preprocess(emptyToUndef, z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()) }), body);
    if (b.job === 'dispatch') return { dispatched: await this.n.dispatch(a.tenantId) };
    return this.scheduler.runTenant(a.tenantId, a.timezone, { job: b.job, date: b.date });
  }

  /** Delivery log per message and channel (Admin). */
  @Get('admin/notification-log')
  async log(@Auth() a: AuthCtx, @Query('event') event?: string) {
    if (!a.perms['school.configure'] && !a.perms['announcements.manage'] && !a.perms['messaging.reports']) throw Errors.forbidden();
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT j.id, j.event_code AS "event", j.status, j.created_at AS "createdAt", j.scheduled_at AS "scheduledAt", j.language,
              g.full_name AS "guardianName", u.full_name AS "userName", j.title,
              (SELECT json_agg(json_build_object('channel', at.channel, 'to', at.to_address, 'status', at.status, 'at', at.submitted_at, 'provider', at.provider,
                      'providerMessageId', at.provider_message_id, 'error', at.error_code, 'pricing', at.pricing_category, 'cost', at.cost_amount, 'attemptNo', at.attempt_no) ORDER BY at.submitted_at)
                 FROM notification_attempt at WHERE at.job_id = j.id) AS attempts
         FROM notification_job j LEFT JOIN guardian g ON g.id = j.recipient_guardian_id LEFT JOIN app_user u ON u.id = j.recipient_user_id
        WHERE j.recipient_guardian_id IS NOT NULL AND ($1::text IS NULL OR j.event_code = $1)
        ORDER BY j.created_at DESC LIMIT 200`, [event || null]));
  }
}
