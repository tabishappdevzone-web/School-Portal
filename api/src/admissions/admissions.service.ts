import { Injectable } from '@nestjs/common';
import { renderAcknowledgement } from '../records/records.service';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { Errors } from '../common/errors';
import { audit, AuditActor } from '../common/audit';
import { decrypt, encrypt, maskId, searchHash } from '../common/crypto';
import { ageOn, idempotent, nextCounter, rateLimit, todayIn, paging, paged } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { MessagingService } from '../messaging/messaging.service';
import { createStudentIn } from '../students/students.service';

export type Decision = 'under_review' | 'request_info' | 'schedule_test' | 'waitlist' | 'approve' | 'reject' | 'withdraw';

const DECISION_STATUS: Record<Decision, string> = {
  under_review: 'under_review', request_info: 'info_requested', schedule_test: 'test_scheduled',
  waitlist: 'waitlisted', approve: 'approved', reject: 'rejected', withdraw: 'withdrawn',
};
/** Decisions that need admissions.decide (Admin / Principal); the rest need admissions.manage. */
const FINAL_DECISIONS = new Set<Decision>(['approve', 'reject', 'waitlist']);

// Allowed state transitions (SRS 6.9). Approved, rejected and withdrawn are final.
const TRANSITIONS: Record<string, string[]> = {
  submitted:      ['under_review', 'info_requested', 'test_scheduled', 'waitlisted', 'approved', 'rejected', 'withdrawn'],
  under_review:   ['info_requested', 'test_scheduled', 'waitlisted', 'approved', 'rejected', 'withdrawn'],
  info_requested: ['under_review', 'test_scheduled', 'waitlisted', 'approved', 'rejected', 'withdrawn'],
  test_scheduled: ['under_review', 'test_scheduled', 'waitlisted', 'approved', 'rejected', 'withdrawn'],
  waitlisted:     ['under_review', 'test_scheduled', 'approved', 'rejected', 'withdrawn'],
  approved: [], rejected: [], withdrawn: [],
};

const STATUS_TEXT: Record<string, string> = {
  under_review: 'is now under review', info_requested: 'needs more information — please contact the admissions office',
  test_scheduled: 'has an entrance test/interview scheduled', waitlisted: 'has been placed on the waiting list',
  approved: 'has been approved. Welcome!', rejected: 'was not successful this time', withdrawn: 'has been withdrawn',
};

export interface ApplicationInput {
  classId: string;
  inquiryId?: string;
  student: { fullName: string; dateOfBirth: string; gender: 'male' | 'female'; bformNo?: string; previousSchool?: string };
  guardian: { fullName: string; relationship: 'father' | 'mother' | 'guardian' | 'other'; mobile: string; email?: string; messagingConsent: boolean };
  documents?: { fileId: string; docType: 'photo' | 'bform' | 'birth_certificate' | 'last_result' | 'other' }[];
}

