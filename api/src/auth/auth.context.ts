import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import { Errors } from '../common/errors';

export type Scope = 'own' | 'linked' | 'assigned' | 'campus' | 'school' | 'platform';
export const SCOPE_RANK: Record<Scope, number> = { own: 1, linked: 1, assigned: 2, campus: 3, school: 4, platform: 5 };

/** Who is calling, resolved server-side from the access token (never the body). */
export interface AuthCtx {
  userId: string;
  tenantId: string;
  tenantCode: string;
  timezone: string;
  sessionId: string;
  role: string;                       // active role code
  campusId: string | null;            // campus restriction of the active role, if any
  perms: Record<string, Scope>;       // permission code → scope for the active role
  staffId: string | null;
  guardianId: string | null;
  studentId: string | null;
  ip: string | null;
  requestId: string;
}

export const PRIVILEGED_ROLES = new Set(['super_admin', 'school_admin', 'principal', 'accountant']);

export const IS_PUBLIC = 'isPublic';
export const OPTIONAL_AUTH = 'optionalAuth';
export const PERMS = 'perms';

/** No token needed. */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Token is used when present (e.g. admission form: public, or staff entering a walk-in). */
export const OptionalAuth = () => SetMetadata(OPTIONAL_AUTH, true);
/** Caller's active role must hold at least one of these permissions. */
export const Perm = (...codes: string[]) => SetMetadata(PERMS, codes);

export const Auth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthCtx => {
  const req = ctx.switchToHttp().getRequest();
  if (!req.auth) throw Errors.unauthenticated();
  return req.auth;
});
export const MaybeAuth = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthCtx | null =>
  ctx.switchToHttp().getRequest().auth ?? null);

export const ReqMeta = createParamDecorator((_: unknown, ctx: ExecutionContext) => {
  const req = ctx.switchToHttp().getRequest();
  return { ip: (req.ip as string) || null, requestId: req.requestId as string, headers: req.headers as Record<string, string> };
});
export type ReqMetaT = { ip: string | null; requestId: string; headers: Record<string, string> };

export function scopeOf(a: AuthCtx, perm: string): Scope | null {
  return a.perms[perm] ?? null;
}
export function requirePerm(a: AuthCtx, perm: string): Scope {
  const s = a.perms[perm];
  if (!s) throw Errors.forbidden();
  return s;
}
export function actor(a: AuthCtx) {
  return { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId };
}
