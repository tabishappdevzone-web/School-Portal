import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { assertStudent, teacherSectionIds } from '../common/academic-scope';
import { actor, AuthCtx } from '../auth/auth.context';
import { signPurpose } from '../auth/tokens';
import { NotificationsService } from '../notifications/notifications.service';
import { resolveAudience } from '../communication/audience';

/** Photo consent wording a school can change (Gallery → Settings). Changing the text starts a new version; earlier answers stay on record with their version. */
export interface GallerySettings { consentText: string; consentVersion: number }
export const DEFAULT_GALLERY: GallerySettings = {
  consentText: 'I allow the school to show photos of my child from school events in the portal gallery. Only parents, students and staff of the school can see them. I can change this at any time.',
  consentVersion: 1,
};

export interface AlbumInput { title: string; description?: string | null; eventDate: string; schoolWide: boolean; sectionIds: string[] }

const NIL = '00000000-0000-0000-0000-000000000000';
const MAX_PHOTOS = 200;

/** SQL: current photo consent of student column `col` ('yes' | 'no' | NULL = never asked). */
const CONSENT = (col: string) => `(SELECT c.decision FROM gallery_consent c WHERE c.student_id = ${col} ORDER BY c.decided_at DESC LIMIT 1)`;
/** SQL: photo `p` may be shown to families (active and every tagged student has consent 'yes'). */
const SHOWABLE = (p: string) => `(${p}.status = 'active' AND NOT EXISTS (
  SELECT 1 FROM gallery_photo_student ps WHERE ps.photo_id = ${p}.id AND ${CONSENT('ps.student_id')} IS DISTINCT FROM 'yes'))`;

/**
 * Event photo gallery (SRS FR-NOT-08): albums for the school or chosen sections, published only after approval by
 * the Principal or School Admin; photos of students without their guardian's photo consent are never shown to families;
 * reported photos are hidden until the school reviews them.
 */
