import { Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { nextCounter } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { scopeParams, scopeSql } from '../students/student-scope';

// ------------------------------------------------------------------ corrections (FR-STU-06)
export type CorrectionTarget = 'student' | 'guardian';
export type CorrectionField = 'full_name' | 'date_of_birth' | 'gender' | 'email' | 'whatsapp_no';
/** Which fields a family may ask the office to correct, per record. Mobile numbers change through OTP (FR-AUTH-06). */
export const CORRECTABLE: Record<CorrectionTarget, CorrectionField[]> = {
  student: ['full_name', 'date_of_birth', 'gender'],
  guardian: ['full_name', 'email', 'whatsapp_no'],
};
const FIELD_LABEL: Record<CorrectionField, string> = {
  full_name: 'Full name', date_of_birth: 'Date of birth', gender: 'Gender', email: 'Email', whatsapp_no: 'WhatsApp number',
};

// ------------------------------------------------------------------ certificates (FR-STU-05, FR-STU-09)
export type CertKind = 'leaving' | 'character' | 'bonafide';
const CERT_TITLE: Record<CertKind, string> = {
  leaving: 'School Leaving Certificate', character: 'Character Certificate', bonafide: 'Bonafide Certificate',
};
const CERT_PREFIX: Record<CertKind, string> = { leaving: 'SLC', character: 'CC', bonafide: 'BC' };

export const DEFAULT_TEMPLATES: Record<CertKind, string> = {
  bonafide: 'This is to certify that {studentName}, {sonDaughter} {fatherName}, bearing GR No. {grNo}, is a bonafide student of '
    + '{schoolName}, studying in {className} during the academic session {sessionName}. {HisHer} date of birth as per the school '
    + 'record is {dob}. This certificate is issued on request for the purpose of {purpose}.',
  character: 'This is to certify that {studentName}, {sonDaughter} {fatherName}, GR No. {grNo}, has been a student of {schoolName} '
    + 'from {admissionDate} to {leftOn}. During this period {hisHer} conduct and character were {conduct}. We wish {himHer} every success.',
  leaving: 'Certified that the above particulars are correct as per the school admission register and that no dues are outstanding '
    + 'against {studentName} unless a waiver is shown above.',
};
export const DEFAULT_SIGNATORIES = [{ title: 'Class Teacher', name: '' }, { title: 'Principal', name: '' }];

type Settings = { templates: Record<CertKind, string>; signatories: { title: string; name: string }[] };

const fmtDate = (d: string | Date | null | undefined) => {
  if (!d) return '—';
  const x = typeof d === 'string' ? new Date(d.slice(0, 10) + 'T00:00:00Z') : d;
  return x.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
};
const rs = (n: number) => `Rs ${n.toLocaleString('en-PK', { maximumFractionDigits: 0 })}`;
const today = () => new Date().toISOString().slice(0, 10);

@Injectable()
export class RecordsService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  /** The student, if the caller may see them under their student scope; otherwise 404. */
  private async visibleStudent(q: Q, a: AuthCtx, studentId: string, perm = 'students.view') {
    const s = await q.one(`SELECT s.* FROM student s WHERE s.id = $6 AND ${scopeSql('s')}`, [...scopeParams(a, perm), studentId]);
    if (!s) throw Errors.notFound('Student');
    return s;
  }

  private async reviewers(q: Q) {
    return (await q.many<{ user_id: string }>(
      `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role_permission rp ON rp.role_id = ur.role_id JOIN app_user u ON u.id = ur.user_id
        WHERE rp.permission_code = 'corrections.review' AND u.status = 'active'
          AND ur.valid_from <= current_date AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
  }

  // =========================================================== corrections
  private validateValue(field: CorrectionField, v: string): string {
    const value = v.trim();
    const bad = (m: string) => { throw Errors.field('newValue', m); };
    if (field === 'full_name' && !/^[\p{L}][\p{L} .'-]{1,99}$/u.test(value)) bad('Enter a name using letters only (2–100 characters)');
    if (field === 'date_of_birth') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || isNaN(Date.parse(value))) bad('Enter the date as YYYY-MM-DD');
      if (value > today() || value < '1990-01-01') bad('Enter a realistic date of birth');
    }
    if (field === 'gender' && !['male', 'female'].includes(value)) bad('Choose male or female');
    if (field === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) bad('Enter a valid email address');
    if (field === 'whatsapp_no') {
      let m = value.replace(/[\s-]/g, '');
      if (/^03\d{9}$/.test(m)) m = '+92' + m.slice(1);
      if (!/^\+[1-9]\d{7,14}$/.test(m)) bad('Enter a mobile number like 03XX XXXXXXX');
      return m;
    }
    return field === 'email' ? value.toLowerCase() : value;
  }

  async submitCorrection(a: AuthCtx, studentId: string, b: {
    target: CorrectionTarget; field: CorrectionField; newValue: string; reason: string; evidenceFileId?: string | null;
  }) {
    if (!CORRECTABLE[b.target].includes(b.field)) throw Errors.field('field', 'This detail cannot be changed by request. Contact the school office.');
    const isOwnStudent = a.studentId === studentId;
    if (!a.guardianId && !isOwnStudent) throw Errors.forbidden('Only a linked guardian or the student can request a correction.');
    if (b.target === 'guardian' && !a.guardianId) throw Errors.forbidden('Only a guardian can correct guardian details.');
    const value = this.validateValue(b.field, b.newValue);
    return this.db.tx(a.tenantId, async q => {
      if (a.guardianId && !isOwnStudent) {
        const link = await q.one(`SELECT 1 FROM student_guardian WHERE student_id = $1 AND guardian_id = $2 AND access_status = 'active'`, [studentId, a.guardianId]);
        if (!link) throw Errors.notFound('Student');
      }
      const guardianId = b.target === 'guardian' ? a.guardianId! : null;
      const cur = b.target === 'student'
        ? await q.one(`SELECT ${b.field}::text AS v FROM student WHERE id = $1`, [studentId])
        : await q.one(`SELECT ${b.field}::text AS v FROM guardian WHERE id = $1`, [guardianId]);
      if (!cur) throw Errors.notFound('Record');
      if ((cur.v ?? '') === value) throw Errors.field('newValue', 'This is already the value on record');
      const dup = await q.one(`SELECT 1 FROM profile_correction WHERE student_id = $1 AND target = $2 AND field = $3
                                 AND guardian_id IS NOT DISTINCT FROM $4 AND status = 'pending'`, [studentId, b.target, b.field, guardianId]);
      if (dup) throw Errors.conflict('A request for this detail is already waiting for the school office.');
      if (b.evidenceFileId) {
        const f = await q.one('SELECT 1 FROM stored_file WHERE id = $1 AND uploaded_by = $2', [b.evidenceFileId, a.userId]);
        if (!f) throw Errors.field('evidenceFileId', 'Attach a file you uploaded');
      }
      const row = await q.one<{ id: string }>(
        `INSERT INTO profile_correction (tenant_id, student_id, guardian_id, requested_by, target, field, old_value, new_value, reason, evidence_file_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [a.tenantId, studentId, guardianId, a.userId, b.target, b.field, cur.v, value, b.reason.trim(), b.evidenceFileId ?? null]);
      await audit(q, actor(a), 'correction.requested', 'profile_correction', row!.id, { [b.field]: cur.v }, { [b.field]: value, target: b.target });
      const st = await q.one<{ full_name: string }>('SELECT full_name FROM student WHERE id = $1', [studentId]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'CORRECTION_SUBMITTED', dedupeKey: `correction:${row!.id}`, toUsers: await this.reviewers(q),
        title: 'Profile correction requested', body: `${st!.full_name}: ${FIELD_LABEL[b.field]} (${b.target}).`, link: '/corrections',
      });
      return { id: row!.id, status: 'pending' };
    });
  }

  async listCorrections(a: AuthCtx, f: { status?: string; studentId?: string }) {
    const reviewer = !!a.perms['corrections.review'];
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT c.id, c.student_id AS "studentId", s.full_name AS "studentName", s.gr_no AS "grNo", c.target, c.field,
              c.old_value AS "oldValue", c.new_value AS "newValue", c.reason, c.status, c.evidence_file_id AS "evidenceFileId",
              g.full_name AS "guardianName", u.full_name AS "requestedBy", c.created_at AS "createdAt",
              d.full_name AS "decidedBy", c.decided_at AS "decidedAt", c.decision_note AS "decisionNote"
         FROM profile_correction c JOIN student s ON s.id = c.student_id JOIN app_user u ON u.id = c.requested_by
         LEFT JOIN guardian g ON g.id = c.guardian_id LEFT JOIN app_user d ON d.id = c.decided_by
        WHERE ($1 OR c.requested_by = $2) AND ($3::text IS NULL OR c.status = $3) AND ($4::uuid IS NULL OR c.student_id = $4)
        ORDER BY (c.status = 'pending') DESC, c.created_at DESC LIMIT 200`,
      [reviewer, a.userId, f.status ?? null, f.studentId ?? null]));
  }

  async withdrawCorrection(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one('SELECT status, requested_by FROM profile_correction WHERE id = $1 FOR UPDATE', [id]);
      if (!c || c.requested_by !== a.userId) throw Errors.notFound('Request');
      if (c.status !== 'pending') throw Errors.conflict('Only a pending request can be withdrawn.');
      await q.exec(`UPDATE profile_correction SET status = 'withdrawn', decided_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'correction.withdrawn', 'profile_correction', id);
      return { id, status: 'withdrawn' };
    });
  }

  async decideCorrection(a: AuthCtx, id: string, b: { decision: 'approve' | 'reject'; note?: string | null }) {
    if (b.decision === 'reject' && !b.note?.trim()) throw Errors.field('note', 'Give the family a reason');
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one(`SELECT * FROM profile_correction WHERE id = $1 FOR UPDATE`, [id]);
      if (!c) throw Errors.notFound('Request');
      if (c.status !== 'pending') throw Errors.conflict(`This request is already ${c.status}.`);
      if (c.requested_by === a.userId) throw Errors.forbidden('You cannot decide your own request.');
      let before: string | null = null;
      if (b.decision === 'approve') {
        const table = c.target === 'student' ? 'student' : 'guardian';
        const key = c.target === 'student' ? c.student_id : c.guardian_id;
        const row = await q.one(`SELECT ${c.field}::text AS v, user_id FROM ${table} WHERE id = $1 FOR UPDATE`, [key]);
        before = row.v;
        if (c.field === 'email' && row.user_id
          && await q.one('SELECT 1 FROM app_user WHERE email = $1 AND id <> $2', [c.new_value, row.user_id])) {
          throw Errors.conflict('Another account already uses this email address.');
        }
        await q.exec(`UPDATE ${table} SET ${c.field} = $2, updated_at = now() WHERE id = $1`, [key, c.new_value]);
        // The sign-in account carries the same name and email.
        if (row.user_id && (c.field === 'full_name' || c.field === 'email')) {
          await q.exec(`UPDATE app_user SET ${c.field} = $2, updated_at = now() WHERE id = $1`, [row.user_id, c.new_value]);
        }
        await audit(q, actor(a), `${table}.corrected`, table, key, { [c.field]: before }, { [c.field]: c.new_value, correctionId: id });
      }
      await q.exec(`UPDATE profile_correction SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4 WHERE id = $1`,
        [id, b.decision === 'approve' ? 'approved' : 'rejected', a.userId, b.note?.trim() || null]);
      await audit(q, actor(a), `correction.${b.decision === 'approve' ? 'approved' : 'rejected'}`, 'profile_correction', id, undefined, { note: b.note ?? null });
      const label = FIELD_LABEL[c.field as CorrectionField];
      await this.notifications.notify(q, a.tenantId, {
        event: 'CORRECTION_DECISION', dedupeKey: `correction:${id}:${b.decision}`, toUsers: [c.requested_by],
        title: b.decision === 'approve' ? 'Correction approved' : 'Correction not approved',
        body: b.decision === 'approve' ? `${label} has been updated.` : `${label}: ${b.note}`, link: '/account',
      });
      return { id, status: b.decision === 'approve' ? 'approved' : 'rejected' };
    });
  }

  // =========================================================== certificate settings
  async settings(a: AuthCtx): Promise<Settings> {
    return this.db.tx(a.tenantId, async q => this.loadSettings(q, a.tenantId));
  }

  private async loadSettings(q: Q, tenantId: string): Promise<Settings> {
    const t = await q.one<{ settings: any }>('SELECT settings FROM tenant WHERE id = $1', [tenantId]);
    const c = t?.settings?.certificates ?? {};
    return {
      templates: { ...DEFAULT_TEMPLATES, ...(c.templates ?? {}) },
      signatories: Array.isArray(c.signatories) && c.signatories.length ? c.signatories : DEFAULT_SIGNATORIES,
    };
  }

  async saveSettings(a: AuthCtx, b: { templates?: Partial<Record<CertKind, string>>; signatories?: { title: string; name: string }[] }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.loadSettings(q, a.tenantId);
      const next = { templates: { ...old.templates, ...(b.templates ?? {}) }, signatories: b.signatories ?? old.signatories };
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{certificates}', $2::jsonb) WHERE id = $1`,
        [a.tenantId, JSON.stringify(next)]);
      await audit(q, actor(a), 'certificates.settings_updated', 'tenant', a.tenantId, old, next);
      return next;
    });
  }

  // =========================================================== fee clearance (FR-STU-09)
  private async dues(q: Q, studentId: string) {
    const vouchers = await q.many<{ voucher_no: string; due_date: string; balance: string }>(
      `SELECT i.voucher_no, i.due_date::text, (b.billed - b.paid - b.adjusted)::numeric(12,2)::text AS balance
         FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id
        WHERE e.student_id = $1 AND i.status NOT IN ('cancelled','refunded') AND (b.billed - b.paid - b.adjusted) > 0
        ORDER BY i.due_date`, [studentId]);
    const balance = vouchers.reduce((n, v) => n + Number(v.balance), 0);
    return { balance, vouchers: vouchers.map(v => ({ voucherNo: v.voucher_no, dueDate: v.due_date, balance: Number(v.balance) })) };
  }

  async clearance(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      const s = await this.visibleStudent(q, a, studentId);
      const d = await this.dues(q, studentId);
      const slc = await q.one(`SELECT id, serial_no AS "serialNo", issued_on::text AS "issuedOn" FROM certificate
                                WHERE student_id = $1 AND kind = 'leaving' AND status = 'issued'`, [studentId]);
      return { studentId, status: s.status, cleared: d.balance <= 0, ...d, slc: slc ?? null };
    });
  }

  // =========================================================== certificates
  private async particulars(q: Q, studentId: string) {
    const s = await q.one(
      `SELECT s.id, s.full_name, s.gr_no, s.gender, s.date_of_birth::text AS dob, s.status, s.left_on::text AS left_on,
              (SELECT min(valid_from)::text FROM enrolment WHERE student_id = s.id) AS admitted_on,
              (SELECT c.name FROM enrolment e JOIN section sc ON sc.id = e.section_id JOIN school_class c ON c.id = sc.class_id
                WHERE e.student_id = s.id ORDER BY e.valid_from LIMIT 1) AS class_at_admission
         FROM student s WHERE s.id = $1`, [studentId]);
    const enr = await q.one(
      `SELECT c.name AS class_name, sc.name AS section_name, ses.name AS session_name, e.status
         FROM enrolment e JOIN section sc ON sc.id = e.section_id JOIN school_class c ON c.id = sc.class_id
         JOIN academic_session ses ON ses.id = e.session_id
        WHERE e.student_id = $1 ORDER BY (e.status = 'active') DESC, e.valid_from DESC LIMIT 1`, [studentId]);
    const g = await q.one<{ full_name: string; relationship: string }>(
      `SELECT g.full_name, sg.relationship FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id
        WHERE sg.student_id = $1 ORDER BY (sg.relationship = 'father') DESC, sg.contact_priority LIMIT 1`, [studentId]);
    return { s, enr, g };
  }

  private render(tpl: string, vars: Record<string, string>) {
    return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  }

  async issue(a: AuthCtx, studentId: string, b: {
    kind: CertKind; issuedOn?: string | null; conduct?: string | null; reasonForLeaving?: string | null;
    purpose?: string | null; remarks?: string | null; waiverReason?: string | null;
  }) {
    return this.db.tx(a.tenantId, async q => {
      await this.visibleStudent(q, a, studentId, 'certificates.issue');
      const tenant = await q.one<{ name: string; settings: any }>('SELECT name, settings FROM tenant WHERE id = $1', [a.tenantId]);
      const { s, enr, g } = await this.particulars(q, studentId);
      const issuedOn = b.issuedOn || today();
      let dues = 0;
      let waiver: string | null = null;
      if (b.kind === 'leaving') {
        if (s.status === 'active') throw Errors.conflict('Withdraw the student (or mark as graduated) before issuing the School Leaving Certificate.');
        if (await q.one(`SELECT 1 FROM certificate WHERE student_id = $1 AND kind = 'leaving' AND status = 'issued'`, [studentId])) {
          throw Errors.conflict('A School Leaving Certificate is already issued. Reprint it, or cancel it first.');
        }
        dues = (await this.dues(q, studentId)).balance;
        if (dues > 0) {
          if (!b.waiverReason?.trim()) {
            throw new ApiError(409, 'DUES_OUTSTANDING', 'Fee dues outstanding',
              `${rs(dues)} is outstanding. Clear the dues or record an authorised waiver to issue the certificate.`);
          }
          if (!a.perms['certificates.waive']) throw Errors.forbidden('Only the Principal or School Admin can waive dues for a leaving certificate.');
          waiver = b.waiverReason.trim();
        }
      }
      if (b.kind === 'bonafide' && s.status !== 'active') throw Errors.conflict('A bonafide certificate is only for a current student.');
      if (b.kind === 'bonafide' && !b.purpose?.trim()) throw Errors.field('purpose', 'Enter the purpose (e.g. bank account, passport)');

      const settings = await this.loadSettings(q, a.tenantId);
      const female = s.gender === 'female';
      const className = enr ? `${enr.class_name}-${enr.section_name}` : '—';
      const vars: Record<string, string> = {
        studentName: s.full_name, fatherName: g?.full_name ?? '—', grNo: s.gr_no, dob: fmtDate(s.dob),
        className, sessionName: enr?.session_name ?? '—', admissionDate: fmtDate(s.admitted_on), leftOn: s.left_on ? fmtDate(s.left_on) : 'date',
        conduct: b.conduct?.trim() || 'good', purpose: b.purpose?.trim() || '—', reason: b.reasonForLeaving?.trim() || '—',
        schoolName: tenant!.name, sonDaughter: female ? 'daughter of' : 'son of',
        heShe: female ? 'she' : 'he', HeShe: female ? 'She' : 'He', hisHer: female ? 'her' : 'his', HisHer: female ? 'Her' : 'His', himHer: female ? 'her' : 'him',
      };
      const body = this.render(settings.templates[b.kind], vars);
      const year = issuedOn.slice(0, 4);
      const n = await nextCounter(q, a.tenantId, `cert:${b.kind}:${year}`);
      const serial = `${CERT_PREFIX[b.kind]}-${year}-${String(n).padStart(4, '0')}`;
      const details = {
        conduct: vars.conduct, reasonForLeaving: b.reasonForLeaving?.trim() || null, purpose: b.purpose?.trim() || null, remarks: b.remarks?.trim() || null,
        particulars: {
          studentName: s.full_name, guardianName: g?.full_name ?? null, guardianRelation: g?.relationship ?? null, grNo: s.gr_no, dob: s.dob,
          admittedOn: s.admitted_on, classAtAdmission: s.class_at_admission, lastClass: className, sessionName: enr?.session_name ?? null, leftOn: s.left_on,
        },
      };
      const row = await q.one<{ id: string }>(
        `INSERT INTO certificate (tenant_id, student_id, kind, serial_no, issued_on, issued_by, details, body_text, signatories, dues_at_issue, waiver_reason, waiver_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [a.tenantId, studentId, b.kind, serial, issuedOn, a.userId, JSON.stringify(details), body, JSON.stringify(settings.signatories),
          dues, waiver, waiver ? a.userId : null]);
      await audit(q, actor(a), 'certificate.issued', 'certificate', row!.id, undefined, { kind: b.kind, serial, dues, waiver });
      return { id: row!.id, serialNo: serial, kind: b.kind, issuedOn };
    });
  }

  async listCertificates(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      await this.visibleStudent(q, a, studentId);
      return q.many(
        `SELECT c.id, c.kind, c.serial_no AS "serialNo", c.issued_on::text AS "issuedOn", c.status, c.print_count AS "printCount",
                c.dues_at_issue::float AS "duesAtIssue", c.waiver_reason AS "waiverReason", u.full_name AS "issuedBy", c.cancelled_reason AS "cancelledReason"
           FROM certificate c JOIN app_user u ON u.id = c.issued_by WHERE c.student_id = $1 ORDER BY c.created_at DESC`, [studentId]);
    });
  }

  async cancel(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one('SELECT status, serial_no FROM certificate WHERE id = $1 FOR UPDATE', [id]);
      if (!c) throw Errors.notFound('Certificate');
      if (c.status !== 'issued') throw Errors.conflict('The certificate is already cancelled.');
      await q.exec(`UPDATE certificate SET status = 'cancelled', cancelled_reason = $2 WHERE id = $1`, [id, reason]);
      await audit(q, actor(a), 'certificate.cancelled', 'certificate', id, { status: 'issued' }, { status: 'cancelled', reason });
      return { id, status: 'cancelled' };
    });
  }

  async certificatePdf(a: AuthCtx, id: string) {
    const data = await this.db.tx(a.tenantId, async q => {
      const c = await q.one(`SELECT c.*, c.issued_on::text AS issued_on_text, w.full_name AS waiver_name FROM certificate c
                               LEFT JOIN app_user w ON w.id = c.waiver_by WHERE c.id = $1`, [id]);
      if (!c) throw Errors.notFound('Certificate');
      await this.visibleStudent(q, a, c.student_id, 'certificates.issue');
      const t = await q.one<{ name: string; settings: any }>('SELECT name, settings FROM tenant WHERE id = $1', [a.tenantId]);
      await q.exec('UPDATE certificate SET print_count = print_count + 1 WHERE id = $1', [id]);
      await audit(q, actor(a), 'certificate.printed', 'certificate', id, undefined, { copy: c.print_count + 1 });
      return { c, t: t! };
    });
    return renderCertificate(data.c, data.t);
  }

  // =========================================================== ID cards (FR-STU-04)
  async idCards(a: AuthCtx, f: { studentId?: string; sectionId?: string }) {
    const data = await this.db.tx(a.tenantId, async q => {
      if (f.studentId) await this.visibleStudent(q, a, f.studentId, 'certificates.issue');
      const rows = await q.many(
        `SELECT s.id, s.full_name, s.gr_no, s.card_token, s.photo_file_id, sf.storage_key, sf.mime_type, sf.scan_status,
                c.name AS class_name, sc.name AS section_name, ses.name AS session_name, ses.ends_on::text AS valid_to
           FROM student s JOIN enrolment e ON e.student_id = s.id AND e.status = 'active'
           JOIN section sc ON sc.id = e.section_id JOIN school_class c ON c.id = sc.class_id JOIN academic_session ses ON ses.id = e.session_id
           LEFT JOIN stored_file sf ON sf.id = s.photo_file_id
          WHERE s.status = 'active' AND ($1::uuid IS NULL OR s.id = $1) AND ($2::uuid IS NULL OR e.section_id = $2)
          ORDER BY e.roll_no NULLS LAST, s.full_name`, [f.studentId ?? null, f.sectionId ?? null]);
      if (!rows.length) throw Errors.notFound(f.studentId ? 'Active enrolment for this student' : 'Students in this section');
      const t = await q.one<{ name: string; settings: any }>('SELECT name, settings FROM tenant WHERE id = $1', [a.tenantId]);
      await audit(q, actor(a), 'id_cards.generated', f.studentId ? 'student' : 'section', f.studentId ?? f.sectionId ?? null, undefined, { count: rows.length });
      return { rows, t: t! };
    });
    const photos = new Map<string, Buffer>();
    for (const r of data.rows) {
      if (r.storage_key && r.scan_status === 'clean' && /image\/(jpeg|png)/.test(r.mime_type)) {
        try { photos.set(r.id, await readFile(join(config.storageDir, r.storage_key))); } catch { /* missing file: initials instead */ }
      }
    }
    return renderIdCards(data.rows, data.t, photos);
  }

  /** QR on the card → the student's record, only for a signed-in user allowed to see them (FR-STU-04). */
  async byCard(a: AuthCtx, token: string) {
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one(`SELECT s.id, s.full_name AS "fullName", s.gr_no AS "grNo", s.status FROM student s
                              WHERE s.card_token = $6 AND ${scopeSql('s')}`, [...scopeParams(a), token]);
      if (!s) throw Errors.notFound('Student');
      return s;
    });
  }
}

// ------------------------------------------------------------------ PDF rendering
export function pdfBuffer(build: (doc: PDFKit.PDFDocument) => void, opts: PDFKit.PDFDocumentOptions): Promise<Buffer> {
  return new Promise(resolve => {
    const doc = new PDFDocument(opts);
    const chunks: Buffer[] = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    build(doc);
    doc.end();
  });
}

function drawQr(doc: PDFKit.PDFDocument, text: string, x: number, y: number, size: number) {
  const qr = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size, cell = size / (n + 2);
  doc.save().rect(x, y, size, size).fill('#FFFFFF').fillColor('#111111');
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (qr.modules.get(r, c)) doc.rect(x + (c + 1) * cell, y + (r + 1) * cell, cell + 0.05, cell + 0.05).fill();
  }
  doc.restore();
}

function renderCertificate(c: any, t: { name: string; settings: any }): Promise<Buffer> {
  const kind = c.kind as CertKind;
  const det = c.details ?? {};
  const p = det.particulars ?? {};
  return pdfBuffer(doc => {
    const W = doc.page.width, H = doc.page.height, M = 50;
    doc.lineWidth(3).strokeColor('#16324F').rect(24, 24, W - 48, H - 48).stroke();
    doc.lineWidth(1).strokeColor('#1B8A8A').rect(30, 30, W - 60, H - 60).stroke();
    if (c.status === 'cancelled') {
      doc.save().rotate(-30, { origin: [W / 2, H / 2] }).font('Helvetica-Bold').fontSize(72).fillColor('#E8554E').opacity(0.18)
        .text('CANCELLED', 0, H / 2 - 40, { width: W, align: 'center' }).restore();
    }
    doc.opacity(1).font('Helvetica-Bold').fontSize(22).fillColor('#16324F').text(t.name, M, 56, { width: W - 2 * M, align: 'center' });
    const prof = [t.settings?.profile?.address, t.settings?.profile?.phone ? `Phone ${t.settings.profile.phone}` : null].filter(Boolean).join(' · ');
    if (prof) doc.font('Helvetica').fontSize(9.5).fillColor('#4B5B6B').text(prof, { width: W - 2 * M, align: 'center' });
    doc.moveDown(1.2).font('Helvetica-Bold').fontSize(17).fillColor('#1B2733').text(CERT_TITLE[kind].toUpperCase(), { width: W - 2 * M, align: 'center', characterSpacing: 1 });
    const ty = doc.y + 4;
    doc.moveTo(W / 2 - 110, ty).lineTo(W / 2 + 110, ty).lineWidth(1.5).strokeColor('#F2B705').stroke();
    doc.font('Helvetica').fontSize(10).fillColor('#1B2733');
    const metaY = ty + 18;
    doc.text(`Serial No: ${c.serial_no}`, M, metaY);
    doc.text(`Date: ${fmtDate(c.issued_on_text)}`, M, metaY, { width: W - 2 * M, align: 'right' });
    if (c.print_count >= 1) doc.font('Helvetica-Bold').fillColor('#B42318').text('DUPLICATE COPY', M, metaY + 14, { width: W - 2 * M, align: 'right' });
    doc.fillColor('#1B2733');
    let y = metaY + 40;

    if (kind === 'leaving') {
      const rows: [string, string][] = [
        ['Name of student', p.studentName], [p.guardianRelation === 'mother' ? "Mother's name" : "Father's / guardian's name", p.guardianName ?? '—'],
        ['GR number', p.grNo], ['Date of birth', fmtDate(p.dob)], ['Date of admission', fmtDate(p.admittedOn)],
        ['Class at admission', p.classAtAdmission ?? '—'], ['Class last attended', p.lastClass ?? '—'], ['Session', p.sessionName ?? '—'],
        ['Date of leaving', fmtDate(p.leftOn)], ['Reason for leaving', det.reasonForLeaving ?? '—'], ['Conduct', det.conduct ?? '—'],
        ['Fee dues', Number(c.dues_at_issue) > 0 ? `${rs(Number(c.dues_at_issue))} waived — ${c.waiver_reason} (authorised by ${c.waiver_name ?? '—'})` : 'Cleared'],
      ];
      if (det.remarks) rows.push(['Remarks', det.remarks]);
      const lw = 170;
      for (const [k, v] of rows) {
        const h = Math.max(22, doc.heightOfString(String(v ?? '—'), { width: W - 2 * M - lw - 12 }) + 10);
        doc.rect(M, y, W - 2 * M, h).lineWidth(0.6).strokeColor('#C9D6E3').stroke();
        doc.rect(M, y, lw, h).fill('#F2F6F9').fillColor('#243B53').font('Helvetica-Bold').fontSize(10).text(k, M + 8, y + 6, { width: lw - 12 });
        doc.fillColor('#1B2733').font('Helvetica').text(String(v ?? '—'), M + lw + 8, y + 6, { width: W - 2 * M - lw - 16 });
        y += h;
      }
      y += 16;
      doc.font('Helvetica').fontSize(10.5).text(c.body_text, M, y, { width: W - 2 * M, align: 'justify', lineGap: 3 });
    } else {
      doc.font('Helvetica').fontSize(13).text(c.body_text, M + 10, y + 10, { width: W - 2 * M - 20, align: 'justify', lineGap: 7 });
      if (det.remarks) doc.moveDown(1).fontSize(11).text(`Remarks: ${det.remarks}`, { width: W - 2 * M - 20 });
    }

    const sig = (Array.isArray(c.signatories) ? c.signatories : []).slice(0, 3) as { title: string; name: string }[];
    const sy = H - 150, slot = (W - 2 * M) / Math.max(1, sig.length);
    sig.forEach((s, i) => {
      const x = M + i * slot + 15, w = slot - 30;
      doc.moveTo(x, sy).lineTo(x + w, sy).lineWidth(0.8).strokeColor('#1B2733').stroke();
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#1B2733').text(s.name || ' ', x, sy + 6, { width: w, align: 'center' });
      doc.font('Helvetica').fontSize(9.5).fillColor('#4B5B6B').text(s.title, x, doc.y, { width: w, align: 'center' });
    });
    doc.font('Helvetica').fontSize(8).fillColor('#66788A')
      .text(`School stamp`, M, sy - 60, { width: 120 })
      .text(`${CERT_TITLE[kind]} ${c.serial_no} · issued from the school's records · School Portal`, M, H - 62, { width: W - 2 * M, align: 'center' });
  }, { size: 'A4', margin: 0 });
}

function renderIdCards(rows: any[], t: { name: string; settings: any }, photos: Map<string, Buffer>): Promise<Buffer> {
  // CR80 card (85.6 × 54 mm), 2 × 5 on A4 with cut gaps.
  const CW = 242.6, CH = 153, GX = 18, GY = 10;
  const ox = (595.28 - (2 * CW + GX)) / 2, oy = (841.89 - (5 * CH + 4 * GY)) / 2;
  const phone = t.settings?.profile?.phone ?? '';
  return pdfBuffer(doc => {
    rows.forEach((r, i) => {
      if (i > 0 && i % 10 === 0) doc.addPage();
      const k = i % 10, x = ox + (k % 2) * (CW + GX), y = oy + Math.floor(k / 2) * (CH + GY);
      doc.save();
      doc.roundedRect(x, y, CW, CH, 8).lineWidth(0.6).strokeColor('#B9C6D3').stroke();
      doc.roundedRect(x, y, CW, 34, 8).fill('#16324F');
      doc.rect(x, y + 26, CW, 8).fill('#16324F');
      doc.rect(x, y + 34, CW, 3).fill('#F2B705');
      doc.font('Helvetica-Bold').fontSize(t.name.length > 30 ? 9.5 : 11).fillColor('#FFFFFF').text(t.name, x + 10, y + 6, { width: CW - 20, lineBreak: false, ellipsis: true });
      doc.font('Helvetica').fontSize(6.8).fillColor('#BFD6E8').text('STUDENT IDENTITY CARD', x + 10, y + 21, { characterSpacing: 1.2 });
      // photo
      const px = x + 10, py = y + 44, pw = 56, ph = 70;
      const photo = photos.get(r.id);
      let drawn = false;
      if (photo) { try { doc.image(photo, px, py, { fit: [pw, ph], align: 'center', valign: 'center' }); drawn = true; } catch { drawn = false; } }
      if (!drawn) {
        doc.rect(px, py, pw, ph).fill('#E6EEF5');
        const initials = String(r.full_name).split(/\s+/).map((w: string) => w[0]).slice(0, 2).join('').toUpperCase();
        doc.font('Helvetica-Bold').fontSize(20).fillColor('#5A7590').text(initials, px, py + ph / 2 - 10, { width: pw, align: 'center' });
      }
      doc.rect(px, py, pw, ph).lineWidth(0.6).strokeColor('#B9C6D3').stroke();
      // details
      const dx = x + 74, dw = CW - 74 - 62;
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#14304A').text(r.full_name, dx, y + 45, { width: dw, height: 26, ellipsis: true });
      const line = (label: string, value: string, yy: number) => {
        doc.font('Helvetica').fontSize(6.5).fillColor('#66788A').text(label.toUpperCase(), dx, yy, { width: dw });
        doc.font('Helvetica-Bold').fontSize(8.5).fillColor('#1B2733').text(value, dx, yy + 7.5, { width: dw, lineBreak: false, ellipsis: true });
      };
      line('GR No', r.gr_no, y + 72);
      line('Class', `${r.class_name}-${r.section_name}`, y + 92);
      line('Session', r.session_name, y + 112);
      drawQr(doc, `${config.publicWebUrl}/id/${r.card_token}`, x + CW - 60, y + 48, 52);
      doc.font('Helvetica').fontSize(5.6).fillColor('#66788A')
        .text('Scan: school staff only', x + CW - 62, y + 102, { width: 56, align: 'center' });
      doc.rect(x, y + CH - 16, CW, 16).fill('#EEF4F8');
      doc.font('Helvetica').fontSize(6.4).fillColor('#4B5B6B')
        .text(`Valid till ${fmtDate(r.valid_to)}${phone ? ` · If found, call ${phone}` : ' · If found, return to the school'}`, x + 10, y + CH - 11, { width: CW - 20, lineBreak: false });
      doc.restore();
    });
  }, { size: 'A4', margin: 0 });
}

/** Admission acknowledgement (SRS 3: PDF for admission acknowledgements). */
export function renderAcknowledgement(x: {
  schoolName: string; profile: any; schoolCode: string; applicationNo: string; submittedAt: string; status: string;
  studentName: string; dateOfBirth: string | null; className: string; campusName: string; sessionName: string;
  guardianName: string; guardianMobile: string; documents: string[];
}): Promise<Buffer> {
  const DOC: Record<string, string> = { photo: 'Photograph', bform: 'B-form', birth_certificate: 'Birth certificate', last_result: 'Last result card', other: 'Other document' };
  return pdfBuffer(doc => {
    const W = doc.page.width, M = 50;
    doc.rect(0, 0, W, 90).fill('#16324F');
    doc.font('Helvetica-Bold').fontSize(20).fillColor('#FFFFFF').text(x.schoolName, M, 28, { width: W - 2 * M });
    const prof = [x.profile?.address, x.profile?.phone ? `Phone ${x.profile.phone}` : null].filter(Boolean).join(' · ');
    if (prof) doc.font('Helvetica').fontSize(9).fillColor('#BFD6E8').text(prof, M, 56, { width: W - 2 * M });
    doc.rect(0, 90, W, 4).fill('#F2B705');
    doc.font('Helvetica-Bold').fontSize(16).fillColor('#1B2733').text('Admission application — acknowledgement', M, 118);
    doc.font('Helvetica').fontSize(10).fillColor('#4B5B6B').text('Keep this slip. You need the application number and your mobile number to track the application.', M, doc.y + 4, { width: W - 2 * M });
    const by = doc.y + 16;
    doc.roundedRect(M, by, W - 2 * M, 62, 8).fill('#E6F3F3');
    doc.font('Helvetica').fontSize(9).fillColor('#1B5E5E').text('APPLICATION NUMBER', M + 16, by + 12, { characterSpacing: 1 });
    doc.font('Helvetica-Bold').fontSize(24).fillColor('#0F4C5C').text(x.applicationNo, M + 16, by + 26);
    doc.font('Helvetica').fontSize(9).fillColor('#1B5E5E').text('SUBMITTED', W - M - 180, by + 12, { width: 164, align: 'right', characterSpacing: 1 });
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0F4C5C')
      .text(new Date(x.submittedAt).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', dateStyle: 'medium', timeStyle: 'short' }), W - M - 180, by + 28, { width: 164, align: 'right' });
    let y = by + 82;
    const masked = x.guardianMobile.replace(/^(\+\d{4})\d+(\d{2})$/, '$1*****$2');
    const rows: [string, string][] = [
      ['Student', x.studentName], ['Date of birth', fmtDate(x.dateOfBirth)], ['Class applied for', `${x.className} (${x.campusName})`],
      ['Session', x.sessionName], ['Guardian', x.guardianName], ['Guardian mobile', masked],
      ['Documents received', x.documents.length ? x.documents.map(d => DOC[d] ?? d).join(', ') : 'None uploaded — bring originals to the office'],
      ['Current status', x.status.replace(/_/g, ' ')],
    ];
    for (const [k, v] of rows) {
      const h = Math.max(24, doc.heightOfString(v, { width: W - 2 * M - 176 }) + 12);
      doc.rect(M, y, W - 2 * M, h).lineWidth(0.6).strokeColor('#D5DFE8').stroke();
      doc.rect(M, y, 160, h).fill('#F4F7FA');
      doc.font('Helvetica-Bold').fontSize(10).fillColor('#243B53').text(k, M + 10, y + 7, { width: 146 });
      doc.font('Helvetica').fontSize(10).fillColor('#1B2733').text(v, M + 170, y + 7, { width: W - 2 * M - 180 });
      y += h;
    }
    y += 22;
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#1B2733').text('What happens next', M, y);
    doc.font('Helvetica').fontSize(10).fillColor('#33475B').list([
      'The admissions office reviews the application and may ask for more information.',
      'If an entry test or interview is needed, you will get the date by SMS/WhatsApp.',
      'The decision is sent to your mobile. Approved applications receive portal sign-in details.',
    ], M + 4, doc.y + 6, { width: W - 2 * M - 10, bulletRadius: 2, lineGap: 3 });
    const track = `${config.publicWebUrl}/admissions/${x.schoolCode}/track`;
    doc.moveDown(1).font('Helvetica').fontSize(10).fillColor('#33475B').text('Track this application at: ', M, doc.y, { continued: true })
      .fillColor('#0F6D6D').text(track, { link: track, underline: true });
    drawQr(doc, track, W - M - 78, doc.page.height - 150, 78);
    doc.font('Helvetica').fontSize(8).fillColor('#66788A')
      .text(`This acknowledgement confirms receipt only; it is not an offer of admission. Generated ${new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi' })} · School Portal`,
        M, doc.page.height - 60, { width: W - 2 * M - 90 });
  }, { size: 'A4', margin: 0 });
}
