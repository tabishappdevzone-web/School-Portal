import { Body, Controller, Get, Headers, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Errors } from '../common/errors';
import { parse, zUuid } from '../common/validate';
import { rateLimit } from '../common/util';
import { config } from '../config';
import { Auth, AuthCtx, MaybeAuth, OptionalAuth, Public } from '../auth/auth.context';
import { verifyPurpose } from '../auth/tokens';
import { ALLOWED_MIME, FilesService } from './files.service';

@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  /** Start an upload. Signed-in users, or the public admission form with its verified-mobile token (X-Otp-Token). */
  @Post() @OptionalAuth()
  async start(@MaybeAuth() a: AuthCtx | null, @Headers('x-otp-token') otpToken: string | undefined, @Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({
      fileName: z.string().trim().min(1).max(200),
      mimeType: z.enum(ALLOWED_MIME, { message: 'Only PDF, JPG, PNG or DOCX files are allowed' }),
      sizeBytes: z.number().int().positive().max(config.uploadMaxBytes, 'Files must be 10 MB or smaller'),
    }), body);
    if (a) return this.files.startUpload(a.tenantId, a.userId, b);
    if (!otpToken) throw Errors.unauthenticated();
    await rateLimit(`upload:${req.ip}`, 20, 600);
    const t = verifyPurpose<{ tid: string; mobile: string }>(otpToken, 'admission_otp');
    return this.files.startUpload(t.tid, null, b);
  }

  @Put(':id/content') @Public()
  receive(@Param('id') id: string, @Query('ticket') ticket: string, @Req() req: Request) {
    return this.files.receive(parse(zUuid, id), ticket, req.body);
  }

  @Get(':id')
  link(@Auth() a: AuthCtx, @Param('id') id: string) {
    return this.files.link(a, parse(zUuid, id));
  }

  @Get(':id/download') @Public()
  async download(@Param('id') id: string, @Query('t') t: string, @Res() res: Response) {
    const f = await this.files.download(parse(zUuid, id), t);
    res.setHeader('Content-Type', f.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(f.fileName)}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(f.data);
  }
}
