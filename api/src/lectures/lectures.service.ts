import { Injectable, Logger } from '@nestjs/common';
import crypto from 'node:crypto';
import { Db, Q } from '../db/db.service';
import { AuthCtx } from '../auth/auth.context';
import { audit } from '../common/audit';
import { ApiError, Errors } from '../common/errors';
import { randomToken, sha256 } from '../common/crypto';
import { teacherSectionIds, teachesSubject } from '../common/academic-scope';
import { config } from '../config';
import { MessagingService } from '../messaging/messaging.service';
import { NotificationsService } from '../notifications/notifications.service';
import { bbbEndSig, createRoom, endRoom, joinUrl, listRecordings, roomKey, verifyBbbAnalytics } from './video';

const actor = (a: AuthCtx) => ({ tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId });
const JOIN_EARLY_MIN = 10;
const TOKEN_TTL_SEC = 120;
const HEARTBEAT_GRACE_SEC = 75;

const SELECT = `
  SELECT l.id, l.title, l.description, l.section_id AS "sectionId", c.name || '-' || sec.name AS "sectionLabel", l.subject_id AS "subjectId", sb.name AS "subjectName",
         l.host_staff_id AS "hostStaffId", hs.full_name AS "hostName", l.starts_at AS "startsAt", l.ends_at AS "endsAt", l.status, l.record, l.provider,
         l.actual_start_at AS "actualStartAt", l.actual_end_at AS "actualEndAt", l.series_id AS "seriesId", l.cancel_reason AS "cancelReason",
         (SELECT count(*)::int FROM lecture_recording r WHERE r.lecture_id = l.id AND r.deleted_at IS NULL AND r.expires_at > now()) AS recordings
    FROM online_lecture l JOIN section sec ON sec.id = l.section_id JOIN school_class c ON c.id = sec.class_id
    JOIN subject sb ON sb.id = l.subject_id JOIN staff hs ON hs.id = l.host_staff_id`;

