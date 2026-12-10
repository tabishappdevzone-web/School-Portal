import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { KINDS, ResourcesService } from './resources.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const fields = {
  kind: z.enum(KINDS, { message: 'Choose what it is' }),
  title: z.string().trim().min(2, 'Write a title').max(200),
  author: opt(z.string().trim().max(150)),
  description: opt(z.string().trim().max(1000)),
  subjectId: opt(zUuid),
  className: opt(z.string().trim().max(60)),
};

/** Books & notes (digital library for staff). Teachers share; every teacher, the Principal, School Admin and Librarian use it. */
@Controller('resources')
export class ResourcesController {
  constructor(private readonly svc: ResourcesService) {}

  @Get('options') @Perm('resources.view', 'resources.share')
  options(@Auth() a: AuthCtx) { return this.svc.options(a); }

  @Get() @Perm('resources.view')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({
      q: opt(z.string().trim().max(100)), kind: opt(z.enum(KINDS)), subjectId: opt(zUuid), className: opt(z.string().trim().max(60)),
      mine: z.preprocess(v => v === 'true' || v === '1', z.boolean()).optional(),
      limit: z.string().optional(), cursor: z.string().optional(), page: z.string().optional(),
    }), qs);
    return this.svc.list(a, { ...f, q: f.q ?? undefined, kind: f.kind ?? undefined, subjectId: f.subjectId ?? undefined, className: f.className ?? undefined });
  }

  @Post() @Perm('resources.share')
  create(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.create(a, parse(z.object({ ...fields, fileId: zUuid }), body));
  }

  @Put(':id') @Perm('resources.share')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.update(a, parse(zUuid, id), parse(z.object(fields), body));
  }

  @Delete(':id') @Perm('resources.share', 'resources.manage') @HttpCode(204)
  async remove(@Auth() a: AuthCtx, @Param('id') id: string) { await this.svc.remove(a, parse(zUuid, id)); }

  /** ?download=1 saves the file and counts the download; without it the file opens in the browser. */
  @Get(':id/link') @Perm('resources.view')
  link(@Auth() a: AuthCtx, @Param('id') id: string, @Query('download') download?: string) {
    return this.svc.link(a, parse(zUuid, id), download === '1' || download === 'true');
  }
}
