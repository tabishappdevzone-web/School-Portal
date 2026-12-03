import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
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

/** Super Admin: create and manage schools (tenants) — SRS 5.17. */
@Controller('platform/tenants')
export class PlatformController {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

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
  async update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(3).max(120).optional(), status: z.enum(['active', 'suspended', 'closed']).optional() }), body);
    parse(zUuid, id);
    if (id === a.tenantId) throw Errors.forbidden('The platform tenant cannot be changed here.');
    return this.db.tx(id, async q => {
      const old = await q.one('SELECT name, status FROM tenant WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('School');
      await q.exec('UPDATE tenant SET name = COALESCE($2, name), status = COALESCE($3, status), updated_at = now() WHERE id = $1', [id, b.name ?? null, b.status ?? null]);
      await audit(q, { tenantId: id, userId: null, ip: a.ip, requestId: a.requestId }, 'tenant.updated', 'tenant', id, old, { ...b, byPlatformUser: a.userId });
      return { id };
    });
  }
}
