import { securityEvent } from '../common/ops';
import { Body, Controller, Delete, Get, HttpCode, Logger, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm, Public } from '../auth/auth.context';
import { Errors } from '../common/errors';
import { config } from '../config';
import { rateLimit } from '../common/util';
import { IntegrationsService, KINDS } from './integrations.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const channel = z.enum(['whatsapp', 'sms', 'email', 'push']);

@Controller()
export class IntegrationsController {
  private readonly log = new Logger('MessagingWebhook');
  constructor(private readonly svc: IntegrationsService) {}

  // providers (Admin)
  @Get('integrations') @Perm('integrations.configure', 'messaging.reports')
  list(@Auth() a: AuthCtx) { return this.svc.list(a); }

  @Put('integrations/:kind') @Perm('integrations.configure')
  put(@Auth() a: AuthCtx, @Param('kind') kind: string, @Body() body: unknown) {
    return this.svc.put(a, parse(z.enum(KINDS), kind), parse(z.object({
      provider: z.string().min(2).max(30), enabled: z.boolean().default(true),
      publicConfig: z.record(z.string(), z.string().max(500)).default({}), secret: z.record(z.string(), z.string().max(4000)).optional(),
    }), body));
  }

  @Post('integrations/:kind/test') @Perm('integrations.configure') @HttpCode(200)
  test(@Auth() a: AuthCtx, @Param('kind') kind: string, @Body() body: unknown) {
    return this.svc.test(a, parse(channel, kind), parse(z.object({ to: z.string().trim().min(3).max(300) }), body).to);
  }

  @Put('integrations-settings/messaging') @Perm('integrations.configure')
  settings(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.settings(a, parse(z.object({ monthlyBudget: z.number().min(0).max(100_000_000).nullable() }), body));
  }

  // templates and event routing (FR-AUTO-06)
  @Get('message-templates') @Perm('integrations.configure', 'messaging.reports')
  templates(@Auth() a: AuthCtx) { return this.svc.templates(a); }

  @Put('message-templates') @Perm('integrations.configure')
  saveTemplate(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.saveTemplate(a, parse(z.object({
      eventCode: z.string().regex(/^[A-Z_]{2,40}$/), channel, language: z.enum(['en', 'ur']),
      body: z.string().trim().min(5).max(1000), providerTemplateName: opt(z.string().regex(/^[a-z0-9_]{2,60}$/, 'lowercase letters, digits and _')),
    }), body));
  }

  @Get('notification-events') @Perm('integrations.configure', 'messaging.reports')
  events(@Auth() a: AuthCtx) { return this.svc.events(a); }

  @Put('notification-events/:code') @Perm('integrations.configure')
  setEvent(@Auth() a: AuthCtx, @Param('code') code: string, @Body() body: unknown) {
    return this.svc.setEventChannels(a, code, parse(z.object({ channels: z.array(channel).min(1).max(4).nullable() }), body).channels);
  }

  // report and alerts (FR-WA-08/09)
  @Get('admin/messaging/report') @Perm('messaging.reports', 'integrations.configure')
  report(@Auth() a: AuthCtx, @Query('month') month?: string) {
    return this.svc.report(a, parse(z.string().regex(/^\d{4}-\d{2}$/).default(new Date().toISOString().slice(0, 7)), month || undefined));
  }

  @Get('admin/messaging/alerts') @Perm('messaging.reports', 'integrations.configure')
  alerts(@Auth() a: AuthCtx) { return this.svc.alerts(a); }

  @Post('admin/messaging/alerts/:id/ack') @Perm('integrations.configure', 'messaging.reports') @HttpCode(200)
  ack(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.ackAlert(a, parse(zUuid, id)); }

  // my preferences and devices (every signed-in user)
  @Get('me/notification-preferences')
  prefs(@Auth() a: AuthCtx) { return this.svc.preferences(a); }

  @Put('me/notification-preferences')
  setPrefs(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.setPreferences(a, parse(z.object({ muted: z.array(z.string().max(40)).max(50) }), body).muted);
  }

  @Post('devices/push-token') @HttpCode(200)
  register(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.registerDevice(a, parse(z.object({
      token: z.string().trim().min(10).max(500), platform: z.enum(['android', 'ios', 'web']),
      appVersion: opt(z.string().max(30)), deviceLabel: opt(z.string().max(80)),
    }), body));
  }

  @Delete('devices/push-token') @HttpCode(204)
  async unregister(@Auth() a: AuthCtx, @Body() body: unknown) {
    await this.svc.unregisterDevice(a, parse(z.object({ token: z.string().min(10).max(500) }), body).token);
  }

  @Get('devices/push')
  devices(@Auth() a: AuthCtx) { return this.svc.myDevices(a); }

  // provider callbacks (public, signature-verified) — /webhooks/messaging/{provider}?t=<school id>
  @Public() @Get('webhooks/messaging/:provider')
  async verify(@Param('provider') provider: string, @Query() qs: Record<string, string>, @Res() res: Response) {
    const challenge = await this.svc.verify(provider, parse(zUuid, qs.t), qs);
    res.type('text/plain').send(challenge);
  }

  @Public() @Post('webhooks/messaging/:provider') @HttpCode(200)
  async webhook(@Param('provider') provider: string, @Query('t') t: string, @Req() req: Request) {
    await rateLimit(`mwh:${req.ip}`, 600, 60);
    if (!Buffer.isBuffer(req.body)) throw Errors.badRequest('Expected the raw webhook body');
    try {
      return { received: true, ...(await this.svc.webhook(provider, parse(zUuid, t), req.body, req.headers as any, `${config.publicWebUrl}${req.originalUrl}`)) };
    } catch (e: any) {
      this.log.warn(`Rejected ${provider} webhook: ${e?.detail ?? e?.message}`);
      securityEvent({ kind: 'webhook_rejected', severity: 'warning', ip: req.ip, requestId: (req as any).requestId, detail: { provider, reason: e?.detail ?? e?.message, source: 'messaging' } });
      throw e;
    }
  }
}
