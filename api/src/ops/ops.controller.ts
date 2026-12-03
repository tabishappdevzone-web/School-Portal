import { Controller, Get, Headers, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { emptyToUndef, parse, zUuid } from '../common/validate';
import { Auth, AuthCtx, MaybeAuth, OptionalAuth, Perm, Public } from '../auth/auth.context';
import { Errors } from '../common/errors';
import { config } from '../config';
import { OpsService } from './ops.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());

@Controller()
export class OpsController {
  constructor(private readonly ops: OpsService) {}

  /** Readiness for load balancers / orchestrators: 200 when the database, migrations and storage are OK. */
  @Public() @Get('health/ready')
  async ready(@Res() res: Response) {
    const r = await this.ops.readiness();
    res.status(r.status === 'ready' ? 200 : 503).json(r);
  }

  /** Prometheus scrape endpoint: Bearer METRICS_TOKEN, or a signed-in platform operator. */
  @OptionalAuth() @Get('metrics')
  async metrics(@MaybeAuth() a: AuthCtx | null, @Headers('authorization') auth: string | undefined, @Res() res: Response) {
    const bearer = String(auth ?? '').replace(/^Bearer\s+/i, '');
    const tokenOk = !!config.metricsToken && bearer.length === config.metricsToken.length && crypto.timingSafeEqual(Buffer.from(bearer), Buffer.from(config.metricsToken));
    if (!tokenOk && !a?.perms['platform.ops']) throw Errors.forbidden();
    res.type('text/plain; version=0.0.4').send(await this.ops.prometheus());
  }

  @Get('platform/ops') @Perm('platform.ops')
  overview() { return this.ops.overview(); }

  @Get('platform/security-events') @Perm('platform.ops')
  platformEvents(@Query() qs: Record<string, string>) {
    const f = parse(z.object({ tenantId: opt(zUuid), kind: opt(z.string().max(30)), limit: z.coerce.number().int().min(1).max(500).default(100) }), qs);
    return this.ops.securityEvents(f);
  }

  /** The school's own security events (NFR-SEC-08). */
  @Get('security-events') @Perm('security.view')
  schoolEvents(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ kind: opt(z.string().max(30)), limit: z.coerce.number().int().min(1).max(500).default(200) }), qs);
    return this.ops.schoolSecurityEvents(a.tenantId, f.kind, f.limit);
  }
}
