import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { paging, paged } from '../common/util';
import { actor, AuthCtx, Scope, SCOPE_RANK } from '../auth/auth.context';
import { invalidateUserSessions } from '../auth/auth.guard';
import { issueUserToken } from '../auth/auth.service';
import { MessagingService } from '../messaging/messaging.service';

export type RoleAssign = { role: string; campusId?: string | null };

const PLATFORM_ONLY = new Set(['super_admin']);

/** Resolves role codes to role ids visible in this tenant (system + custom). */
export async function resolveRoles(q: Q, roles: RoleAssign[]) {
  const out: { id: string; code: string; campusId: string | null }[] = [];
  for (const r of roles) {
    if (PLATFORM_ONLY.has(r.role)) throw Errors.forbidden('This role can only be granted by the platform operator.');
    const row = await q.one<{ id: string }>('SELECT id FROM role WHERE code = $1', [r.role]);
    if (!row) throw Errors.field('roles', `Unknown role: ${r.role}`);
    out.push({ id: row.id, code: r.role, campusId: r.campusId ?? null });
  }
  return out;
}

/** Adds roles a user does not already hold (current). */
export async function grantRoles(q: Q, tenantId: string, userId: string, roles: { id: string; campusId: string | null }[]) {
  for (const r of roles) {
    await q.exec(
      `INSERT INTO user_role (tenant_id, user_id, role_id, campus_id)
       SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
         SELECT 1 FROM user_role WHERE user_id = $2 AND role_id = $3 AND campus_id IS NOT DISTINCT FROM $4
            AND (valid_to IS NULL OR valid_to >= current_date))`,
      [tenantId, userId, r.id, r.campusId]);
  }
}

/**
 * Finds or creates a login identity (one identity per person per tenant, FR-IDENT-01).
 * Returns the user id and, for newly created users, an invitation link.
 */
export async function ensureUser(
  q: Q, messaging: MessagingService, tenantId: string,
  p: { fullName: string; email?: string | null; mobile?: string | null; invite: 'password' | 'otp' },
) {
  if (!p.email && !p.mobile) throw Errors.field('mobile', 'A mobile number or email is required to create a login');
  const existing = await q.one<{ id: string; status: string }>(
    'SELECT id, status FROM app_user WHERE ($1::citext IS NOT NULL AND email = $1) OR ($2::text IS NOT NULL AND mobile = $2) LIMIT 1',
    [p.email ?? null, p.mobile ?? null]);
  if (existing) return { userId: existing.id, created: false, invitation: null as null | { url: string; expiresAt: Date } };

  const u = await q.one<{ id: string }>(
    `INSERT INTO app_user (tenant_id, full_name, email, mobile, status) VALUES ($1,$2,$3,$4,'invited') RETURNING id`,
    [tenantId, p.fullName, p.email ?? null, p.mobile ?? null]);
  let invitation: { url: string; expiresAt: Date } | null = null;
  if (p.invite === 'password') {
    const t = await issueUserToken(q, tenantId, u!.id, 'invite');
    invitation = { url: t.url, expiresAt: t.expiresAt };
    await messaging.send({ tenantId, to: p.email || p.mobile!, channel: p.email ? 'email' : 'sms', event: 'INVITATION',
      text: `You have been invited to the School Portal. Set your password: ${t.url} (valid ${config.invitationDays} days)` });
  } else {
    await messaging.send({ tenantId, to: p.mobile!, channel: 'sms', event: 'INVITATION',
      text: `Your School Portal account is ready. Sign in with your mobile number and the one-time code we send you: ${config.publicWebUrl}/sign-in` });
  }
  return { userId: u!.id, created: true, invitation };
}

