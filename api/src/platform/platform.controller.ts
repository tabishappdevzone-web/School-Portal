import { Body, Controller, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { emptyToUndef, parse, zEmail, zMobileIn, zPersonName, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { MessagingService } from '../messaging/messaging.service';
import { ensureUser, grantRoles } from '../users/users.service';
import { DEFAULT_SETTINGS } from '../setup/setup.service';
import { PlatformService } from './platform.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const prefix = z.string().regex(/^[A-Z0-9]{2,6}$/, '2–6 capital letters or digits');

/** Super Admin: create and manage schools (tenants) — SRS 5.17. */
@Controller('platform/tenants')
export class PlatformController {
  constructor(private readonly db: Db, private readonly messaging: MessagingService, private readonly svc: PlatformService) {}

  /** Every school with its numbers (students, teachers, staff, parents, campuses) and platform totals. */
  @Get('overview') @Perm('platform.tenants.manage')
  overview() { return this.svc.overview(); }

  @Get(':id') @Perm('platform.tenants.manage')
  detail(@Param('id') id: string) { return this.svc.detail(parse(zUuid, id)); }

  @Get() @Perm('platform.tenants.manage')
  list() {
    return this.db.tx(null, q => q.many(
      `SELECT id, code, name, status, timezone, currency, created_at AS "createdAt" FROM tenant WHERE code <> 'platform' ORDER BY name`));
  }

  @Post() @Perm('platform.tenants.manage')
  async create(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({
      code: z.string().regex(/^[a-z0-9-]{3,32}$/, '3–32 lowercase letters, digits or -'),
      name: z.string().trim().min(3).max(120),
      campusName: z.string().trim().min(2).max(80).default('Main Campus'),
      applicationPrefix: z.string().regex(/^[A-Z0-9]{2,6}$/).optional(),
      adminName: zPersonName,
      adminEmail: z.preprocess(emptyToUndef, zEmail.optional()),
      adminMobile: z.preprocess(emptyToUndef, zMobileIn.optional()),
    }).refine(v => v.adminEmail || v.adminMobile, { message: 'Enter the admin email or mobile', path: ['adminEmail'] }), body);

    return this.db.tx(null, async q => {
      if (await q.one('SELECT 1 FROM tenant WHERE code = $1', [b.code])) throw Errors.field('code', 'This school code is already taken', 'DUPLICATE');
      const settings = { ...DEFAULT_SETTINGS, numbering: { ...DEFAULT_SETTINGS.numbering, applicationPrefix: b.applicationPrefix ?? b.code.slice(0, 3).toUpperCase() } };
      const t = await q.one<{ id: string }>(`INSERT INTO tenant (code, name, settings) VALUES ($1,$2,$3) RETURNING id`, [b.code, b.name, JSON.stringify(settings)]);
      await q.setTenant(t!.id);
      await q.exec(`INSERT INTO campus (tenant_id, name) VALUES ($1,$2)`, [t!.id, b.campusName]);
      const u = await ensureUser(q, this.messaging, t!.id, { fullName: b.adminName, email: b.adminEmail, mobile: b.adminMobile, invite: 'password' });
      const role = await q.one<{ id: string }>(`SELECT id FROM role WHERE code = 'school_admin' AND tenant_id IS NULL`);
      await grantRoles(q, t!.id, u.userId, [{ id: role!.id, campusId: null }]);
      await audit(q, { tenantId: t!.id, userId: null, ip: a.ip, requestId: a.requestId }, 'tenant.created', 'tenant', t!.id, undefined,
        { ...b, createdByPlatformUser: a.userId });
      return { id: t!.id, code: b.code, ...(config.devExposeCodes && u.invitation ? { devInvitationUrl: u.invitation.url } : {}) };
    });
  }

  @Patch(':id') @Perm('platform.tenants.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.update(a, parse(zUuid, id), parse(z.object({
      name: z.string().trim().min(3).max(120).optional(),
      status: z.enum(['active', 'suspended', 'closed']).optional(),
      statusReason: opt(z.string().trim().max(300)),
      timezone: z.string().trim().min(3).max(60).refine(tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } }, 'Unknown time zone').optional(),
      currency: z.string().regex(/^[A-Z]{3}$/, 'Three capital letters, e.g. PKR').optional(),
      profile: z.object({
        address: z.string().trim().max(300).optional(), city: z.string().trim().max(80).optional(), phone: z.string().trim().max(30).optional(),
        email: z.union([zEmail, z.literal('')]).optional(), website: z.string().trim().max(200).optional(),
      }).optional(),
      numbering: z.object({ applicationPrefix: prefix.optional(), grPrefix: prefix.optional(), employeePrefix: prefix.optional() }).optional(),
    }), body));
  }

  @Post(':id/campuses') @Perm('platform.tenants.manage')
  addCampus(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.addCampus(a, parse(zUuid, id), parse(z.object({ name: z.string().trim().min(2).max(80), address: opt(z.string().trim().max(300)) }), body));
  }

  @Patch(':id/campuses/:campusId') @Perm('platform.tenants.manage')
  renameCampus(@Auth() a: AuthCtx, @Param('id') id: string, @Param('campusId') campusId: string, @Body() body: unknown) {
    return this.svc.renameCampus(a, parse(zUuid, id), parse(zUuid, campusId), parse(z.object({ name: z.string().trim().min(2).max(80), address: opt(z.string().trim().max(300)) }), body));
  }

  @Post(':id/admins') @Perm('platform.tenants.manage')
  addAdmin(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.addAdmin(a, parse(zUuid, id), parse(z.object({
      fullName: zPersonName, email: opt(zEmail), mobile: opt(zMobileIn),
    }).refine(v => v.email || v.mobile, { message: 'Enter the email or mobile', path: ['email'] }), body));
  }

  @Post(':id/admins/:userId/:action') @Perm('platform.tenants.manage') @HttpCode(200)
  adminAction(@Auth() a: AuthCtx, @Param('id') id: string, @Param('userId') userId: string, @Param('action') action: string) {
    return this.svc.adminAction(a, parse(zUuid, id), parse(zUuid, userId), parse(z.enum(['suspend', 'activate', 'unlock', 'reset']), action));
  }
}
