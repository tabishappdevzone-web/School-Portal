import { Body, Controller, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { Db, Q } from '../db/db.service';
import { Errors, FieldError } from '../common/errors';
import { audit } from '../common/audit';
import { parse, zCnic, zDate, zEmail, zMobileIn, zPersonName } from '../common/validate';
import { actor, Auth, AuthCtx, Perm } from '../auth/auth.context';
import { MessagingService } from '../messaging/messaging.service';
import { createStudentIn } from '../students/students.service';
import { StaffService } from '../staff/staff.service';
import { parseCsv } from './csv';
import { nextCounter } from '../common/util';
import crypto from 'node:crypto';

const TEMPLATES = {
  students: {
    headers: ['full_name', 'gender', 'date_of_birth', 'class', 'section', 'campus', 'roll_no', 'gr_no', 'guardian_name', 'guardian_relationship', 'guardian_mobile', 'guardian_email'],
    sample: ['Ayesha Khan', 'female', '2015-04-12', 'Class 6', 'A', '', '1', '', 'Imran Khan', 'father', '03001234567', ''],
  },
  staff: {
    headers: ['full_name', 'designation', 'department', 'campus', 'gender', 'joining_date', 'cnic_no', 'email', 'mobile', 'create_login', 'role'],
    sample: ['Sana Malik', 'Subject Teacher', 'Teaching', 'Main Campus', 'female', '2024-08-01', '', 'sana@example.pk', '03011234567', 'yes', 'teacher'],
  },
  opening_balances: {
    headers: ['gr_no', 'amount', 'description', 'due_date'],
    sample: ['GR-00001', '12500', 'Arrears from previous system (Apr–Jun)', '2026-12-31'],
  },
} as const;
type Kind = keyof typeof TEMPLATES;
const KINDS = ['students', 'staff', 'opening_balances'] as const;

const blank = (v: unknown) => (v === '' ? undefined : v);
const studentRow = z.object({
  full_name: zPersonName, gender: z.preprocess(v => String(v).toLowerCase(), z.enum(['male', 'female'])), date_of_birth: zDate,
  class: z.string().min(1, 'Required'), section: z.string().min(1, 'Required'), campus: z.preprocess(blank, z.string().optional()),
  roll_no: z.preprocess(blank, z.string().regex(/^[A-Za-z0-9-]{1,10}$/).optional()),
  gr_no: z.preprocess(blank, z.string().regex(/^[A-Za-z0-9/-]{1,20}$/).optional()),
  guardian_name: zPersonName, guardian_relationship: z.preprocess(v => String(v).toLowerCase(), z.enum(['father', 'mother', 'guardian', 'other'])),
  guardian_mobile: zMobileIn, guardian_email: z.preprocess(blank, zEmail.optional()),
});
const staffRow = z.object({
  full_name: zPersonName, designation: z.string().min(2).max(60), department: z.preprocess(blank, z.string().max(60).optional()),
  campus: z.string().min(1, 'Required'), gender: z.preprocess(v => (v === '' ? undefined : String(v).toLowerCase()), z.enum(['male', 'female']).optional()),
  joining_date: z.preprocess(blank, zDate.optional()), cnic_no: z.preprocess(blank, zCnic.optional()),
  email: z.preprocess(blank, zEmail.optional()), mobile: z.preprocess(blank, zMobileIn.optional()),
  create_login: z.preprocess(v => ['yes', 'y', 'true', '1'].includes(String(v).toLowerCase()), z.boolean()),
  role: z.preprocess(blank, z.string().optional()),
});

/**
 * FR-SET-05: import students and staff from a template with row-level
 * validation. "Preview" validates everything and reports errors and duplicates
 * without saving; "commit" saves all rows in one transaction, only when the
 * preview is clean.
 */
@Controller('imports')
export class ImportsController {
  constructor(private readonly db: Db, private readonly messaging: MessagingService, private readonly staff: StaffService) {}

  @Get(':kind/template') @Perm('imports.run')
  template(@Param('kind') kind: string, @Res() res: Response) {
    const t = TEMPLATES[parse(z.enum(KINDS), kind) as Kind];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${kind}-import-template.csv"`);
    res.send('﻿' + t.headers.join(',') + '\r\n' + t.sample.join(',') + '\r\n');
  }

  @Post(':kind') @Perm('imports.run') @HttpCode(200)
  async run(@Auth() a: AuthCtx, @Param('kind') kindRaw: string, @Body() body: unknown) {
    const kind = parse(z.enum(KINDS), kindRaw) as Kind;
    if (kind === 'opening_balances' && !a.perms['fees.manage'] && !a.perms['fees.configure']) throw Errors.forbidden('Importing fee balances needs fees permissions.');
    const b = parse(z.object({ csv: z.string().min(1).max(2_000_000), commit: z.boolean().default(false) }), body);
    const { headers, rows } = parseCsv(b.csv);
    const missing = TEMPLATES[kind].headers.filter(h => !headers.includes(h) && !['campus', 'roll_no', 'gr_no', 'guardian_email', 'department', 'gender', 'joining_date', 'cnic_no', 'email', 'mobile', 'create_login', 'role'].includes(h));
    if (missing.length) throw Errors.field('csv', `Missing columns: ${missing.join(', ')}. Download the template.`);
    if (!rows.length) throw Errors.field('csv', 'The file has no data rows.');
    if (rows.length > 2000) throw Errors.field('csv', 'Import at most 2,000 rows at a time.');

    try {
      return await this.db.tx(a.tenantId, async q => {
        const result = kind === 'students' ? await this.students(q, a, rows, b.commit) : kind === 'staff' ? await this.staffRows(q, a, rows, b.commit) : await this.openingBalances(q, a, rows, b.commit);
        if (b.commit && result.errors.length) throw new RollbackWith(result);
        if (b.commit) await audit(q, actor(a), `import.${kind}`, 'import', null, undefined, { rows: rows.length, created: result.created });
        if (!b.commit) throw new RollbackWith(result); // preview never writes
        return result;
      });
    } catch (e) {
      if (e instanceof RollbackWith) return e.result;
      throw e;
    }
  }

  private async students(q: Q, a: AuthCtx, rows: Record<string, string>[], commit: boolean) {
    const errors: (FieldError & { row: number })[] = [];
    const duplicates: { row: number; message: string }[] = [];
    const seenGr = new Map<string, number>(), seenKid = new Map<string, number>();
    const sections = await q.many(
      `SELECT s.id, lower(c.name) AS class, lower(s.name) AS section, lower(cp.name) AS campus
         FROM section s JOIN school_class c ON c.id = s.class_id JOIN campus cp ON cp.id = c.campus_id
         JOIN academic_session se ON se.id = s.session_id AND se.is_active`);
    let created = 0;
    for (const [i, raw] of rows.entries()) {
      const rowNo = i + 2;
      const r = studentRow.safeParse(raw);
      if (!r.success) {
        for (const iss of r.error.issues) errors.push({ row: rowNo, field: String(iss.path[0]), code: 'INVALID_VALUE', message: iss.message });
        continue;
      }
      const v = r.data;
      const matches = sections.filter(s => s.class === v.class.toLowerCase() && s.section === v.section.toLowerCase() && (!v.campus || s.campus === v.campus.toLowerCase()));
      if (matches.length !== 1) {
        errors.push({ row: rowNo, field: 'section', code: 'NOT_FOUND', message: matches.length ? 'Several campuses have this class/section — fill the campus column' : `No section "${v.class}-${v.section}" in the active session` });
        continue;
      }
      if (v.gr_no) {
        if (seenGr.has(v.gr_no)) { errors.push({ row: rowNo, field: 'gr_no', code: 'DUPLICATE', message: `Same GR number as row ${seenGr.get(v.gr_no)}` }); continue; }
        seenGr.set(v.gr_no, rowNo);
        if (await q.one('SELECT 1 FROM student WHERE gr_no = $1', [v.gr_no])) { errors.push({ row: rowNo, field: 'gr_no', code: 'DUPLICATE', message: 'GR number already exists' }); continue; }
      }
      const kidKey = `${v.full_name.toLowerCase()}|${v.date_of_birth}`;
      if (seenKid.has(kidKey)) duplicates.push({ row: rowNo, message: `Same name and date of birth as row ${seenKid.get(kidKey)}` });
      seenKid.set(kidKey, rowNo);
      if (await q.one('SELECT gr_no FROM student WHERE lower(full_name) = lower($1) AND date_of_birth = $2', [v.full_name, v.date_of_birth])) {
        duplicates.push({ row: rowNo, message: 'A student with this name and date of birth already exists' });
      }
      if (commit && !errors.length) {
        await q.exec('SAVEPOINT import_row');
        try {
          await createStudentIn(q, this.messaging, actor(a), a.tenantId, {
            fullName: v.full_name, gender: v.gender, dateOfBirth: v.date_of_birth, sectionId: matches[0].id, rollNo: v.roll_no, grNo: v.gr_no,
            guardians: [{ fullName: v.guardian_name, relationship: v.guardian_relationship, mobile: v.guardian_mobile as string, email: v.guardian_email, consentSource: 'import' }],
          });
          await q.exec('RELEASE SAVEPOINT import_row');
          created++;
        } catch (e: any) {
          await q.exec('ROLLBACK TO SAVEPOINT import_row');
          errors.push(rowError(rowNo, e));
        }
      }
    }
    return { kind: 'students', rows: rows.length, valid: rows.length - new Set(errors.map(e => e.row)).size, errors, duplicates, created, committed: commit && !errors.length };
  }

  private async staffRows(q: Q, a: AuthCtx, rows: Record<string, string>[], commit: boolean) {
    const errors: (FieldError & { row: number })[] = [];
    const duplicates: { row: number; message: string }[] = [];
    const campuses = await q.many(`SELECT id, lower(name) AS name FROM campus WHERE archived_at IS NULL`);
    const seen = new Map<string, number>();
    let created = 0;
    for (const [i, raw] of rows.entries()) {
      const rowNo = i + 2;
      const r = staffRow.safeParse(raw);
      if (!r.success) {
        for (const iss of r.error.issues) errors.push({ row: rowNo, field: String(iss.path[0]), code: 'INVALID_VALUE', message: iss.message });
        continue;
      }
      const v = r.data;
      const campus = campuses.find(c => c.name === v.campus.toLowerCase());
      if (!campus) { errors.push({ row: rowNo, field: 'campus', code: 'NOT_FOUND', message: `No campus named "${v.campus}"` }); continue; }
      if (v.create_login && !v.email && !v.mobile) { errors.push({ row: rowNo, field: 'email', code: 'REQUIRED', message: 'Email or mobile is needed to create a login' }); continue; }
      const key = (v.email || v.mobile || v.full_name).toLowerCase();
      if (seen.has(key)) duplicates.push({ row: rowNo, message: `Same contact as row ${seen.get(key)}` });
      seen.set(key, rowNo);
      if (v.email || v.mobile) {
        const u = await q.one('SELECT full_name FROM app_user WHERE ($1::citext IS NOT NULL AND email = $1) OR ($2::text IS NOT NULL AND mobile = $2)', [v.email ?? null, v.mobile ?? null]);
        if (u) duplicates.push({ row: rowNo, message: `Email/mobile already used by ${u.full_name}` });
      }
      if (commit && !errors.length) {
        await q.exec('SAVEPOINT import_row');
        try {
          await this.staff.createIn(q, a, {
            campusId: campus.id, fullName: v.full_name, designation: v.designation, department: v.department, gender: v.gender,
            joiningDate: v.joining_date, cnicNo: v.cnic_no, email: v.email, mobile: v.mobile as string | undefined,
            createLogin: v.create_login, roles: v.role ? [v.role] : undefined,
          });
          await q.exec('RELEASE SAVEPOINT import_row');
          created++;
        } catch (e: any) {
          await q.exec('ROLLBACK TO SAVEPOINT import_row');
          errors.push(rowError(rowNo, e));
        }
      }
    }
    return { kind: 'staff', rows: rows.length, valid: rows.length - new Set(errors.map(e => e.row)).size, errors, duplicates, created, committed: commit && !errors.length };
  }

  private async openingBalances(q: Q, a: AuthCtx, rows: Record<string, string>[], commit: boolean) {
    const errors: (FieldError & { row: number })[] = [];
    const duplicates: { row: number; message: string }[] = [];
    const seen = new Map<string, number>();
    let created = 0, total = 0;
    const head = commit ? await ensureArrearsHead(q, a.tenantId) : null;
    for (const [i, raw] of rows.entries()) {
      const rowNo = i + 2;
      const r = balanceRow.safeParse(raw);
      if (!r.success) { for (const iss of r.error.issues) errors.push({ row: rowNo, field: String(iss.path[0]), code: 'INVALID_VALUE', message: iss.message }); continue; }
      const v = r.data;
      if (seen.has(v.gr_no)) { errors.push({ row: rowNo, field: 'gr_no', code: 'DUPLICATE', message: `Same GR number as row ${seen.get(v.gr_no)} — put one total per student` }); continue; }
      seen.set(v.gr_no, rowNo);
      const en = await q.one(`SELECT e.id FROM student s JOIN enrolment e ON e.student_id = s.id AND e.status = 'active' WHERE s.gr_no = $1`, [v.gr_no]);
      if (!en) { errors.push({ row: rowNo, field: 'gr_no', code: 'NOT_FOUND', message: `No active student with GR number ${v.gr_no}` }); continue; }
      if (await q.one(`SELECT 1 FROM invoice WHERE enrolment_id = $1 AND period_label = 'opening' AND status <> 'cancelled'`, [en.id])) {
        duplicates.push({ row: rowNo, message: `${v.gr_no} already has an opening-balance voucher (skipped)` });
        continue;
      }
      total += Number(v.amount);
      if (commit && !errors.length) {
        const no = `V-OPEN-${String(await nextCounter(q, a.tenantId, 'voucher:opening')).padStart(4, '0')}`;
        const ref = `9${String(Math.abs(crypto.createHash('sha1').update(a.tenantId).digest().readUInt32BE(0)) % 10000).padStart(4, '0')}${String(await nextCounter(q, a.tenantId, 'onebill')).padStart(10, '0')}`;
        const inv = await q.one(`INSERT INTO invoice (tenant_id, voucher_no, enrolment_id, period_label, issue_date, due_date, offline_ref, status)
                                 VALUES ($1,$2,$3,'opening',current_date,$4,$5, CASE WHEN $4::date < current_date THEN 'overdue' ELSE 'issued' END) RETURNING id`, [a.tenantId, no, en.id, v.due_date, ref]);
        await q.exec(`INSERT INTO invoice_item (tenant_id, invoice_id, fee_head_id, amount, description) VALUES ($1,$2,$3,$4,$5)`, [a.tenantId, inv.id, head, v.amount, v.description ?? 'Arrears from previous system']);
        created++;
      }
    }
    return { kind: 'opening_balances', rows: rows.length, valid: rows.length - new Set(errors.map(e => e.row)).size, errors, duplicates, created, total: total.toFixed(2), committed: commit && !errors.length };
  }
}

const balanceRow = z.object({
  gr_no: z.string().trim().min(1, 'Required'),
  amount: z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Amount like 12500 or 12500.50').refine(v => Number(v) > 0, 'Must be more than 0'),
  description: z.preprocess(blank, z.string().trim().max(120).optional()),
  due_date: zDate,
});

/**
 * Data migration (Phase 5): outstanding fees carried over from the school's previous
 * system become one "Arrears" voucher per student, payable online or at the bank like any other.
 */
async function ensureArrearsHead(q: Q, tenantId: string) {
  return (await q.one(`INSERT INTO fee_head (tenant_id, code, name, counts_for_hold) VALUES ($1,'ARREARS','Arrears (previous system)',true)
                        ON CONFLICT (tenant_id, code) DO UPDATE SET name = fee_head.name RETURNING id`, [tenantId])).id as string;
}

function rowError(row: number, e: any): FieldError & { row: number } {
  if (e?.constraint) return { row, field: 'row', code: 'DUPLICATE', message: `Conflicts with an existing record (${e.constraint})` };
  return { row, field: e?.errors?.[0]?.field ?? 'row', code: e?.code ?? 'ERROR', message: e?.detail ?? e?.message ?? 'Could not import this row' };
}

class RollbackWith extends Error {
  constructor(public readonly result: any) { super('rollback'); }
}
