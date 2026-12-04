import { Injectable } from '@nestjs/common';
import bcrypt from 'bcryptjs';
import { securityEvent } from '../common/ops';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit, AuditActor } from '../common/audit';
import { base32Decode, base32Encode, decrypt, encrypt, hmac, randomDigits, randomToken, sha256, totpVerify } from '../common/crypto';
import { rateLimit } from '../common/util';
import { MessagingService } from '../messaging/messaging.service';
import { AuthCtx, PRIVILEGED_ROLES } from './auth.context';
import { signAccess, signPurpose } from './tokens';
import { invalidateUserSessions } from './auth.guard';
import crypto from 'node:crypto';

const ROLE_PRIORITY = ['super_admin', 'school_admin', 'principal', 'accountant', 'receptionist', 'teacher',
  'librarian', 'transport_manager', 'store_keeper', 'parent', 'student'];

export interface Meta { ip: string | null; requestId: string; userAgent?: string }
type UserRoleRow = { code: string; name: string; campus_id: string | null };

/** Creates a single-use invitation or password-reset token. Token text carries the tenant id. */
export async function issueUserToken(q: Q, tenantId: string, userId: string, purpose: 'invite' | 'password_reset') {
  const raw = `${tenantId}.${randomToken(24)}`;
  const ttlMs = purpose === 'invite' ? config.invitationDays * 86400_000 : config.passwordResetMinutes * 60_000;
  await q.exec(`UPDATE auth_token SET used_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL`, [userId, purpose]);
  await q.exec(`INSERT INTO auth_token (tenant_id, user_id, purpose, token_hash, expires_at) VALUES ($1,$2,$3,$4,$5)`,
    [tenantId, userId, purpose, sha256(raw), new Date(Date.now() + ttlMs)]);
  const path = purpose === 'invite' ? 'accept-invite' : 'reset-password';
  return { token: raw, url: `${config.publicWebUrl}/${path}?token=${encodeURIComponent(raw)}`, expiresAt: new Date(Date.now() + ttlMs) };
}

