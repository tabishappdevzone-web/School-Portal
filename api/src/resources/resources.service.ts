import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { Errors } from '../common/errors';
import { audit } from '../common/audit';
import { paged, paging } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { signPurpose } from '../auth/tokens';
import { RESOURCE_MIME } from '../files/files.service';

export const KINDS = ['book', 'notes', 'worksheet', 'past_paper', 'other'] as const;
export type Kind = (typeof KINDS)[number];
export interface ResourceInput {
  kind: Kind; title: string; author?: string | null; description?: string | null;
  subjectId?: string | null; className?: string | null;
}

const COLS = `r.id, r.kind, r.title, r.author, r.description, r.subject_id AS "subjectId", sj.name AS "subjectName",
  r.class_name AS "className", f.file_name AS "fileName", f.mime_type AS "mimeType", f.size_bytes::bigint AS "sizeBytes",
  r.uploaded_by AS "uploadedBy", COALESCE(st.full_name, u.full_name) AS "uploaderName", r.download_count AS "downloadCount",
  r.created_at AS "createdAt", r.updated_at AS "updatedAt"`;
const FROM = `FROM teaching_resource r JOIN stored_file f ON f.id = r.file_id JOIN app_user u ON u.id = r.uploaded_by
  LEFT JOIN staff st ON st.user_id = r.uploaded_by LEFT JOIN subject sj ON sj.id = r.subject_id`;

/**
 * Books & notes: a digital library that teachers fill and every teacher can use. Teachers upload books, notes,
 * worksheets and past papers; staff with resources.view browse, search and download them. Uploaders edit or
 * remove their own items; resources.manage (School Admin, Principal) can remove anyone's. Removal is a soft
 * delete so the audit trail stays complete.
 */
@Injectable()
export class ResourcesService {
  constructor(private readonly db: Db) {}

