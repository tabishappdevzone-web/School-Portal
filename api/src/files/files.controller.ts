import { Body, Controller, Get, Headers, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Errors } from '../common/errors';
import { parse, zUuid } from '../common/validate';
import { rateLimit } from '../common/util';
import { config } from '../config';
import { Auth, AuthCtx, MaybeAuth, OptionalAuth, Public } from '../auth/auth.context';
import { verifyPurpose } from '../auth/tokens';
import { ALLOWED_MIME, FilesService, RESOURCE_MIME } from './files.service';

@Controller('files')
export class FilesController {
  constructor(private readonly files: FilesService) {}

  /** Start an upload. Signed-in users, or the public admission form with its verified-mobile token (X-Otp-Token). */
  @Post() @OptionalAuth()
  async start(@MaybeAuth() a: AuthCtx | null, @Headers('x-otp-token') otpToken: string | undefined, @Body() body: unknown, @Req() req: Request) {
    // purpose 'resource' (Books & notes, staff with resources.share): PowerPoint too, and up to 25 MB.
    const purpose = (body as any)?.purpose === 'resource' && a?.perms['resources.share'] ? 'resource' : null;
    const maxBytes = purpose ? config.resourceMaxBytes : config.uploadMaxBytes;
    const mb = Math.round(maxBytes / 1048576);
    const b = parse(z.object({
      fileName: z.string().trim().min(1).max(200),
      mimeType: purpose ? z.enum(RESOURCE_MIME, { message: 'Only PDF, Word, PowerPoint, JPG or PNG files are allowed' })
        : z.enum(ALLOWED_MIME, { message: 'Only PDF, JPG, PNG or DOCX files are allowed' }),
      sizeBytes: z.number().int().positive().max(maxBytes, `Files must be ${mb} MB or smaller`),
      purpose: z.enum(['resource']).optional(),
    }), body);
    if (a) return this.files.startUpload(a.tenantId, a.userId, { fileName: b.fileName, mimeType: b.mimeType, sizeBytes: b.sizeBytes, maxBytes });
    if (!otpToken) throw Errors.unauthenticated();
    await rateLimit(`upload:${req.ip}`, 20, 600);
    const t = verifyPurpose<{ tid: string; mobile: string }>(otpToken, 'admission_otp');
    return this.files.startUpload(t.tid, null, { fileName: b.fileName, mimeType: b.mimeType, sizeBytes: b.sizeBytes });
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
  async download(@Param('id') id: string, @Query('t') t: string, @Query('dl') dl: string | undefined, @Res() res: Response) {
    const f = await this.files.download(parse(zUuid, id), t);
    res.setHeader('Content-Type', f.mimeType);
    // dl=1 saves the file (Books & notes "Download"); otherwise it opens in the browser.
    res.setHeader('Content-Disposition', `${dl === '1' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(f.fileName)}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(f.data);
  }
}
