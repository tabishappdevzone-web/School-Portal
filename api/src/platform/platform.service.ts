import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit, AuditActor } from '../common/audit';
import { AuthCtx } from '../auth/auth.context';
import { issueUserToken } from '../auth/auth.service';
import { invalidateUserSessions } from '../auth/auth.guard';
import { MessagingService } from '../messaging/messaging.service';
import { ensureUser, grantRoles } from '../users/users.service';
import { DEFAULT_SETTINGS } from '../setup/setup.service';

export interface SchoolUpdate {
  name?: string; status?: 'active' | 'suspended' | 'closed'; statusReason?: string | null; timezone?: string; currency?: string;
  profile?: { address?: string; city?: string; phone?: string; email?: string; website?: string };
  numbering?: { applicationPrefix?: string; grPrefix?: string; employeePrefix?: string };
}

/** Headline numbers for one school. Aggregates only: the platform never reads pupils' or staff records here. */
const COUNTS = `
  SELECT (SELECT count(*) FROM campus WHERE archived_at IS NULL)::int AS campuses,
         (SELECT count(*) FROM student WHERE status = 'active')::int AS students,
         (SELECT count(*) FROM student WHERE status <> 'active')::int AS "pastStudents",
         (SELECT count(*) FROM staff st WHERE st.status <> 'left' AND (st.department ILIKE 'teach%'
            OR EXISTS (SELECT 1 FROM user_role ur JOIN role r ON r.id = ur.role_id AND r.code = 'teacher'
                        WHERE ur.user_id = st.user_id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date))
            OR EXISTS (SELECT 1 FROM teacher_assignment ta WHERE ta.staff_id = st.id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date))))::int AS teachers,
         (SELECT count(*) FROM staff WHERE status <> 'left')::int AS staff,
         (SELECT count(DISTINCT sg.guardian_id) FROM student_guardian sg JOIN student s ON s.id = sg.student_id AND s.status = 'active')::int AS parents,
         (SELECT count(*) FROM school_class)::int AS classes,
         (SELECT count(*) FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active)::int AS sections,
         (SELECT count(*) FROM app_user WHERE status = 'active')::int AS "activeUsers",
         (SELECT max(last_login_at) FROM app_user) AS "lastSignInAt",
         (SELECT name FROM academic_session WHERE is_active LIMIT 1) AS session`;

const ADMIN_USERS = `
  SELECT DISTINCT u.id, u.full_name AS "fullName", u.email, u.mobile, u.status, u.last_login_at AS "lastLoginAt",
         (u.locked_until IS NOT NULL AND u.locked_until > now()) AS locked
    FROM app_user u JOIN user_role ur ON ur.user_id = u.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)
    JOIN role r ON r.id = ur.role_id AND r.code = 'school_admin'
   ORDER BY u.full_name`;

/**
 * Super Admin panel (SRS 5.17): every school on the platform with its size and status, and the changes the
 * platform operator may make to one school — profile, status (with a reason), campuses and the School Admin
 * accounts. Every change is written to that school's audit log, marked as made by the platform.
 */