  /** What the add form and filters need: subjects and class levels (one entry per class name across campuses). */
  options(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => ({
      kinds: KINDS,
      subjects: await q.many(`SELECT id, name FROM subject ORDER BY name`),
      classes: (await q.many<{ name: string }>(`SELECT name FROM school_class GROUP BY name ORDER BY min(sort_order), name`)).map(c => c.name),
    }));
  }

  private shape(a: AuthCtx, r: any) {
    const mine = r.uploadedBy === a.userId;
    return { ...r, sizeBytes: Number(r.sizeBytes), mine, canEdit: mine && !!a.perms['resources.share'], canRemove: (mine && !!a.perms['resources.share']) || !!a.perms['resources.manage'] };
  }

  async list(a: AuthCtx, f: { q?: string; kind?: string; subjectId?: string; className?: string; mine?: boolean; limit?: unknown; cursor?: unknown; page?: unknown }) {
    const p = paging(f);
    const { limit, cur } = p;
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT COUNT(*) OVER()::int AS "_total", ${COLS} ${FROM}
          WHERE r.removed_at IS NULL
            AND ($1::text IS NULL OR r.title ILIKE '%' || $1 || '%' OR r.author ILIKE '%' || $1 || '%' OR r.description ILIKE '%' || $1 || '%' OR f.file_name ILIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR r.kind = $2) AND ($3::uuid IS NULL OR r.subject_id = $3) AND ($4::text IS NULL OR r.class_name = $4)
            AND ($5::uuid IS NULL OR r.uploaded_by = $5)
            AND ($6::timestamptz IS NULL OR (r.created_at, r.id) < ($6, $7::uuid))
          ORDER BY r.created_at DESC, r.id DESC LIMIT $8 OFFSET $9`,
        [f.q?.trim() || null, f.kind || null, f.subjectId || null, f.className || null, f.mine ? a.userId : null,
          cur?.[0] ?? null, cur?.[1] ?? null, p.pageNo ? limit : limit + 1, p.offset]);
      const out = paged(rows, p, r => [r.createdAt, r.id]);
      return { ...out, data: out.data.map(r => this.shape(a, r)) };
    });
  }

  private async load(q: Q, id: string) {
    const r = await q.one(`SELECT ${COLS}, r.file_id AS "fileId" ${FROM} WHERE r.id = $1 AND r.removed_at IS NULL`, [id]);
    if (!r) throw Errors.notFound('Book or note');
    return r;
  }

  private async check(q: Q, b: ResourceInput) {
    if (b.subjectId && !(await q.one(`SELECT 1 FROM subject WHERE id = $1`, [b.subjectId]))) throw Errors.field('subjectId', 'Choose a subject from the list');
    if (b.className && !(await q.one(`SELECT 1 FROM school_class WHERE name = $1 LIMIT 1`, [b.className]))) throw Errors.field('className', 'Choose a class from the list');
  }

  async create(a: AuthCtx, b: ResourceInput & { fileId: string }) {
    return this.db.tx(a.tenantId, async q => {
      const f = await q.one<{ mime_type: string; uploaded_by: string | null; scan_status: string }>(
        `SELECT mime_type, uploaded_by, scan_status FROM stored_file WHERE id = $1`, [b.fileId]);
      if (!f || f.uploaded_by !== a.userId) throw Errors.field('fileId', 'Upload the file first');
      if (!(RESOURCE_MIME as readonly string[]).includes(f.mime_type)) throw Errors.field('fileId', 'Only PDF, Word, PowerPoint, JPG or PNG files');
      if (f.scan_status === 'infected' || f.scan_status === 'failed') throw Errors.field('fileId', 'This file failed the security scan');
      if (await q.one(`SELECT 1 FROM teaching_resource WHERE file_id = $1`, [b.fileId])) throw Errors.conflict('This file is already in the library.');
      await this.check(q, b);
      const r = await q.one<{ id: string }>(
        `INSERT INTO teaching_resource (tenant_id, kind, title, author, description, subject_id, class_name, file_id, uploaded_by)
         VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [b.kind, b.title.trim(), b.author?.trim() || null, b.description?.trim() || null, b.subjectId || null, b.className || null, b.fileId, a.userId]);
      await audit(q, actor(a), 'resource.added', 'teaching_resource', r!.id, undefined, { kind: b.kind, title: b.title, fileId: b.fileId });
      return this.shape(a, await this.load(q, r!.id));
    });
  }

  async update(a: AuthCtx, id: string, b: ResourceInput) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.load(q, id);
      if (old.uploadedBy !== a.userId) throw Errors.forbidden('Only the teacher who added it can change it.');
      await this.check(q, b);
      await q.exec(
        `UPDATE teaching_resource SET kind = $2, title = $3, author = $4, description = $5, subject_id = $6, class_name = $7, updated_at = now() WHERE id = $1`,
        [id, b.kind, b.title.trim(), b.author?.trim() || null, b.description?.trim() || null, b.subjectId || null, b.className || null]);
      await audit(q, actor(a), 'resource.updated', 'teaching_resource', id,
        { kind: old.kind, title: old.title, author: old.author, subjectId: old.subjectId, className: old.className }, b);
      return this.shape(a, await this.load(q, id));
    });
  }

  async remove(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.load(q, id);
      const own = old.uploadedBy === a.userId && !!a.perms['resources.share'];
      if (!own && !a.perms['resources.manage']) throw Errors.forbidden('Only the teacher who added it, the Principal or the School Admin can remove it.');
      await q.exec(`UPDATE teaching_resource SET removed_at = now(), removed_by = $2 WHERE id = $1`, [id, a.userId]);
      await audit(q, actor(a), 'resource.removed', 'teaching_resource', id, { kind: old.kind, title: old.title, uploadedBy: old.uploadedBy, fileName: old.fileName });
    });
  }

  /** A short-lived link to open (view) or save (download) the file; a download is counted. */
  async link(a: AuthCtx, id: string, download: boolean) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.load(q, id);
      const f = await q.one<{ scan_status: string }>(`SELECT scan_status FROM stored_file WHERE id = $1`, [r.fileId]);
      if (f?.scan_status === 'infected' || f?.scan_status === 'failed') throw Errors.forbidden('This file failed the security scan.');
      if (download) await q.exec(`UPDATE teaching_resource SET download_count = download_count + 1 WHERE id = $1`, [id]);
      const t = signPurpose({ fid: r.fileId, tid: a.tenantId }, 'download', 5 * 60);
      return { fileName: r.fileName, mimeType: r.mimeType, sizeBytes: Number(r.sizeBytes),
        url: `/api/v1/files/${r.fileId}/download?t=${encodeURIComponent(t)}${download ? '&dl=1' : ''}` };
    });
  }
}
