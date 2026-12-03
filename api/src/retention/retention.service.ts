import { Injectable, Logger } from '@nestjs/common';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Db, Q } from '../db/db.service';
import { AuthCtx } from '../auth/auth.context';
import { audit } from '../common/audit';
import { decrypt } from '../common/crypto';
import { Errors } from '../common/errors';
import { securityEvent } from '../common/ops';
import { config } from '../config';

const actor = (a: AuthCtx) => ({ tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId });

interface Rule {
  code: string; label: string; period: string; action: string;
  /** auto = deleted/anonymised by the job; manual = reported only (protected ledger / partition drop); keep = permanent */
  mode: 'auto' | 'manual' | 'keep';
  count?: (q: Q, holds: Holds) => Promise<number>;
  apply?: (q: Q, holds: Holds, files: string[]) => Promise<number>;
}
interface Holds { students: string[]; guardians: string[]; conversations: string[]; all: boolean; categories: Set<string> }
const NIL = ['00000000-0000-0000-0000-000000000000'];
const ids = (a: string[]) => (a.length ? a : NIL);
const n = async (q: Q, sql: string, p: unknown[] = []) => Number((await q.one(sql, p))?.n ?? 0);

/** SRS 8.5 retention schedule (OD-13). Periods are measured as the SRS states. */
const RULES: Rule[] = [
  { code: 'academic_record', label: 'Academic record (GR register, results, report cards, certificates)', period: 'Permanent', action: 'Kept, read-only', mode: 'keep' },
  { code: 'progress_reports', label: 'Student progress reports', period: 'Permanent', action: 'Kept (academic record)', mode: 'keep' },
  {
    code: 'attendance_detail', label: 'Daily attendance records', period: '3 years after the session ends', action: 'Detail deleted; yearly totals kept permanently', mode: 'auto',
    count: (q, h) => n(q, `SELECT count(*) AS n FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id JOIN academic_session se ON se.id = e.session_id
                           WHERE se.ends_on < current_date - interval '3 years' AND NOT (e.student_id = ANY($1))`, [ids(h.students)]),
    apply: async (q, h) => {
      await q.exec(
        `INSERT INTO attendance_yearly_total (tenant_id, student_id, session_id, present, absent, late, leave, days)
         SELECT e.tenant_id, e.student_id, e.session_id, count(*) FILTER (WHERE ar.status IN ('present','late')), count(*) FILTER (WHERE ar.status = 'absent'),
                count(*) FILTER (WHERE ar.status = 'late'), count(*) FILTER (WHERE ar.status = 'leave'), count(*) FILTER (WHERE ar.status <> 'leave')
           FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id JOIN academic_session se ON se.id = e.session_id
          WHERE se.ends_on < current_date - interval '3 years' AND NOT (e.student_id = ANY($1))
          GROUP BY e.tenant_id, e.student_id, e.session_id
         ON CONFLICT (student_id, session_id) DO UPDATE SET present = attendance_yearly_total.present + EXCLUDED.present, absent = attendance_yearly_total.absent + EXCLUDED.absent,
           late = attendance_yearly_total.late + EXCLUDED.late, leave = attendance_yearly_total.leave + EXCLUDED.leave, days = attendance_yearly_total.days + EXCLUDED.days, computed_at = now()`, [ids(h.students)]);
      await q.exec(`DELETE FROM attendance_correction WHERE attendance_id IN (SELECT ar.id FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id JOIN academic_session se ON se.id = e.session_id
                     WHERE se.ends_on < current_date - interval '3 years' AND NOT (e.student_id = ANY($1)))`, [ids(h.students)]).catch(() => 0);
      return q.exec(`DELETE FROM attendance_record ar USING enrolment e, academic_session se WHERE e.id = ar.enrolment_id AND se.id = e.session_id
                     AND se.ends_on < current_date - interval '3 years' AND NOT (e.student_id = ANY($1))`, [ids(h.students)]);
    },
  },
  { code: 'finance_records', label: 'Fee invoices, payments, receipts, refunds, dispute evidence', period: '6 years after the end of the tax year (s.174(3))', action: 'Reported here; deleted by the DBA procedure (ledger rows are protected)', mode: 'manual',
    count: q => n(q, `SELECT count(*) AS n FROM invoice WHERE due_date < make_date(extract(year FROM current_date)::int - (CASE WHEN extract(month FROM current_date) >= 7 THEN 6 ELSE 7 END), 7, 1)`) },
  {
    code: 'admissions_not_approved', label: 'Admission applications not approved', period: '1 year after decision', action: 'Deleted with documents', mode: 'auto',
    count: q => n(q, `SELECT count(*) AS n FROM admission_application WHERE status IN ('rejected','withdrawn') AND decided_at < now() - interval '1 year'`),
    apply: async (q, _h, files) => {
      const apps = (await q.many(`SELECT id FROM admission_application WHERE status IN ('rejected','withdrawn') AND decided_at < now() - interval '1 year'`)).map(r => r.id);
      if (!apps.length) return 0;
      const docs = await q.many(`SELECT sf.id, sf.storage_key FROM application_document d JOIN stored_file sf ON sf.id = d.file_id WHERE d.application_id = ANY($1)`, [apps]);
      await q.exec(`DELETE FROM application_status_history WHERE application_id = ANY($1)`, [apps]);
      await q.exec(`DELETE FROM application_document WHERE application_id = ANY($1)`, [apps]);
      const done = await q.exec(`DELETE FROM admission_application WHERE id = ANY($1)`, [apps]);
      for (const d of docs) { await q.exec(`DELETE FROM stored_file WHERE id = $1`, [d.id]).then(() => files.push(d.storage_key)).catch(() => 0); }
      return done;
    },
  },
  {
    code: 'identity_documents', label: 'Identity documents (B-form, CNIC copies) and medical notes', period: '1 year after the student leaves', action: 'Deleted; permanent record kept', mode: 'auto',
    count: (q, h) => n(q, `SELECT count(*) AS n FROM student s WHERE s.status <> 'active' AND s.left_on < current_date - interval '1 year' AND NOT (s.id = ANY($1))
                             AND (s.bform_no IS NOT NULL OR s.medical_notes IS NOT NULL OR EXISTS (SELECT 1 FROM student_document d WHERE d.student_id = s.id AND d.doc_type = 'bform'))`, [ids(h.students)]),
    apply: async (q, h, files) => {
      const st = (await q.many(`SELECT id FROM student WHERE status <> 'active' AND left_on < current_date - interval '1 year' AND NOT (id = ANY($1))`, [ids(h.students)])).map(r => r.id);
      if (!st.length) return 0;
      const docs = await q.many(`SELECT d.file_id, sf.storage_key FROM student_document d JOIN stored_file sf ON sf.id = d.file_id WHERE d.student_id = ANY($1) AND d.doc_type = 'bform'`, [st]);
      await q.exec(`DELETE FROM student_document WHERE student_id = ANY($1) AND doc_type = 'bform'`, [st]);
      for (const d of docs) await q.exec(`DELETE FROM stored_file WHERE id = $1`, [d.file_id]).then(() => files.push(d.storage_key)).catch(() => 0);
      return q.exec(`UPDATE student SET bform_no = NULL, bform_hash = NULL, medical_notes = NULL WHERE id = ANY($1) AND (bform_no IS NOT NULL OR medical_notes IS NOT NULL)`, [st]);
    },
  },
  {
    code: 'guardian_deactivate', label: 'Guardian accounts', period: '90 days after the last linked child leaves', action: 'Account deactivated', mode: 'auto',
    count: (q, h) => n(q, `SELECT count(*) AS n FROM guardian g JOIN app_user u ON u.id = g.user_id WHERE u.status = 'active' AND NOT (g.id = ANY($1))
                             AND NOT EXISTS (SELECT 1 FROM student_guardian sg JOIN student s ON s.id = sg.student_id WHERE sg.guardian_id = g.id AND (s.status = 'active' OR s.left_on >= current_date - interval '90 days'))
                             AND EXISTS (SELECT 1 FROM student_guardian sg WHERE sg.guardian_id = g.id)`, [ids(h.guardians)]),
    apply: async (q, h) => {
      const gs = await q.many(`SELECT g.user_id FROM guardian g JOIN app_user u ON u.id = g.user_id WHERE u.status = 'active' AND NOT (g.id = ANY($1))
                                AND NOT EXISTS (SELECT 1 FROM student_guardian sg JOIN student s ON s.id = sg.student_id WHERE sg.guardian_id = g.id AND (s.status = 'active' OR s.left_on >= current_date - interval '90 days'))
                                AND EXISTS (SELECT 1 FROM student_guardian sg WHERE sg.guardian_id = g.id)`, [ids(h.guardians)]);
      for (const g of gs) {
        await q.exec(`UPDATE app_user SET status = 'deactivated', updated_at = now() WHERE id = $1`, [g.user_id]);
        await q.exec(`UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [g.user_id]);
      }
      return gs.length;
    },
  },
  {
    code: 'guardian_anonymise', label: 'Guardian personal data', period: '1 year after the last linked child leaves', action: 'Contact details anonymised; name kept only where finance records need it', mode: 'auto',
    count: (q, h) => n(q, `SELECT count(*) AS n FROM guardian g WHERE NOT (g.id = ANY($1)) AND (g.email IS NOT NULL OR g.whatsapp_no IS NOT NULL OR g.cnic_no IS NOT NULL OR g.mobile NOT LIKE '+920000%')
                             AND EXISTS (SELECT 1 FROM student_guardian sg WHERE sg.guardian_id = g.id)
                             AND NOT EXISTS (SELECT 1 FROM student_guardian sg JOIN student s ON s.id = sg.student_id WHERE sg.guardian_id = g.id AND (s.status = 'active' OR s.left_on >= current_date - interval '1 year'))`, [ids(h.guardians)]),
    apply: (q, h) => q.exec(
      `UPDATE guardian g SET email = NULL, whatsapp_no = NULL, cnic_no = NULL, cnic_hash = NULL,
              mobile = '+920000' || lpad((abs(hashtext(g.id::text)) % 100000000)::text, 8, '0'),
              full_name = CASE WHEN EXISTS (SELECT 1 FROM payment_transaction p WHERE p.payer_guardian_id = g.id) THEN g.full_name ELSE 'Former guardian' END, updated_at = now()
        WHERE NOT (g.id = ANY($1)) AND (g.email IS NOT NULL OR g.whatsapp_no IS NOT NULL OR g.cnic_no IS NOT NULL OR g.mobile NOT LIKE '+920000%')
          AND EXISTS (SELECT 1 FROM student_guardian sg WHERE sg.guardian_id = g.id)
          AND NOT EXISTS (SELECT 1 FROM student_guardian sg JOIN student s ON s.id = sg.student_id WHERE sg.guardian_id = g.id AND (s.status = 'active' OR s.left_on >= current_date - interval '1 year'))`, [ids(h.guardians)]),
  },
  {
    code: 'chat_messages', label: 'Chat messages and attachments', period: '2 years', action: 'Deleted unless under a safeguarding or legal hold', mode: 'auto',
    count: (q, h) => n(q, `SELECT count(*) AS n FROM message m JOIN conversation c ON c.id = m.conversation_id WHERE m.sent_at < now() - interval '2 years'
                             AND NOT (c.id = ANY($1)) AND NOT (COALESCE(c.student_id, '${NIL[0]}') = ANY($2))`, [ids(h.conversations), ids(h.students)]),
    apply: (q, h) => q.exec(`DELETE FROM message m USING conversation c WHERE c.id = m.conversation_id AND m.sent_at < now() - interval '2 years'
                             AND NOT (c.id = ANY($1)) AND NOT (COALESCE(c.student_id, '${NIL[0]}') = ANY($2))`, [ids(h.conversations), ids(h.students)]),
  },
  {
    code: 'notification_content', label: 'Notification log — message content', period: '1 year', action: 'Content purged; delivery metadata kept', mode: 'auto',
    count: q => n(q, `SELECT count(*) AS n FROM notification_job WHERE created_at < now() - interval '1 year' AND (body IS NOT NULL OR title IS NOT NULL)`),
    apply: q => q.exec(`UPDATE notification_job SET title = NULL, body = NULL, payload = '{}'::jsonb WHERE created_at < now() - interval '1 year' AND (body IS NOT NULL OR title IS NOT NULL)`),
  },
  {
    code: 'notification_metadata', label: 'Notification log — delivery metadata', period: '3 years', action: 'Deleted', mode: 'auto',
    count: q => n(q, `SELECT count(*) AS n FROM notification_job WHERE created_at < now() - interval '3 years'`),
    apply: async q => {
      await q.exec(`DELETE FROM notification_attempt WHERE job_id IN (SELECT id FROM notification_job WHERE created_at < now() - interval '3 years')`);
      return q.exec(`DELETE FROM notification_job WHERE created_at < now() - interval '3 years'`);
    },
  },
  { code: 'audit_log', label: 'Audit log', period: '6 years for finance and result events; 3 years for others', action: 'Append-only; monthly partitions dropped by the DBA procedure', mode: 'manual',
    count: q => n(q, `SELECT count(*) AS n FROM audit_log WHERE at < now() - interval '3 years'`).catch(() => 0) },
  {
    code: 'security_logs', label: 'Security and access logs', period: '1 year', action: 'Deleted (longer while an investigation is open — set a legal hold)', mode: 'auto',
    count: q => n(q, `SELECT count(*) AS n FROM security_event WHERE tenant_id = current_setting('app.tenant_id')::uuid AND at < now() - interval '1 year'`),
    apply: q => q.exec(`DELETE FROM security_event WHERE tenant_id = current_setting('app.tenant_id')::uuid AND at < now() - interval '1 year'`),
  },
  {
    code: 'diary_planners', label: 'Daily diary entries, planners and teacher work reports', period: '3 years after the session ends', action: 'Deleted', mode: 'auto',
    count: q => n(q, `SELECT (SELECT count(*) FROM diary_entry d JOIN section s ON s.id = d.section_id JOIN academic_session se ON se.id = s.session_id WHERE se.ends_on < current_date - interval '3 years' AND d.homework_id IS NULL)
                           + (SELECT count(*) FROM planner p JOIN section s ON s.id = p.section_id JOIN academic_session se ON se.id = s.session_id WHERE se.ends_on < current_date - interval '3 years')
                           + (SELECT count(*) FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id JOIN academic_session se ON se.id = pp.session_id WHERE pr.report_type = 'teacher_work' AND se.ends_on < current_date - interval '3 years') AS n`),
    apply: async q => {
      let total = await q.exec(`DELETE FROM diary_entry d USING section s, academic_session se WHERE s.id = d.section_id AND se.id = s.session_id AND se.ends_on < current_date - interval '3 years' AND d.homework_id IS NULL`);
      const planners = (await q.many(`SELECT p.id FROM planner p JOIN section s ON s.id = p.section_id JOIN academic_session se ON se.id = s.session_id WHERE se.ends_on < current_date - interval '3 years'`)).map(r => r.id);
      if (planners.length) {
        await q.exec(`UPDATE planner SET copied_from = NULL WHERE copied_from = ANY($1)`, [planners]);
        await q.exec(`DELETE FROM planner_revision WHERE planner_id = ANY($1)`, [planners]);
        total += await q.exec(`DELETE FROM planner WHERE id = ANY($1)`, [planners]);
      }
      const reports = (await q.many(`SELECT pr.id FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id JOIN academic_session se ON se.id = pp.session_id WHERE pr.report_type = 'teacher_work' AND se.ends_on < current_date - interval '3 years'`)).map(r => r.id);
      if (reports.length) {
        await q.exec(`DELETE FROM progress_report_version WHERE report_id = ANY($1)`, [reports]);
        total += await q.exec(`DELETE FROM progress_report WHERE id = ANY($1)`, [reports]);
      }
      return total;
    },
  },
  {
    code: 'activity_records', label: 'Online lecture attendance, substitutions, meetings and appointments', period: '3 years', action: 'Deleted', mode: 'auto',
    count: q => n(q, `SELECT (SELECT count(*) FROM lecture_participant p JOIN online_lecture l ON l.id = p.lecture_id WHERE l.starts_at < now() - interval '3 years')
                           + (SELECT count(*) FROM substitution WHERE on_date < current_date - interval '3 years')
                           + (SELECT count(*) FROM meeting_invitation WHERE starts_at < now() - interval '3 years')
                           + (SELECT count(*) FROM appointment_request WHERE created_at < now() - interval '3 years') AS n`),
    apply: async q => {
      const old = `SELECT id FROM online_lecture WHERE starts_at < now() - interval '3 years'`;
      let t = await q.exec(`DELETE FROM lecture_event WHERE lecture_id IN (${old})`);
      t += await q.exec(`DELETE FROM lecture_participant WHERE lecture_id IN (${old})`);
      t += await q.exec(`DELETE FROM substitution WHERE on_date < current_date - interval '3 years'`);
      t += await q.exec(`DELETE FROM meeting_invitation WHERE starts_at < now() - interval '3 years'`);
      const appts = `SELECT id FROM appointment_request WHERE created_at < now() - interval '3 years'`;
      await q.exec(`DELETE FROM appointment_event WHERE request_id IN (${appts})`);
      t += await q.exec(`DELETE FROM appointment_request WHERE id IN (${appts})`);
      return t;
    },
  },
  {
    code: 'announcements', label: 'Popup announcements and acknowledgements', period: '3 years', action: 'Deleted', mode: 'auto',
    count: q => n(q, `SELECT count(*) AS n FROM announcement WHERE created_at < now() - interval '3 years'`),
    apply: q => q.exec(`DELETE FROM announcement WHERE created_at < now() - interval '3 years'`),
  },
  {
    code: 'lecture_recordings', label: 'Online lecture recordings', period: '90 days', action: 'Deleted automatically (lecture job)', mode: 'auto',
    count: q => n(q, `SELECT count(*) AS n FROM lecture_recording WHERE deleted_at IS NULL AND expires_at <= now()`),
    apply: q => q.exec(`UPDATE lecture_recording SET deleted_at = now() WHERE deleted_at IS NULL AND expires_at <= now()`),
  },
  { code: 'backups', label: 'Backups', period: '30 days; point-in-time recovery 7 days', action: 'Expired backups destroyed by the backup script', mode: 'manual' },
];

@Injectable()
export class RetentionService {
  private readonly log = new Logger('Retention');
  constructor(private readonly db: Db) {}

  private async holds(q: Q): Promise<Holds> {
    const rows = await q.many(`SELECT category, entity, entity_id FROM legal_hold WHERE released_at IS NULL`);
    return {
      all: rows.some(r => r.category === 'all' && !r.entity_id),
      categories: new Set(rows.filter(r => !r.entity_id).map(r => r.category)),
      students: rows.filter(r => r.entity === 'student' && r.entity_id).map(r => r.entity_id),
      guardians: rows.filter(r => r.entity === 'guardian' && r.entity_id).map(r => r.entity_id),
      conversations: rows.filter(r => r.entity === 'conversation' && r.entity_id).map(r => r.entity_id),
    };
  }

  /** Runs (or previews) every rule for one school; each category in its own savepoint. */
  async run(tenantId: string, dryRun: boolean, actorId: string | null) {
    const files: string[] = [];
    const out = await this.db.tx(tenantId, async q => {
      const run = await q.one(`INSERT INTO retention_run (tenant_id, dry_run, actor_id) VALUES ($1,$2,$3) RETURNING id`, [tenantId, dryRun, actorId]);
      const h = await this.holds(q);
      const results: any[] = [];
      for (const r of RULES) {
        const held = h.all || h.categories.has(r.code);
        const row: any = { code: r.code, label: r.label, period: r.period, action: r.action, mode: r.mode, held, eligible: 0, processed: 0 };
        if (r.count) {
          await q.exec('SAVEPOINT rule');
          try {
            row.eligible = await r.count(q, h);
            if (!dryRun && !held && r.mode === 'auto' && r.apply && row.eligible > 0) row.processed = await r.apply(q, h, files);
            await q.exec('RELEASE SAVEPOINT rule');
          } catch (e: any) {
            await q.exec('ROLLBACK TO SAVEPOINT rule');
            row.error = e.message;
            this.log.error(`retention ${r.code} failed: ${e.message}`);
          }
        }
        results.push(row);
      }
      await q.exec(`UPDATE retention_run SET finished_at = now(), summary = $2 WHERE id = $1`, [run.id, JSON.stringify(results)]);
      if (!dryRun) await audit(q, { tenantId, userId: actorId }, 'retention.run', 'tenant', tenantId, undefined, { processed: results.filter(x => x.processed).map(x => [x.code, x.processed]) });
      return { runId: run.id, dryRun, results };
    });
    for (const key of files) await unlink(join(config.storageDir, key)).catch(() => {});
    return out;
  }

  overview(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => ({
      rules: RULES.map(r => ({ code: r.code, label: r.label, period: r.period, action: r.action, mode: r.mode })),
      holds: await q.many(`SELECT h.id, h.category, h.entity, h.entity_id AS "entityId", h.reason, h.set_at AS "setAt", u.full_name AS "setBy", h.released_at AS "releasedAt", r.full_name AS "releasedBy"
                             FROM legal_hold h JOIN app_user u ON u.id = h.set_by LEFT JOIN app_user r ON r.id = h.released_by ORDER BY h.released_at IS NULL DESC, h.set_at DESC LIMIT 100`),
      runs: await q.many(`SELECT r.id, r.dry_run AS "dryRun", r.started_at AS "startedAt", r.finished_at AS "finishedAt", r.summary, u.full_name AS "actor"
                            FROM retention_run r LEFT JOIN app_user u ON u.id = r.actor_id ORDER BY r.started_at DESC LIMIT 12`),
    }));
  }

  setHold(a: AuthCtx, b: { category: string; entity?: 'student' | 'guardian' | 'conversation'; entityId?: string; reason: string }) {
    if (b.category !== 'all' && !RULES.some(r => r.code === b.category)) throw Errors.field('category', 'Unknown retention category');
    if (!!b.entity !== !!b.entityId) throw Errors.field('entityId', 'Choose both the record type and the record');
    return this.db.tx(a.tenantId, async q => {
      if (b.entity) {
        const table = { student: 'student', guardian: 'guardian', conversation: 'conversation' }[b.entity];
        if (!(await q.one(`SELECT 1 FROM ${table} WHERE id = $1`, [b.entityId]))) throw Errors.notFound('Record');
      }
      const r = await q.one(`INSERT INTO legal_hold (tenant_id, category, entity, entity_id, reason, set_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [a.tenantId, b.category, b.entity ?? null, b.entityId ?? null, b.reason, a.userId]);
      await audit(q, actor(a), 'retention.hold_set', 'legal_hold', r.id, undefined, b);
      return { id: r.id };
    });
  }

  releaseHold(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n2 = await q.exec(`UPDATE legal_hold SET released_at = now(), released_by = $2 WHERE id = $1 AND released_at IS NULL`, [id, a.userId]);
      if (!n2) throw Errors.notFound('Legal hold');
      await audit(q, actor(a), 'retention.hold_released', 'legal_hold', id);
      return { id };
    });
  }

  /** NFR-PRV-03: controlled export of a student's record (audited; restricted fields only with permission). */
  exportStudent(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one(`SELECT * FROM student WHERE id = $1`, [studentId]);
      if (!s) throw Errors.notFound('Student');
      const restricted = !!a.perms['students.restricted'];
      const profile = { id: s.id, grNo: s.gr_no, fullName: s.full_name, dateOfBirth: s.date_of_birth, gender: s.gender, status: s.status, leftOn: s.left_on, address: s.address,
        previousSchool: s.previous_school, emergencyContacts: s.emergency_contacts,
        ...(restricted ? { bformNo: decrypt(s.bform_no), medicalNotes: decrypt(s.medical_notes) } : { bformNo: s.bform_no ? '[restricted]' : null, medicalNotes: s.medical_notes ? '[restricted]' : null }) };
      const data = {
        exportedAt: new Date().toISOString(), school: (await q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId])).name, profile,
        guardians: await q.many(`SELECT g.full_name AS "fullName", sg.relationship, g.mobile, g.email, g.preferred_language AS "preferredLanguage", sg.access_status AS "accessStatus"
                                   FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = $1`, [studentId]),
        enrolments: await q.many(`SELECT se.name AS session, c.name || '-' || sec.name AS section, e.roll_no AS "rollNo", e.status, e.valid_from AS "from", e.valid_to AS "to"
                                    FROM enrolment e JOIN academic_session se ON se.id = e.session_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id WHERE e.student_id = $1 ORDER BY e.valid_from`, [studentId]),
        attendanceBySession: await q.many(`SELECT se.name AS session, count(*) FILTER (WHERE ar.status IN ('present','late'))::int AS present, count(*) FILTER (WHERE ar.status = 'absent')::int AS absent,
                                             count(*) FILTER (WHERE ar.status = 'leave')::int AS leave FROM attendance_record ar JOIN enrolment e ON e.id = ar.enrolment_id JOIN academic_session se ON se.id = e.session_id
                                            WHERE e.student_id = $1 GROUP BY se.name`, [studentId]),
        attendanceArchived: await q.many(`SELECT se.name AS session, t.present, t.absent, t.late, t.leave, t.days FROM attendance_yearly_total t JOIN academic_session se ON se.id = t.session_id WHERE t.student_id = $1`, [studentId]),
        results: await q.many(`SELECT ex.name AS exam, r.total, r.max_total AS "maxTotal", r.percentage, r.grade, r.position, r.version, r.published_at AS "publishedAt"
                                 FROM result r JOIN exam ex ON ex.id = r.exam_id JOIN enrolment e ON e.id = r.enrolment_id WHERE e.student_id = $1 AND r.status = 'published' ORDER BY r.published_at`, [studentId]),
        progressReports: await q.many(`SELECT pp.label AS period, v.content, pr.approved_at AS "approvedAt" FROM progress_report pr JOIN progress_period pp ON pp.id = pr.period_id
                                         JOIN progress_report_version v ON v.report_id = pr.id AND v.version = pr.current_version JOIN enrolment e ON e.id = pr.enrolment_id
                                        WHERE e.student_id = $1 AND pr.status = 'approved'`, [studentId]),
        invoices: await q.many(`SELECT i.voucher_no AS "voucherNo", i.period_label AS period, i.due_date AS "dueDate", i.status, b.billed, b.paid, b.adjusted
                                  FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id WHERE e.student_id = $1 ORDER BY i.due_date`, [studentId]),
        receipts: await q.many(`SELECT r.receipt_no AS "receiptNo", r.amount, r.issued_at AS "issuedAt", r.voided_at AS "voidedAt" FROM receipt r JOIN enrolment e ON e.id = r.enrolment_id WHERE e.student_id = $1`, [studentId]),
        documents: await q.many(`SELECT d.doc_type AS type, sf.file_name AS "fileName", sf.created_at AS "uploadedAt" FROM student_document d JOIN stored_file sf ON sf.id = d.file_id WHERE d.student_id = $1`, [studentId]),
      };
      await audit(q, actor(a), 'student.exported', 'student', studentId, undefined, { restricted });
      securityEvent({ kind: 'export', tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId, detail: { studentId, restricted } });
      return data;
    });
  }
}

export { RULES };