@Injectable()
export class UsersService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  async list(a: AuthCtx, f: { q?: string; role?: string; status?: string; limit?: unknown; cursor?: unknown; page?: unknown }) {
    const p = paging(f);
    const { limit, cur } = p;
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT COUNT(*) OVER()::int AS "_total", u.id, u.full_name AS "fullName", u.email, u.mobile, u.status, u.mfa_enabled AS "mfaEnabled",
                u.last_login_at AS "lastLoginAt", u.locked_until AS "lockedUntil",
                COALESCE((SELECT json_agg(json_build_object('code', r.code, 'name', r.name, 'campusId', ur.campus_id) ORDER BY r.name)
                   FROM user_role ur JOIN role r ON r.id = ur.role_id
                  WHERE ur.user_id = u.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)), '[]') AS roles
           FROM app_user u
          WHERE ($1::text IS NULL OR u.full_name ILIKE '%' || $1 || '%' OR u.email::text ILIKE '%' || $1 || '%' OR u.mobile LIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR u.status = $2)
            AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id
                   WHERE ur.user_id = u.id AND r.code = $3 AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)))
            AND ($4::text IS NULL OR (u.full_name, u.id) > ($4, $5::uuid))
          ORDER BY u.full_name, u.id LIMIT $6 OFFSET $7`,
        [f.q || null, f.status || null, f.role || null, cur?.[0] ?? null, cur?.[1] ?? null, p.pageNo ? limit : limit + 1, p.offset]);
      return paged(rows, p, r => [r.fullName, r.id]);
    });
  }

  async get(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const u = await q.one(
        `SELECT u.id, u.full_name AS "fullName", u.email, u.mobile, u.status, u.mfa_enabled AS "mfaEnabled", u.preferred_language AS "preferredLanguage",
                u.last_login_at AS "lastLoginAt", u.locked_until AS "lockedUntil", u.created_at AS "createdAt",
                (SELECT id FROM staff WHERE user_id = u.id) AS "staffId", (SELECT id FROM guardian WHERE user_id = u.id) AS "guardianId"
           FROM app_user u WHERE u.id = $1`, [id]);
      if (!u) throw Errors.notFound('User');
      u.roles = await q.many(
        `SELECT ur.id, r.code, r.name, ur.campus_id AS "campusId", c.name AS "campusName", ur.valid_from AS "validFrom", ur.valid_to AS "validTo"
           FROM user_role ur JOIN role r ON r.id = ur.role_id LEFT JOIN campus c ON c.id = ur.campus_id
          WHERE ur.user_id = $1 ORDER BY (ur.valid_to IS NULL OR ur.valid_to >= current_date) DESC, r.name`, [id]);
      u.sessions = await q.many(
        `SELECT id, device_label AS "deviceLabel", created_at AS "createdAt", last_used_at AS "lastUsedAt", auth_method AS "authMethod"
           FROM device_session WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`, [id]);
      return u;
    });
  }

  async invite(a: AuthCtx, b: { fullName: string; email?: string; mobile?: string; roles: RoleAssign[] }) {
    return this.db.tx(a.tenantId, async q => {
      const roles = await resolveRoles(q, b.roles);
      const dup = await q.one('SELECT id FROM app_user WHERE ($1::citext IS NOT NULL AND email = $1) OR ($2::text IS NOT NULL AND mobile = $2)',
        [b.email ?? null, b.mobile ?? null]);
      if (dup) throw Errors.conflict('A user with this email or mobile already exists. Open that user and add the role instead.');
      const r = await ensureUser(q, this.messaging, a.tenantId, { ...b, invite: 'password' });
      await grantRoles(q, a.tenantId, r.userId, roles);
      await audit(q, actor(a), 'user.invited', 'app_user', r.userId, undefined, { fullName: b.fullName, email: b.email, mobile: b.mobile, roles: b.roles });
      return { id: r.userId, status: 'invited', ...(config.devExposeCodes && r.invitation ? { devInvitationUrl: r.invitation.url } : {}) };
    });
  }

  async update(a: AuthCtx, id: string, b: { fullName?: string; email?: string | null; mobile?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT full_name, email, mobile FROM app_user WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('User');
      const email = b.email !== undefined ? b.email : old.email;
      const mobile = b.mobile !== undefined ? b.mobile : old.mobile;
      if (!email && !mobile) throw Errors.field('mobile', 'A user needs a mobile number or email');
      await q.exec('UPDATE app_user SET full_name = COALESCE($2, full_name), email = $3, mobile = $4, updated_at = now() WHERE id = $1',
        [id, b.fullName ?? null, email, mobile]);
      await audit(q, actor(a), 'user.updated', 'app_user', id, old, b);
      return { id };
    });
  }

  /** FR-IDENT-06 account lifecycle; deactivation/suspension revokes sessions at once (FR-IDENT-05). */
  async setStatus(a: AuthCtx, id: string, status: 'active' | 'suspended' | 'deactivated', reason?: string) {
    if (id === a.userId) throw Errors.forbidden('You cannot change the status of your own account.');
    const r = await this.db.tx(a.tenantId, async q => {
      const u = await q.one('SELECT status FROM app_user WHERE id = $1 FOR UPDATE', [id]);
      if (!u) throw Errors.notFound('User');
      const allowed: Record<string, string[]> = {
        invited: ['deactivated'], active: ['suspended', 'deactivated'], suspended: ['active', 'deactivated'], deactivated: ['active'],
      };
      if (!allowed[u.status].includes(status)) throw Errors.conflict(`A ${u.status} account cannot be changed to ${status}.`);
      // Reactivating someone who never set a password sends them back to "invited".
      let next: string = status;
      if (status === 'active') {
        const hasPw = await q.one('SELECT password_hash IS NOT NULL AS ok FROM app_user WHERE id = $1', [id]);
        if (!hasPw.ok) next = 'invited';
      }
      await q.exec('UPDATE app_user SET status = $2, failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [id, next]);
      if (status !== 'active') await q.exec('UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
      await audit(q, actor(a), `user.${status === 'active' ? 'reactivated' : status}`, 'app_user', id, { status: u.status }, { status: next, reason });
      return { id, status: next };
    });
    invalidateUserSessions(id);
    return r;
  }

  async unlock(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.exec('UPDATE app_user SET failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [id]);
      if (!n) throw Errors.notFound('User');
      await audit(q, actor(a), 'user.unlocked', 'app_user', id);
      return { id };
    });
  }

  async setRoles(a: AuthCtx, id: string, wanted: RoleAssign[]) {
    if (id === a.userId && !wanted.some(r => r.role === a.role)) {
      throw Errors.forbidden('You cannot remove your own active role. Ask another administrator.');
    }
    const r = await this.db.tx(a.tenantId, async q => {
      const u = await q.one('SELECT id FROM app_user WHERE id = $1', [id]);
      if (!u) throw Errors.notFound('User');
      const resolved = await resolveRoles(q, wanted);
      const current = await q.many<{ id: string; role_id: string; code: string; campus_id: string | null; valid_from: string }>(
        `SELECT ur.id, ur.role_id, r.code, ur.campus_id, ur.valid_from FROM user_role ur JOIN role r ON r.id = ur.role_id
          WHERE ur.user_id = $1 AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`, [id]);
      if (current.some(c => PLATFORM_ONLY.has(c.code))) throw Errors.forbidden('Platform operator accounts are managed by the platform.');
      const key = (roleId: string, campus: string | null) => `${roleId}|${campus ?? ''}`;
      const want = new Set(resolved.map(x => key(x.id, x.campusId)));
      const today = (await q.one(`SELECT current_date::text AS d`)).d;
      for (const c of current) {
        if (want.has(key(c.role_id, c.campus_id))) continue;
        // History is kept: end the role yesterday, or remove a role granted today.
        if (c.valid_from >= today) await q.exec('DELETE FROM user_role WHERE id = $1', [c.id]);
        else await q.exec('UPDATE user_role SET valid_to = current_date - 1 WHERE id = $1', [c.id]);
      }
      await grantRoles(q, a.tenantId, id, resolved);
      await audit(q, actor(a), 'user.roles_changed', 'app_user', id,
        { roles: current.map(c => ({ role: c.code, campusId: c.campus_id })) }, { roles: wanted });
      return { id };
    });
    invalidateUserSessions(id);
    return r;
  }

  async sendResetLink(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const u = await q.one('SELECT status, email, mobile FROM app_user WHERE id = $1', [id]);
      if (!u) throw Errors.notFound('User');
      if (u.status === 'deactivated' || u.status === 'suspended') throw Errors.conflict('Reactivate the account first.');
      const purpose = u.status === 'invited' ? 'invite' : 'password_reset';
      const t = await issueUserToken(q, a.tenantId, id, purpose);
      await this.messaging.send({ tenantId: a.tenantId, to: u.email || u.mobile, channel: u.email ? 'email' : 'sms', event: purpose.toUpperCase(),
        text: purpose === 'invite' ? `Set your School Portal password: ${t.url}` : `Reset your School Portal password (valid 15 minutes): ${t.url}` });
      await audit(q, actor(a), purpose === 'invite' ? 'user.invitation_resent' : 'user.reset_link_sent', 'app_user', id);
      return { sent: true, expiresAt: t.expiresAt, ...(config.devExposeCodes ? { devUrl: t.url } : {}) };
    });
  }

  // ------------------------------------------------------------------ roles
  listPermissions(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(`SELECT code, description FROM permission WHERE code NOT LIKE 'platform.%' ORDER BY code`));
  }

  listRoles(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT r.id, r.code, r.name, r.is_system AS "isSystem", (r.tenant_id IS NULL) AS "builtIn",
              COALESCE((SELECT json_agg(json_build_object('code', rp.permission_code, 'scope', rp.scope) ORDER BY rp.permission_code)
                FROM role_permission rp WHERE rp.role_id = r.id), '[]') AS permissions,
              (SELECT count(DISTINCT ur.user_id)::int FROM user_role ur WHERE ur.role_id = r.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)) AS "userCount"
         FROM role r WHERE r.code <> 'super_admin' ORDER BY r.is_system DESC, r.name`));
  }

  /** FR-ACL-06: a custom role can never exceed the permissions of the person creating or editing it. */
  private checkWithinAuthority(a: AuthCtx, perms: { code: string; scope: Scope }[]) {
    for (const p of perms) {
      if (p.code.startsWith('platform.')) throw Errors.forbidden('Platform permissions cannot be granted to school roles.');
      const mine = a.perms[p.code];
      if (!mine || SCOPE_RANK[p.scope] > SCOPE_RANK[mine]) {
        throw Errors.forbidden(`You cannot grant ${p.code} at scope "${p.scope}" because your own role does not have it.`);
      }
    }
  }

  async createRole(a: AuthCtx, b: { code: string; name: string; permissions: { code: string; scope: Scope }[] }) {
    this.checkWithinAuthority(a, b.permissions);
    return this.db.tx(a.tenantId, async q => {
      const clash = await q.one('SELECT 1 FROM role WHERE code = $1', [b.code]);
      if (clash) throw Errors.conflict('A role with this code already exists.');
      const r = await q.one<{ id: string }>(`INSERT INTO role (tenant_id, code, name, is_system) VALUES ($1,$2,$3,false) RETURNING id`, [a.tenantId, b.code, b.name]);
      for (const p of b.permissions) {
        await q.exec('INSERT INTO role_permission (role_id, permission_code, scope) VALUES ($1,$2,$3)', [r!.id, p.code, p.scope]);
      }
      await audit(q, actor(a), 'role.created', 'role', r!.id, undefined, b);
      return { id: r!.id };
    });
  }

  async updateRole(a: AuthCtx, id: string, b: { name?: string; permissions?: { code: string; scope: Scope }[] }) {
    if (b.permissions) this.checkWithinAuthority(a, b.permissions);
    const r = await this.db.tx(a.tenantId, async q => {
      const role = await q.one('SELECT id, tenant_id, name FROM role WHERE id = $1', [id]);
      if (!role) throw Errors.notFound('Role');
      if (!role.tenant_id) throw Errors.forbidden('Built-in roles cannot be edited. Create a custom role instead.');
      const old = await q.many('SELECT permission_code AS code, scope FROM role_permission WHERE role_id = $1', [id]);
      if (b.name) await q.exec('UPDATE role SET name = $2 WHERE id = $1', [id, b.name]);
      if (b.permissions) {
        await q.exec('DELETE FROM role_permission WHERE role_id = $1', [id]);
        for (const p of b.permissions) await q.exec('INSERT INTO role_permission (role_id, permission_code, scope) VALUES ($1,$2,$3)', [id, p.code, p.scope]);
      }
      await audit(q, actor(a), 'role.updated', 'role', id, { name: role.name, permissions: old }, b);
      return { id, users: await q.many<{ user_id: string }>('SELECT DISTINCT user_id FROM user_role WHERE role_id = $1', [id]) };
    });
    // FR-ACL-07: changes take effect for new requests.
    for (const u of r.users) invalidateUserSessions(u.user_id);
    return { id: r.id };
  }
}