@Injectable()
export class PlatformService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  private schoolIds() {
    return this.db.tx(null, q => q.many<{ id: string; code: string; name: string; status: string; timezone: string; currency: string; settings: any; createdAt: string; updatedAt: string }>(
      `SELECT id, code, name, status, timezone, currency, settings, created_at AS "createdAt", updated_at AS "updatedAt"
         FROM tenant WHERE code <> 'platform' ORDER BY name`));
  }

  /** Who made the change, for the school's audit log (the platform user lives in the platform tenant). */
  private async by(a: AuthCtx) {
    const u = await this.db.tx(a.tenantId, q => q.one<{ full_name: string }>(`SELECT full_name FROM app_user WHERE id = $1`, [a.userId]));
    return { byPlatformUser: a.userId, byPlatformName: u?.full_name ?? 'Platform operator' };
  }
  private actor(a: AuthCtx, schoolId: string): AuditActor { return { tenantId: schoolId, userId: null, ip: a.ip, requestId: a.requestId }; }

  /** All schools with their numbers, and platform totals. */
  async overview() {
    const schools = await this.schoolIds();
    const rows: any[] = [];
    for (const s of schools) {
      const c = await this.db.tx(s.id, async q => ({
        ...(await q.one(COUNTS)),
        admins: (await q.many(ADMIN_USERS)).map(x => ({ fullName: x.fullName, email: x.email, mobile: x.mobile, status: x.status })),
      }));
      const p = { ...DEFAULT_SETTINGS.profile, ...(s.settings?.profile ?? {}) };
      rows.push({ id: s.id, code: s.code, name: s.name, status: s.status, statusReason: s.settings?.platform?.statusReason ?? null,
        city: p.city || null, phone: p.phone || null, email: p.email || null, createdAt: s.createdAt, ...c });
    }
    const sum = (k: string) => rows.reduce((n, r: any) => n + (r[k] ?? 0), 0);
    return {
      totals: {
        schools: rows.length, active: rows.filter(r => r.status === 'active').length, suspended: rows.filter(r => r.status === 'suspended').length,
        closed: rows.filter(r => r.status === 'closed').length, students: sum('students'), teachers: sum('teachers'), staff: sum('staff'),
        parents: sum('parents'), campuses: sum('campuses'), activeUsers: sum('activeUsers'),
      },
      schools: rows,
    };
  }

  /** One school: profile, numbers by campus, campuses, School Admin accounts and the platform's change history. */
  async detail(id: string) {
    return this.db.tx(id, async q => {
      const t = await q.one(`SELECT id, code, name, status, timezone, currency, settings, created_at AS "createdAt", updated_at AS "updatedAt" FROM tenant WHERE id = $1`, [id]);
      if (!t || t.code === 'platform') throw Errors.notFound('School');
      const counts = await q.one(COUNTS);
      const campuses = await q.many(
        `SELECT c.id, c.name, c.address, c.archived_at AS "archivedAt",
                (SELECT count(DISTINCT e.student_id) FROM enrolment e JOIN section s ON s.id = e.section_id JOIN school_class sc ON sc.id = s.class_id
                  JOIN student st ON st.id = e.student_id AND st.status = 'active' WHERE e.status = 'active' AND sc.campus_id = c.id)::int AS students,
                (SELECT count(*) FROM staff st WHERE st.campus_id = c.id AND st.status <> 'left')::int AS staff,
                (SELECT count(*) FROM school_class sc WHERE sc.campus_id = c.id)::int AS classes
           FROM campus c ORDER BY c.archived_at NULLS FIRST, c.created_at`);
      const students = await q.many(`SELECT status, count(*)::int AS n FROM student GROUP BY status ORDER BY status`);
      const roles = await q.many(
        `SELECT r.code, r.name, count(DISTINCT ur.user_id)::int AS n FROM user_role ur JOIN role r ON r.id = ur.role_id
          JOIN app_user u ON u.id = ur.user_id AND u.status IN ('active','invited')
          WHERE ur.valid_to IS NULL OR ur.valid_to >= current_date GROUP BY r.code, r.name ORDER BY n DESC, r.name`);
      const admins = await q.many(ADMIN_USERS);
      const history = await q.many(
        `SELECT id::text, action, old_value AS "oldValue", new_value AS "newValue", at FROM audit_log
          WHERE tenant_id = $1 AND (action LIKE 'tenant.%' OR action LIKE 'platform.%') ORDER BY at DESC LIMIT 50`, [id]);
      const settings = t.settings ?? {};
      return {
        id: t.id, code: t.code, name: t.name, status: t.status, statusReason: settings.platform?.statusReason ?? null,
        timezone: t.timezone, currency: t.currency, createdAt: t.createdAt, updatedAt: t.updatedAt,
        profile: { ...DEFAULT_SETTINGS.profile, ...(settings.profile ?? {}) },
        numbering: { ...DEFAULT_SETTINGS.numbering, ...(settings.numbering ?? {}) },
        counts, campuses, studentsByStatus: students, usersByRole: roles, admins,
        history: history.map(h => ({ ...h, by: h.newValue?.byPlatformName ?? null })),
      };
    });
  }

  async update(a: AuthCtx, id: string, b: SchoolUpdate) {
    if (id === a.tenantId) throw Errors.forbidden('The platform tenant cannot be changed here.');
    const by = await this.by(a);
    return this.db.tx(id, async q => {
      const old = await q.one(`SELECT code, name, status, timezone, currency, settings FROM tenant WHERE id = $1 FOR UPDATE`, [id]);
      if (!old || old.code === 'platform') throw Errors.notFound('School');
      if (b.status && b.status !== 'active' && b.status !== old.status && !b.statusReason?.trim()) {
        throw Errors.field('statusReason', 'Write why the school is suspended or closed; the school admin sees it.');
      }
      if (b.status === 'active' && old.status === 'closed') throw Errors.conflict('A closed school cannot be reopened here. Contact support to restore it.');
      const settings = { ...(old.settings ?? {}) };
      if (b.profile) settings.profile = { ...DEFAULT_SETTINGS.profile, ...(settings.profile ?? {}), ...b.profile };
      if (b.numbering) settings.numbering = { ...DEFAULT_SETTINGS.numbering, ...(settings.numbering ?? {}), ...b.numbering };
      // What actually changes (field → from / to), for the history; nothing changed means nothing to save.
      const oldP = { ...DEFAULT_SETTINGS.profile, ...(old.settings?.profile ?? {}) }, oldN = { ...DEFAULT_SETTINGS.numbering, ...(old.settings?.numbering ?? {}) };
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const cmp = (k: string, from: unknown, to: unknown) => { if (to !== undefined && (from ?? '') !== (to ?? '')) changes[k] = { from: from ?? null, to }; };
      cmp('name', old.name, b.name); cmp('timezone', old.timezone, b.timezone); cmp('currency', old.currency, b.currency); cmp('status', old.status, b.status);
      for (const [k, v] of Object.entries(b.profile ?? {})) cmp(`profile.${k}`, (oldP as any)[k], v);
      for (const [k, v] of Object.entries(b.numbering ?? {})) cmp(`numbering.${k}`, (oldN as any)[k], v);
      if (!Object.keys(changes).length) return { id, signedOut: 0, unchanged: true };
      if (b.status && b.status !== old.status) {
        settings.platform = { ...(settings.platform ?? {}), statusReason: b.status === 'active' ? null : b.statusReason!.trim(), statusChangedAt: new Date().toISOString() };
      }
      await q.exec(
        `UPDATE tenant SET name = COALESCE($2, name), status = COALESCE($3, status), timezone = COALESCE($4, timezone), currency = COALESCE($5, currency),
                settings = $6, updated_at = now() WHERE id = $1`,
        [id, b.name ?? null, b.status ?? null, b.timezone ?? null, b.currency ?? null, JSON.stringify(settings)]);
      // Suspending or closing a school signs everyone out at once.
      let signedOut = 0;
      if (b.status && b.status !== 'active' && old.status === 'active') {
        const users = await q.many<{ user_id: string }>(`UPDATE device_session SET revoked_at = now() WHERE revoked_at IS NULL RETURNING user_id`);
        signedOut = new Set(users.map(u => u.user_id)).size;
        for (const u of users) invalidateUserSessions(u.user_id);
      }
      await audit(q, this.actor(a, id), changes.status ? `tenant.${b.status === 'active' ? 'reactivated' : b.status}` : 'tenant.updated', 'tenant', id,
        Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.from])),
        { changes, ...(changes.status && b.statusReason ? { statusReason: b.statusReason.trim() } : {}), ...by, signedOut });
      return { id, signedOut };
    });
  }

  async addCampus(a: AuthCtx, id: string, b: { name: string; address?: string | null }) {
    const by = await this.by(a);
    return this.db.tx(id, async q => {
      await this.mustExist(q, id);
      if (await q.one(`SELECT 1 FROM campus WHERE lower(name) = lower($1)`, [b.name])) throw Errors.field('name', 'This school already has a campus with this name', 'DUPLICATE');
      const c = await q.one<{ id: string }>(`INSERT INTO campus (tenant_id, name, address) VALUES ($1,$2,$3) RETURNING id`, [id, b.name.trim(), b.address?.trim() || null]);
      await audit(q, this.actor(a, id), 'platform.campus_added', 'campus', c!.id, undefined, { ...b, ...by });
      return { id: c!.id };
    });
  }

  async renameCampus(a: AuthCtx, id: string, campusId: string, b: { name: string; address?: string | null }) {
    const by = await this.by(a);
    return this.db.tx(id, async q => {
      await this.mustExist(q, id);
      const old = await q.one(`SELECT name, address FROM campus WHERE id = $1`, [campusId]);
      if (!old) throw Errors.notFound('Campus');
      if (await q.one(`SELECT 1 FROM campus WHERE lower(name) = lower($1) AND id <> $2`, [b.name, campusId])) throw Errors.field('name', 'This school already has a campus with this name', 'DUPLICATE');
      await q.exec(`UPDATE campus SET name = $2, address = $3, updated_at = now() WHERE id = $1`, [campusId, b.name.trim(), b.address?.trim() || null]);
      await audit(q, this.actor(a, id), 'platform.campus_updated', 'campus', campusId, old, { ...b, ...by });
      return { id: campusId };
    });
  }

  /** Another School Admin for the school (for example when the first one leaves); they are invited to set a password. */
  async addAdmin(a: AuthCtx, id: string, b: { fullName: string; email?: string; mobile?: string }) {
    const by = await this.by(a);
    return this.db.tx(id, async q => {
      await this.mustExist(q, id);
      const taken = await q.one(`SELECT id FROM app_user WHERE ($1::citext IS NOT NULL AND email = $1::citext) OR ($2::text IS NOT NULL AND mobile = $2)`, [b.email ?? null, b.mobile ?? null]);
      const role = await q.one<{ id: string }>(`SELECT id FROM role WHERE code = 'school_admin' AND tenant_id IS NULL`);
      let userId: string; let url: string | undefined;
      if (taken) {
        // An existing account of this school (say the Principal) becomes a School Admin as well.
        userId = taken.id;
        if (await q.one(`SELECT 1 FROM user_role WHERE user_id = $1 AND role_id = $2 AND (valid_to IS NULL OR valid_to >= current_date)`, [userId, role!.id])) {
          throw Errors.conflict('This person is already a School Admin of this school.');
        }
      } else {
        const u = await ensureUser(q, this.messaging, id, { fullName: b.fullName, email: b.email, mobile: b.mobile, invite: 'password' });
        userId = u.userId; url = u.invitation?.url;
      }
      await grantRoles(q, id, userId, [{ id: role!.id, campusId: null }]);
      await audit(q, this.actor(a, id), 'platform.admin_added', 'app_user', userId, undefined, { fullName: b.fullName, email: b.email, mobile: b.mobile, existing: !!taken, ...by });
      return { id: userId, existing: !!taken, ...(config.devExposeCodes && url ? { devInvitationUrl: url } : {}) };
    });
  }

  /** Suspend or reactivate a School Admin account, unlock it, or send a new invitation / password reset link. */
  async adminAction(a: AuthCtx, id: string, userId: string, action: 'suspend' | 'activate' | 'unlock' | 'reset') {
    const by = await this.by(a);
    const r = await this.db.tx(id, async q => {
      await this.mustExist(q, id);
      const u = await q.one(`SELECT u.status, u.email, u.mobile, u.password_hash IS NOT NULL AS "hasPassword" FROM app_user u
        JOIN user_role ur ON ur.user_id = u.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date) JOIN role r ON r.id = ur.role_id AND r.code = 'school_admin'
        WHERE u.id = $1 LIMIT 1`, [userId]);
      if (!u) throw Errors.notFound('School Admin');
      let out: any = { id: userId };
      if (action === 'suspend') {
        if (u.status === 'suspended' || u.status === 'deactivated') throw Errors.conflict('This account is already not active.');
        const others = await q.one<{ n: number }>(`SELECT count(DISTINCT u.id)::int AS n FROM app_user u JOIN user_role ur ON ur.user_id = u.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)
          JOIN role r ON r.id = ur.role_id AND r.code = 'school_admin' WHERE u.status IN ('active','invited') AND u.id <> $1`, [userId]);
        if (!others!.n) throw Errors.conflict('This is the school\'s only School Admin. Add another School Admin first.');
        await q.exec(`UPDATE app_user SET status = 'suspended', updated_at = now() WHERE id = $1`, [userId]);
        await q.exec(`UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [userId]);
        out.status = 'suspended';
      } else if (action === 'activate') {
        if (u.status !== 'suspended' && u.status !== 'deactivated') throw Errors.conflict('This account is already active.');
        const next = u.hasPassword ? 'active' : 'invited';
        await q.exec(`UPDATE app_user SET status = $2, failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1`, [userId, next]);
        out.status = next;
      } else if (action === 'unlock') {
        await q.exec(`UPDATE app_user SET failed_logins = 0, locked_until = NULL, updated_at = now() WHERE id = $1`, [userId]);
      } else {
        if (u.status === 'suspended' || u.status === 'deactivated') throw Errors.conflict('Reactivate the account first.');
        const purpose = u.status === 'invited' ? 'invite' : 'password_reset';
        const t = await issueUserToken(q, id, userId, purpose);
        await this.messaging.send({ tenantId: id, to: u.email || u.mobile, channel: u.email ? 'email' : 'sms', event: purpose.toUpperCase(),
          text: purpose === 'invite' ? `Set your School Portal password: ${t.url}` : `Reset your School Portal password (valid 15 minutes): ${t.url}` });
        out = { ...out, sent: true, purpose, ...(config.devExposeCodes ? { devUrl: t.url } : {}) };
      }
      await audit(q, this.actor(a, id), `platform.admin_${action}`, 'app_user', userId, { status: u.status }, { ...by, status: out.status });
      return out;
    });
    if (action === 'suspend') invalidateUserSessions(userId);
    return r;
  }

  private async mustExist(q: Q, id: string) {
    const t = await q.one(`SELECT code FROM tenant WHERE id = $1`, [id]);
    if (!t || t.code === 'platform') throw Errors.notFound('School');
  }
}