@Injectable()
export class LecturesService {
  private readonly log = new Logger('Lectures');
  constructor(private readonly db: Db, private readonly messaging: MessagingService, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------- scope
  /** Sections whose lectures the caller may see; null = whole school. */
  private async visibleSections(q: Q, a: AuthCtx, studentId?: string): Promise<string[] | null> {
    const scope = a.perms['lectures.view'] ?? a.perms['lectures.schedule'];
    if (!scope) throw Errors.forbidden();
    if (scope === 'school' || a.perms['lectures.observe']) return studentId ? (await q.many(`SELECT section_id FROM enrolment WHERE student_id = $1 AND status = 'active'`, [studentId])).map(r => r.section_id) : null;
    if (scope === 'assigned') return teacherSectionIds(q, a.staffId);
    if (scope === 'own') return (await q.many(`SELECT section_id FROM enrolment WHERE student_id = $1 AND status = 'active'`, [a.studentId])).map(r => r.section_id);
    // linked: guardian's children (optionally one child)
    return (await q.many(
      `SELECT e.section_id FROM student_guardian sg JOIN enrolment e ON e.student_id = sg.student_id AND e.status = 'active'
        WHERE sg.guardian_id = $1 AND sg.access_status = 'active' AND ($2::uuid IS NULL OR sg.student_id = $2)`, [a.guardianId, studentId ?? null])).map(r => r.section_id);
  }

  private async lectureFor(q: Q, a: AuthCtx, id: string) {
    const l = await q.one(`${SELECT} WHERE l.id = $1`, [id]);
    if (!l) throw Errors.notFound('Lecture');
    const sections = await this.visibleSections(q, a);
    if (sections && !sections.includes(l.sectionId) && l.hostStaffId !== a.staffId) throw Errors.notFound('Lecture');
    return l;
  }

  private canManage(a: AuthCtx, l: { hostStaffId: string }) {
    return a.perms['lectures.observe'] === 'school' && a.perms['lectures.view'] === 'school' ? true : !!a.perms['lectures.schedule'] && l.hostStaffId === a.staffId;
  }

  // ------------------------------------------------------------- list
  list(a: AuthCtx, f: { from: string; to: string; sectionId?: string; studentId?: string; status?: string }) {
    return this.db.tx(a.tenantId, async q => {
      if (f.studentId && ['own', 'linked'].includes(a.perms['lectures.view'] ?? '') && a.perms['lectures.view'] === 'own' && f.studentId !== a.studentId) throw Errors.notFound('Student');
      const sections = await this.visibleSections(q, a, f.studentId);
      const tz = a.timezone;
      const rows = await q.many(
        `${SELECT} WHERE (l.starts_at AT TIME ZONE $1)::date BETWEEN $2 AND $3
            AND ($4::uuid[] IS NULL OR l.section_id = ANY($4) OR l.host_staff_id = $7) AND ($5::uuid IS NULL OR l.section_id = $5) AND ($6::text IS NULL OR l.status = $6)
          ORDER BY l.starts_at LIMIT 500`, [tz, f.from, f.to, sections, f.sectionId ?? null, f.status ?? null, a.staffId ?? '00000000-0000-0000-0000-000000000000']);
      // Attendance of the viewer (student) or the selected child (guardian) — FR-OLL-09
      const studentUser = a.perms['lectures.view'] === 'own' ? a.userId
        : f.studentId ? (await q.one(`SELECT user_id FROM student WHERE id = $1`, [f.studentId]))?.user_id : null;
      const now = Date.now();
      for (const r of rows) {
        const opens = new Date(r.startsAt).getTime() - JOIN_EARLY_MIN * 60_000;
        r.joinOpensAt = new Date(opens).toISOString();
        r.joinable = ['scheduled', 'live'].includes(r.status) && now >= opens && now <= new Date(r.endsAt).getTime() + (r.status === 'live' ? 30 * 60_000 : 0);
        r.canManage = this.canManage(a, r);
        if (studentUser) {
          const p = await q.one(`SELECT attendance, seconds_present AS "secondsPresent" FROM lecture_participant WHERE lecture_id = $1 AND user_id = $2`, [r.id, studentUser]);
          r.myAttendance = p?.attendance ?? (r.status === 'completed' ? 'absent' : null);
        }
      }
      return rows;
    });
  }

  // ------------------------------------------------------------- schedule
  /**
   * FR-OLL-01: teacher schedules for an assigned section and subject; weekly repeats;
   * clashes with the section timetable are warned (confirm with force=true); the
   * host cannot have two lectures at once (database exclusion constraint).
   */
  async create(a: AuthCtx, b: { sectionId: string; subjectId: string; title: string; description?: string; startsAt: string; durationMin: number; repeatWeeks: number; record: boolean; force: boolean; hostStaffId?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const host = a.perms['lectures.observe'] === 'school' && b.hostStaffId ? b.hostStaffId : a.staffId;
      if (!host) throw Errors.forbidden('Only teachers can host online lectures.');
      if (a.perms['lectures.schedule'] !== 'school' && !(await teachesSubject(q, host, b.sectionId, b.subjectId))) {
        throw Errors.forbidden('You can schedule lectures only for your own sections and subjects.');
      }
      const tz = a.timezone;
      const occurrences: { start: string; local: string }[] = [];
      for (let w = 0; w <= b.repeatWeeks; w++) {
        const r = await q.one(`SELECT (($1::timestamp + ($2 || ' weeks')::interval) AT TIME ZONE $3) AS s, ($1::timestamp + ($2 || ' weeks')::interval)::text AS local`, [b.startsAt, String(w), tz]);
        occurrences.push({ start: r.s.toISOString(), local: r.local });
      }
      if (new Date(occurrences[0].start).getTime() < Date.now() - 5 * 60_000) throw Errors.field('startsAt', 'The start time is in the past');
      // Timetable clash warnings
      const warnings: string[] = [];
      for (const o of occurrences) {
        const date = o.local.slice(0, 10), from = o.local.slice(11, 16);
        const to = (await q.one(`SELECT (($1::timestamp + ($2 || ' minutes')::interval)::time)::text AS t`, [o.local, String(b.durationMin)])).t.slice(0, 5);
        const clash = await q.many(
          `SELECT p.period_no, to_char(p.starts_at,'HH24:MI') AS s, to_char(p.ends_at,'HH24:MI') AS e, sb.name AS subject
             FROM timetable_entry te JOIN period p ON p.id = te.period_id JOIN subject sb ON sb.id = te.subject_id
            WHERE te.section_id = $1 AND p.day_of_week = EXTRACT(ISODOW FROM $2::date) AND p.starts_at < $4::time AND p.ends_at > $3::time
              AND te.version_id = (SELECT tv.id FROM timetable_version tv JOIN section s ON s.id = $1 JOIN school_class c ON c.id = s.class_id
                                    WHERE tv.campus_id = c.campus_id AND tv.status = 'published' AND tv.effective_from <= $2::date ORDER BY tv.effective_from DESC LIMIT 1)`,
          [b.sectionId, date, from, to]);
        for (const c of clash) warnings.push(`${date}: overlaps period ${c.period_no} (${c.s}–${c.e}, ${c.subject})`);
        const holiday = await q.one(`SELECT title FROM holiday WHERE $1::date BETWEEN starts_on AND ends_on LIMIT 1`, [date]);
        if (holiday) warnings.push(`${date}: ${holiday.title} (holiday)`);
      }
      if (warnings.length && !b.force) return { created: 0, needsConfirmation: true, warnings };

      const video = await this.messaging.config(q, a.tenantId, 'video');
      const series = b.repeatWeeks > 0 ? crypto.randomUUID() : null;
      const ids: string[] = [];
      try {
        for (const o of occurrences) {
          const r = await q.one(
            `INSERT INTO online_lecture (tenant_id, section_id, subject_id, host_staff_id, title, description, starts_at, ends_at, recurrence_rule, provider, record, series_id, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$7::timestamptz + ($8 || ' minutes')::interval,$9,$10,$11,$12,$13) RETURNING id`,
            [a.tenantId, b.sectionId, b.subjectId, host, b.title, b.description ?? null, o.start, String(b.durationMin),
              b.repeatWeeks ? `FREQ=WEEKLY;COUNT=${b.repeatWeeks + 1}` : null, video.provider, b.record, series, a.userId]);
          ids.push(r.id);
        }
      } catch (e: any) {
        if (e?.code === '23P01') throw new ApiError(409, 'LECTURE_CLASH', 'Host already has a lecture at that time', 'The teacher already has an online lecture at that time.');
        throw e;
      }
      const sec = await q.one(`SELECT c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id WHERE s.id = $1`, [b.sectionId]);
      const when = new Date(occurrences[0].start).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
      const { users, guardians } = await this.sectionAudience(q, b.sectionId);
      await this.notifications.notify(q, a.tenantId, { event: 'LECTURE_SCHEDULED', dedupeKey: `lecture:${series ?? ids[0]}:scheduled`, toUsers: users, toGuardians: guardians,
        title: `Online lecture: ${b.title}`, body: `${sec.label} · ${when}${b.repeatWeeks ? ` (weekly, ${b.repeatWeeks + 1} lectures)` : ''}`, link: '/lectures' });
      await audit(q, actor(a), 'lecture.scheduled', 'online_lecture', ids[0], undefined, { ...b, count: ids.length });
      return { created: ids.length, ids, warnings };
    });
  }

