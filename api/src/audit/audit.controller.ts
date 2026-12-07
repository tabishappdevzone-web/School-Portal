import { Controller, Get, Query } from '@nestjs/common';
import { Db } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { paging, paged } from '../common/util';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { MessagingService } from '../messaging/messaging.service';

@Controller()
export class AuditController {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  /** Audit and security log (FR-AUTH-10, SRS 12.2), newest first. */
  @Get('audit') @Perm('audit.view')
  async list(@Auth() a: AuthCtx, @Query() f: Record<string, string>) {
    const p = paging(f);
    const { limit, cur } = p;
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT COUNT(*) OVER()::int AS "_total", l.id::text AS id, l.at, l.action, l.entity, l.entity_id AS "entityId", u.full_name AS "actorName", host(l.ip_address) AS ip,
                l.request_id AS "requestId", l.old_value AS "oldValue", l.new_value AS "newValue"
           FROM audit_log l LEFT JOIN app_user u ON u.id = l.actor_id
          WHERE ($1::text IS NULL OR l.action LIKE $1 || '%') AND ($2::text IS NULL OR l.entity = $2)
            AND ($3::uuid IS NULL OR l.entity_id = $3) AND ($4::uuid IS NULL OR l.actor_id = $4)
            AND ($5::timestamptz IS NULL OR (l.at, l.id) < ($5, $6::bigint))
          ORDER BY l.at DESC, l.id DESC LIMIT $7 OFFSET $8`,
        [f.action || null, f.entity || null, f.entityId || null, f.actorId || null, cur?.[0] ?? null, cur?.[1] ?? null, p.pageNo ? limit : limit + 1, p.offset]);
      return paged(rows, p, r => [r.at, r.id]);
    });
  }

  /** Development only: messages the system "sent" (no SMS/WhatsApp provider is connected in Phase 1). */
  @Get('dev/outbox') @Perm('dashboard.view')
  outbox(@Auth() a: AuthCtx) {
    if (!config.devExposeCodes) throw Errors.notFound('Page');
    if (!a.perms['school.configure'] && !a.perms['users.manage'] && !a.perms['admissions.manage']) throw Errors.forbidden();
    return this.messaging.recent(a.tenantId);
  }
}
