import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { csv } from '../common/pdf';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { Audience, AUDIENCE_MATCH, checkAudience, describeAudience, myAudienceKeys, resolveAudience } from './audience';

async function names(q: Q) {
  const classes = Object.fromEntries((await q.many(`SELECT id, name FROM school_class`)).map(r => [r.id, r.name]));
  const sections = Object.fromEntries((await q.many(`SELECT s.id, c.name || '-' || s.name AS l FROM section s JOIN school_class c ON c.id = s.class_id`)).map(r => [r.id, r.l]));
  return { classes, sections };
}

/** Publishes a notice: in-app to everyone in the audience, WhatsApp/SMS to guardians for urgent/holiday notices. */
export async function publishNotice(q: Q, notifications: NotificationsService, tenantId: string, noticeId: string) {
  const n = await q.one(`UPDATE notice SET status = 'published' WHERE id = $1 RETURNING id, title, body, audience, category, version`, [noticeId]);
  const users = await resolveAudience(q, n.audience);
  const guardians = ['urgent', 'holiday'].includes(n.category)
    ? (await q.many<{ id: string }>(`SELECT id FROM guardian WHERE user_id = ANY($1)`, [users])).map(g => g.id) : [];
  await notifications.notify(q, tenantId, {
    event: n.category === 'holiday' ? 'HOLIDAY_NOTICE' : 'NOTICE_PUBLISHED', dedupeKey: `notice:${noticeId}:v${n.version}`,
    toUsers: users, toGuardians: guardians, title: n.title, body: n.body.slice(0, 300), link: '/notices',
    priority: n.category === 'urgent' ? 'urgent' : 'normal',
  });
  return users.length;
}

