import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { addDays, assertStudent, isWorkingDay, teacherSectionIds } from '../common/academic-scope';
import { nextCounter, todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

const OFFICE_ROLES = ['school_admin', 'receptionist'];

@Injectable()
export class MessagesService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  private async participant(q: Q, a: AuthCtx, conversationId: string, write = false) {
    const p = await q.one(`SELECT 1 FROM conversation_participant WHERE conversation_id = $1 AND user_id = $2`, [conversationId, a.userId]);
    if (p) return 'participant';
    // FR-COM-05: authorised safeguarding access (read-only), always logged.
    if (!write && a.perms['messages.use'] === 'school' && ['school_admin', 'principal'].includes(a.role)) {
      await audit(q, actor(a), 'conversation.safeguarding_view', 'conversation', conversationId);
      return 'safeguarding';
    }
    throw Errors.notFound('Conversation');
  }

  /** People the caller may start a conversation with (FR-COM-01). */
  async contacts(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      if (a.guardianId) {
        return q.many(
          `SELECT DISTINCT st.user_id AS "userId", st.full_name AS "fullName", s.id AS "studentId", s.full_name AS "studentName",
                  CASE WHEN sec.class_teacher_id = st.id THEN 'Class teacher' ELSE sb.name END AS "role"
             FROM student_guardian sg JOIN student s ON s.id = sg.student_id JOIN enrolment e ON e.student_id = s.id AND e.status = 'active'
             JOIN section sec ON sec.id = e.section_id
             JOIN staff st ON st.id = sec.class_teacher_id OR st.id IN (SELECT ta.staff_id FROM teacher_assignment ta WHERE ta.section_id = sec.id AND (ta.valid_to IS NULL OR ta.valid_to >= current_date))
             LEFT JOIN teacher_assignment ta2 ON ta2.section_id = sec.id AND ta2.staff_id = st.id AND (ta2.valid_to IS NULL OR ta2.valid_to >= current_date)
             LEFT JOIN subject sb ON sb.id = ta2.subject_id
            WHERE sg.guardian_id = $1 AND sg.access_status = 'active' AND st.user_id IS NOT NULL AND st.status <> 'left'
            ORDER BY s.full_name, "role"`, [a.guardianId]);
      }
      if (a.staffId) {
        const secs = a.perms['messages.use'] === 'school' ? null : await teacherSectionIds(q, a.staffId);
        return q.many(
          `SELECT g.user_id AS "userId", g.full_name AS "fullName", s.id AS "studentId", s.full_name AS "studentName", sg.relationship AS "role",
                  c.name || '-' || sec.name AS "sectionLabel"
             FROM enrolment e JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
             JOIN student_guardian sg ON sg.student_id = s.id AND sg.access_status = 'active' JOIN guardian g ON g.id = sg.guardian_id
            WHERE e.status = 'active' AND g.user_id IS NOT NULL AND ($1::uuid[] IS NULL OR e.section_id = ANY($1))
            ORDER BY c.sort_order, sec.name, s.full_name LIMIT 500`, [secs]);
      }
      return [];
    });
  }

  async start(a: AuthCtx, b: { kind: 'guardian_teacher' | 'guardian_office'; studentId: string; otherUserId?: string; subject: string; body: string }) {
    return this.db.tx(a.tenantId, async q => {
      await assertStudent(q, a, b.studentId, a.guardianId ? 'messages.use' : 'students.view');
      let others: string[] = [];
      if (b.kind === 'guardian_office') {
        if (!a.guardianId) throw Errors.forbidden('Office conversations are started by guardians.');
        others = (await q.many<{ user_id: string }>(
          `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id JOIN app_user u ON u.id = ur.user_id
            WHERE r.code = ANY($1) AND u.status = 'active' AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`, [OFFICE_ROLES])).map(r => r.user_id);
      } else {
        if (!b.otherUserId) throw Errors.field('otherUserId', 'Choose who to message', 'REQUIRED');
        const allowed = (await this.contacts(a)).some((c: any) => c.userId === b.otherUserId && c.studentId === b.studentId);
        if (!allowed) throw Errors.forbidden('You can message only teachers of your child, or guardians of your students.');
        others = [b.otherUserId];
      }
      if (!others.length) throw Errors.conflict('No one is available to receive this message.');
      const existing = b.kind === 'guardian_teacher' ? await q.one(
        `SELECT c.id FROM conversation c WHERE c.kind = 'guardian_teacher' AND c.student_id = $1
            AND EXISTS (SELECT 1 FROM conversation_participant p WHERE p.conversation_id = c.id AND p.user_id = $2)
            AND EXISTS (SELECT 1 FROM conversation_participant p WHERE p.conversation_id = c.id AND p.user_id = $3)`, [b.studentId, a.userId, others[0]]) : null;
      const id = existing?.id ?? (await q.one(
        `INSERT INTO conversation (tenant_id, student_id, kind, subject) VALUES ($1,$2,$3,$4) RETURNING id`, [a.tenantId, b.studentId, b.kind, b.subject])).id;
      if (!existing) for (const u of [a.userId, ...others]) await q.exec(`INSERT INTO conversation_participant (conversation_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, u]);
      await this.sendIn(q, a, id, b.body, null);
      return { id };
    });
  }

  private async sendIn(q: Q, a: AuthCtx, conversationId: string, body: string | null, fileId: string | null) {
    const m = await q.one(`INSERT INTO message (tenant_id, conversation_id, sender_id, body, file_id) VALUES ($1,$2,$3,$4,$5) RETURNING id, sent_at AS "sentAt"`,
      [a.tenantId, conversationId, a.userId, body, fileId]);
    await q.exec(`UPDATE conversation SET last_message_at = now() WHERE id = $1`, [conversationId]);
    await q.exec(`UPDATE conversation_participant SET last_read_at = now() WHERE conversation_id = $1 AND user_id = $2`, [conversationId, a.userId]);
    const others = (await q.many<{ user_id: string }>(`SELECT user_id FROM conversation_participant WHERE conversation_id = $1 AND user_id <> $2`, [conversationId, a.userId])).map(r => r.user_id);
    const me = await q.one(`SELECT full_name FROM app_user WHERE id = $1`, [a.userId]);
    await this.notifications.notify(q, a.tenantId, { event: 'NEW_MESSAGE', dedupeKey: `msg:${m.id}`, toUsers: others,
      title: `Message from ${me.full_name}`, body: (body ?? 'Attachment').slice(0, 140), link: `/messages/${conversationId}` });
    return m;
  }

  async send(a: AuthCtx, conversationId: string, b: { body?: string; fileId?: string }) {
    if (!b.body?.trim() && !b.fileId) throw Errors.field('body', 'Write a message', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      await this.participant(q, a, conversationId, true);
      if (b.fileId) {
        const f = await q.one('SELECT uploaded_by FROM stored_file WHERE id = $1', [b.fileId]);
        if (!f || f.uploaded_by !== a.userId) throw Errors.field('fileId', 'Upload the file again');
      }
      return this.sendIn(q, a, conversationId, b.body?.trim() || null, b.fileId ?? null);
    });
  }

  async list(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT c.id, c.kind, c.subject, c.last_message_at AS "lastMessageAt", s.full_name AS "studentName",
              (SELECT string_agg(u.full_name, ', ') FROM conversation_participant p JOIN app_user u ON u.id = p.user_id WHERE p.conversation_id = c.id AND p.user_id <> $1) AS "with",
              (SELECT body FROM message m WHERE m.conversation_id = c.id ORDER BY m.sent_at DESC LIMIT 1) AS "lastMessage",
              (SELECT count(*)::int FROM message m WHERE m.conversation_id = c.id AND m.sender_id <> $1 AND m.sent_at > COALESCE(me.last_read_at, 'epoch')) AS unread
         FROM conversation c JOIN conversation_participant me ON me.conversation_id = c.id AND me.user_id = $1 LEFT JOIN student s ON s.id = c.student_id
        ORDER BY c.last_message_at DESC NULLS LAST LIMIT 200`, [a.userId]));
  }

  async messages(a: AuthCtx, conversationId: string) {
    return this.db.tx(a.tenantId, async q => {
      const access = await this.participant(q, a, conversationId);
      const c = await q.one(`SELECT c.id, c.kind, c.subject, s.full_name AS "studentName" FROM conversation c LEFT JOIN student s ON s.id = c.student_id WHERE c.id = $1`, [conversationId]);
      const rows = await q.many(
        `SELECT m.id, m.body, m.file_id AS "fileId", f.file_name AS "fileName", m.sent_at AS "sentAt", u.full_name AS "senderName", m.sender_id = $2 AS mine
           FROM message m JOIN app_user u ON u.id = m.sender_id LEFT JOIN stored_file f ON f.id = m.file_id WHERE m.conversation_id = $1 ORDER BY m.sent_at`, [conversationId, a.userId]);
      if (access === 'participant') await q.exec(`UPDATE conversation_participant SET last_read_at = now() WHERE conversation_id = $1 AND user_id = $2`, [conversationId, a.userId]);
      return { ...c, access, monitoringNotice: 'Messages may be reviewed by authorised school staff for safeguarding.', messages: rows };
    });
  }

  // -------------------------------------------------- complaints (FR-COM-06)
  async raise(a: AuthCtx, b: { category: string; subject: string; description: string; priority?: 'low' | 'normal' | 'high'; studentId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      if (b.studentId) await assertStudent(q, a, b.studentId, 'complaints.raise');
      // SRS 1.8: first response within 2 working days
      let due = todayIn(a.timezone), n = 0;
      while (n < 2) { due = addDays(due, 1); if (await isWorkingDay(q, a.tenantId, due)) n++; }
      const no = `CMP-${String(await nextCounter(q, a.tenantId, 'complaint_no')).padStart(5, '0')}`;
      const t = await q.one(
        `INSERT INTO complaint_ticket (tenant_id, ticket_no, raised_by, category, priority, description, student_id, subject, due_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [a.tenantId, no, a.userId, b.category, b.priority ?? 'normal', b.description, b.studentId ?? null, b.subject, `${due}T17:00:00+05:00`]);
      await q.exec(`INSERT INTO complaint_event (tenant_id, ticket_id, action, note, actor_id) VALUES ($1,$2,'opened',$3,$4)`, [a.tenantId, t.id, b.subject, a.userId]);
      const managers = (await q.many<{ user_id: string }>(
        `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE r.code IN ('school_admin','principal') AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
      await this.notifications.notify(q, a.tenantId, { event: 'COMPLAINT_OPENED', dedupeKey: `cmp:${t.id}`, toUsers: managers,
        title: `New complaint ${no}`, body: `${b.category}: ${b.subject}`, link: `/complaints` });
      await audit(q, actor(a), 'complaint.opened', 'complaint_ticket', t.id, undefined, b);
      return { id: t.id, ticketNo: no, dueBy: due };
    });
  }

  async complaints(a: AuthCtx, f: { status?: string }) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT t.id, t.ticket_no AS "ticketNo", t.category, t.subject, t.description, t.priority, t.status, t.created_at AS "createdAt", t.due_by AS "dueBy",
              t.resolution, u.full_name AS "raisedBy", asg.full_name AS "assignedTo", t.assigned_to AS "assignedToId", s.full_name AS "studentName",
              (t.status IN ('open','assigned') AND t.due_by < now()) AS overdue,
              COALESCE((SELECT json_agg(json_build_object('action', e.action, 'note', e.note, 'by', eu.full_name, 'at', e.at) ORDER BY e.at)
                 FROM complaint_event e JOIN app_user eu ON eu.id = e.actor_id WHERE e.ticket_id = t.id), '[]') AS history
         FROM complaint_ticket t JOIN app_user u ON u.id = t.raised_by LEFT JOIN app_user asg ON asg.id = t.assigned_to LEFT JOIN student s ON s.id = t.student_id
        WHERE ($1::text IS NULL OR t.status = $1) AND ($2 OR t.raised_by = $3 OR t.assigned_to = $3)
        ORDER BY (t.status IN ('open','assigned')) DESC, t.created_at DESC LIMIT 200`, [f.status || null, !!a.perms['complaints.manage'], a.userId]));
  }

  async updateComplaint(a: AuthCtx, id: string, b: { status?: 'assigned' | 'resolved' | 'closed' | 'open'; assignedTo?: string | null; resolution?: string; note?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const t = await q.one(`SELECT * FROM complaint_ticket WHERE id = $1 FOR UPDATE`, [id]);
      if (!t) throw Errors.notFound('Complaint');
      const manage = !!a.perms['complaints.manage'];
      if (!manage && t.assigned_to !== a.userId) {
        // The person who raised it can only add a note.
        if (t.raised_by !== a.userId || b.status || b.assignedTo !== undefined || b.resolution) throw Errors.forbidden();
      }
      if (b.status === 'resolved' && !(b.resolution ?? t.resolution)?.trim()) throw Errors.field('resolution', 'Describe the resolution', 'REQUIRED');
      await q.exec(`UPDATE complaint_ticket SET status = COALESCE($2, CASE WHEN $4::boolean AND status = 'open' THEN 'assigned' ELSE status END),
                      assigned_to = CASE WHEN $4::boolean THEN $3::uuid ELSE assigned_to END, resolution = COALESCE($5, resolution), updated_at = now() WHERE id = $1`,
        [id, b.status ?? null, b.assignedTo ?? null, b.assignedTo !== undefined, b.resolution ?? null]);
      const action = b.status ?? (b.assignedTo !== undefined ? 'assigned' : 'note');
      await q.exec(`INSERT INTO complaint_event (tenant_id, ticket_id, action, note, actor_id) VALUES ($1,$2,$3,$4,$5)`,
        [a.tenantId, id, action, b.note ?? b.resolution ?? null, a.userId]);
      if (b.status === 'resolved' || b.note) {
        await this.notifications.notify(q, a.tenantId, { event: 'COMPLAINT_UPDATED', dedupeKey: `cmp:${id}:${action}:${Date.now()}`,
          toUsers: [t.raised_by, t.assigned_to].filter((u: string | null) => u && u !== a.userId) as string[],
          title: `Complaint ${t.ticket_no} ${b.status === 'resolved' ? 'resolved' : 'updated'}`, body: (b.resolution ?? b.note ?? '').slice(0, 200), link: '/complaints' });
      }
      await audit(q, actor(a), `complaint.${action}`, 'complaint_ticket', id, { status: t.status }, b);
      return { id };
    });
  }
}
