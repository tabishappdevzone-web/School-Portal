import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit, AuditActor } from '../common/audit';
import { decrypt, encrypt, maskId, searchHash } from '../common/crypto';
import { nextCounter, paging, paged } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { invalidateUserSessions } from '../auth/auth.guard';
import { MessagingService } from '../messaging/messaging.service';
import { ensureUser, grantRoles, resolveRoles } from '../users/users.service';
import { isBasicViewer, scopeParams, scopeSql } from './student-scope';

export interface GuardianInput {
  fullName: string; relationship: 'father' | 'mother' | 'guardian' | 'other'; mobile: string;
  whatsappNo?: string | null; email?: string | null; cnicNo?: string | null; preferredLanguage?: 'en' | 'ur';
  contactPriority?: number; receivesAlerts?: boolean;
  messagingConsent?: boolean; consentSource?: 'admission_form' | 'office' | 'import' | 'portal_settings'; consentTextVersion?: string;
}

export interface StudentInput {
  fullName: string; dateOfBirth: string; gender: 'male' | 'female'; grNo?: string | null; sectionId: string; rollNo?: string | null;
  bformNo?: string | null; medicalNotes?: string | null; address?: string | null; previousSchool?: string | null;
  emergencyContacts?: { name: string; relationship?: string; phone: string }[];
  photoFileId?: string | null; validFrom?: string | null;
  guardians: GuardianInput[];
  documents?: { fileId: string; docType: string }[];
}

/** Creates the student, first enrolment, guardians and parent logins in one transaction. */
export async function createStudentIn(q: Q, messaging: MessagingService, act: AuditActor, tenantId: string, b: StudentInput) {
  const sec = await q.one(
    `SELECT s.id, s.session_id, se.starts_on, se.ends_on FROM section s JOIN academic_session se ON se.id = s.session_id WHERE s.id = $1`, [b.sectionId]);
  if (!sec) throw Errors.field('sectionId', 'Section not found');
  if (b.bformNo) {
    const dup = await q.one('SELECT gr_no FROM student WHERE bform_hash = $1', [searchHash(b.bformNo)]);
    if (dup) throw Errors.field('bformNo', `This B-form number is already recorded for GR ${dup.gr_no}`, 'DUPLICATE');
  }
  let grNo = b.grNo?.trim() || null;
  if (grNo) {
    if (await q.one('SELECT 1 FROM student WHERE gr_no = $1', [grNo])) throw Errors.field('grNo', 'This GR number is already in use', 'DUPLICATE');
  } else {
    const t = await q.one(`SELECT settings->'numbering'->>'grPrefix' AS p FROM tenant WHERE id = $1`, [tenantId]);
    do {
      grNo = `${t?.p || 'GR'}-${String(await nextCounter(q, tenantId, 'gr_no')).padStart(5, '0')}`;
    } while (await q.one('SELECT 1 FROM student WHERE gr_no = $1', [grNo]));
  }
  const st = await q.one<{ id: string }>(
    `INSERT INTO student (tenant_id, gr_no, full_name, date_of_birth, gender, bform_no, bform_hash, medical_notes, photo_file_id,
                          address, previous_school, emergency_contacts)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
    [tenantId, grNo, b.fullName, b.dateOfBirth, b.gender, encrypt(b.bformNo), searchHash(b.bformNo), encrypt(b.medicalNotes),
      b.photoFileId ?? null, b.address ?? null, b.previousSchool ?? null, JSON.stringify(b.emergencyContacts ?? [])]);
  const today = (await q.one(`SELECT current_date::text AS d`)).d;
  const validFrom = b.validFrom ?? (today < sec.starts_on ? sec.starts_on : today);
  const rollNo = b.rollNo || (await nextRollNo(q, b.sectionId));
  if (b.rollNo && await q.one('SELECT 1 FROM enrolment WHERE section_id = $1 AND roll_no = $2', [b.sectionId, b.rollNo])) {
    throw Errors.field('rollNo', 'This roll number is already used in the section', 'DUPLICATE');
  }
  await q.exec(`INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from, change_reason) VALUES ($1,$2,$3,$4,$5,$6,'admission')`,
    [tenantId, st!.id, sec.session_id, b.sectionId, rollNo, validFrom]);
  for (const d of b.documents ?? []) {
    await q.exec(`INSERT INTO student_document (tenant_id, student_id, file_id, doc_type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [tenantId, st!.id, d.fileId, d.docType]);
  }
  const guardianIds: string[] = [];
  for (const [i, g] of b.guardians.entries()) {
    guardianIds.push(await linkGuardianIn(q, messaging, act, tenantId, st!.id, { contactPriority: i + 1, ...g }));
  }
  await audit(q, act, 'student.created', 'student', st!.id, undefined,
    { grNo, fullName: b.fullName, sectionId: b.sectionId, rollNo, guardians: b.guardians.map(g => ({ fullName: g.fullName, mobile: g.mobile })) });
  return { id: st!.id, grNo: grNo!, rollNo, guardianIds };
}

