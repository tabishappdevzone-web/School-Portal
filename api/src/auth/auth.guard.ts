import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Db } from '../db/db.service';
import { Errors } from '../common/errors';
import { AuthCtx, IS_PUBLIC, OPTIONAL_AUTH, PERMS, Scope } from './auth.context';
import { verifyAccess } from './tokens';

type Cached = { ctx: Omit<AuthCtx, 'ip' | 'requestId'>; userId: string; at: number };

// Short cache so every request does not hit the database. Kept well inside
// the 60-second session-revocation SLA (FR-IDENT-05); revocations made by this
// instance clear it immediately.
const CACHE_MS = 15_000;
const cache = new Map<string, Cached>();

export function invalidateUserSessions(userId: string) {
  for (const [k, v] of cache) if (v.userId === userId) cache.delete(k);
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly db: Db) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets);
    const optional = this.reflector.getAllAndOverride<boolean>(OPTIONAL_AUTH, targets);
    const perms = this.reflector.getAllAndOverride<string[]>(PERMS, targets);
    const req = context.switchToHttp().getRequest();

    const header: string | undefined = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : null;

    if (!token) {
      if (isPublic || optional) return true;
      throw Errors.unauthenticated();
    }
    if (isPublic && !optional) return true;

    const claims = verifyAccess(token);
    const key = `${claims.sid}|${claims.role}|${claims.cmp ?? ''}`;
    let hit = cache.get(key);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
      const ctx = await this.load(claims.sub, claims.tid, claims.sid, claims.role, claims.cmp ?? null);
      hit = { ctx, userId: claims.sub, at: Date.now() };
      cache.set(key, hit);
    }
    const auth: AuthCtx = { ...hit.ctx, ip: req.ip || null, requestId: req.requestId };
    req.auth = auth;

    if (perms?.length && !perms.some(p => auth.perms[p])) throw Errors.forbidden();
    return true;
  }

  private async load(userId: string, tenantId: string, sessionId: string, role: string, campusId: string | null) {
    return this.db.tx(tenantId, async q => {
      const u = await q.one(
        `SELECT u.status, s.revoked_at, s.expires_at, t.code AS tenant_code, t.timezone, t.status AS tenant_status,
                (SELECT id FROM staff WHERE user_id = u.id) AS staff_id,
                (SELECT id FROM guardian WHERE user_id = u.id) AS guardian_id,
                (SELECT id FROM student WHERE user_id = u.id) AS student_id
           FROM app_user u
           JOIN device_session s ON s.id = $2 AND s.user_id = u.id
           JOIN tenant t ON t.id = u.tenant_id
          WHERE u.id = $1`, [userId, sessionId]);
      if (!u || u.revoked_at || new Date(u.expires_at) < new Date()) throw Errors.unauthenticated('Session has ended. Please sign in again.');
      if (u.status !== 'active') throw Errors.unauthenticated('This account is not active.');
      if (u.tenant_status !== 'active') throw Errors.forbidden('This school account is suspended.');

      const r = await q.one(
        `SELECT r.id FROM user_role ur JOIN role r ON r.id = ur.role_id
          WHERE ur.user_id = $1 AND r.code = $2
            AND ur.valid_from <= current_date AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)
            AND ur.campus_id IS NOT DISTINCT FROM $3
          LIMIT 1`, [userId, role, campusId]);
      if (!r) throw Errors.unauthenticated('Your role has changed. Please sign in again.');
      const rows = await q.many<{ permission_code: string; scope: Scope }>(
        'SELECT permission_code, scope FROM role_permission WHERE role_id = $1', [r.id]);
      const perms: Record<string, Scope> = {};
      for (const p of rows) perms[p.permission_code] = p.scope;

      return {
        userId, tenantId, tenantCode: u.tenant_code, timezone: u.timezone, sessionId, role, campusId, perms,
        staffId: u.staff_id, guardianId: u.guardian_id, studentId: u.student_id,
      };
    });
  }
}
