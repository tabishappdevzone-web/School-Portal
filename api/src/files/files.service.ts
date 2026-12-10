import { Injectable } from '@nestjs/common';
import { scanBuffer } from '../common/malware';
import { securityEvent } from '../common/ops';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import crypto from 'node:crypto';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { ApiError, Errors } from '../common/errors';
import { sha256 } from '../common/crypto';
import { AuthCtx } from '../auth/auth.context';
import { signPurpose, verifyPurpose } from '../auth/tokens';

export const ALLOWED_MIME = ['application/pdf', 'image/jpeg', 'image/png',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'] as const;
export const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
/** Books & notes also take PowerPoint slides, and larger files (a scanned book is often over 10 MB). */
export const RESOURCE_MIME = [...ALLOWED_MIME, PPTX] as const;

// Magic-byte check so a renamed executable is not accepted as a PDF/JPG/PNG/DOCX.
function sniff(buf: Buffer, mime: string): boolean {
  const starts = (sig: number[]) => sig.every((b, i) => buf[i] === b);
  switch (mime) {
    case 'application/pdf': return starts([0x25, 0x50, 0x44, 0x46]);
    case 'image/jpeg': return starts([0xff, 0xd8, 0xff]);
    case 'image/png': return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case PPTX: return starts([0x50, 0x4b, 0x03, 0x04]);
    default: return false;
  }
}

type Ticket = { fid: string; tid: string; uid: string | null; name: string; mime: string; size: number; max?: number };

/**
 * Private object storage (SRS 7.2, NFR-SEC-06). Phase 1 stores files on the
 * API server's disk under STORAGE_DIR; the same interface maps onto an S3-style
 * private bucket with signed URLs in production. Every upload is malware-scanned
 * before it is stored (Phase 5); infected files are refused and logged as a
 * security event; files whose scan failed are never served.
 */
@Injectable()
export class FilesService {
  constructor(private readonly db: Db) {}

  startUpload(tenantId: string, userId: string | null, b: { fileName: string; mimeType: string; sizeBytes: number; maxBytes?: number }) {
    const fid = crypto.randomUUID();
    const ticket = signPurpose({ fid, tid: tenantId, uid: userId, name: b.fileName, mime: b.mimeType, size: b.sizeBytes, max: b.maxBytes ?? config.uploadMaxBytes }, 'upload', 15 * 60);
    return { fileId: fid, uploadUrl: `/api/v1/files/${fid}/content?ticket=${encodeURIComponent(ticket)}`, expiresAt: new Date(Date.now() + 15 * 60_000) };
  }

  async receive(fileId: string, ticketRaw: unknown, body: unknown) {
    const t = verifyPurpose<Ticket>(ticketRaw, 'upload');
    if (t.fid !== fileId) throw Errors.forbidden('This upload link is for a different file.');
    if (!Buffer.isBuffer(body) || body.length === 0) throw Errors.badRequest('Send the file bytes as the request body.');
    const max = t.max ?? config.uploadMaxBytes;
    if (body.length > max) throw Errors.field('file', `Files must be ${Math.round(max / 1048576)} MB or smaller`, 'TOO_LARGE');
    if (!sniff(body, t.mime)) throw Errors.field('file', 'The file content does not match its type', 'INVALID_TYPE');
    const scan = await scanBuffer(body);
    if (scan.status === 'infected') {
      securityEvent({ kind: 'malware', severity: 'critical', tenantId: t.tid, userId: t.uid, detail: { fileName: t.name, signature: scan.signature, engine: scan.engine } });
      throw Errors.field('file', 'This file failed the security scan and was not saved.', 'MALWARE');
    }
    if (scan.status === 'failed') throw new ApiError(503, 'SCAN_UNAVAILABLE', 'File scanning unavailable', 'The file could not be scanned right now. Please try again in a few minutes.');

    const key = `${t.tid}/${fileId}`;
    await mkdir(join(config.storageDir, t.tid), { recursive: true });
    await writeFile(join(config.storageDir, key), body, { flag: 'wx' }).catch((e: any) => {
      if (e.code === 'EEXIST') throw Errors.conflict('This file has already been uploaded.');
      throw e;
    });
    await this.db.tx(t.tid, q => q.exec(
      `INSERT INTO stored_file (id, tenant_id, storage_key, file_name, mime_type, size_bytes, sha256, uploaded_by, classification, scan_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'confidential',$9)`,
      [fileId, t.tid, key, t.name, t.mime, body.length, sha256(body), t.uid, scan.engine === 'off' ? 'pending' : 'clean']));
    return { id: fileId, fileName: t.name, mimeType: t.mime, sizeBytes: body.length };
  }

  /** Can this caller read the file? Uploader, school-wide staff, or a student's own/linked/assigned photo/documents. */
  async canRead(q: Q, a: AuthCtx, fileId: string): Promise<boolean> {
    const f = await q.one('SELECT uploaded_by FROM stored_file WHERE id = $1', [fileId]);
    if (!f) return false;
    if (f.uploaded_by === a.userId) return true;
    const p = a.perms;
    if (p['admissions.view'] || p['staff.manage'] || p['school.configure'] || p['students.manage']) return true;
    if (p['students.view'] === 'school' || p['students.view'] === 'campus') return true;
    const tenantLogo = await q.one(`SELECT 1 FROM tenant WHERE settings->'branding'->>'logoFileId' = $1::text`, [fileId]);
    if (tenantLogo) return true;
    // Student photo / documents through the caller's relationship to the student
    const student = await q.one(
      `SELECT s.id FROM student s WHERE s.photo_file_id = $1
        UNION SELECT sd.student_id FROM student_document sd WHERE sd.file_id = $1 LIMIT 1`, [fileId]);
    if (!student) return false;
    if (p['students.view'] === 'own') return a.studentId === student.id;
    if (p['students.view'] === 'linked') {
      return !!(await q.one(`SELECT 1 FROM student_guardian WHERE student_id = $1 AND guardian_id = $2 AND access_status = 'active'`, [student.id, a.guardianId]));
    }
    if (p['students.view'] === 'assigned') {
      return !!(await q.one(
        `SELECT 1 FROM enrolment e JOIN section s ON s.id = e.section_id
          WHERE e.student_id = $1 AND e.status = 'active' AND (s.class_teacher_id = $2 OR EXISTS (
            SELECT 1 FROM teacher_assignment ta WHERE ta.section_id = s.id AND ta.staff_id = $2 AND (ta.valid_to IS NULL OR ta.valid_to >= current_date)))`,
        [student.id, a.staffId]));
    }
    return false;
  }

  async link(a: AuthCtx, fileId: string) {
    return this.db.tx(a.tenantId, async q => {
      if (!(await this.canRead(q, a, fileId))) throw Errors.notFound('File');
      const f = await q.one('SELECT id, file_name, mime_type, size_bytes, scan_status FROM stored_file WHERE id = $1', [fileId]);
      if (f.scan_status === 'infected' || f.scan_status === 'failed') throw Errors.forbidden('This file failed the security scan.');
      const t = signPurpose({ fid: fileId, tid: a.tenantId }, 'download', 5 * 60);
      return { id: f.id, fileName: f.file_name, mimeType: f.mime_type, sizeBytes: Number(f.size_bytes), url: `/api/v1/files/${fileId}/download?t=${encodeURIComponent(t)}` };
    });
  }

  async download(fileId: string, token: unknown) {
    const t = verifyPurpose<{ fid: string; tid: string }>(token, 'download');
    if (t.fid !== fileId) throw Errors.forbidden();
    const f = await this.db.tx(t.tid, q => q.one('SELECT storage_key, file_name, mime_type FROM stored_file WHERE id = $1', [fileId]));
    if (!f) throw Errors.notFound('File');
    return { data: await readFile(join(config.storageDir, f.storage_key)), fileName: f.file_name as string, mimeType: f.mime_type as string };
  }
}