@Injectable()
export class AuthService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  // ------------------------------------------------------------------ helpers
  private async tenantByCode(code: string) {
    const t = await this.db.tx(null, q => q.one('SELECT id, code, name, status, timezone FROM tenant WHERE code = $1', [code.toLowerCase().trim()]));
    if (!t || t.status !== 'active') throw Errors.field('tenantCode', 'School code not found');
    return t as { id: string; code: string; name: string; status: string; timezone: string };
  }

  async schoolByCode(code: string, ip: string | null) {
    await rateLimit(`school-lookup:${ip}`, 60, 60);
    const t = await this.db.tx(null, q => q.one<{ code: string; name: string; status: string }>(
      'SELECT code, name, status FROM tenant WHERE code = $1', [code.toLowerCase().trim()]));
    if (!t || t.status !== 'active') throw Errors.notFound('School');
    return { code: t.code, name: t.name };
  }

  private async rolesOf(q: Q, userId: string): Promise<UserRoleRow[]> {
    const rows = await q.many<UserRoleRow>(
      `SELECT r.code, r.name, ur.campus_id FROM user_role ur JOIN role r ON r.id = ur.role_id
        WHERE ur.user_id = $1 AND ur.valid_from <= current_date AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`, [userId]);
    const rank = (c: string) => { const i = ROLE_PRIORITY.indexOf(c); return i < 0 ? 99 : i; };
    return rows.sort((a, b) => rank(a.code) - rank(b.code));
  }

  private async issueTokens(q: Q, tenantId: string, userId: string, role: UserRoleRow, roles: UserRoleRow[], meta: Meta,
    authMethod: 'password' | 'otp' | 'password+totp' | 'password+sms') {
    // Refresh token text starts with the tenant id so it can be resolved under RLS.
    const refresh = `${tenantId}.${randomToken(32)}`;
    const s = await q.one<{ id: string }>(
      `INSERT INTO device_session (tenant_id, user_id, refresh_token_hash, device_label, ip_address, expires_at, auth_method, last_used_at)
       VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval, $7, now()) RETURNING id`,
      [tenantId, userId, sha256(refresh), (meta.userAgent || 'Unknown device').slice(0, 120), meta.ip, String(config.refreshTokenDays), authMethod]);
    await q.exec('UPDATE app_user SET last_login_at = now(), failed_logins = 0, locked_until = NULL WHERE id = $1', [userId]);
    return {
      accessToken: signAccess({ sub: userId, tid: tenantId, role: role.code, sid: s!.id, cmp: role.campus_id }),
      refreshToken: refresh,
      expiresIn: config.accessTokenSeconds,
      activeRole: role.code,
      roles: [...new Set(roles.map(r => r.code))],
    };
  }

  private async createOtp(q: Q, tenantId: string, mobile: string, purpose: string, channel: 'sms' | 'whatsapp') {
    const recent = await q.one<{ n: string }>(
      `SELECT count(*) AS n FROM otp_code WHERE mobile = $1 AND purpose = $2 AND created_at > now() - interval '15 minutes'`,
      [mobile, purpose]);
    if (Number(recent!.n) >= config.otpMaxRequestsPer15Min) throw Errors.rateLimited(15 * 60);
    const code = randomDigits(6);
    await q.exec(`UPDATE otp_code SET used_at = now() WHERE mobile = $1 AND purpose = $2 AND used_at IS NULL`, [mobile, purpose]);
    await q.exec(
      `INSERT INTO otp_code (tenant_id, mobile, purpose, code_hash, channel, expires_at)
       VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' seconds')::interval)`,
      [tenantId, mobile, purpose, hmac(`${mobile}:${purpose}:${code}`), channel, String(config.otpValiditySeconds)]);
    await this.messaging.send({ tenantId, to: mobile, channel, event: 'OTP',
      text: `Your School Portal verification code is ${code}. It expires in 5 minutes. Do not share it.` });
    return code;
  }

  /** Verifies and consumes the latest OTP for mobile+purpose. */
  private async consumeOtp(q: Q, mobile: string, purpose: string, code: string) {
    const row = await q.one(
      `SELECT id, code_hash, attempts, expires_at FROM otp_code
        WHERE mobile = $1 AND purpose = $2 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [mobile, purpose]);
    const invalid = Errors.field('code', 'The code is incorrect or has expired. Request a new code.');
    if (!row || new Date(row.expires_at) < new Date() || row.attempts >= config.otpMaxAttempts) throw invalid;
    const ok = crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(hmac(`${mobile}:${purpose}:${code}`)));
    if (!ok) {
      await q.exec('UPDATE otp_code SET attempts = attempts + 1 WHERE id = $1', [row.id]);
      return false;
    }
    await q.exec('UPDATE otp_code SET used_at = now() WHERE id = $1', [row.id]);
    return true;
  }

  private findUser(q: Q, identifier: string) {
    const id = identifier.trim();
    let mobile = id.replace(/[\s-]/g, '');
    if (/^03\d{9}$/.test(mobile)) mobile = '+92' + mobile.slice(1);
    return q.one(
      `SELECT id, full_name, mobile, email, password_hash, status, failed_logins, locked_until, mfa_enabled, mfa_secret
         FROM app_user WHERE email = $1 OR mobile = $2 LIMIT 1`, [id, mobile]);
  }

  // ------------------------------------------------------------ sign-in flow
  async signIn(body: { tenantCode: string; identifier: string; password: string }, meta: Meta) {
    await rateLimit(`signin:${meta.ip}`, 30, 60);
    const tenant = await this.tenantByCode(body.tenantCode);
    const actorBase: AuditActor = { tenantId: tenant.id, ip: meta.ip, requestId: meta.requestId };

    return this.db.tx(tenant.id, async q => {
      const u = await this.findUser(q, body.identifier);
      if (!u) {
        await bcrypt.compare(body.password, '$2b$12$C6UzMDM.H6dfI/f/IKcEeO5E6yR1dS1sV5Qe2oZ9vYb7kQe8hHqQK'); // even timing
        await audit(q, actorBase, 'auth.sign_in_failed', 'app_user', null, undefined, { identifier: body.identifier, reason: 'unknown' });
        securityEvent({ kind: 'auth_failed', tenantId: tenant.id, ip: meta.ip, requestId: meta.requestId, detail: { reason: 'unknown_account' } });
        throw Errors.invalidCredentials();
      }
      const actorU = { ...actorBase, userId: u.id };
      if (u.locked_until && new Date(u.locked_until) > new Date()) {
        throw Errors.locked(Math.ceil((new Date(u.locked_until).getTime() - Date.now()) / 60000));
      }
      const ok = u.password_hash ? await bcrypt.compare(body.password, u.password_hash) : false;
      if (!ok) {
        const failures = u.failed_logins + 1;
        const lock = failures >= config.lockoutFailures;
        await q.exec(
          `UPDATE app_user SET failed_logins = $2, locked_until = CASE WHEN $3 THEN now() + ($4 || ' minutes')::interval ELSE locked_until END WHERE id = $1`,
          [u.id, lock ? 0 : failures, lock, String(config.lockoutMinutes)]);
        await audit(q, actorU, lock ? 'auth.locked' : 'auth.sign_in_failed', 'app_user', u.id, undefined, { failures });
        securityEvent({ kind: lock ? 'lockout' : 'auth_failed', severity: lock ? 'warning' : 'info', tenantId: tenant.id, userId: u.id, ip: meta.ip, requestId: meta.requestId, detail: { failures } });
        if (lock) {
          // Persist the lock even though we are about to throw.
          return { __error: Errors.locked(config.lockoutMinutes) } as any;
        }
        return { __error: Errors.invalidCredentials() } as any;
      }
      if (u.status === 'invited') throw Errors.forbidden('Please accept your invitation first (check your SMS or email).');
      if (u.status !== 'active') throw Errors.forbidden('This account is not active. Contact the school office.');

      const roles = await this.rolesOf(q, u.id);
      if (!roles.length) throw Errors.forbidden('No role is assigned to this account. Contact the school office.');

      if (roles.some(r => PRIVILEGED_ROLES.has(r.code))) {
        // FR-AUTH-05: privileged roles must complete a second factor.
        const method = u.mfa_enabled && u.mfa_secret ? 'totp' : 'sms';
        if (method === 'sms' && !u.mobile) throw Errors.forbidden('Second factor not set up. Contact the school administrator.');
        const ch = await q.one<{ id: string }>(
          `INSERT INTO auth_token (tenant_id, user_id, purpose, token_hash, meta, expires_at)
           VALUES ($1,$2,'mfa_challenge',$3,$4, now() + interval '5 minutes') RETURNING id`,
          [tenant.id, u.id, sha256(randomToken()), JSON.stringify({ method, ua: meta.userAgent })]);
        let devCode: string | undefined;
        if (method === 'sms') devCode = await this.createOtp(q, tenant.id, u.mobile, 'mfa', 'sms');
        await audit(q, actorU, 'auth.mfa_challenge', 'app_user', u.id, undefined, { method });
        return { challengeId: ch!.id, methods: [method], ...(config.devExposeCodes && devCode ? { devCode } : {}) };
      }

      await audit(q, actorU, 'auth.sign_in', 'app_user', u.id, undefined, { method: 'password', role: roles[0].code });
      return this.issueTokens(q, tenant.id, u.id, roles[0], roles, meta, 'password');
    }).then(r => {
      if ((r as any).__error) throw (r as any).__error;
      return r;
    });
  }

  async mfaVerify(body: { challengeId: string; code: string; tenantCode: string }, meta: Meta) {
    const tenant = await this.tenantByCode(body.tenantCode);
    const result = await this.db.tx(tenant.id, async q => {
      const ch = await q.one(
        `SELECT t.id, t.user_id, t.meta, t.attempts, t.expires_at, t.used_at, u.mobile, u.mfa_secret, u.status
           FROM auth_token t JOIN app_user u ON u.id = t.user_id
          WHERE t.id = $1 AND t.purpose = 'mfa_challenge' FOR UPDATE OF t`, [body.challengeId]);
      if (!ch || ch.used_at || new Date(ch.expires_at) < new Date() || ch.attempts >= config.otpMaxAttempts) {
        throw Errors.unauthenticated('The sign-in step has expired. Please sign in again.');
      }
      const ok = ch.meta.method === 'totp'
        ? totpVerify(base32Decode(decrypt(ch.mfa_secret)!), body.code)
        : await this.consumeOtp(q, ch.mobile, 'mfa', body.code);
      const actorU = { tenantId: tenant.id, userId: ch.user_id, ip: meta.ip, requestId: meta.requestId };
      if (!ok) {
        await q.exec('UPDATE auth_token SET attempts = attempts + 1 WHERE id = $1', [ch.id]);
        await audit(q, actorU, 'auth.mfa_failed', 'app_user', ch.user_id);
        securityEvent({ kind: 'mfa_failed', tenantId: actorU.tenantId, userId: ch.user_id, ip: meta.ip, requestId: meta.requestId });
        return { __error: Errors.field('code', 'The code is incorrect.') } as any;
      }
      await q.exec('UPDATE auth_token SET used_at = now() WHERE id = $1', [ch.id]);
      const roles = await this.rolesOf(q, ch.user_id);
      if (!roles.length) throw Errors.forbidden('No role is assigned to this account.');
      await audit(q, actorU, 'auth.sign_in', 'app_user', ch.user_id, undefined, { method: `password+${ch.meta.method}`, role: roles[0].code });
      return this.issueTokens(q, tenant.id, ch.user_id, roles[0], roles, meta, ch.meta.method === 'totp' ? 'password+totp' : 'password+sms');
    });
    if ((result as any).__error) throw (result as any).__error;
    return result;
  }

  async otpRequest(body: { tenantCode: string; mobile: string; channel?: 'sms' | 'whatsapp'; purpose?: string }, meta: Meta) {
    await rateLimit(`otp:${meta.ip}`, 10, 60);
    const purpose = body.purpose ?? 'sign_in';
    const tenant = await this.tenantByCode(body.tenantCode);
    const devCode = await this.db.tx(tenant.id, async q => {
      if (purpose === 'admission') return this.createOtp(q, tenant.id, body.mobile, purpose, body.channel ?? 'sms');
      // For sign-in / reset: respond the same whether or not the number exists (no account enumeration).
      const u = await q.one(`SELECT id, status FROM app_user WHERE mobile = $1`, [body.mobile]);
      if (!u || u.status === 'suspended' || u.status === 'deactivated') return undefined;
      return this.createOtp(q, tenant.id, body.mobile, purpose, body.channel ?? 'sms');
    });
    return config.devExposeCodes && devCode ? { devCode } : undefined;
  }

  async otpVerify(body: { tenantCode: string; mobile: string; code: string; purpose?: string }, meta: Meta) {
    const purpose = body.purpose ?? 'sign_in';
    const tenant = await this.tenantByCode(body.tenantCode);
    const result = await this.db.tx(tenant.id, async q => {
      const ok = await this.consumeOtp(q, body.mobile, purpose, body.code);
      if (!ok) return { __error: Errors.field('code', 'The code is incorrect.') } as any;

      if (purpose === 'admission') {
        // Proves the guardian controls this number; valid 60 minutes for the form.
        return { otpToken: signPurpose({ tid: tenant.id, mobile: body.mobile }, 'admission_otp', 3600) };
      }
      const u = await q.one(`SELECT id, status FROM app_user WHERE mobile = $1`, [body.mobile]);
      if (!u || (u.status !== 'active' && u.status !== 'invited')) throw Errors.invalidCredentials();
      const roles = await this.rolesOf(q, u.id);
      if (!roles.length) throw Errors.forbidden('No role is assigned to this account.');
      if (roles.some(r => PRIVILEGED_ROLES.has(r.code))) {
        throw Errors.forbidden('Staff with administrative roles must sign in with password and second factor.');
      }
      const actorU = { tenantId: tenant.id, userId: u.id, ip: meta.ip, requestId: meta.requestId };
      if (u.status === 'invited') {
        // Possession of the verified mobile activates guardian/student accounts (FR-AUTH-08).
        await q.exec(`UPDATE app_user SET status = 'active', updated_at = now() WHERE id = $1`, [u.id]);
        await audit(q, actorU, 'user.activated', 'app_user', u.id, { status: 'invited' }, { status: 'active', via: 'otp' });
      }
      await audit(q, actorU, 'auth.sign_in', 'app_user', u.id, undefined, { method: 'otp', role: roles[0].code });
      return this.issueTokens(q, tenant.id, u.id, roles[0], roles, meta, 'otp');
    });
    if ((result as any).__error) throw (result as any).__error;
    return result;
  }

  /** Rotates the refresh token (Appendix D.1). Keeps the requested active role if the user still holds it. */
  async refresh(refreshToken: string, wantedRole: string | undefined) {
    const tenantId = refreshToken.split('.')[0];
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw Errors.unauthenticated();
    return this.db.tx(tenantId, async q => {
      const s = await q.one(
        `SELECT s.id, s.user_id, s.expires_at, s.revoked_at, u.status FROM device_session s JOIN app_user u ON u.id = s.user_id
          WHERE s.refresh_token_hash = $1 FOR UPDATE OF s`, [sha256(refreshToken)]);
      if (!s || s.revoked_at || new Date(s.expires_at) < new Date() || s.status !== 'active') {
        throw Errors.unauthenticated('Session has ended. Please sign in again.');
      }
      const roles = await this.rolesOf(q, s.user_id);
      if (!roles.length) throw Errors.unauthenticated();
      const next = `${tenantId}.${randomToken(32)}`;
      await q.exec(
        `UPDATE device_session SET refresh_token_hash = $2, expires_at = now() + ($3 || ' days')::interval, last_used_at = now() WHERE id = $1`,
        [s.id, sha256(next), String(config.refreshTokenDays)]);
      const role = roles.find(r => r.code === wantedRole) ?? roles[0];
      return {
        accessToken: signAccess({ sub: s.user_id, tid: tenantId, role: role.code, sid: s.id, cmp: role.campus_id }),
        refreshToken: next, expiresIn: config.accessTokenSeconds, activeRole: role.code,
        roles: [...new Set(roles.map(r => r.code))],
      };
    });
  }

  async signOut(a: AuthCtx) {
    await this.db.tx(a.tenantId, async q => {
      await q.exec('UPDATE device_session SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [a.sessionId]);
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId }, 'auth.sign_out', 'device_session', a.sessionId);
    });
    invalidateUserSessions(a.userId);
  }

  // ---------------------------------------------------------------- me
  async me(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const u = await q.one(
        `SELECT u.id, u.full_name, u.email, u.mobile, u.preferred_language, u.mfa_enabled, t.name AS tenant_name, t.code AS tenant_code,
                t.settings->>'logoFileId' AS logo_file_id
           FROM app_user u JOIN tenant t ON t.id = u.tenant_id WHERE u.id = $1`, [a.userId]);
      const roles = await this.rolesOf(q, a.userId);
      const linkedStudents = a.guardianId ? await q.many(
        `SELECT s.id, s.gr_no AS "grNo", s.full_name AS "fullName",
                (SELECT c.name || '-' || sec.name FROM enrolment e JOIN section sec ON sec.id = e.section_id
                   JOIN school_class c ON c.id = sec.class_id WHERE e.student_id = s.id AND e.status = 'active' LIMIT 1) AS "classSection"
           FROM student_guardian sg JOIN student s ON s.id = sg.student_id
          WHERE sg.guardian_id = $1 AND sg.access_status = 'active' ORDER BY s.full_name`, [a.guardianId]) : [];
      return {
        id: u.id, fullName: u.full_name, email: u.email, mobile: u.mobile, preferredLanguage: u.preferred_language,
        mfaEnabled: u.mfa_enabled,
        tenant: { id: a.tenantId, code: u.tenant_code, name: u.tenant_name, logoFileId: u.logo_file_id, timezone: a.timezone },
        roles: [...new Set(roles.map(r => r.code))],
        roleDetails: roles.map(r => ({ code: r.code, name: r.name, campusId: r.campus_id })),
        activeRole: a.role,
        permissions: a.perms,
        staffId: a.staffId, guardianId: a.guardianId, studentId: a.studentId,
        linkedStudents,
      };
    });
  }

  async switchRole(a: AuthCtx, role: string, campusId: string | undefined) {
    return this.db.tx(a.tenantId, async q => {
      const roles = await this.rolesOf(q, a.userId);
      const target = roles.find(r => r.code === role && (campusId === undefined || r.campus_id === campusId));
      if (!target) throw Errors.forbidden('You do not hold this role.');
      if (PRIVILEGED_ROLES.has(target.code)) {
        // A session opened without a second factor cannot enter a privileged role (FR-AUTH-05).
        const s = await q.one<{ auth_method: string }>('SELECT auth_method FROM device_session WHERE id = $1', [a.sessionId]);
        if (!s?.auth_method.startsWith('password+')) throw Errors.mfaRequired();
      }
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId }, 'auth.role_switched', 'app_user', a.userId, { role: a.role }, { role: target.code });
      return {
        accessToken: signAccess({ sub: a.userId, tid: a.tenantId, role: target.code, sid: a.sessionId, cmp: target.campus_id }),
        expiresIn: config.accessTokenSeconds,
        activeRole: target.code,
        roles: [...new Set(roles.map(r => r.code))],
      };
    });
  }

  async updateProfile(a: AuthCtx, body: { fullName?: string; preferredLanguage?: 'en' | 'ur' }) {
    await this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT full_name, preferred_language FROM app_user WHERE id = $1', [a.userId]);
      await q.exec(`UPDATE app_user SET full_name = COALESCE($2, full_name), preferred_language = COALESCE($3, preferred_language), updated_at = now() WHERE id = $1`,
        [a.userId, body.fullName ?? null, body.preferredLanguage ?? null]);
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId }, 'user.profile_updated', 'app_user', a.userId, old, body);
    });
    return this.me(a);
  }

  // ------------------------------------------------ mobile change (FR-AUTH-06)
  /** Step 1: confirm the password, then send a code to the NEW number. The old number stays in use until verified. */
  async mobileChangeRequest(a: AuthCtx, body: { mobile: string; currentPassword?: string }) {
    await rateLimit(`mobile-change:${a.userId}`, 5, 15 * 60);
    const devCode = await this.db.tx(a.tenantId, async q => {
      const u = await q.one('SELECT mobile, password_hash FROM app_user WHERE id = $1', [a.userId]);
      if (u.password_hash && !(await bcrypt.compare(body.currentPassword ?? '', u.password_hash))) {
        throw Errors.field('currentPassword', 'Current password is incorrect');
      }
      if (u.mobile === body.mobile) throw Errors.field('mobile', 'This is already your registered mobile number');
      if (await q.one('SELECT 1 FROM app_user WHERE mobile = $1 AND id <> $2', [body.mobile, a.userId])) {
        throw Errors.field('mobile', 'This mobile number is already used by another account');
      }
      const code = await this.createOtp(q, a.tenantId, body.mobile, 'mobile_change', 'sms');
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId },
        'auth.mobile_change_requested', 'app_user', a.userId, undefined, { mobile: body.mobile });
      return code;
    });
    return config.devExposeCodes ? { sent: true, devCode } : { sent: true };
  }

  /** Step 2: the code proves possession of the new number; only then does it replace the verified one. */
  async mobileChangeVerify(a: AuthCtx, body: { mobile: string; code: string }) {
    const result = await this.db.tx(a.tenantId, async q => {
      const ok = await this.consumeOtp(q, body.mobile, 'mobile_change', body.code);
      if (!ok) return { __error: Errors.field('code', 'The code is incorrect.') } as any;
      const u = await q.one('SELECT mobile FROM app_user WHERE id = $1 FOR UPDATE', [a.userId]);
      if (await q.one('SELECT 1 FROM app_user WHERE mobile = $1 AND id <> $2', [body.mobile, a.userId])) {
        throw Errors.field('mobile', 'This mobile number is already used by another account');
      }
      await q.exec('UPDATE app_user SET mobile = $2, updated_at = now() WHERE id = $1', [a.userId, body.mobile]);
      // A guardian's contact number follows the account (WhatsApp number too, when it was the same number).
      await q.exec(`UPDATE guardian SET whatsapp_no = CASE WHEN whatsapp_no = mobile THEN $2 ELSE whatsapp_no END,
                           mobile = $2, updated_at = now() WHERE user_id = $1`, [a.userId, body.mobile]);
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId },
        'user.mobile_changed', 'app_user', a.userId, { mobile: u.mobile }, { mobile: body.mobile, verifiedBy: 'otp' });
      return { mobile: body.mobile };
    });
    if ((result as any).__error) throw (result as any).__error;
    securityEvent({ tenantId: a.tenantId, userId: a.userId, kind: 'mobile_changed', ip: a.ip, requestId: a.requestId,
      detail: { to: `${body.mobile.slice(0, 5)}*****${body.mobile.slice(-2)}` } });
    return this.me(a);
  }

  async changePassword(a: AuthCtx, current: string, next: string) {
    await this.db.tx(a.tenantId, async q => {
      const u = await q.one('SELECT password_hash FROM app_user WHERE id = $1', [a.userId]);
      if (u?.password_hash && !(await bcrypt.compare(current, u.password_hash))) throw Errors.field('currentPassword', 'Current password is incorrect');
      await q.exec('UPDATE app_user SET password_hash = $2, updated_at = now() WHERE id = $1', [a.userId, await bcrypt.hash(next, 12)]);
      // Sign out every other device.
      await q.exec('UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [a.userId, a.sessionId]);
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId }, 'auth.password_changed', 'app_user', a.userId);
    });
  }

  async sessions(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT id, device_label AS "deviceLabel", host(ip_address) AS ip, created_at AS "createdAt", expires_at AS "expiresAt",
              (id = $2) AS current
         FROM device_session WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
      [a.userId, a.sessionId]));
  }

  async revokeSession(a: AuthCtx, id: string) {
    await this.db.tx(a.tenantId, async q => {
      const n = await q.exec('UPDATE device_session SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL', [id, a.userId]);
      if (!n) throw Errors.notFound('Session');
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId }, 'auth.session_revoked', 'device_session', id);
    });
    invalidateUserSessions(a.userId);
  }

  // ---------------------------------------------------- authenticator MFA
  async totpSetup(a: AuthCtx) {
    const secret = base32Encode(crypto.randomBytes(20));
    const token = signPurpose({ uid: a.userId, secret }, 'totp_setup', 600);
    return { secret, otpauthUrl: `otpauth://totp/SchoolPortal:${a.tenantCode}?secret=${secret}&issuer=SchoolPortal`, setupToken: token };
  }

  async totpEnable(a: AuthCtx, setupToken: string, code: string, secretFromToken: { uid: string; secret: string }) {
    if (secretFromToken.uid !== a.userId) throw Errors.forbidden();
    if (!totpVerify(base32Decode(secretFromToken.secret), code)) throw Errors.field('code', 'The code is incorrect.');
    await this.db.tx(a.tenantId, async q => {
      await q.exec('UPDATE app_user SET mfa_secret = $2, mfa_enabled = true, updated_at = now() WHERE id = $1', [a.userId, encrypt(secretFromToken.secret)]);
      await audit(q, { tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId }, 'auth.mfa_enabled', 'app_user', a.userId, undefined, { method: 'totp' });
    });
  }

  // ------------------------------------------- invitation & password reset
  private async tokenRow(raw: string) {
    const tenantId = raw.split('.')[0];
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) throw Errors.notFound('Link');
    return { tenantId };
  }

  async describeToken(raw: string) {
    const { tenantId } = await this.tokenRow(raw);
    return this.db.tx(tenantId, async q => {
      const t = await q.one(
        `SELECT t.purpose, t.expires_at, t.used_at, u.full_name, u.email, u.mobile, tn.name AS tenant_name, tn.code AS tenant_code
           FROM auth_token t JOIN app_user u ON u.id = t.user_id JOIN tenant tn ON tn.id = t.tenant_id
          WHERE t.token_hash = $1 AND t.purpose IN ('invite','password_reset')`, [sha256(raw)]);
      if (!t || t.used_at || new Date(t.expires_at) < new Date()) throw Errors.notFound('This link is invalid or has expired. Ask the school office for a new one. Link');
      return { purpose: t.purpose, fullName: t.full_name, identifier: t.email || t.mobile, schoolName: t.tenant_name, tenantCode: t.tenant_code };
    });
  }

  async acceptToken(raw: string, password: string, meta: Meta) {
    const { tenantId } = await this.tokenRow(raw);
    await this.db.tx(tenantId, async q => {
      const t = await q.one(
        `SELECT t.id, t.user_id, t.purpose, t.expires_at, t.used_at, u.status FROM auth_token t JOIN app_user u ON u.id = t.user_id
          WHERE t.token_hash = $1 AND t.purpose IN ('invite','password_reset') FOR UPDATE OF t`, [sha256(raw)]);
      if (!t || t.used_at || new Date(t.expires_at) < new Date()) throw Errors.notFound('This link is invalid or has expired. Link');
      if (t.status === 'suspended' || t.status === 'deactivated') throw Errors.forbidden('This account is not active.');
      await q.exec(
        `UPDATE app_user SET password_hash = $2, status = 'active', failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1`,
        [t.user_id, await bcrypt.hash(password, 12)]);
      await q.exec('UPDATE auth_token SET used_at = now() WHERE id = $1', [t.id]);
      await q.exec('UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [t.user_id]);
      await audit(q, { tenantId, userId: t.user_id, ip: meta.ip, requestId: meta.requestId },
        t.purpose === 'invite' ? 'auth.invitation_accepted' : 'auth.password_reset', 'app_user', t.user_id);
      invalidateUserSessions(t.user_id);
    });
  }

  async resetWithOtp(body: { tenantCode: string; mobile: string; code: string; newPassword: string }, meta: Meta) {
    const tenant = await this.tenantByCode(body.tenantCode);
    const r = await this.db.tx(tenant.id, async q => {
      const ok = await this.consumeOtp(q, body.mobile, 'password_reset', body.code);
      if (!ok) return { __error: Errors.field('code', 'The code is incorrect.') };
      const u = await q.one(`SELECT id, status FROM app_user WHERE mobile = $1`, [body.mobile]);
      if (!u || u.status === 'suspended' || u.status === 'deactivated') throw Errors.forbidden('This account is not active.');
      await q.exec(
        `UPDATE app_user SET password_hash = $2, status = 'active', failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1`,
        [u.id, await bcrypt.hash(body.newPassword, 12)]);
      await q.exec('UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [u.id]);
      await audit(q, { tenantId: tenant.id, userId: u.id, ip: meta.ip, requestId: meta.requestId }, 'auth.password_reset', 'app_user', u.id, undefined, { via: 'otp' });
      invalidateUserSessions(u.id);
      return {};
    });
    if ((r as any).__error) throw (r as any).__error;
  }
}
