import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { RetentionService } from './retention.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());

@Controller()
export class RetentionController {
  constructor(private readonly svc: RetentionService) {}

  @Get('retention') @Perm('retention.manage')
  overview(@Auth() a: AuthCtx) { return this.svc.overview(a); }

  /** Preview (dryRun) or run the retention schedule now; the monthly job does the same automatically. */
  @Post('retention/run') @Perm('retention.manage') @HttpCode(200)
  run(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.run(a.tenantId, parse(z.object({ dryRun: z.boolean().default(true) }), body ?? {}).dryRun, a.userId);
  }

  @Post('legal-holds') @Perm('retention.manage')
  hold(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.setHold(a, parse(z.object({
      category: z.string().min(2).max(40), entity: opt(z.enum(['student', 'guardian', 'conversation'])), entityId: opt(zUuid), reason: z.string().trim().min(5).max(300),
    }), body));
  }

  @Post('legal-holds/:id/release') @Perm('retention.manage') @HttpCode(200)
  release(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.releaseHold(a, parse(zUuid, id)); }

  @Get('students/:id/export') @Perm('retention.manage')
  async export(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    const data = await this.svc.exportStudent(a, parse(zUuid, id));
    res.setHeader('Content-Disposition', `attachment; filename="student-${data.profile.grNo}.json"`);
    res.type('application/json').send(JSON.stringify(data, null, 2));
  }
}