@Injectable()
export class GalleryService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ settings
  private async loadSettings(q: Q, tenantId: string): Promise<GallerySettings> {
    const t = await q.one<{ settings: any }>('SELECT settings FROM tenant WHERE id = $1', [tenantId]);
    return { ...DEFAULT_GALLERY, ...(t?.settings?.gallery ?? {}) };
  }
  settings(a: AuthCtx) { return this.db.tx(a.tenantId, q => this.loadSettings(q, a.tenantId)); }
  saveSettings(a: AuthCtx, b: { consentText: string }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.loadSettings(q, a.tenantId);
      const next = { ...old, consentText: b.consentText, consentVersion: b.consentText === old.consentText ? old.consentVersion : old.consentVersion + 1 };
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{gallery}', $2::jsonb) WHERE id = $1`, [a.tenantId, JSON.stringify(next)]);
      await audit(q, actor(a), 'gallery.settings_updated', 'tenant', a.tenantId, old, next);
      return next;
    });
  }

  // ================================================================ access
  private isOversight(a: AuthCtx) { return a.perms['gallery.approve'] === 'school' || a.perms['gallery.manage'] === 'school' || a.perms['gallery.view'] === 'school'; }

  /** Sections whose published albums the caller may see (teacher's sections, children's sections, own section). */
  private async mySections(q: Q, a: AuthCtx): Promise<string[]> {
    const s = new Set<string>(await teacherSectionIds(q, a.staffId));
    if (a.guardianId) (await q.many<{ section_id: string }>(
      `SELECT e.section_id FROM student_guardian sg JOIN enrolment e ON e.student_id = sg.student_id AND e.status = 'active'
        WHERE sg.guardian_id = $1 AND sg.access_status = 'active'`, [a.guardianId])).forEach(r => s.add(r.section_id));
    if (a.studentId) (await q.many<{ section_id: string }>(`SELECT section_id FROM enrolment WHERE student_id = $1 AND status = 'active'`, [a.studentId])).forEach(r => s.add(r.section_id));
    return [...s];
  }

  private async albumRow(q: Q, id: string) {
    const al = await q.one<any>(
      `SELECT al.*, ARRAY(SELECT s.section_id FROM gallery_album_section s WHERE s.album_id = al.id) AS section_ids FROM gallery_album al WHERE al.id = $1`, [id]);
    if (!al) throw Errors.notFound('Album');
    return al;
  }

  /** Staff who may change the album: its creator, a school-wide manager, or a teacher of one of its sections while it is a draft. */
  private async canEdit(q: Q, a: AuthCtx, al: any) {
    if (!a.perms['gallery.manage']) return false;
    if (a.perms['gallery.manage'] === 'school' || al.created_by === a.userId) return true;
    if (al.school_wide) return false;
    const mine = await teacherSectionIds(q, a.staffId);
    return (al.section_ids as string[]).length > 0 && (al.section_ids as string[]).every(s => mine.includes(s));
  }

  /** May the caller open the album at all? Families and students only when it is published and meant for them. */
  private async canSee(q: Q, a: AuthCtx, al: any) {
    if (this.isOversight(a) || al.created_by === a.userId) return true;
    if (a.perms['gallery.manage'] && (await this.canEdit(q, a, al))) return true;
    if (al.status !== 'published' || !a.perms['gallery.view']) return false;
    if (al.school_wide) return true;
    const mine = await this.mySections(q, a);
    return (al.section_ids as string[]).some(s => mine.includes(s));
  }

  private assertEditable(al: any) {
    if (al.status !== 'draft') throw new ApiError(409, 'ALBUM_LOCKED', 'Album is not a draft',
      al.status === 'submitted' ? 'The album is waiting for approval. Ask the approver to send it back, or wait for the decision.' : 'Reopen the album to change it; it will need approval again.');
  }

  private photoUrl(tenantId: string, fileId: string) {
    return `/api/v1/files/${fileId}/download?t=${encodeURIComponent(signPurpose({ fid: fileId, tid: tenantId }, 'download', 30 * 60))}`;
  }

  private async approvers(q: Q): Promise<string[]> {
    return (await q.many<{ user_id: string }>(
      `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role_permission rp ON rp.role_id = ur.role_id JOIN app_user u ON u.id = ur.user_id
        WHERE rp.permission_code = 'gallery.approve' AND u.status = 'active' AND ur.valid_from <= current_date AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
  }

  // ================================================================ albums
  /** Sections a teacher may make albums for (all sections of the active session for school-wide managers). */
  options(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const school = a.perms['gallery.manage'] === 'school';
      const mine = school ? [] : await teacherSectionIds(q, a.staffId);
      const sections = await q.many(
        `SELECT s.id, c.name || '-' || s.name AS label FROM section s JOIN school_class c ON c.id = s.class_id JOIN academic_session se ON se.id = s.session_id AND se.is_active
          WHERE $1 OR s.id = ANY($2::uuid[]) ORDER BY c.sort_order, s.name`, [school, mine]);
      return { schoolWide: school, sections };
    });
  }

  list(a: AuthCtx, f: { status?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const oversight = this.isOversight(a);
      const secs = await this.mySections(q, a);
      // Oversight: every album. Others: albums they made, and published albums meant for them.
      const rows = await q.many<any>(
        `SELECT al.id, al.title, al.description, al.event_date::text AS "eventDate", al.school_wide AS "schoolWide", al.status, al.review_note AS "reviewNote",
                al.published_at AS "publishedAt", al.submitted_at AS "submittedAt", (al.created_by = $1) AS mine, u.full_name AS "createdByName",
                (SELECT string_agg(c.name || '-' || s.name, ', ' ORDER BY c.sort_order, s.name) FROM gallery_album_section x JOIN section s ON s.id = x.section_id
                   JOIN school_class c ON c.id = s.class_id WHERE x.album_id = al.id) AS sections,
                (SELECT count(*)::int FROM gallery_photo p WHERE p.album_id = al.id AND p.status <> 'removed') AS photos,
                (SELECT count(*)::int FROM gallery_photo p WHERE p.album_id = al.id AND ${SHOWABLE('p')}) AS shown,
                COALESCE((SELECT p.file_id FROM gallery_photo p WHERE p.id = al.cover_photo_id AND ${SHOWABLE('p')}),
                         (SELECT p.file_id FROM gallery_photo p WHERE p.album_id = al.id AND ${SHOWABLE('p')} ORDER BY p.seq, p.created_at LIMIT 1)) AS cover_file
           FROM gallery_album al JOIN app_user u ON u.id = al.created_by
          WHERE $2::boolean OR al.created_by = $1
             OR (al.status = 'published' AND (al.school_wide OR EXISTS (SELECT 1 FROM gallery_album_section x WHERE x.album_id = al.id AND x.section_id = ANY($3::uuid[]))))
          ORDER BY al.event_date DESC, al.created_at DESC LIMIT 300`,
        [a.userId, oversight, secs]);
      return rows.filter(r => !f.status || r.status === f.status).map(({ cover_file, ...r }) => ({
        ...r, coverUrl: cover_file ? this.photoUrl(a.tenantId, cover_file) : null,
        ...(oversight || r.mine ? {} : { photos: r.shown }),
      }));
    });
  }

  private async checkAudience(q: Q, a: AuthCtx, b: Pick<AlbumInput, 'schoolWide' | 'sectionIds'>) {
    if (b.schoolWide) {
      if (a.perms['gallery.manage'] !== 'school') throw Errors.field('schoolWide', 'Only the office can make whole-school albums. Choose your sections.');
      return [];
    }
    const ids = [...new Set(b.sectionIds)];
    if (!ids.length) throw Errors.field('sectionIds', 'Choose at least one section, or the whole school');
    const ok = await q.many(`SELECT s.id FROM section s JOIN academic_session se ON se.id = s.session_id AND se.is_active WHERE s.id = ANY($1::uuid[])`, [ids]);
    if (ok.length !== ids.length) throw Errors.field('sectionIds', 'Choose sections of the current session');
    if (a.perms['gallery.manage'] !== 'school') {
      const mine = await teacherSectionIds(q, a.staffId);
      if (ids.some(s => !mine.includes(s))) throw Errors.field('sectionIds', 'You can make albums only for your own sections');
    }
    return ids;
  }

  create(a: AuthCtx, b: AlbumInput) {
    return this.db.tx(a.tenantId, async q => {
      const sections = await this.checkAudience(q, a, b);
      const al = await q.one<{ id: string }>(
        `INSERT INTO gallery_album (tenant_id, title, description, event_date, school_wide, created_by, owner_staff_id)
         VALUES (current_setting('app.tenant_id')::uuid,$1,$2,$3,$4,$5,$6) RETURNING id`,
        [b.title, b.description ?? null, b.eventDate, b.schoolWide, a.userId, a.staffId]);
      for (const s of sections) await q.exec(`INSERT INTO gallery_album_section (tenant_id, album_id, section_id) VALUES (current_setting('app.tenant_id')::uuid,$1,$2)`, [al!.id, s]);
      await audit(q, actor(a), 'gallery.album_created', 'gallery_album', al!.id, undefined, { title: b.title, schoolWide: b.schoolWide, sections });
      return { id: al!.id };
    });
  }

  update(a: AuthCtx, id: string, b: AlbumInput & { coverPhotoId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (!(await this.canEdit(q, a, al))) throw Errors.forbidden('You cannot change this album.');
      this.assertEditable(al);
      const sections = await this.checkAudience(q, a, b);
      if (b.coverPhotoId && !(await q.one(`SELECT 1 FROM gallery_photo WHERE id = $1 AND album_id = $2 AND status <> 'removed'`, [b.coverPhotoId, id]))) throw Errors.field('coverPhotoId', 'Choose a photo from this album');
      await q.exec(
        `UPDATE gallery_album SET title = $2, description = $3, event_date = $4, school_wide = $5, cover_photo_id = COALESCE($6, cover_photo_id), updated_at = now() WHERE id = $1`,
        [id, b.title, b.description ?? null, b.eventDate, b.schoolWide, b.coverPhotoId ?? null]);
      await q.exec(`DELETE FROM gallery_album_section WHERE album_id = $1`, [id]);
      for (const s of sections) await q.exec(`INSERT INTO gallery_album_section (tenant_id, album_id, section_id) VALUES (current_setting('app.tenant_id')::uuid,$1,$2)`, [id, s]);
      // Tags must still be students of the album's audience
      if (!b.schoolWide) {
        await q.exec(
          `DELETE FROM gallery_photo_student ps USING gallery_photo p WHERE p.id = ps.photo_id AND p.album_id = $1
             AND NOT EXISTS (SELECT 1 FROM enrolment e WHERE e.student_id = ps.student_id AND e.status = 'active' AND e.section_id = ANY($2::uuid[]))`, [id, sections]);
      }
      await audit(q, actor(a), 'gallery.album_updated', 'gallery_album', id, undefined, b);
      return { id };
    });
  }

  /** One album. Staff who can edit or approve see every photo with tags and consent; families see only photos they may see. */
  get(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (!(await this.canSee(q, a, al))) throw Errors.notFound('Album');
      const canEdit = await this.canEdit(q, a, al);
      const canApprove = !!a.perms['gallery.approve'];
      const staff = canEdit || canApprove || this.isOversight(a) || al.created_by === a.userId;
      const photos = await q.many<any>(
        `SELECT p.id, p.file_id, p.caption, p.seq, p.status, p.created_at AS "createdAt", ${SHOWABLE('p')} AS shown,
                COALESCE((SELECT json_agg(json_build_object('studentId', st.id, 'name', st.full_name, 'consent', ${CONSENT('st.id')}) ORDER BY st.full_name)
                            FROM gallery_photo_student ps JOIN student st ON st.id = ps.student_id WHERE ps.photo_id = p.id), '[]') AS students,
                (SELECT r.reason FROM gallery_report r WHERE r.photo_id = p.id AND r.status = 'open' ORDER BY r.created_at DESC LIMIT 1) AS "openReport"
           FROM gallery_photo p WHERE p.album_id = $1 AND p.status <> 'removed' ORDER BY p.seq, p.created_at`, [id]);
      const sections = await q.many(
        `SELECT s.id, c.name || '-' || s.name AS label FROM gallery_album_section x JOIN section s ON s.id = x.section_id JOIN school_class c ON c.id = s.class_id
          WHERE x.album_id = $1 ORDER BY c.sort_order, s.name`, [id]);
      const myKids = new Set<string>();
      if (a.studentId) myKids.add(a.studentId);
      if (a.guardianId) (await q.many<{ student_id: string }>(`SELECT student_id FROM student_guardian WHERE guardian_id = $1 AND access_status = 'active'`, [a.guardianId])).forEach(r => myKids.add(r.student_id));
      const list = (staff ? photos : photos.filter(p => p.shown)).map(p => ({
        id: p.id, caption: p.caption, seq: p.seq, url: this.photoUrl(a.tenantId, p.file_id),
        ...(staff
          ? { status: p.status, shown: p.shown, students: p.students, openReport: p.openReport, withheldFor: (p.students as any[]).filter(s => s.consent !== 'yes').map(s => s.name) }
          // Families see only their own children's names among the tags
          : { myChildren: (p.students as any[]).filter(s => myKids.has(s.studentId)).map(s => s.name) }),
      }));
      return {
        id: al.id, title: al.title, description: al.description, eventDate: al.event_date instanceof Date ? al.event_date.toISOString().slice(0, 10) : al.event_date,
        schoolWide: al.school_wide, sections, status: al.status, reviewNote: staff ? al.review_note : null,
        submittedAt: al.submitted_at, publishedAt: al.published_at, coverPhotoId: al.cover_photo_id,
        canEdit: canEdit && al.status === 'draft', canSubmit: canEdit && al.status === 'draft',
        canReopen: (canEdit || canApprove) && al.status === 'published', canArchive: canApprove && al.status !== 'archived',
        canReview: canApprove && al.status === 'submitted' && al.submitted_by !== a.userId, ownSubmission: al.submitted_by === a.userId,
        staffView: staff, photos: list,
        counts: staff ? { photos: photos.length, shown: photos.filter(p => p.shown).length, withheld: photos.filter(p => !p.shown && p.status === 'active').length, hidden: photos.filter(p => p.status === 'hidden').length } : undefined,
      };
    });
  }

  /** Students that can be tagged: the album's sections, or every active student for a whole-school album. */
  students(a: AuthCtx, id: string, search?: string) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (!(await this.canEdit(q, a, al)) && !a.perms['gallery.approve']) throw Errors.forbidden();
      return q.many(
        `SELECT st.id, st.full_name AS name, e.roll_no AS "rollNo", c.name || '-' || s.name AS section, ${CONSENT('st.id')} AS consent
           FROM enrolment e JOIN student st ON st.id = e.student_id JOIN section s ON s.id = e.section_id JOIN school_class c ON c.id = s.class_id
          WHERE e.status = 'active' AND st.status = 'active' AND ($1::boolean OR e.section_id = ANY($2::uuid[]))
            AND ($3::text IS NULL OR st.full_name ILIKE '%' || $3 || '%' OR st.gr_no ILIKE '%' || $3 || '%')
          ORDER BY c.sort_order, s.name, st.full_name LIMIT 500`, [al.school_wide, al.section_ids, search?.trim() || null]);
    });
  }

  private async checkTags(q: Q, al: any, studentIds: string[]) {
    const ids = [...new Set(studentIds)];
    if (!ids.length) return ids;
    const ok = await q.many(
      `SELECT DISTINCT e.student_id FROM enrolment e WHERE e.status = 'active' AND e.student_id = ANY($1::uuid[]) AND ($2::boolean OR e.section_id = ANY($3::uuid[]))`,
      [ids, al.school_wide, al.section_ids]);
    if (ok.length !== ids.length) throw Errors.field('studentIds', 'Tag only students of the sections this album is for');
    return ids;
  }

  private async setTags(q: Q, photoId: string, ids: string[]) {
    await q.exec(`DELETE FROM gallery_photo_student WHERE photo_id = $1`, [photoId]);
    for (const s of ids) await q.exec(`INSERT INTO gallery_photo_student (tenant_id, photo_id, student_id) VALUES (current_setting('app.tenant_id')::uuid,$1,$2)`, [photoId, s]);
  }

  addPhoto(a: AuthCtx, albumId: string, b: { fileId: string; caption?: string | null; studentIds: string[] }) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, albumId);
      if (!(await this.canEdit(q, a, al))) throw Errors.forbidden('You cannot add photos to this album.');
      this.assertEditable(al);
      const f = await q.one<{ mime_type: string; uploaded_by: string | null; scan_status: string }>(`SELECT mime_type, uploaded_by, scan_status FROM stored_file WHERE id = $1`, [b.fileId]);
      if (!f || f.uploaded_by !== a.userId) throw Errors.field('fileId', 'Upload the photo first');
      if (!['image/jpeg', 'image/png'].includes(f.mime_type)) throw Errors.field('fileId', 'Only JPG or PNG photos');
      if (f.scan_status === 'infected' || f.scan_status === 'failed') throw Errors.field('fileId', 'This file failed the security scan');
      if (await q.one(`SELECT 1 FROM gallery_photo WHERE file_id = $1`, [b.fileId])) throw Errors.conflict('This photo is already in an album.');
      const n = (await q.one<{ n: number; seq: number }>(
        `SELECT count(*)::int AS n, COALESCE(max(seq), 0)::int + 1 AS seq FROM gallery_photo WHERE album_id = $1 AND status <> 'removed'`, [albumId]))!;
      if (n.n >= MAX_PHOTOS) throw Errors.conflict(`An album can have at most ${MAX_PHOTOS} photos.`);
      const tags = await this.checkTags(q, al, b.studentIds);
      const p = await q.one<{ id: string }>(
        `INSERT INTO gallery_photo (tenant_id, album_id, file_id, caption, seq, uploaded_by) VALUES (current_setting('app.tenant_id')::uuid,$1,$2,$3,$4,$5) RETURNING id`,
        [albumId, b.fileId, b.caption ?? null, n.seq, a.userId]);
      await this.setTags(q, p!.id, tags);
      await q.exec(`UPDATE gallery_album SET updated_at = now() WHERE id = $1`, [albumId]);
      return { id: p!.id };
    });
  }

  private async photoAlbum(q: Q, photoId: string) {
    const p = await q.one<any>(`SELECT * FROM gallery_photo WHERE id = $1`, [photoId]);
    if (!p || p.status === 'removed') throw Errors.notFound('Photo');
    return { p, al: await this.albumRow(q, p.album_id) };
  }

  /** Caption and tags: the album's editors while it is a draft; approvers at any time (e.g. to tag a child after a complaint). */
  editPhoto(a: AuthCtx, photoId: string, b: { caption?: string | null; studentIds: string[] }) {
    return this.db.tx(a.tenantId, async q => {
      const { p, al } = await this.photoAlbum(q, photoId);
      const approver = !!a.perms['gallery.approve'];
      if (!approver) {
        if (!(await this.canEdit(q, a, al))) throw Errors.forbidden('You cannot change this photo.');
        this.assertEditable(al);
      }
      const tags = await this.checkTags(q, al, b.studentIds);
      await q.exec(`UPDATE gallery_photo SET caption = $2 WHERE id = $1`, [photoId, b.caption ?? null]);
      await this.setTags(q, photoId, tags);
      await audit(q, actor(a), 'gallery.photo_updated', 'gallery_photo', photoId, undefined, { caption: b.caption, studentIds: tags });
      return { id: p.id };
    });
  }

  removePhoto(a: AuthCtx, photoId: string) {
    return this.db.tx(a.tenantId, async q => {
      const { p, al } = await this.photoAlbum(q, photoId);
      const approver = !!a.perms['gallery.approve'];
      if (!approver) {
        if (!(await this.canEdit(q, a, al))) throw Errors.forbidden('You cannot remove this photo.');
        this.assertEditable(al);
      }
      await q.exec(`UPDATE gallery_photo SET status = 'removed' WHERE id = $1`, [photoId]);
      await q.exec(`UPDATE gallery_report SET status = 'removed', resolved_by = $2, resolved_at = now(), resolution_note = COALESCE(resolution_note, 'Photo removed') WHERE photo_id = $1 AND status = 'open'`, [photoId, a.userId]);
      if (al.cover_photo_id === photoId) await q.exec(`UPDATE gallery_album SET cover_photo_id = NULL WHERE id = $1`, [al.id]);
      await audit(q, actor(a), 'gallery.photo_removed', 'gallery_photo', photoId, { albumId: al.id }, undefined);
      return { id: p.id };
    });
  }

  // ================================================================ approval (FR-NOT-08 "publication requires authorised approval")
  submit(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (!(await this.canEdit(q, a, al))) throw Errors.forbidden('You cannot submit this album.');
      this.assertEditable(al);
      const n = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM gallery_photo WHERE album_id = $1 AND status = 'active'`, [id]))!.n;
      if (!n) throw new ApiError(409, 'ALBUM_EMPTY', 'No photos', 'Add at least one photo before sending the album for approval.');
      await q.exec(`UPDATE gallery_album SET status = 'submitted', submitted_by = $2, submitted_at = now(), updated_at = now() WHERE id = $1`, [id, a.userId]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'GALLERY_SUBMITTED', dedupeKey: `gallery-submit:${id}:${Date.now()}`, toUsers: (await this.approvers(q)).filter(u => u !== a.userId),
        title: 'Photo album to approve', body: `${al.title} (${n} photos)`, link: `/gallery/${id}`,
      });
      await audit(q, actor(a), 'gallery.album_submitted', 'gallery_album', id, undefined, { photos: n });
      return { id, status: 'submitted' };
    });
  }

  review(a: AuthCtx, id: string, b: { decision: 'approve' | 'reject'; note?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (al.status !== 'submitted') throw Errors.conflict('This album is not waiting for approval.');
      if (al.submitted_by === a.userId) throw Errors.forbidden('Another person must approve an album you submitted.');
      if (b.decision === 'reject' && !b.note) throw Errors.field('note', 'Tell the teacher what to change');
      if (b.decision === 'reject') {
        await q.exec(`UPDATE gallery_album SET status = 'draft', review_note = $2, reviewed_by = $3, reviewed_at = now(), updated_at = now() WHERE id = $1`, [id, b.note, a.userId]);
        await this.notifications.notify(q, a.tenantId, {
          event: 'GALLERY_REVIEWED', dedupeKey: `gallery-review:${id}:${Date.now()}`, toUsers: [al.submitted_by],
          title: 'Photo album sent back', body: `${al.title}: ${b.note}`, link: `/gallery/${id}`,
        });
        await audit(q, actor(a), 'gallery.album_rejected', 'gallery_album', id, undefined, { note: b.note });
        return { id, status: 'draft' };
      }
      const counts = (await q.one<{ shown: number; withheld: number }>(
        `SELECT count(*) FILTER (WHERE ${SHOWABLE('p')})::int AS shown, count(*) FILTER (WHERE p.status = 'active' AND NOT ${SHOWABLE('p')})::int AS withheld
           FROM gallery_photo p WHERE p.album_id = $1`, [id]))!;
      await q.exec(
        `UPDATE gallery_album SET status = 'published', review_note = $2, reviewed_by = $3, reviewed_at = now(), published_at = COALESCE(published_at, now()), updated_at = now() WHERE id = $1`,
        [id, b.note ?? null, a.userId]);
      const roles: ('parent' | 'student' | 'teacher')[] = ['parent', 'student', 'teacher'];
      const users = await resolveAudience(q, al.school_wide ? { roles } : { roles, sectionIds: al.section_ids });
      await this.notifications.notify(q, a.tenantId, {
        event: 'GALLERY_PUBLISHED', dedupeKey: `gallery:${id}:${al.published_at ? new Date().toISOString().slice(0, 13) : 'first'}`,
        toUsers: users, title: 'New photos', body: `${al.title} (${counts.shown} photos)`, link: `/gallery/${id}`,
      });
      if (al.submitted_by && al.submitted_by !== a.userId) {
        await this.notifications.notify(q, a.tenantId, {
          event: 'GALLERY_REVIEWED', dedupeKey: `gallery-review:${id}:${Date.now()}`, toUsers: [al.submitted_by],
          title: 'Photo album published', body: `${al.title}${counts.withheld ? ` · ${counts.withheld} photo(s) not shown (no photo consent)` : ''}`, link: `/gallery/${id}`,
        });
      }
      await audit(q, actor(a), 'gallery.album_published', 'gallery_album', id, undefined, { ...counts, note: b.note ?? null });
      return { id, status: 'published', ...counts };
    });
  }

  /** Back to draft to add or change photos; families stop seeing it until it is approved again. */
  reopen(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (!(await this.canEdit(q, a, al)) && !a.perms['gallery.approve']) throw Errors.forbidden();
      if (al.status !== 'published' && al.status !== 'submitted') throw Errors.conflict('Only a published or submitted album can be reopened.');
      await q.exec(`UPDATE gallery_album SET status = 'draft', updated_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'gallery.album_reopened', 'gallery_album', id);
      return { id, status: 'draft' };
    });
  }

  archive(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const al = await this.albumRow(q, id);
      if (al.status === 'archived') throw Errors.conflict('Already archived.');
      await q.exec(`UPDATE gallery_album SET status = 'archived', updated_at = now() WHERE id = $1`, [id]);
      await audit(q, actor(a), 'gallery.album_archived', 'gallery_album', id);
      return { id, status: 'archived' };
    });
  }

  // ================================================================ reports
  /** A parent, student or teacher asks for a photo to be taken down; it is hidden at once until the school decides. */
  report(a: AuthCtx, photoId: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const { p, al } = await this.photoAlbum(q, photoId);
      if (!(await this.canSee(q, a, al))) throw Errors.notFound('Photo');
      if (await q.one(`SELECT 1 FROM gallery_report WHERE photo_id = $1 AND reported_by = $2 AND status = 'open'`, [photoId, a.userId])) {
        throw Errors.conflict('You have already reported this photo. The school is reviewing it.');
      }
      const r = await q.one<{ id: string }>(
        `INSERT INTO gallery_report (tenant_id, photo_id, reason, reported_by) VALUES (current_setting('app.tenant_id')::uuid,$1,$2,$3) RETURNING id`, [photoId, reason, a.userId]);
      if (p.status === 'active') await q.exec(`UPDATE gallery_photo SET status = 'hidden' WHERE id = $1`, [photoId]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'GALLERY_PHOTO_REPORTED', dedupeKey: `gallery-report:${r!.id}`, toUsers: await this.approvers(q), priority: 'urgent',
        title: 'Photo reported', body: `A photo in "${al.title}" was reported and is hidden until reviewed: ${reason.slice(0, 120)}`, link: '/gallery?tab=reports',
      });
      await audit(q, actor(a), 'gallery.photo_reported', 'gallery_photo', photoId, undefined, { reason });
      return { id: r!.id, hidden: true };
    });
  }

  reports(a: AuthCtx, status = 'open') {
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many<any>(
        `SELECT r.id, r.reason, r.status, r.created_at AS "createdAt", r.resolution_note AS "resolutionNote", r.resolved_at AS "resolvedAt",
                u.full_name AS "reportedBy", p.id AS "photoId", p.file_id, p.caption, al.id AS "albumId", al.title AS "albumTitle"
           FROM gallery_report r JOIN gallery_photo p ON p.id = r.photo_id JOIN gallery_album al ON al.id = p.album_id JOIN app_user u ON u.id = r.reported_by
          WHERE ($1 = 'all' OR r.status = $1) ORDER BY r.created_at DESC LIMIT 200`, [status]);
      return rows.map(({ file_id, ...r }) => ({ ...r, url: this.photoUrl(a.tenantId, file_id) }));
    });
  }

  resolve(a: AuthCtx, reportId: string, b: { decision: 'keep' | 'remove'; note: string }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one<any>(`SELECT * FROM gallery_report WHERE id = $1`, [reportId]);
      if (!r) throw Errors.notFound('Report');
      if (r.status !== 'open') throw Errors.conflict('This report has already been decided.');
      const status = b.decision === 'keep' ? 'kept' : 'removed';
      // All open reports on the photo are decided together
      await q.exec(`UPDATE gallery_report SET status = $2, resolution_note = $3, resolved_by = $4, resolved_at = now() WHERE photo_id = $1 AND status = 'open'`,
        [r.photo_id, status, b.note, a.userId]);
      await q.exec(`UPDATE gallery_photo SET status = $2 WHERE id = $1 AND status <> 'removed'`, [r.photo_id, b.decision === 'keep' ? 'active' : 'removed']);
      await this.notifications.notify(q, a.tenantId, {
        event: 'GALLERY_REVIEWED', dedupeKey: `gallery-report-done:${reportId}`, toUsers: [r.reported_by],
        title: 'Photo report decided', body: b.decision === 'remove' ? 'The photo you reported has been removed.' : `The school reviewed the photo and kept it: ${b.note}`, link: '/gallery',
      });
      await audit(q, actor(a), 'gallery.report_resolved', 'gallery_report', reportId, undefined, b);
      return { id: reportId, status };
    });
  }

  // ================================================================ consent
  /** Parents: each child's current photo consent and the consent text. Approvers: a section's consent overview. */
  consent(a: AuthCtx, sectionId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const s = await this.loadSettings(q, a.tenantId);
      const cols = `st.id AS "studentId", st.full_name AS name, c.name || '-' || sec.name AS section, e.roll_no AS "rollNo",
        cur.decision, cur.decided_at AS "decidedAt", cur.text_version AS "textVersion", cur.source, cur.by_name AS "decidedBy"`;
      const join = `LEFT JOIN LATERAL (SELECT gc.decision, gc.decided_at, gc.text_version, gc.source, u.full_name AS by_name FROM gallery_consent gc
                      JOIN app_user u ON u.id = gc.decided_by WHERE gc.student_id = st.id ORDER BY gc.decided_at DESC LIMIT 1) cur ON true`;
      if (a.guardianId && !a.perms['gallery.approve']) {
        const kids = await q.many(
          `SELECT ${cols} FROM student_guardian sg JOIN student st ON st.id = sg.student_id
             LEFT JOIN enrolment e ON e.student_id = st.id AND e.status = 'active' LEFT JOIN section sec ON sec.id = e.section_id LEFT JOIN school_class c ON c.id = sec.class_id
             ${join} WHERE sg.guardian_id = $1 AND sg.access_status = 'active' AND st.status = 'active' ORDER BY st.full_name`, [a.guardianId]);
        return { consentText: s.consentText, consentVersion: `GAL-${s.consentVersion}`, students: kids };
      }
      if (!a.perms['gallery.approve']) throw Errors.forbidden();
      const rows = await q.many(
        `SELECT ${cols} FROM enrolment e JOIN student st ON st.id = e.student_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
           ${join} WHERE e.status = 'active' AND st.status = 'active' AND ($1::uuid IS NULL OR e.section_id = $1)
          ORDER BY c.sort_order, sec.name, st.full_name LIMIT 2000`, [sectionId ?? null]);
      const sum = { yes: 0, no: 0, notAsked: 0 };
      for (const r of rows as any[]) r.decision === 'yes' ? sum.yes++ : r.decision === 'no' ? sum.no++ : sum.notAsked++;
      return { consentText: s.consentText, consentVersion: `GAL-${s.consentVersion}`, summary: sum, students: rows };
    });
  }

  setConsent(a: AuthCtx, studentId: string, b: { decision: 'yes' | 'no'; evidence?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const s = await this.loadSettings(q, a.tenantId);
      let source: 'portal' | 'office';
      if (a.guardianId && (await q.one(`SELECT 1 FROM student_guardian WHERE student_id = $1 AND guardian_id = $2 AND access_status = 'active'`, [studentId, a.guardianId]))) {
        source = 'portal';
      } else if (a.perms['gallery.approve']) {
        if (!b.evidence) throw Errors.field('evidence', 'Say how the guardian gave this answer (signed form, phone call …)');
        source = 'office';
        await assertStudent(q, a, studentId, 'students.view').catch(() => { throw Errors.notFound('Student'); });
      } else {
        throw Errors.notFound('Student');
      }
      await q.exec(
        `INSERT INTO gallery_consent (tenant_id, student_id, decision, text_version, source, guardian_id, evidence, decided_by)
         VALUES (current_setting('app.tenant_id')::uuid,$1,$2,$3,$4,$5,$6,$7)`,
        [studentId, b.decision, `GAL-${s.consentVersion}`, source, source === 'portal' ? a.guardianId : null, source === 'office' ? b.evidence : null, a.userId]);
      await audit(q, actor(a), 'gallery.consent_recorded', 'student', studentId, undefined, { decision: b.decision, source, version: `GAL-${s.consentVersion}` });
      return { studentId, decision: b.decision, textVersion: `GAL-${s.consentVersion}` };
    });
  }

  /** Consent history for one student (office view). */
  consentHistory(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      if (!a.perms['gallery.approve']) {
        if (!a.guardianId || !(await q.one(`SELECT 1 FROM student_guardian WHERE student_id = $1 AND guardian_id = $2 AND access_status = 'active'`, [studentId, a.guardianId]))) throw Errors.notFound('Student');
      }
      return q.many(
        `SELECT gc.decision, gc.text_version AS "textVersion", gc.source, gc.evidence, gc.decided_at AS "decidedAt", u.full_name AS "decidedBy"
           FROM gallery_consent gc JOIN app_user u ON u.id = gc.decided_by WHERE gc.student_id = $1 ORDER BY gc.decided_at DESC`, [studentId]);
    });
  }

  // ================================================================ dashboard
  async dashboardTiles(q: Q, a: AuthCtx) {
    if (!a.perms['gallery.approve']) return [];
    const n = (await q.one<{ albums: number; reports: number }>(
      `SELECT (SELECT count(*)::int FROM gallery_album WHERE status = 'submitted' AND submitted_by IS DISTINCT FROM $1) AS albums,
              (SELECT count(DISTINCT photo_id)::int FROM gallery_report WHERE status = 'open') AS reports`, [a.userId ?? NIL]))!;
    return [{ key: 'galleryApprove', label: 'Photo albums to approve', value: n.albums, sub: n.reports ? `${n.reports} reported photo(s)` : undefined, link: n.reports ? '/gallery?tab=reports' : '/gallery?tab=submitted' }];
  }
}