  private async sectionAudience(q: Q, sectionId: string) {
    const st = await q.many(`SELECT s.id, s.user_id FROM enrolment e JOIN student s ON s.id = e.student_id WHERE e.section_id = $1 AND e.status = 'active'`, [sectionId]);
    const guardians = (await q.many(`SELECT DISTINCT guardian_id FROM student_guardian WHERE student_id = ANY($1) AND access_status = 'active'`, [st.map(s => s.id)])).map(r => r.guardian_id);
    return { users: st.map(s => s.user_id).filter(Boolean) as string[], guardians };
  }

  async update(a: AuthCtx, id: string, b: { title?: string; startsAt?: string; durationMin?: number; cancel?: boolean; reason?: string; scope?: 'one' | 'series' }) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.lectureFor(q, a, id);
      if (!this.canManage(a, l)) throw Errors.forbidden();
      if (!['scheduled'].includes(l.status)) throw Errors.conflict('Only scheduled lectures can be changed.');
      const ids = b.scope === 'series' && l.seriesId
        ? (await q.many(`SELECT id FROM online_lecture WHERE series_id = $1 AND status = 'scheduled' AND starts_at >= $2`, [l.seriesId, l.startsAt])).map(r => r.id) : [id];
      if (b.cancel) {
        if (!b.reason?.trim()) throw Errors.field('reason', 'Give a reason for cancelling', 'REQUIRED');
        await q.exec(`UPDATE online_lecture SET status = 'cancelled', cancel_reason = $2 WHERE id = ANY($1)`, [ids, b.reason]);
      } else {
        try {
          if (b.startsAt) await q.exec(`UPDATE online_lecture SET starts_at = ($2::timestamp AT TIME ZONE $3), ends_at = ($2::timestamp AT TIME ZONE $3) + (COALESCE($4, extract(epoch FROM ends_at - starts_at)::int / 60) || ' minutes')::interval WHERE id = $1`,
            [id, b.startsAt, a.timezone, b.durationMin ?? null]);
          else if (b.durationMin) await q.exec(`UPDATE online_lecture SET ends_at = starts_at + ($2 || ' minutes')::interval WHERE id = ANY($1)`, [ids, String(b.durationMin)]);
          if (b.title) await q.exec(`UPDATE online_lecture SET title = $2 WHERE id = ANY($1)`, [ids, b.title]);
        } catch (e: any) {
          if (e?.code === '23P01') throw new ApiError(409, 'LECTURE_CLASH', 'Host already has a lecture at that time', 'The teacher already has an online lecture at that time.');
          throw e;
        }
      }
      const { users, guardians } = await this.sectionAudience(q, l.sectionId);
      await this.notifications.notify(q, a.tenantId, { event: 'LECTURE_SCHEDULED', dedupeKey: `lecture:${id}:${b.cancel ? 'cancelled' : 'changed'}:${Date.now()}`, toUsers: users, toGuardians: guardians,
        title: b.cancel ? `Lecture cancelled: ${l.title}` : `Lecture changed: ${b.title ?? l.title}`, body: b.cancel ? b.reason! : 'The time or title has changed. See the lecture list.', link: '/lectures' });
      await audit(q, actor(a), b.cancel ? 'lecture.cancelled' : 'lecture.changed', 'online_lecture', id, undefined, b);
      return { updated: ids.length };
    });
  }

  // ------------------------------------------------------------- join
  /** FR-OLL-02/06: one-tap join; single-use link; window opens 10 minutes before start. */
  async join(a: AuthCtx, id: string, audioOnly: boolean) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.lectureFor(q, a, id);
      let role: 'host' | 'student' | 'observer';
      if (l.hostStaffId === a.staffId) role = 'host';
      else if (a.perms['lectures.view'] === 'own') {
        const enrolled = await q.one(`SELECT 1 FROM enrolment WHERE student_id = $1 AND section_id = $2 AND status = 'active'`, [a.studentId, l.sectionId]);
        if (!enrolled) throw Errors.forbidden('Only students of this section can join.');
        role = 'student';
      } else if (a.perms['lectures.observe']) role = 'observer';
      else throw Errors.forbidden(a.guardianId ? 'Guardians can see the schedule and attendance; the student joins from their own account.' : 'You cannot join this lecture.');
      if (['cancelled', 'completed', 'not_held'].includes(l.status)) throw Errors.conflict(`This lecture is ${l.status.replace('_', ' ')}.`);
      const now = Date.now();
      if (now < new Date(l.startsAt).getTime() - JOIN_EARLY_MIN * 60_000) throw new ApiError(409, 'NOT_OPEN_YET', 'Too early to join', `You can join from ${JOIN_EARLY_MIN} minutes before the start.`);
      if (l.status !== 'live' && now > new Date(l.endsAt).getTime()) throw Errors.conflict('This lecture has ended.');

      const raw = await q.one(`SELECT provider_room_id, provider_meta, provider FROM online_lecture WHERE id = $1 FOR UPDATE`, [id]);
      if (!raw.provider_room_id) {
        const video = await this.messaging.config(q, a.tenantId, 'video');
        const room = await createRoom(video, { lectureId: id, tenantId: a.tenantId, title: `${l.subjectName} — ${l.title}`, record: l.record,
          durationMin: Math.round((new Date(l.endsAt).getTime() - new Date(l.startsAt).getTime()) / 60000) });
        await q.exec(`UPDATE online_lecture SET provider_room_id = $2, provider_meta = provider_meta || $3::jsonb, provider = $4 WHERE id = $1`, [id, room.roomId, JSON.stringify(room.meta ?? {}), video.provider]);
      }
      if (role === 'host' && l.status === 'scheduled') {
        await q.exec(`UPDATE online_lecture SET status = 'live', actual_start_at = now() WHERE id = $1`, [id]);
        const { users } = await this.sectionAudience(q, l.sectionId);
        await this.notifications.notify(q, a.tenantId, { event: 'LECTURE_STARTING', dedupeKey: `lecture:${id}:live`, toUsers: users, title: `${l.subjectName} lecture has started`,
          body: `${l.title} — tap to join.`, link: `/lectures?join=${id}`, priority: 'urgent' });
      }
      const token = randomToken(24);
      await q.exec(
        `INSERT INTO lecture_participant (tenant_id, lecture_id, user_id, role, join_token_hash, token_used_at, token_expires_at, audio_only)
         VALUES ($1,$2,$3,$4,$5,NULL, now() + ($6 || ' seconds')::interval, $7)
         ON CONFLICT (lecture_id, user_id) DO UPDATE SET join_token_hash = EXCLUDED.join_token_hash, token_used_at = NULL, token_expires_at = EXCLUDED.token_expires_at,
           role = EXCLUDED.role, audio_only = EXCLUDED.audio_only`,
        [a.tenantId, id, a.userId, role, sha256(token), String(TOKEN_TTL_SEC), audioOnly]);
      return { joinUrl: `${config.publicWebUrl}/api/v1/lectures/go/${a.tenantId}/${token}`, role, expiresInSeconds: TOKEN_TTL_SEC };
    });
  }

  /** Consumes the single-use link and returns the provider URL to redirect to. */
  async go(tenantId: string, token: string): Promise<string> {
    return this.db.tx(tenantId, async q => {
      const p = await q.one(
        `UPDATE lecture_participant SET token_used_at = now(), joined_at = COALESCE(joined_at, now())
          WHERE join_token_hash = $1 AND token_used_at IS NULL AND token_expires_at > now() RETURNING lecture_id, user_id, role, audio_only`, [sha256(token)]);
      if (!p) throw new ApiError(410, 'LINK_USED', 'Join link already used or expired', 'This join link was already used or has expired. Join again from the portal or app.');
      const l = await q.one(`SELECT id, provider, provider_room_id, provider_meta, record, status FROM online_lecture WHERE id = $1`, [p.lecture_id]);
      if (['cancelled', 'completed', 'not_held'].includes(l.status)) throw Errors.conflict('This lecture is not running.');
      const u = await q.one(`SELECT full_name FROM app_user WHERE id = $1`, [p.user_id]);
      await q.exec(`INSERT INTO lecture_event (tenant_id, lecture_id, user_id, event) VALUES ($1,$2,$3,'join')`, [tenantId, l.id, p.user_id]);
      const video = await this.messaging.config(q, tenantId, 'video');
      return joinUrl(video.provider === l.provider ? video : { ...video, provider: l.provider }, { lectureId: l.id, tenantId, roomId: l.provider_room_id, userId: p.user_id,
        fullName: u.full_name, role: p.role, audioOnly: p.audio_only, record: l.record }, l.provider_meta ?? {});
    });
  }

  // ----------------------------------------------------- built-in room (dev provider)
  private async roomUser(tenantId: string, id: string, userId: string, key: string) {
    if (key.length !== 64 || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(roomKey(id, userId)))) throw Errors.forbidden();
  }

  async room(tenantId: string, id: string, userId: string, key: string) {
    await this.roomUser(tenantId, id, userId, key);
    return this.db.tx(tenantId, async q => {
      const l = await q.one(`${SELECT} WHERE l.id = $1`, [id]);
      if (!l) throw Errors.notFound('Lecture');
      const me = await q.one(`SELECT role, audio_only AS "audioOnly" FROM lecture_participant WHERE lecture_id = $1 AND user_id = $2`, [id, userId]);
      if (!me) throw Errors.forbidden();
      const present = await q.many(
        `SELECT u.full_name AS name, p.role FROM lecture_participant p JOIN app_user u ON u.id = p.user_id
          WHERE p.lecture_id = $1 AND EXISTS (SELECT 1 FROM lecture_event e WHERE e.lecture_id = p.lecture_id AND e.user_id = p.user_id AND e.at > now() - interval '${HEARTBEAT_GRACE_SEC} seconds'
                                               AND e.event <> 'leave' AND NOT EXISTS (SELECT 1 FROM lecture_event x WHERE x.lecture_id = e.lecture_id AND x.user_id = e.user_id AND x.event = 'leave' AND x.at > e.at))
          ORDER BY p.role = 'host' DESC, p.role = 'observer' DESC, u.full_name`, [id]);
      return { id: l.id, title: l.title, subjectName: l.subjectName, sectionLabel: l.sectionLabel, hostName: l.hostName, status: l.status, startsAt: l.startsAt, endsAt: l.endsAt,
        record: l.record, role: me.role, audioOnly: me.audioOnly, participants: present };
    });
  }

  async presence(tenantId: string, id: string, userId: string, key: string, event: 'heartbeat' | 'leave') {
    await this.roomUser(tenantId, id, userId, key);
    return this.db.tx(tenantId, async q => {
      const l = await q.one(`SELECT status FROM online_lecture WHERE id = $1`, [id]);
      if (!l || !['live', 'scheduled'].includes(l.status)) return { status: l?.status ?? 'unknown' };
      await q.exec(`INSERT INTO lecture_event (tenant_id, lecture_id, user_id, event) VALUES ($1,$2,$3,$4)`, [tenantId, id, userId, event]);
      if (event === 'leave') await q.exec(`UPDATE lecture_participant SET left_at = now() WHERE lecture_id = $1 AND user_id = $2`, [id, userId]);
      return { status: l.status };
    });
  }

  async roomEnd(tenantId: string, id: string, userId: string, key: string) {
    await this.roomUser(tenantId, id, userId, key);
    return this.db.tx(tenantId, async q => {
      const p = await q.one(`SELECT role FROM lecture_participant WHERE lecture_id = $1 AND user_id = $2`, [id, userId]);
      if (p?.role !== 'host') throw Errors.forbidden('Only the host can end the lecture.');
      return this.finish(q, tenantId, id, userId);
    });
  }

  // ------------------------------------------------------------- end + attendance
  async end(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.lectureFor(q, a, id);
      if (!this.canManage(a, l)) throw Errors.forbidden();
      if (l.status !== 'live') throw Errors.conflict('Only a live lecture can be ended.');
      return this.finish(q, a.tenantId, id, a.userId);
    });
  }

  /** FR-OLL-04/05/07: close the lecture, compute attendance from join/leave times, collect recordings. */
  async finish(q: Q, tenantId: string, id: string, actorId: string | null) {
    const l = await q.one(`SELECT * FROM online_lecture WHERE id = $1 FOR UPDATE`, [id]);
    if (l.status !== 'live') return { status: l.status };
    await q.exec(`UPDATE online_lecture SET status = 'completed', actual_end_at = now() WHERE id = $1`, [id]);
    const video = await this.messaging.config(q, tenantId, 'video');
    if (l.provider_room_id) await endRoom(video.provider === l.provider ? video : { ...video, provider: l.provider }, l.provider_room_id, l.provider_meta ?? {});
    const att = await this.computeAttendance(q, tenantId, id);
    // Recordings: provider recordings, or a practice entry for the built-in room
    const days = Number((await q.one(`SELECT COALESCE((settings->'lectures'->>'recordingRetentionDays')::int, 90) AS d FROM tenant WHERE id = $1`, [tenantId])).d);
    if (l.record) {
      const recs = l.provider === 'dev' ? [{ id: `dev-${id}`, url: `${config.publicWebUrl}/live/${id}/recording`, durationSec: null as number | null }]
        : await listRecordings(video, l.provider_room_id).catch(() => []);
      for (const r of recs) {
        await q.exec(`INSERT INTO lecture_recording (tenant_id, lecture_id, provider_recording_id, playback_url, duration_sec, available_from, expires_at)
                      VALUES ($1,$2,$3,$4,$5, now(), now() + ($6 || ' days')::interval) ON CONFLICT (lecture_id, provider_recording_id) DO NOTHING`,
          [tenantId, id, r.id, r.url, r.durationSec, String(days)]);
      }
    }
    await audit(q, { tenantId, userId: actorId }, 'lecture.completed', 'online_lecture', id, undefined, att);
    return { status: 'completed', ...att };
  }

  private async computeAttendance(q: Q, tenantId: string, id: string) {
    const l = await q.one(`SELECT section_id, provider, starts_at, ends_at, actual_start_at, COALESCE(actual_end_at, now()) AS actual_end FROM online_lecture WHERE id = $1`, [id]);
    const start = new Date(l.actual_start_at ?? l.starts_at).getTime(), end = new Date(l.actual_end).getTime();
    const duration = Math.max(1, (end - start) / 1000);
    const pct = Number((await q.one(`SELECT COALESCE((settings->'lectures'->>'presentPercent')::int, 75) AS p FROM tenant WHERE id = $1`, [tenantId])).p);
    const students = await q.many(`SELECT s.user_id FROM enrolment e JOIN student s ON s.id = e.student_id WHERE e.section_id = $1 AND e.status = 'active' AND s.user_id IS NOT NULL`, [l.section_id]);
    let present = 0, partial = 0, absent = 0;
    for (const s of students) {
      const ev = await q.many(`SELECT event, at FROM lecture_event WHERE lecture_id = $1 AND user_id = $2 ORDER BY at`, [id, s.user_id]);
      let secs = 0, since: number | null = null, last = 0;
      for (const e of ev) {
        const t = Math.min(Math.max(new Date(e.at).getTime(), start), end);
        if (e.event === 'join') { if (since === null) since = t; last = t; }
        else if (e.event === 'heartbeat') { if (since === null) since = t; last = t; }
        else if (e.event === 'leave' && since !== null) { secs += (t - since) / 1000; since = null; }
      }
      // Still in the room at the end: built-in room counts up to the last heartbeat; providers without leave events count to the end
      if (since !== null) secs += ((l.provider === 'dev' ? Math.min(end, last + HEARTBEAT_GRACE_SEC * 1000) : end) - since) / 1000;
      secs = Math.min(secs, duration);
      const status = secs <= 0 ? 'absent' : secs >= (duration * pct) / 100 ? 'present' : 'partial';
      secs = Math.round(secs);
      status === 'present' ? present++ : status === 'partial' ? partial++ : absent++;
      await q.exec(
        `INSERT INTO lecture_participant (tenant_id, lecture_id, user_id, role, seconds_present, attendance) VALUES ($1,$2,$3,'student',$4,$5)
         ON CONFLICT (lecture_id, user_id) DO UPDATE SET seconds_present = EXCLUDED.seconds_present,
           attendance = CASE WHEN lecture_participant.adjusted_by IS NULL THEN EXCLUDED.attendance ELSE lecture_participant.attendance END`,
        [tenantId, id, s.user_id, secs, status]);
    }
    return { present, partial, absent };
  }

  attendance(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.lectureFor(q, a, id);
      if (!this.canManage(a, l) && !a.perms['lectures.observe']) throw Errors.forbidden();
      const rows = await q.many(
        `SELECT s.user_id AS "userId", s.full_name AS "studentName", e.roll_no AS "rollNo", p.joined_at AS "joinedAt", p.left_at AS "leftAt",
                COALESCE(p.seconds_present, 0) AS "secondsPresent", p.attendance, p.adjust_reason AS "adjustReason", u.full_name AS "adjustedBy", p.audio_only AS "audioOnly"
           FROM enrolment e JOIN student s ON s.id = e.student_id LEFT JOIN lecture_participant p ON p.lecture_id = $1 AND p.user_id = s.user_id
           LEFT JOIN app_user u ON u.id = p.adjusted_by
          WHERE e.section_id = $2 AND e.status = 'active' ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`, [id, l.sectionId]);
      const observers = await q.many(`SELECT u.full_name AS name, p.role, p.joined_at AS "joinedAt" FROM lecture_participant p JOIN app_user u ON u.id = p.user_id
                                       WHERE p.lecture_id = $1 AND p.role IN ('host','observer') ORDER BY p.role`, [id]);
      return { lecture: l, rows, observers };
    });
  }

  /** FR-OLL-04: the teacher can adjust lecture attendance (kept separate from daily attendance). */
  adjust(a: AuthCtx, id: string, items: { userId: string; attendance: 'present' | 'partial' | 'absent'; reason: string }[]) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.lectureFor(q, a, id);
      if (!this.canManage(a, l)) throw Errors.forbidden();
      if (l.status !== 'completed') throw Errors.conflict('Attendance can be adjusted after the lecture ends.');
      for (const it of items) {
        const ok = await q.one(`SELECT 1 FROM enrolment e JOIN student s ON s.id = e.student_id WHERE e.section_id = $1 AND s.user_id = $2 AND e.status = 'active'`, [l.sectionId, it.userId]);
        if (!ok) throw Errors.field('items', 'A student in the list is not in this section');
        await q.exec(`INSERT INTO lecture_participant (tenant_id, lecture_id, user_id, role, attendance, adjusted_by, adjust_reason, adjusted_at) VALUES ($1,$2,$3,'student',$4,$5,$6, now())
                      ON CONFLICT (lecture_id, user_id) DO UPDATE SET attendance = EXCLUDED.attendance, adjusted_by = EXCLUDED.adjusted_by, adjust_reason = EXCLUDED.adjust_reason, adjusted_at = now()`,
          [a.tenantId, id, it.userId, it.attendance, a.userId, it.reason]);
      }
      await audit(q, actor(a), 'lecture.attendance_adjusted', 'online_lecture', id, undefined, { items });
      return { adjusted: items.length };
    });
  }

  recordings(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      await this.lectureFor(q, a, id);
      return q.many(`SELECT id, playback_url AS "playbackUrl", duration_sec AS "durationSec", available_from AS "availableFrom", expires_at AS "expiresAt"
                       FROM lecture_recording WHERE lecture_id = $1 AND deleted_at IS NULL AND expires_at > now() ORDER BY available_from`, [id]);
    });
  }

  /** FR-OLL-07: scheduled versus held, duration and attendance by teacher and section. */
  report(a: AuthCtx, from: string, to: string) {
    if (!a.perms['lectures.observe']) throw Errors.forbidden();
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT hs.full_name AS "teacher", c.name || '-' || sec.name AS "section", count(*)::int AS scheduled,
              count(*) FILTER (WHERE l.status = 'completed')::int AS held, count(*) FILTER (WHERE l.status = 'not_held')::int AS "notHeld",
              count(*) FILTER (WHERE l.status = 'cancelled')::int AS cancelled,
              round(avg(extract(epoch FROM l.actual_end_at - l.actual_start_at) / 60) FILTER (WHERE l.status = 'completed'))::int AS "avgMinutes",
              round(100.0 * sum((SELECT count(*) FROM lecture_participant p WHERE p.lecture_id = l.id AND p.attendance IN ('present','partial')))
                    / NULLIF(sum((SELECT count(*) FROM lecture_participant p WHERE p.lecture_id = l.id AND p.role = 'student')) FILTER (WHERE l.status = 'completed'), 0), 1) AS "attendancePercent"
         FROM online_lecture l JOIN staff hs ON hs.id = l.host_staff_id JOIN section sec ON sec.id = l.section_id JOIN school_class c ON c.id = sec.class_id
        WHERE (l.starts_at AT TIME ZONE $3)::date BETWEEN $1 AND $2
        GROUP BY hs.full_name, c.name, sec.name, c.sort_order ORDER BY hs.full_name, c.sort_order, sec.name`, [from, to, a.timezone]));
  }

  // ------------------------------------------------------------- provider callbacks
  async bbbAnalytics(tenantId: string, auth: string | undefined, body: any) {
    return this.db.tx(tenantId, async q => {
      const video = await this.messaging.config(q, tenantId, 'video');
      if (video.provider !== 'bigbluebutton' || !verifyBbbAnalytics(video, auth)) throw Errors.unauthenticated('Bad signature');
      const id = body?.data?.metadata?.meeting_id ?? body?.meeting_id ?? body?.data?.meeting_id;
      const l = id ? await q.one(`SELECT id FROM online_lecture WHERE provider_room_id = $1`, [id]) : null;
      if (!l) return { matched: false };
      for (const at of body?.data?.attendees ?? []) {
        const uid = at.ext_user_id ?? at.extUserId;
        if (!uid) continue;
        for (const j of at.joins ?? []) await q.exec(`INSERT INTO lecture_event (tenant_id, lecture_id, user_id, event, source, at) VALUES ($1,$2,$3,'join','provider',$4)`, [tenantId, l.id, uid, new Date(j.timestamp ?? j)]);
        for (const lv of at.leaves ?? []) await q.exec(`INSERT INTO lecture_event (tenant_id, lecture_id, user_id, event, source, at) VALUES ($1,$2,$3,'leave','provider',$4)`, [tenantId, l.id, uid, new Date(lv.timestamp ?? lv)]);
      }
      await this.computeAttendance(q, tenantId, l.id);
      return { matched: true };
    });
  }

  async bbbEnd(tenantId: string, lectureId: string, sig: string) {
    if (sig !== bbbEndSig(lectureId)) throw Errors.unauthenticated('Bad signature');
    return this.db.tx(tenantId, q => this.finish(q, tenantId, lectureId, null));
  }

  // ------------------------------------------------------------- scheduler
  /** Starting reminders, not-held marking, auto-end and recording expiry (runs every tick). */
  async tick(q: Q, tenantId: string) {
    const out = { reminders: 0, notHeld: 0, autoEnded: 0, recordingsExpired: 0 };
    const soon = await q.many(`SELECT id, section_id, title FROM online_lecture WHERE status = 'scheduled' AND starts_at BETWEEN now() AND now() + interval '${JOIN_EARLY_MIN} minutes'`);
    for (const l of soon) {
      const { users, guardians } = await this.sectionAudience(q, l.section_id);
      await this.notifications.notify(q, tenantId, { event: 'LECTURE_STARTING', dedupeKey: `lecture:${l.id}:soon`, toUsers: users, toGuardians: guardians,
        title: `Online lecture in ${JOIN_EARLY_MIN} minutes`, body: l.title, link: `/lectures?join=${l.id}` });
      out.reminders++;
    }
    out.notHeld = await q.exec(`UPDATE online_lecture SET status = 'not_held' WHERE status = 'scheduled' AND ends_at < now() - interval '15 minutes'`);
    for (const l of await q.many(`SELECT id FROM online_lecture WHERE status = 'live' AND ends_at < now() - interval '30 minutes'`)) {
      await this.finish(q, tenantId, l.id, null);
      out.autoEnded++;
    }
    out.recordingsExpired = await q.exec(`UPDATE lecture_recording SET deleted_at = now() WHERE deleted_at IS NULL AND expires_at <= now()`);
    return out;
  }
}