export async function nextRollNo(q: Q, sectionId: string): Promise<string> {
  const r = await q.one(`SELECT COALESCE(max(roll_no::int), 0) + 1 AS n FROM enrolment WHERE section_id = $1 AND roll_no ~ '^[0-9]{1,6}$'`, [sectionId]);
  return String(r.n);
}

/**
 * Links a guardian to a student. Guardians are matched by mobile within the
 * tenant so a parent of several children has one identity (FR-IDENT-02).
 * Creates a parent login (activated later by OTP sign-in, FR-AUTH-08).
 */
export async function linkGuardianIn(q: Q, messaging: MessagingService, act: AuditActor, tenantId: string, studentId: string, g: GuardianInput) {
  let guardian = await q.one<{ id: string; user_id: string | null }>('SELECT id, user_id FROM guardian WHERE mobile = $1', [g.mobile]);
  if (!guardian) {
    guardian = await q.one(
      `INSERT INTO guardian (tenant_id, full_name, mobile, whatsapp_no, email, cnic_no, cnic_hash, preferred_language)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, user_id`,
      [tenantId, g.fullName, g.mobile, g.whatsappNo ?? g.mobile, g.email ?? null, encrypt(g.cnicNo), searchHash(g.cnicNo), g.preferredLanguage ?? 'en']);
  }
  await q.exec(
    `INSERT INTO student_guardian (tenant_id, student_id, guardian_id, relationship, contact_priority, receives_alerts)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (student_id, guardian_id) DO UPDATE SET relationship = EXCLUDED.relationship, access_status = 'active'`,
    [tenantId, studentId, guardian!.id, g.relationship, Math.min(Math.max(g.contactPriority ?? 1, 1), 5), g.receivesAlerts ?? true]);

  if (!guardian!.user_id) {
    const r = await ensureUser(q, messaging, tenantId, { fullName: g.fullName, mobile: g.mobile, email: g.email, invite: 'otp' });
    const other = await q.one('SELECT id FROM guardian WHERE user_id = $1', [r.userId]);
    if (!other) await q.exec('UPDATE guardian SET user_id = $2, updated_at = now() WHERE id = $1', [guardian!.id, r.userId]);
    await grantRoles(q, tenantId, r.userId, await resolveRoles(q, [{ role: 'parent' }]));
  } else {
    await grantRoles(q, tenantId, guardian!.user_id, await resolveRoles(q, [{ role: 'parent' }]));
  }

  if (g.messagingConsent !== undefined) {
    for (const channel of ['whatsapp', 'sms'] as const) {
      await q.exec(
        `INSERT INTO messaging_consent (tenant_id, guardian_id, channel, status, source, consent_text_version, evidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tenantId, guardian!.id, channel, g.messagingConsent ? 'opted_in' : 'opted_out', g.consentSource ?? 'office',
          g.consentTextVersion ?? config.consentTextVersion, JSON.stringify({ actorId: act.userId ?? null, ip: act.ip ?? null })]);
    }
  }
  await audit(q, act, 'student.guardian_linked', 'student', studentId, undefined, { guardianId: guardian!.id, relationship: g.relationship });
  return guardian!.id;
}

@Injectable()
export class StudentsService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  async list(a: AuthCtx, f: { q?: string; sectionId?: string; classId?: string; sessionId?: string; status?: string; limit?: unknown; cursor?: unknown; page?: unknown }) {
    const p = paging(f);
    const { limit, cur } = p;
    const basic = isBasicViewer(a);
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT COUNT(*) OVER()::int AS "_total", s.id, s.gr_no AS "grNo", s.full_name AS "fullName", s.gender, s.status, s.photo_file_id AS "photoFileId",
                ${basic ? 'NULL' : 's.date_of_birth'} AS "dateOfBirth",
                e.id AS "enrolmentId", e.roll_no AS "rollNo", e.section_id AS "sectionId", c.name || '-' || sec.name AS "classSection",
                ${basic ? 'NULL' : `(SELECT g.full_name FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id
                   WHERE sg.student_id = s.id AND sg.access_status = 'active' ORDER BY sg.contact_priority LIMIT 1)`} AS "primaryGuardian"
           FROM student s
           LEFT JOIN LATERAL (
             SELECT e.* FROM enrolment e JOIN academic_session se ON se.id = e.session_id
              WHERE e.student_id = s.id AND ($8::uuid IS NULL AND se.is_active OR e.session_id = $8)
              ORDER BY (e.status = 'active') DESC, e.valid_from DESC LIMIT 1) e ON true
           LEFT JOIN section sec ON sec.id = e.section_id
           LEFT JOIN school_class c ON c.id = sec.class_id
          WHERE ${scopeSql('s')}
            AND ($6::text IS NULL OR s.full_name ILIKE '%' || $6 || '%' OR s.gr_no ILIKE '%' || $6 || '%')
            AND ($7::uuid IS NULL OR e.section_id = $7)
            AND ($9::uuid IS NULL OR sec.class_id = $9)
            AND (CASE WHEN $10::text IS NULL THEN s.status = 'active' WHEN $10 = 'all' THEN true ELSE s.status = $10 END)
            AND ($11::text IS NULL OR (s.full_name, s.id) > ($11, $12::uuid))
          ORDER BY s.full_name, s.id LIMIT $13 OFFSET $14`,
        [...scopeParams(a), f.q || null, f.sectionId || null, f.sessionId || null, f.classId || null, f.status || null,
          cur?.[0] ?? null, cur?.[1] ?? null, p.pageNo ? limit : limit + 1, p.offset]);
      return paged(rows, p, r => [r.fullName, r.id]);
    });
  }

  /** Throws 404 unless the caller may see this student (no existence leak across scopes). */
  private async assertVisible(q: Q, a: AuthCtx, id: string) {
    const ok = await q.one(`SELECT 1 FROM student s WHERE s.id = $6 AND ${scopeSql('s')}`, [...scopeParams(a), id]);
    if (!ok) throw Errors.notFound('Student');
  }

  async get(a: AuthCtx, id: string) {
    const basic = isBasicViewer(a);
    const restricted = !!a.perms['students.restricted'];
    return this.db.tx(a.tenantId, async q => {
      await this.assertVisible(q, a, id);
      const s = await q.one(
        `SELECT id, gr_no AS "grNo", full_name AS "fullName", date_of_birth AS "dateOfBirth", gender, status, left_on AS "leftOn",
                photo_file_id AS "photoFileId", address, previous_school AS "previousSchool", emergency_contacts AS "emergencyContacts",
                bform_no, medical_notes, user_id AS "userId", created_at AS "createdAt", card_token AS "cardToken"
           FROM student WHERE id = $1`, [id]);
      // The ID-card QR identifier is for staff who print or scan cards.
      if (!a.perms['certificates.issue'] && !a.perms['students.manage']) delete s.cardToken;
      const bform = decrypt(s.bform_no);
      const medical = decrypt(s.medical_notes);
      delete s.bform_no; delete s.medical_notes;

      const enrolments = await q.many(
        `SELECT e.id, e.session_id AS "sessionId", se.name AS "sessionName", e.section_id AS "sectionId", c.name || '-' || sec.name AS "classSection",
                c.id AS "classId", cp.name AS "campusName", e.roll_no AS "rollNo", e.status, e.valid_from AS "validFrom", e.valid_to AS "validTo",
                e.change_reason AS "changeReason"
           FROM enrolment e JOIN academic_session se ON se.id = e.session_id JOIN section sec ON sec.id = e.section_id
           JOIN school_class c ON c.id = sec.class_id JOIN campus cp ON cp.id = c.campus_id
          WHERE e.student_id = $1 ORDER BY e.valid_from DESC, (e.status = 'active') DESC`, [id]);
      const result: any = { ...s, enrolment: enrolments.find(e => e.status === 'active') ?? null, enrolments, bformNoMasked: maskId(bform) };

      if (basic) {
        for (const k of ['dateOfBirth', 'address', 'previousSchool', 'emergencyContacts']) delete result[k];
        result.enrolments = result.enrolment ? [result.enrolment] : [];
        result.guardians = [];
        result.documents = [];
        result.view = 'basic';
        return result;
      }

      result.guardians = await q.many(
        `SELECT g.id AS "guardianId", g.full_name AS "fullName", sg.relationship, g.mobile, g.whatsapp_no AS "whatsappNo", g.email,
                sg.contact_priority AS "contactPriority", sg.receives_alerts AS "receivesAlerts", sg.access_status AS "accessStatus",
                u.status AS "accountStatus",
                (SELECT status FROM guardian_current_consent gc WHERE gc.guardian_id = g.id AND gc.channel = 'whatsapp') AS "whatsappConsent"
           FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id LEFT JOIN app_user u ON u.id = g.user_id
          WHERE sg.student_id = $1 ORDER BY sg.access_status, sg.contact_priority`, [id]);
      if (a.perms['students.view'] === 'linked') {
        // A parent sees co-guardians by name/relationship only.
        result.guardians = result.guardians.filter((g: any) => g.accessStatus === 'active')
          .map((g: any) => (g.guardianId === a.guardianId ? g : { guardianId: g.guardianId, fullName: g.fullName, relationship: g.relationship }));
      }
      result.documents = await q.many(
        `SELECT f.id, f.file_name AS "fileName", d.doc_type AS "docType", f.mime_type AS "mimeType", f.size_bytes::int AS "sizeBytes", d.created_at AS "createdAt"
           FROM student_document d JOIN stored_file f ON f.id = d.file_id WHERE d.student_id = $1 ORDER BY d.created_at`, [id]);
      result.view = restricted ? 'full' : 'standard';
      if (restricted) {
        result.bformNo = bform;
        result.medicalNotes = medical;
        // FR-STU-08: access to restricted information is audited.
        await audit(q, actor(a), 'student.restricted_viewed', 'student', id, undefined, { fields: ['bformNo', 'medicalNotes'] });
      }
      return result;
    });
  }

  create(a: AuthCtx, b: StudentInput) {
    if ((b.medicalNotes || b.bformNo) && !a.perms['students.restricted']) throw Errors.forbidden('Your role cannot record medical notes or B-form numbers.');
    return this.db.tx(a.tenantId, q => createStudentIn(q, this.messaging, actor(a), a.tenantId, b));
  }

  async update(a: AuthCtx, id: string, b: Partial<Omit<StudentInput, 'guardians' | 'sectionId'>>) {
    if ((b.medicalNotes !== undefined || b.bformNo !== undefined) && !a.perms['students.restricted']) {
      throw Errors.forbidden('Your role cannot change medical notes or B-form numbers.');
    }
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one('SELECT * FROM student WHERE id = $1 FOR UPDATE', [id]);
      if (!old) throw Errors.notFound('Student');
      if (b.grNo && b.grNo !== old.gr_no && await q.one('SELECT 1 FROM student WHERE gr_no = $1', [b.grNo])) {
        throw Errors.field('grNo', 'This GR number is already in use', 'DUPLICATE');
      }
      if (b.bformNo && await q.one('SELECT gr_no FROM student WHERE bform_hash = $1 AND id <> $2', [searchHash(b.bformNo), id])) {
        throw Errors.field('bformNo', 'This B-form number is already recorded for another student', 'DUPLICATE');
      }
      await q.exec(
        `UPDATE student SET full_name = COALESCE($2, full_name), date_of_birth = COALESCE($3, date_of_birth), gender = COALESCE($4, gender),
                gr_no = COALESCE($5, gr_no), address = CASE WHEN $6::boolean THEN $7 ELSE address END,
                previous_school = CASE WHEN $8::boolean THEN $9 ELSE previous_school END,
                emergency_contacts = COALESCE($10, emergency_contacts), photo_file_id = CASE WHEN $11::boolean THEN $12::uuid ELSE photo_file_id END,
                bform_no = CASE WHEN $13::boolean THEN $14 ELSE bform_no END, bform_hash = CASE WHEN $13::boolean THEN $15 ELSE bform_hash END,
                medical_notes = CASE WHEN $16::boolean THEN $17 ELSE medical_notes END, updated_at = now()
          WHERE id = $1`,
        [id, b.fullName ?? null, b.dateOfBirth ?? null, b.gender ?? null, b.grNo ?? null, b.address !== undefined, b.address ?? null,
          b.previousSchool !== undefined, b.previousSchool ?? null, b.emergencyContacts ? JSON.stringify(b.emergencyContacts) : null,
          b.photoFileId !== undefined, b.photoFileId ?? null, b.bformNo !== undefined, encrypt(b.bformNo), searchHash(b.bformNo),
          b.medicalNotes !== undefined, encrypt(b.medicalNotes)]);
      await audit(q, actor(a), 'student.updated', 'student', id,
        { fullName: old.full_name, dateOfBirth: old.date_of_birth, gender: old.gender, grNo: old.gr_no, address: old.address }, b);
      return { id };
    });
  }

  addGuardian(a: AuthCtx, id: string, g: GuardianInput) {
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one('SELECT 1 FROM student WHERE id = $1', [id]))) throw Errors.notFound('Student');
      const gid = await linkGuardianIn(q, this.messaging, actor(a), a.tenantId, id, { consentSource: 'office', ...g });
      return { guardianId: gid };
    });
  }

  async updateGuardianLink(a: AuthCtx, studentId: string, guardianId: string, b: {
    relationship?: string; contactPriority?: number; receivesAlerts?: boolean; accessStatus?: 'active' | 'revoked';
    fullName?: string; whatsappNo?: string | null; email?: string | null; preferredLanguage?: 'en' | 'ur';
  }) {
    const r = await this.db.tx(a.tenantId, async q => {
      const link = await q.one('SELECT * FROM student_guardian WHERE student_id = $1 AND guardian_id = $2 FOR UPDATE', [studentId, guardianId]);
      if (!link) throw Errors.notFound('Guardian link');
      if (b.accessStatus === 'revoked') {
        const others = await q.one(`SELECT count(*)::int AS n FROM student_guardian WHERE student_id = $1 AND guardian_id <> $2 AND access_status = 'active'`, [studentId, guardianId]);
        if (others.n === 0) throw Errors.conflict('A student must keep at least one guardian with access. Add another guardian first.');
      }
      await q.exec(
        `UPDATE student_guardian SET relationship = COALESCE($3, relationship), contact_priority = COALESCE($4, contact_priority),
                receives_alerts = COALESCE($5, receives_alerts), access_status = COALESCE($6, access_status)
          WHERE student_id = $1 AND guardian_id = $2`,
        [studentId, guardianId, b.relationship ?? null, b.contactPriority ?? null, b.receivesAlerts ?? null, b.accessStatus ?? null]);
      const g = await q.one('SELECT user_id, full_name, whatsapp_no, email FROM guardian WHERE id = $1', [guardianId]);
      await q.exec(
        `UPDATE guardian SET full_name = COALESCE($2, full_name), whatsapp_no = CASE WHEN $3::boolean THEN $4 ELSE whatsapp_no END,
                email = CASE WHEN $5::boolean THEN $6::citext ELSE email END, preferred_language = COALESCE($7, preferred_language), updated_at = now()
          WHERE id = $1`,
        [guardianId, b.fullName ?? null, b.whatsappNo !== undefined, b.whatsappNo ?? null, b.email !== undefined, b.email ?? null, b.preferredLanguage ?? null]);
      await audit(q, actor(a), b.accessStatus === 'revoked' ? 'student.guardian_revoked' : 'student.guardian_updated', 'student', studentId,
        { guardianId, ...link, guardian: g }, b);
      return { userId: g?.user_id as string | null };
    });
    if (r.userId) invalidateUserSessions(r.userId);
    return { ok: true };
  }

  // ------------------------------------------- enrolment changes (FR-STU-03)
  async transfer(a: AuthCtx, id: string, b: { sectionId: string; effectiveDate: string; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const cur = await q.one(`SELECT * FROM enrolment WHERE student_id = $1 AND status = 'active' ORDER BY valid_from DESC LIMIT 1 FOR UPDATE`, [id]);
      if (!cur) throw Errors.conflict('This student has no active enrolment to transfer.');
      if (cur.section_id === b.sectionId) throw Errors.field('sectionId', 'The student is already in this section');
      const target = await q.one('SELECT session_id FROM section WHERE id = $1', [b.sectionId]);
      if (!target) throw Errors.field('sectionId', 'Section not found');
      if (target.session_id !== cur.session_id) throw Errors.field('sectionId', 'Choose a section in the same session. Use promotion to move to the next session.');
      if (b.effectiveDate <= cur.valid_from) throw Errors.field('effectiveDate', `Must be after the current enrolment start (${cur.valid_from})`);
      await q.exec(`UPDATE enrolment SET status = 'transferred', valid_to = $2::date - 1, change_reason = $3 WHERE id = $1`, [cur.id, b.effectiveDate, b.reason]);
      const roll = await nextRollNo(q, b.sectionId);
      const row = await q.one(
        `INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from, change_reason) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [a.tenantId, id, cur.session_id, b.sectionId, roll, b.effectiveDate, `transfer: ${b.reason}`]);
      await audit(q, actor(a), 'student.transferred', 'student', id, { sectionId: cur.section_id }, b);
      return { enrolmentId: row.id, rollNo: roll };
    });
  }

  async withdraw(a: AuthCtx, id: string, b: { leftOn: string; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one('SELECT status, user_id FROM student WHERE id = $1 FOR UPDATE', [id]);
      if (!s) throw Errors.notFound('Student');
      if (s.status !== 'active') throw Errors.conflict(`The student is already ${s.status}.`);
      // FR-STU-09: withdrawal itself is allowed; the School Leaving Certificate is blocked until dues are cleared
      // or waived (records.service issue). The withdrawal screen shows the clearance status first.
      await q.exec(`UPDATE enrolment SET status = 'withdrawn', valid_to = GREATEST(valid_from, $2::date), change_reason = $3 WHERE student_id = $1 AND status = 'active'`,
        [id, b.leftOn, `withdrawn: ${b.reason}`]);
      await q.exec(`UPDATE student SET status = 'withdrawn', left_on = $2, updated_at = now() WHERE id = $1`, [id, b.leftOn]);
      if (s.user_id) {
        await q.exec(`UPDATE app_user SET status = 'deactivated', updated_at = now() WHERE id = $1`, [s.user_id]);
        await q.exec(`UPDATE device_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [s.user_id]);
      }
      await audit(q, actor(a), 'student.withdrawn', 'student', id, { status: 'active' }, b);
      return { id, status: 'withdrawn' };
    });
  }

  async reenrol(a: AuthCtx, id: string, b: { sectionId: string; effectiveDate: string; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const s = await q.one('SELECT status FROM student WHERE id = $1 FOR UPDATE', [id]);
      if (!s) throw Errors.notFound('Student');
      if (s.status === 'active') throw Errors.conflict('The student is already active.');
      const sec = await q.one('SELECT session_id FROM section WHERE id = $1', [b.sectionId]);
      if (!sec) throw Errors.field('sectionId', 'Section not found');
      const roll = await nextRollNo(q, b.sectionId);
      await q.exec(
        `INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from, change_reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [a.tenantId, id, sec.session_id, b.sectionId, roll, b.effectiveDate, `re-enrolled: ${b.reason}`]);
      await q.exec(`UPDATE student SET status = 'active', left_on = NULL, updated_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'student.reenrolled', 'student', id, { status: s.status }, b);
      return { id, status: 'active', rollNo: roll };
    });
  }

  // --------------------------------------------- promotion (FR-SET-08)
  async promotionPreview(a: AuthCtx, b: { fromSectionId: string; toSectionId?: string | null; graduate?: boolean }) {
    return this.db.tx(a.tenantId, q => this.buildPromotion(q, b));
  }

  private async buildPromotion(q: Q, b: { fromSectionId: string; toSectionId?: string | null; graduate?: boolean }) {
    const from = await q.one(
      `SELECT s.id, s.session_id, c.name || '-' || s.name AS label, se.name AS session_name, se.starts_on
         FROM section s JOIN school_class c ON c.id = s.class_id JOIN academic_session se ON se.id = s.session_id WHERE s.id = $1`, [b.fromSectionId]);
    if (!from) throw Errors.field('fromSectionId', 'Section not found');
    let to: any = null;
    if (!b.graduate) {
      if (!b.toSectionId) throw Errors.field('toSectionId', 'Choose the section to promote into');
      to = await q.one(
        `SELECT s.id, s.session_id, c.name || '-' || s.name AS label, se.name AS session_name, se.starts_on
           FROM section s JOIN school_class c ON c.id = s.class_id JOIN academic_session se ON se.id = s.session_id WHERE s.id = $1`, [b.toSectionId]);
      if (!to) throw Errors.field('toSectionId', 'Section not found');
      if (to.starts_on <= from.starts_on) throw Errors.field('toSectionId', 'Choose a section in a later academic session');
    }
    const students = await q.many(
      `SELECT e.id AS "enrolmentId", s.id AS "studentId", s.full_name AS "fullName", s.gr_no AS "grNo", e.roll_no AS "rollNo",
              (SELECT c.name || '-' || sec.name FROM enrolment e2 JOIN section sec ON sec.id = e2.section_id JOIN school_class c ON c.id = sec.class_id
                WHERE e2.student_id = s.id AND e2.session_id = $2 AND e2.status = 'active' LIMIT 1) AS "alreadyIn"
         FROM enrolment e JOIN student s ON s.id = e.student_id
        WHERE e.section_id = $1 AND e.status = 'active' ORDER BY NULLIF(regexp_replace(e.roll_no, '\\D', '', 'g'), '')::int NULLS LAST, s.full_name`,
      [b.fromSectionId, to?.session_id ?? '00000000-0000-0000-0000-000000000000']);
    return {
      from: { id: from.id, label: from.label, sessionName: from.session_name },
      to: to ? { id: to.id, label: to.label, sessionName: to.session_name, startsOn: to.starts_on } : null,
      graduate: !!b.graduate,
      students: students.map(s => ({ ...s, action: s.alreadyIn ? 'skip' : (b.graduate ? 'graduate' : 'promote'),
        reason: s.alreadyIn ? `Already enrolled in ${s.alreadyIn}` : null })),
    };
  }

  async promotionCommit(a: AuthCtx, b: { fromSectionId: string; toSectionId?: string | null; graduate?: boolean; excludeStudentIds?: string[] }) {
    return this.db.tx(a.tenantId, async q => {
      const plan = await this.buildPromotion(q, b);
      const exclude = new Set(b.excludeStudentIds ?? []);
      let promoted = 0, graduated = 0, skipped = 0;
      for (const s of plan.students) {
        if (s.action === 'skip' || exclude.has(s.studentId)) { skipped++; continue; }
        if (plan.graduate) {
          await q.exec(`UPDATE enrolment SET status = 'promoted', valid_to = GREATEST(valid_from, current_date), change_reason = 'graduated' WHERE id = $1`, [s.enrolmentId]);
          await q.exec(`UPDATE student SET status = 'graduated', left_on = current_date, updated_at = now() WHERE id = $1`, [s.studentId]);
          graduated++;
        } else {
          const to = plan.to!;
          await q.exec(`UPDATE enrolment SET status = 'promoted', valid_to = GREATEST(valid_from, $2::date - 1), change_reason = 'promoted' WHERE id = $1`,
            [s.enrolmentId, to.startsOn]);
          const rollFree = s.rollNo && !(await q.one('SELECT 1 FROM enrolment WHERE section_id = $1 AND roll_no = $2', [to.id, s.rollNo]));
          await q.exec(
            `INSERT INTO enrolment (tenant_id, student_id, session_id, section_id, roll_no, valid_from, change_reason)
             SELECT $1, $2, session_id, $3, $4, $5, 'promoted from ' || $6 FROM section WHERE id = $3`,
            [a.tenantId, s.studentId, to.id, rollFree ? s.rollNo : await nextRollNo(q, to.id), to.startsOn, plan.from.label]);
          promoted++;
        }
      }
      await audit(q, actor(a), 'students.promoted', 'section', b.fromSectionId, undefined,
        { to: plan.to?.label ?? 'graduated', promoted, graduated, skipped, excluded: [...exclude] });
      return { promoted, graduated, skipped };
    });
  }

  // ---------------------------------------------- guardian self-service
  myConsents(a: AuthCtx) {
    if (!a.guardianId) throw Errors.forbidden('Only guardians have messaging preferences.');
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT channel, status, source, recorded_at AS "recordedAt" FROM guardian_current_consent WHERE guardian_id = $1 ORDER BY channel`, [a.guardianId]));
  }

  async setMyConsent(a: AuthCtx, b: { channel: 'whatsapp' | 'sms' | 'email'; status: 'opted_in' | 'opted_out'; consentTextVersion: string }) {
    if (!a.guardianId) throw Errors.forbidden('Only guardians have messaging preferences.');
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(
        `INSERT INTO messaging_consent (tenant_id, guardian_id, channel, status, source, consent_text_version, evidence)
         VALUES ($1,$2,$3,$4,'portal_settings',$5,$6) RETURNING channel, status, source, recorded_at AS "recordedAt"`,
        [a.tenantId, a.guardianId, b.channel, b.status, b.consentTextVersion, JSON.stringify({ userId: a.userId, ip: a.ip })]);
      await audit(q, actor(a), 'guardian.consent_changed', 'guardian', a.guardianId, undefined, b);
      return row;
    });
  }
}