@Injectable()
export class NoticesService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------ notices
  async createNotice(a: AuthCtx, b: { title: string; body: string; audience: Audience; publishAt?: string | null; category?: string; attachmentId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      await checkAudience(q, a, 'notices.create', b.audience);
      if (b.category === 'urgent' && a.perms['notices.create'] !== 'school') throw Errors.forbidden('Only the office can send urgent notices.');
      const scheduled = b.publishAt && Date.parse(b.publishAt) > Date.now() + 60_000;
      const n = await q.one(
        `INSERT INTO notice (tenant_id, title, body, audience, publish_at, status, created_by, category, attachment_id)
         VALUES ($1,$2,$3,$4,$5,'scheduled',$6,$7,$8) RETURNING id`,
        [a.tenantId, b.title, b.body, JSON.stringify(b.audience), scheduled ? b.publishAt : new Date().toISOString(), a.userId, b.category ?? 'general', b.attachmentId ?? null]);
      const reached = scheduled ? (await resolveAudience(q, b.audience)).length : await publishNotice(q, this.notifications, a.tenantId, n.id);
      await audit(q, actor(a), scheduled ? 'notice.scheduled' : 'notice.published', 'notice', n.id, undefined, b);
      return { id: n.id, status: scheduled ? 'scheduled' : 'published', recipients: reached };
    });
  }

  async updateNotice(a: AuthCtx, id: string, b: { title?: string; body?: string; action?: 'cancel' | 'archive'; reason?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.one(`SELECT * FROM notice WHERE id = $1 FOR UPDATE`, [id]);
      if (!n) throw Errors.notFound('Notice');
      if (n.created_by !== a.userId && a.perms['notices.create'] !== 'school') throw Errors.forbidden();
      if (b.action === 'cancel') {
        if (n.status !== 'scheduled') throw Errors.conflict('Only scheduled notices can be cancelled; archive a published one.');
        await q.exec(`UPDATE notice SET status = 'cancelled', cancelled_reason = $2 WHERE id = $1`, [id, b.reason ?? null]);
      } else if (b.action === 'archive') {
        await q.exec(`UPDATE notice SET status = 'archived' WHERE id = $1`, [id]);
      } else {
        // FR-NOT-02: changes after publication are versioned
        await q.exec(`UPDATE notice SET title = COALESCE($2, title), body = COALESCE($3, body), version = version + CASE WHEN status = 'published' THEN 1 ELSE 0 END WHERE id = $1`,
          [id, b.title ?? null, b.body ?? null]);
        if (n.status === 'published') await publishNotice(q, this.notifications, a.tenantId, id);
      }
      await audit(q, actor(a), `notice.${b.action ?? 'updated'}`, 'notice', id, { title: n.title, body: n.body, status: n.status, version: n.version }, b);
      return { id };
    });
  }

  /** Notice board: notices whose audience includes me (FR-NOT-04 read status). Office staff also see everything they manage. */
  async board(a: AuthCtx, f: { manage?: boolean; limit?: number }) {
    return this.db.tx(a.tenantId, async q => {
      const k = await myAudienceKeys(q, a);
      const manage = f.manage && !!a.perms['notices.create'];
      const rows = await q.many(
        `SELECT n.id, n.title, n.body, n.category, n.status, n.publish_at AS "publishAt", n.version, n.audience, n.attachment_id AS "attachmentId",
                u.full_name AS "createdBy", n.created_by = $1::uuid AS "isMine",
                (SELECT read_at FROM notice_read r WHERE r.notice_id = n.id AND r.user_id = $1::uuid) AS "readAt",
                (SELECT count(*)::int FROM notice_read r WHERE r.notice_id = n.id) AS "readCount"
           FROM notice n JOIN app_user u ON u.id = n.created_by
          WHERE ${manage ? `($5 OR n.created_by = $1::uuid) AND $2::text[] IS NOT NULL AND $3::uuid[] IS NOT NULL AND $4::uuid[] IS NOT NULL` :`n.status = 'published' AND n.publish_at <= now() AND $5::boolean IS NOT NULL AND (${AUDIENCE_MATCH('n.audience')} OR n.created_by = $1::uuid)`}
          ORDER BY n.publish_at DESC LIMIT $6`,
        [a.userId, k.roles, k.sections, k.classes, manage ? a.perms['notices.create'] === 'school' : false, f.limit ?? 100]);
      const nm = await names(q);
      for (const r of rows) r.audienceLabel = describeAudience(r.audience, nm);
      return rows;
    });
  }

  async markNoticeRead(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, q => q.exec(`INSERT INTO notice_read (notice_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, a.userId]));
  }

  async audiencePreview(a: AuthCtx, aud: Audience, perm = 'notices.create') {
    return this.db.tx(a.tenantId, async q => {
      await checkAudience(q, a, perm, aud);
      return { recipients: (await resolveAudience(q, aud)).length };
    });
  }

  // ------------------------------------------------------ announcements (5.25)
  async createAnnouncement(a: AuthCtx, b: { title: string; message: string; priority: 'urgent' | 'important'; audience: Audience; startsAt: string; endsAt: string; linkUrl?: string | null; attachmentId?: string | null }) {
    if (Date.parse(b.endsAt) <= Date.parse(b.startsAt)) throw Errors.field('endsAt', 'End must be after start');
    if (Date.parse(b.endsAt) - Date.parse(b.startsAt) > 30 * 86400_000) throw Errors.field('endsAt', 'An announcement can run for at most 30 days');
    return this.db.tx(a.tenantId, async q => {
      await checkAudience(q, a, 'announcements.manage', b.audience);
      const users = await resolveAudience(q, b.audience);
      if (!users.length) throw Errors.field('audience', 'Nobody matches this audience');
      const live = Date.parse(b.startsAt) <= Date.now();
      const an = await q.one(
        `INSERT INTO announcement (tenant_id, title, message, link_url, attachment_id, priority, audience, recipient_count, starts_at, ends_at, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [a.tenantId, b.title, b.message, b.linkUrl ?? null, b.attachmentId ?? null, b.priority, JSON.stringify(b.audience), users.length, b.startsAt, b.endsAt,
          live ? 'active' : 'scheduled', a.userId]);
      for (const u of users) await q.exec(`INSERT INTO announcement_recipient (announcement_id, user_id, tenant_id) VALUES ($1,$2,$3)`, [an.id, u, a.tenantId]);
      if (live) await this.notifications.notify(q, a.tenantId, {
        event: 'URGENT_ANNOUNCEMENT', dedupeKey: `ann:${an.id}`, toUsers: users, title: b.title, body: b.message.slice(0, 300), priority: 'urgent', link: '/notices',
      });
      await audit(q, actor(a), 'announcement.published', 'announcement', an.id, undefined, { ...b, recipients: users.length });
      return { id: an.id, recipients: users.length, status: live ? 'active' : 'scheduled' };
    });
  }

  /** Popups to show now: urgent first, then oldest (FR-POP-02/03/06). */
  async activeForMe(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT an.id, an.title, an.message, an.link_url AS "linkUrl", an.attachment_id AS "attachmentId", an.priority, an.starts_at AS "startsAt", an.ends_at AS "endsAt"
           FROM announcement_recipient ar JOIN announcement an ON an.id = ar.announcement_id
          WHERE ar.user_id = $1 AND ar.acknowledged_at IS NULL AND an.status IN ('active','scheduled') AND an.starts_at <= now() AND an.ends_at > now()
          ORDER BY an.priority = 'urgent' DESC, an.starts_at`, [a.userId]);
      if (rows.length) await q.exec(
        `UPDATE announcement_recipient SET times_shown = times_shown + 1, first_shown_at = COALESCE(first_shown_at, now()) WHERE user_id = $1 AND announcement_id = ANY($2)`,
        [a.userId, rows.map(r => r.id)]);
      return rows;
    });
  }

  async acknowledge(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.exec(`UPDATE announcement_recipient SET acknowledged_at = COALESCE(acknowledged_at, now()) WHERE announcement_id = $1 AND user_id = $2`, [id, a.userId]);
      if (!n) throw Errors.notFound('Announcement');
      return { acknowledged: true };
    });
  }

  listAnnouncements(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT an.id, an.title, an.priority, an.status, an.starts_at AS "startsAt", an.ends_at AS "endsAt", an.recipient_count AS "recipients",
              (SELECT count(*)::int FROM announcement_recipient r WHERE r.announcement_id = an.id AND r.acknowledged_at IS NOT NULL) AS "read",
              u.full_name AS "createdBy",
              CASE WHEN an.status = 'withdrawn' THEN 'withdrawn' WHEN an.ends_at <= now() THEN 'expired' WHEN an.starts_at > now() THEN 'scheduled' ELSE 'active' END AS "state"
         FROM announcement an JOIN app_user u ON u.id = an.created_by ORDER BY an.created_at DESC LIMIT 100`));
  }

  /** FR-POP-04: read / not-read report (JSON or CSV export). */
  async acknowledgements(a: AuthCtx, id: string, format?: 'csv') {
    return this.db.tx(a.tenantId, async q => {
      const an = await q.one(`SELECT title FROM announcement WHERE id = $1`, [id]);
      if (!an) throw Errors.notFound('Announcement');
      const rows = await q.many(
        `SELECT u.full_name AS "name", COALESCE(u.mobile, u.email::text) AS contact,
                (SELECT string_agg(r.code, ', ') FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE ur.user_id = u.id AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)) AS roles,
                ar.first_shown_at AS "firstShownAt", ar.times_shown AS "timesShown", ar.acknowledged_at AS "acknowledgedAt", ar.reminded_at AS "remindedAt"
           FROM announcement_recipient ar JOIN app_user u ON u.id = ar.user_id WHERE ar.announcement_id = $1
          ORDER BY ar.acknowledged_at IS NOT NULL, u.full_name`, [id]);
      if (format === 'csv') return csv(['Name', 'Contact', 'Roles', 'First shown', 'Times shown', 'Read at'],
        rows.map(r => [r.name, r.contact, r.roles, r.firstShownAt ?? '', r.timesShown, r.acknowledgedAt ?? 'not read']));
      return { title: an.title, read: rows.filter(r => r.acknowledgedAt).length, notRead: rows.filter(r => !r.acknowledgedAt).length, rows };
    });
  }

  async remind(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const an = await q.one(`SELECT title, message FROM announcement WHERE id = $1`, [id]);
      if (!an) throw Errors.notFound('Announcement');
      const users = await q.many<{ user_id: string }>(
        `UPDATE announcement_recipient SET reminded_at = now() WHERE announcement_id = $1 AND acknowledged_at IS NULL RETURNING user_id`, [id]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'URGENT_ANNOUNCEMENT', dedupeKey: `ann:${id}:remind:${Date.now()}`, toUsers: users.map(u => u.user_id),
        title: `Reminder: ${an.title}`, body: an.message.slice(0, 300), priority: 'urgent', link: '/notices',
      });
      await audit(q, actor(a), 'announcement.reminded', 'announcement', id, undefined, { users: users.length });
      return { reminded: users.length };
    });
  }

  async withdraw(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.exec(`UPDATE announcement SET status = 'withdrawn' WHERE id = $1 AND status IN ('scheduled','active')`, [id]);
      if (!n) throw Errors.conflict('This announcement is not active.');
      await audit(q, actor(a), 'announcement.withdrawn', 'announcement', id);
      return { id, status: 'withdrawn' };
    });
  }

  // ------------------------------------------------------------ calendar
  async calendar(a: AuthCtx, from: string, to: string) {
    return this.db.tx(a.tenantId, async q => {
      const holidays = await q.many(`SELECT id, title, starts_on AS "startsOn", ends_on AS "endsOn", 'holiday' AS kind FROM holiday WHERE ends_on >= $1 AND starts_on <= $2`, [from, to]);
      const events = await q.many(`SELECT id, title, starts_on AS "startsOn", ends_on AS "endsOn", kind, details FROM calendar_event WHERE ends_on >= $1 AND starts_on <= $2`, [from, to]);
      const meetings = await q.many(
        `SELECT m.id, m.title, m.starts_at AS "startsAt", m.ends_at AS "endsAt", 'meeting' AS kind, m.status FROM meeting_invitation m
          WHERE m.starts_at::date BETWEEN $1 AND $2 AND m.status <> 'cancelled'
            AND (m.organiser_id = $3 OR EXISTS (SELECT 1 FROM meeting_invitee mi WHERE mi.meeting_id = m.id AND mi.guardian_id = $4))`,
        [from, to, a.userId, a.guardianId ?? '00000000-0000-0000-0000-000000000000']);
      const appointments = await q.many(
        `SELECT r.id, 'Appointment: ' || r.purpose_category AS title, lower(sl.during) AS "startsAt", upper(sl.during) AS "endsAt", 'appointment' AS kind, r.status
           FROM appointment_request r JOIN appointment_slot sl ON sl.id = r.slot_id
          WHERE lower(sl.during)::date BETWEEN $1 AND $2 AND r.status IN ('pending','approved','reschedule_proposed')
            AND (sl.host_user_id = $3 OR r.guardian_id = $4)`, [from, to, a.userId, a.guardianId ?? '00000000-0000-0000-0000-000000000000']);
      return { from, to, items: [...holidays, ...events, ...meetings, ...appointments] };
    });
  }

  async createEvent(a: AuthCtx, b: { title: string; kind: 'event' | 'ptm' | 'exam' | 'other'; startsOn: string; endsOn: string; details?: string | null; campusId?: string | null; notify?: boolean }) {
    if (b.endsOn < b.startsOn) throw Errors.field('endsOn', 'End date must not be before start date');
    return this.db.tx(a.tenantId, async q => {
      const e = await q.one(`INSERT INTO calendar_event (tenant_id, campus_id, title, kind, starts_on, ends_on, details, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, b.campusId ?? null, b.title, b.kind, b.startsOn, b.endsOn, b.details ?? null, a.userId]);
      if (b.notify) {
        const users = await resolveAudience(q, { all: true });
        await this.notifications.notify(q, a.tenantId, { event: 'EVENT_REMINDER', dedupeKey: `event:${e.id}`, toUsers: users,
          title: b.title, body: `${b.startsOn}${b.endsOn !== b.startsOn ? ` to ${b.endsOn}` : ''}${b.details ? ` — ${b.details}` : ''}`, link: '/calendar' });
      }
      await audit(q, actor(a), 'calendar.event_created', 'calendar_event', e.id, undefined, b);
      return { id: e.id };
    });
  }

  async deleteEvent(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.exec(`DELETE FROM calendar_event WHERE id = $1`, [id]);
      if (!n) throw Errors.notFound('Event');
      await audit(q, actor(a), 'calendar.event_deleted', 'calendar_event', id);
    });
  }
}
