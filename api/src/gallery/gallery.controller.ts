import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { GalleryService } from './gallery.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const album = z.object({
  title: str(3, 120), description: opt(str(1, 1000)), eventDate: zDate,
  schoolWide: z.boolean().default(false), sectionIds: z.array(zUuid).max(60).default([]),
});
const photo = z.object({ caption: opt(str(1, 300)), studentIds: z.array(zUuid).max(80).default([]) });

/**
 * Event photo gallery (SRS FR-NOT-08). Teachers make albums for their sections (the office for the whole school);
 * the Principal or School Admin approves before families see them; photo consent and reports are enforced on every view.
 */
@Controller('gallery')
export class GalleryController {
  constructor(private readonly svc: GalleryService) {}

  // ------------------------------------------------ albums
  @Get('albums') @Perm('gallery.view', 'gallery.manage', 'gallery.approve')
  list(@Auth() a: AuthCtx, @Query('status') status?: string) {
    return this.svc.list(a, { status: status ? parse(z.enum(['draft', 'submitted', 'published', 'archived']), status) : undefined });
  }

  @Get('options') @Perm('gallery.manage')
  options(@Auth() a: AuthCtx) { return this.svc.options(a); }

  @Post('albums') @Perm('gallery.manage')
  create(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.create(a, parse(album, body)); }

  @Get('albums/:id') @Perm('gallery.view', 'gallery.manage', 'gallery.approve')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.get(a, parse(zUuid, id)); }

  @Patch('albums/:id') @Perm('gallery.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.update(a, parse(zUuid, id), parse(album.extend({ coverPhotoId: opt(zUuid) }), body));
  }

  @Get('albums/:id/students') @Perm('gallery.manage', 'gallery.approve')
  students(@Auth() a: AuthCtx, @Param('id') id: string, @Query('q') search?: string) { return this.svc.students(a, parse(zUuid, id), search?.slice(0, 60)); }

  @Post('albums/:id/photos') @Perm('gallery.manage')
  addPhoto(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.addPhoto(a, parse(zUuid, id), parse(photo.extend({ fileId: zUuid }), body));
  }

  @Post('albums/:id/submit') @Perm('gallery.manage') @HttpCode(200)
  submit(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.submit(a, parse(zUuid, id)); }

  @Post('albums/:id/review') @Perm('gallery.approve') @HttpCode(200)
  review(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.review(a, parse(zUuid, id), parse(z.object({ decision: z.enum(['approve', 'reject']), note: opt(str(3, 500)) }), body));
  }

  @Post('albums/:id/reopen') @Perm('gallery.manage', 'gallery.approve') @HttpCode(200)
  reopen(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.reopen(a, parse(zUuid, id)); }

  @Post('albums/:id/archive') @Perm('gallery.approve') @HttpCode(200)
  archive(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.archive(a, parse(zUuid, id)); }

  // ------------------------------------------------ photos
  @Patch('photos/:id') @Perm('gallery.manage', 'gallery.approve')
  editPhoto(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.editPhoto(a, parse(zUuid, id), parse(photo, body)); }

  @Post('photos/:id/remove') @Perm('gallery.manage', 'gallery.approve') @HttpCode(200)
  removePhoto(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.removePhoto(a, parse(zUuid, id)); }

  /** Anyone who can see the photo may ask for it to be taken down; it is hidden until reviewed. */
  @Post('photos/:id/report') @Perm('gallery.view', 'gallery.manage', 'gallery.approve') @HttpCode(200)
  report(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.report(a, parse(zUuid, id), parse(z.object({ reason: str(5, 500) }), body).reason);
  }

  @Get('reports') @Perm('gallery.approve')
  reports(@Auth() a: AuthCtx, @Query('status') status?: string) {
    return this.svc.reports(a, status ? parse(z.enum(['open', 'kept', 'removed', 'all']), status) : 'open');
  }

  @Post('reports/:id/resolve') @Perm('gallery.approve') @HttpCode(200)
  resolve(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.resolve(a, parse(zUuid, id), parse(z.object({ decision: z.enum(['keep', 'remove']), note: str(3, 500) }), body));
  }

  // ------------------------------------------------ consent and settings
  @Get('consent') @Perm('gallery.view', 'gallery.approve')
  consent(@Auth() a: AuthCtx, @Query('sectionId') sectionId?: string) { return this.svc.consent(a, sectionId ? parse(zUuid, sectionId) : undefined); }

  @Put('consent/:studentId') @Perm('gallery.view', 'gallery.approve')
  setConsent(@Auth() a: AuthCtx, @Param('studentId') id: string, @Body() body: unknown) {
    return this.svc.setConsent(a, parse(zUuid, id), parse(z.object({ decision: z.enum(['yes', 'no']), evidence: opt(str(3, 300)) }), body));
  }

  @Get('consent/:studentId/history') @Perm('gallery.view', 'gallery.approve')
  consentHistory(@Auth() a: AuthCtx, @Param('studentId') id: string) { return this.svc.consentHistory(a, parse(zUuid, id)); }

  @Get('settings') @Perm('gallery.approve')
  settings(@Auth() a: AuthCtx) { return this.svc.settings(a); }

  @Put('settings') @Perm('gallery.approve')
  saveSettings(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveSettings(a, parse(z.object({ consentText: str(20, 2000) }), body)); }
}