@Injectable()
export class AdmissionsService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  private async tenantByCode(code: string) {
    const t = await this.db.tx(null, q => q.one('SELECT id, code, name, timezone, settings, status FROM tenant WHERE code = $1', [code.toLowerCase()]));
    if (!t || t.status !== 'active') throw Errors.notFound('School');
    return t;
  }

  /** Session that admissions are taken for: the next upcoming session, else the active one. */
  private async admissionSession(q: Q, tz: string) {
    const today = todayIn(tz);
    return q.one(
      `SELECT id, name, starts_on, ends_on FROM academic_session
        WHERE ends_on >= $1 ORDER BY (starts_on > $1) DESC, is_active DESC, starts_on LIMIT 1`, [today]);
  }

  // ------------------------------------------------------------ public form
  async publicForm(tenantCode: string) {
    const t = await this.tenantByCode(tenantCode);
    return this.db.tx(t.id, async q => {
      const session = await this.admissionSession(q, t.timezone);
      const open = t.settings?.admissions?.open !== false && !!session;
      const classes = open ? await q.many(
        `SELECT c.id, c.name, cp.name AS "campusName", c.min_age AS "minAge", c.max_age AS "maxAge"
           FROM school_class c JOIN campus cp ON cp.id = c.campus_id
          WHERE c.admission_open AND cp.archived_at IS NULL ORDER BY cp.name, c.sort_order, c.name`) : [];
      return {
        school: { code: t.code, name: t.name, phone: t.settings?.profile?.phone ?? '', address: t.settings?.profile?.address ?? '' },
        open,
        session: session ? { id: session.id, name: session.name, startsOn: session.starts_on } : null,
        classes,
        requireBform: !!t.settings?.admissions?.requireBform,
        consentTextVersion: config.consentTextVersion,
        consentText: 'I agree that the school may process the information in this form for admission, and may contact me about this application. ' +
          'Tick the WhatsApp/SMS box to also receive school updates on WhatsApp/SMS; you can opt out at any time by replying STOP.',
      };
    });
  }

  // -------------------------------------------------------------- submit
  async submit(ctx: { tenantId: string; staff: AuthCtx | null; verifiedMobile: string | null; ip: string | null; requestId: string },
    idemKey: string, b: ApplicationInput) {
    if (!ctx.staff) await rateLimit(`admission:${ctx.ip}`, 10, 3600);
    if (!ctx.staff && ctx.verifiedMobile !== b.guardian.mobile) {
      throw Errors.field('guardian.mobile', 'This mobile number does not match the one you verified. Verify the number again.');
    }
    const act: AuditActor = { tenantId: ctx.tenantId, userId: ctx.staff?.userId ?? null, ip: ctx.ip, requestId: ctx.requestId };

    return this.db.tx(ctx.tenantId, q => idempotent(q, ctx.tenantId, 'POST /admissions/applications', idemKey, b, async () => {
      const t = await q.one('SELECT code, name, timezone, settings FROM tenant WHERE id = $1', [ctx.tenantId]);
      if (!ctx.staff && t.settings?.admissions?.open === false) throw Errors.conflict('Admissions are closed at the moment.');
      const session = await this.admissionSession(q, t.timezone);
      if (!session) throw Errors.conflict('No academic session is open for admission.');
      const cls = await q.one(
        `SELECT c.id, c.name, c.min_age, c.max_age, c.admission_open FROM school_class c JOIN campus cp ON cp.id = c.campus_id
          WHERE c.id = $1 AND cp.archived_at IS NULL`, [b.classId]);
      if (!cls || (!cls.admission_open && !ctx.staff)) throw Errors.field('classId', 'This class is not open for admission');

      // Age must match the class age range on the session start date (Appendix E.1)
      const age = ageOn(b.student.dateOfBirth, session.starts_on);
      if (b.student.dateOfBirth >= todayIn(t.timezone)) throw Errors.field('student.dateOfBirth', 'Date of birth must be in the past');
      if ((cls.min_age != null && age < cls.min_age) || (cls.max_age != null && age > cls.max_age)) {
        throw Errors.field('student.dateOfBirth',
          `Age on ${session.starts_on} will be ${age}. ${cls.name} accepts ages ${cls.min_age ?? '—'} to ${cls.max_age ?? '—'}.`);
      }
      if (t.settings?.admissions?.requireBform && !b.student.bformNo) throw Errors.field('student.bformNo', 'B-form number is required by this school', 'REQUIRED');

      const docs = b.documents ?? [];
      for (const d of docs) {
        const f = await q.one(
          `SELECT f.uploaded_by, f.created_at, EXISTS (SELECT 1 FROM application_document ad WHERE ad.file_id = f.id) AS used
             FROM stored_file f WHERE f.id = $1`, [d.fileId]);
        const ownUpload = f && (ctx.staff ? f.uploaded_by === ctx.staff.userId : f.uploaded_by === null);
        if (!f || !ownUpload || f.used || Date.now() - new Date(f.created_at).getTime() > 6 * 3600_000) {
          throw Errors.field('documents', 'One of the documents was not found. Upload it again.');
        }
      }

      const bformHash = searchHash(b.student.bformNo);
      const dupes = await q.many<{ id: string }>(
        `SELECT id FROM admission_application
          WHERE status NOT IN ('rejected','withdrawn')
            AND ((lower(form_data->'student'->>'fullName') = lower($1) AND form_data->'student'->>'dateOfBirth' = $2)
                 OR ($3::text IS NOT NULL AND form_data->'student'->>'bformHash' = $3))`,
        [b.student.fullName, b.student.dateOfBirth, bformHash]);

      const prefix = t.settings?.numbering?.applicationPrefix || t.code.slice(0, 3).toUpperCase();
      const year = session.ends_on.slice(0, 4);
      const applicationNo = `${prefix}-${year}-${String(await nextCounter(q, ctx.tenantId, `application_no:${year}`)).padStart(4, '0')}`;
      const now = new Date().toISOString();
      const formData = {
        student: {
          fullName: b.student.fullName, dateOfBirth: b.student.dateOfBirth, gender: b.student.gender,
          previousSchool: b.student.previousSchool ?? null,
          bformEnc: b.student.bformNo ? encrypt(b.student.bformNo)!.toString('base64') : null,
          bformHash, bformMasked: maskId(b.student.bformNo ?? null),
        },
        guardian: { fullName: b.guardian.fullName, relationship: b.guardian.relationship, mobile: b.guardian.mobile, email: b.guardian.email ?? null },
        consent: { messagingConsent: b.guardian.messagingConsent, textVersion: config.consentTextVersion, at: now, ip: ctx.ip, mobileVerified: !ctx.staff },
        source: ctx.staff ? 'office' : 'web',
      };
      const app = await q.one<{ id: string; submitted_at: string }>(
        `INSERT INTO admission_application (tenant_id, application_no, inquiry_id, session_id, class_id, form_data, idempotency_key, guardian_mobile, possible_duplicate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, submitted_at`,
        [ctx.tenantId, applicationNo, b.inquiryId ?? null, session.id, b.classId, JSON.stringify(formData), idemKey, b.guardian.mobile, dupes.length > 0]);
      if (dupes.length) await q.exec('UPDATE admission_application SET possible_duplicate = true WHERE id = ANY($1)', [dupes.map(d => d.id)]);
      for (const d of docs) {
        await q.exec('INSERT INTO application_document (application_id, file_id, doc_type) VALUES ($1,$2,$3)', [app!.id, d.fileId, d.docType]);
      }
      await q.exec(`INSERT INTO application_status_history (tenant_id, application_id, from_status, to_status, reason, actor_id)
                    VALUES ($1,$2,NULL,'submitted',$3,$4)`, [ctx.tenantId, app!.id, ctx.staff ? 'Entered by admissions office' : 'Submitted online', ctx.staff?.userId ?? null]);
      await audit(q, act, 'admission.submitted', 'admission_application', app!.id, undefined, { applicationNo, classId: b.classId, possibleDuplicate: dupes.length > 0 });

      // FR-ADM-02 / AC-04: acknowledgement within 60 seconds, any hour (transactional message, no opt-in needed)
      await this.messaging.send({ tenantId: ctx.tenantId, to: b.guardian.mobile, channel: 'sms', event: 'ADMISSION_RECEIVED',
        text: `${t.name}: application ${applicationNo} for ${b.student.fullName} (${cls.name}) has been received. Track it at ${config.publicWebUrl}/admissions/${t.code}/track` });

      return {
        id: app!.id, applicationNo, status: 'submitted', submittedAt: app!.submitted_at,
        trackingUrl: `${config.publicWebUrl}/admissions/${t.code}/track`,
        className: cls.name, sessionName: session.name, studentName: b.student.fullName, schoolName: t.name,
      };
    }));
  }

  /** FR-ADM-07: application number alone is not enough; the guardian mobile must match. */
  async track(tenantCode: string, applicationNo: string, mobile: string, ip: string | null) {
    await rateLimit(`track:${ip}`, 20, 600);
    const t = await this.tenantByCode(tenantCode);
    return this.db.tx(t.id, async q => {
      const a = await q.one(
        `SELECT a.application_no, a.status, a.submitted_at, a.test_at, c.name AS class_name, s.name AS session_name,
                split_part(a.form_data->'student'->>'fullName', ' ', 1) AS first_name
           FROM admission_application a JOIN school_class c ON c.id = a.class_id JOIN academic_session s ON s.id = a.session_id
          WHERE upper(a.application_no) = upper($1) AND a.guardian_mobile = $2`, [applicationNo.trim(), mobile]);
      if (!a) throw Errors.notFound('No application matches this number and mobile. Application');
      return {
        applicationNo: a.application_no, status: a.status, submittedAt: a.submitted_at, testAt: a.test_at,
        className: a.class_name, sessionName: a.session_name, studentFirstName: a.first_name, schoolName: t.name,
      };
    });
  }

  /** Acknowledgement PDF: the family proves the application with its number + mobile; staff open it by id. */
  async acknowledgement(f: { tenantCode: string; applicationNo: string; mobile: string; ip: string | null } | { a: AuthCtx; id: string }) {
    let tenantId: string, schoolCode: string, schoolName: string, profile: any, where: string, params: unknown[];
    if ('a' in f) {
      const t = await this.db.tx(f.a.tenantId, q => q.one('SELECT code, name, settings FROM tenant WHERE id = $1', [f.a.tenantId]));
      tenantId = f.a.tenantId; schoolCode = t.code; schoolName = t.name; profile = t.settings?.profile;
      where = 'a.id = $1'; params = [f.id];
    } else {
      await rateLimit(`track:${f.ip}`, 20, 600);
      const t = await this.tenantByCode(f.tenantCode);
      tenantId = t.id; schoolCode = t.code; schoolName = t.name; profile = t.settings?.profile;
      where = 'upper(a.application_no) = upper($1) AND a.guardian_mobile = $2'; params = [f.applicationNo.trim(), f.mobile];
    }
    const x = await this.db.tx(tenantId, async q => {
      const r = await q.one(
        `SELECT a.id, a.application_no, a.status, a.submitted_at, a.guardian_mobile, a.form_data, c.name AS class_name, cp.name AS campus_name, s.name AS session_name
           FROM admission_application a JOIN school_class c ON c.id = a.class_id JOIN campus cp ON cp.id = c.campus_id
           JOIN academic_session s ON s.id = a.session_id WHERE ${where}`, params);
      if (!r) throw Errors.notFound('No application matches this number and mobile. Application');
      const docs = await q.many<{ doc_type: string }>('SELECT doc_type FROM application_document WHERE application_id = $1', [r.id]);
      return { r, docs: docs.map(d => d.doc_type) };
    });
    return renderAcknowledgement({
      schoolName, profile, schoolCode, applicationNo: x.r.application_no, submittedAt: x.r.submitted_at, status: x.r.status,
      studentName: x.r.form_data?.student?.fullName ?? '—', dateOfBirth: x.r.form_data?.student?.dateOfBirth ?? null,
      className: x.r.class_name, campusName: x.r.campus_name, sessionName: x.r.session_name,
      guardianName: x.r.form_data?.guardian?.fullName ?? '—', guardianMobile: x.r.guardian_mobile, documents: x.docs,
    });
  }

  // ------------------------------------------------------------ staff views
  async list(a: AuthCtx, f: { status?: string; q?: string; classId?: string; duplicates?: string; limit?: unknown; cursor?: unknown; page?: unknown }) {
    const p = paging(f);
    const { limit, cur } = p;
    const statuses = f.status ? f.status.split(',') : null;
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT COUNT(*) OVER()::int AS "_total", a.id, a.application_no AS "applicationNo", a.status, a.submitted_at AS "submittedAt", a.test_at AS "testAt",
                a.possible_duplicate AS "possibleDuplicate", a.form_data->'student'->>'fullName' AS "studentName",
                a.form_data->'student'->>'dateOfBirth' AS "dateOfBirth", a.form_data->'student'->>'gender' AS gender,
                a.form_data->'guardian'->>'fullName' AS "guardianName", a.guardian_mobile AS "guardianMobile",
                a.form_data->>'source' AS source, c.name AS "className", cp.name AS "campusName", s.name AS "sessionName"
           FROM admission_application a JOIN school_class c ON c.id = a.class_id JOIN campus cp ON cp.id = c.campus_id
           JOIN academic_session s ON s.id = a.session_id
          WHERE ($1::text[] IS NULL OR a.status = ANY($1))
            AND ($2::text IS NULL OR a.application_no ILIKE '%' || $2 || '%' OR a.form_data->'student'->>'fullName' ILIKE '%' || $2 || '%'
                 OR a.form_data->'guardian'->>'fullName' ILIKE '%' || $2 || '%' OR a.guardian_mobile LIKE '%' || $2 || '%')
            AND ($3::uuid IS NULL OR a.class_id = $3)
            AND (NOT $4 OR a.possible_duplicate)
            AND ($5::timestamptz IS NULL OR (a.submitted_at, a.id) < ($5, $6::uuid))
          ORDER BY a.submitted_at DESC, a.id DESC LIMIT $7 OFFSET $8`,
        [statuses, f.q || null, f.classId || null, f.duplicates === 'true', cur?.[0] ?? null, cur?.[1] ?? null, p.pageNo ? limit : limit + 1, p.offset]);
      const counts = await q.many(`SELECT status, count(*)::int AS n FROM admission_application GROUP BY status`);
      return { ...paged(rows, p, r => [r.submittedAt, r.id]), counts: Object.fromEntries(counts.map(c => [c.status, c.n])) };
    });
  }

  async get(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const app = await q.one(
        `SELECT a.id, a.application_no AS "applicationNo", a.status, a.submitted_at AS "submittedAt", a.decided_at AS "decidedAt",
                a.test_at AS "testAt", a.possible_duplicate AS "possibleDuplicate", a.form_data AS "formData", a.student_id AS "studentId",
                a.class_id AS "classId", c.name AS "className", c.campus_id AS "campusId", cp.name AS "campusName",
                a.session_id AS "sessionId", s.name AS "sessionName", u.full_name AS "decidedBy"
           FROM admission_application a JOIN school_class c ON c.id = a.class_id JOIN campus cp ON cp.id = c.campus_id
           JOIN academic_session s ON s.id = a.session_id LEFT JOIN app_user u ON u.id = a.decided_by
          WHERE a.id = $1`, [id]);
      if (!app) throw Errors.notFound('Application');
      const fd = app.formData;
      if (a.perms['students.restricted'] && fd.student.bformEnc) {
        fd.student.bformNo = decrypt(Buffer.from(fd.student.bformEnc, 'base64'));
        await audit(q, actor(a), 'admission.restricted_viewed', 'admission_application', id, undefined, { fields: ['bformNo'] });
      }
      delete fd.student.bformEnc; delete fd.student.bformHash;
      app.history = await q.many(
        `SELECT h.from_status AS "fromStatus", h.to_status AS "toStatus", h.reason, h.changed_at AS "changedAt", u.full_name AS "actorName"
           FROM application_status_history h LEFT JOIN app_user u ON u.id = h.actor_id WHERE h.application_id = $1 ORDER BY h.changed_at, h.id`, [id]);
      app.documents = await q.many(
        `SELECT f.id, f.file_name AS "fileName", d.doc_type AS "docType", f.mime_type AS "mimeType", f.size_bytes::int AS "sizeBytes"
           FROM application_document d JOIN stored_file f ON f.id = d.file_id WHERE d.application_id = $1`, [id]);
      app.duplicates = app.possibleDuplicate ? await q.many(
        `SELECT id, application_no AS "applicationNo", status, submitted_at AS "submittedAt" FROM admission_application
          WHERE id <> $1 AND ((lower(form_data->'student'->>'fullName') = lower($2) AND form_data->'student'->>'dateOfBirth' = $3)
                 OR ($4::text IS NOT NULL AND form_data->'student'->>'bformHash' = $4))`,
        [id, fd.student.fullName, fd.student.dateOfBirth, (await q.one(`SELECT form_data->'student'->>'bformHash' AS h FROM admission_application WHERE id = $1`, [id])).h]) : [];
      return app;
    });
  }

  // ----------------------------------------------------------- decisions
  async decide(a: AuthCtx, id: string, idemKey: string,
    b: { decision: Decision; reason?: string; sectionId?: string; testAt?: string; grNo?: string; rollNo?: string }) {
    if (FINAL_DECISIONS.has(b.decision) ? !a.perms['admissions.decide'] : !(a.perms['admissions.manage'] || a.perms['admissions.decide'])) {
      throw Errors.forbidden(FINAL_DECISIONS.has(b.decision) ? 'Only the Principal or School Admin can approve, reject or waitlist.' : undefined);
    }
    if (b.decision === 'reject' && !b.reason?.trim()) throw Errors.field('reason', 'Give a reason for the rejection', 'REQUIRED');
    if (b.decision === 'request_info' && !b.reason?.trim()) throw Errors.field('reason', 'Say what information is needed', 'REQUIRED');
    if (b.decision === 'schedule_test') {
      if (!b.testAt) throw Errors.field('testAt', 'Choose the test or interview date and time', 'REQUIRED');
      if (new Date(b.testAt) < new Date()) throw Errors.field('testAt', 'Choose a future date and time');
    }
    if (b.decision === 'approve' && !b.sectionId) throw Errors.field('sectionId', 'Choose the section to admit the student into', 'REQUIRED');

    return this.db.tx(a.tenantId, q => idempotent(q, a.tenantId, `POST /admissions/applications/${id}/decision`, idemKey, b, async () => {
      const app = await q.one('SELECT * FROM admission_application WHERE id = $1 FOR UPDATE', [id]);
      if (!app) throw Errors.notFound('Application');
      const to = DECISION_STATUS[b.decision];
      if (!TRANSITIONS[app.status].includes(to)) {
        throw Errors.conflict(`An application that is ${app.status.replace('_', ' ')} cannot be moved to ${to.replace('_', ' ')}.`);
      }
      const fd = app.form_data;
      let student: { id: string; grNo: string; rollNo: string } | null = null;

      if (b.decision === 'approve') {
        const sec = await q.one('SELECT id FROM section WHERE id = $1 AND class_id = $2 AND session_id = $3', [b.sectionId, app.class_id, app.session_id]);
        if (!sec) throw Errors.field('sectionId', 'Choose a section of the applied class in the admission session');
        const docs = await q.many('SELECT file_id AS "fileId", doc_type AS "docType" FROM application_document WHERE application_id = $1', [id]);
        student = await createStudentIn(q, this.messaging, actor(a), a.tenantId, {
          fullName: fd.student.fullName, dateOfBirth: fd.student.dateOfBirth, gender: fd.student.gender,
          grNo: b.grNo, rollNo: b.rollNo, sectionId: b.sectionId!,
          bformNo: fd.student.bformEnc ? decrypt(Buffer.from(fd.student.bformEnc, 'base64')) : null,
          previousSchool: fd.student.previousSchool,
          photoFileId: docs.find(d => d.docType === 'photo')?.fileId ?? null,
          documents: docs,
          guardians: [{
            fullName: fd.guardian.fullName, relationship: fd.guardian.relationship, mobile: fd.guardian.mobile, email: fd.guardian.email,
            messagingConsent: fd.consent?.messagingConsent, consentSource: 'admission_form', consentTextVersion: fd.consent?.textVersion,
          }],
        });
      }

      await q.exec(
        `UPDATE admission_application SET status = $2, student_id = COALESCE($3, student_id),
                test_at = CASE WHEN $4::timestamptz IS NOT NULL THEN $4 ELSE test_at END,
                decided_at = CASE WHEN $5 THEN now() ELSE decided_at END, decided_by = CASE WHEN $5 THEN $6::uuid ELSE decided_by END
          WHERE id = $1`,
        [id, to, student?.id ?? null, b.testAt ?? null, FINAL_DECISIONS.has(b.decision) || b.decision === 'withdraw', a.userId]);
      const reason = [b.reason?.trim(), b.testAt ? `Test/interview: ${b.testAt}` : null, student ? `GR ${student.grNo}, roll ${student.rollNo}` : null]
        .filter(Boolean).join(' · ') || null;
      await q.exec(`INSERT INTO application_status_history (tenant_id, application_id, from_status, to_status, reason, actor_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [a.tenantId, id, app.status, to, reason, a.userId]);
      await audit(q, actor(a), `admission.${b.decision}`, 'admission_application', id, { status: app.status }, { status: to, ...b });

      const school = await q.one('SELECT name, code FROM tenant WHERE id = $1', [a.tenantId]);
      const extra = b.decision === 'schedule_test' ? ` on ${new Date(b.testAt!).toLocaleString('en-PK', { timeZone: a.timezone })}` :
        b.decision === 'approve' ? ` GR number: ${student!.grNo}. Sign in to the parent portal with this mobile number: ${config.publicWebUrl}/sign-in?school=${school.code}` : '';
      await this.messaging.send({ tenantId: a.tenantId, to: app.guardian_mobile, channel: 'sms', event: `ADMISSION_${to.toUpperCase()}`,
        text: `${school.name}: application ${app.application_no} ${STATUS_TEXT[to]}${extra}` });

      return { id, applicationNo: app.application_no, status: to, ...(student ? { studentId: student.id, grNo: student.grNo, rollNo: student.rollNo } : {}) };
    }));
  }

  // ------------------------------------------------------------ inquiries
  listInquiries(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT i.id, i.source, i.guardian_name AS "guardianName", i.mobile, i.class_wanted AS "classWanted", i.notes, i.created_at AS "createdAt",
              (SELECT application_no FROM admission_application WHERE inquiry_id = i.id LIMIT 1) AS "applicationNo"
         FROM admission_inquiry i ORDER BY i.created_at DESC LIMIT 200`));
  }

  async createInquiry(a: AuthCtx, b: { source: 'walk_in' | 'phone' | 'web'; guardianName: string; mobile: string; classWanted?: string; notes?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(
        `INSERT INTO admission_inquiry (tenant_id, source, guardian_name, mobile, class_wanted, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [a.tenantId, b.source, b.guardianName, b.mobile, b.classWanted ?? null, b.notes ?? null]);
      await audit(q, actor(a), 'admission.inquiry_created', 'admission_inquiry', row.id, undefined, b);
      return row;
    });
  }

  async funnel(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => ({
      inquiries: (await q.one(`SELECT count(*)::int AS n FROM admission_inquiry`)).n,
      byStatus: Object.fromEntries((await q.many(`SELECT status, count(*)::int AS n FROM admission_application GROUP BY status`)).map(r => [r.status, r.n])),
      byClass: await q.many(
        `SELECT c.name AS "className", count(*)::int AS applications, count(*) FILTER (WHERE a.status = 'approved')::int AS approved
           FROM admission_application a JOIN school_class c ON c.id = a.class_id GROUP BY c.name, c.sort_order ORDER BY c.sort_order`),
    }));
  }
}
