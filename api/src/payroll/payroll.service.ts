import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { csv, tablePdf } from '../common/pdf';
import { decrypt, encrypt } from '../common/crypto';
import { todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

/** How a month's salary is worked out (Payroll → Settings). */
export interface PayrollSettings {
  perDayDivisor: number;          // daily rate = monthly gross / this (30 = calendar month, common in Pakistan)
  deductAbsence: boolean;         // absences without approved leave reduce pay
  halfDayAsHalf: boolean;         // a half day counts as half an unpaid day
}
export const DEFAULT_PAYROLL: PayrollSettings = { perDayDivisor: 30, deductAbsence: true, halfDayAsHalf: true };

export interface StructureInput {
  effectiveFrom: string; basic: number; lines: { headId: string; amount?: number | null; percent?: number | null }[];
  paymentMethod: 'bank' | 'cash' | 'cheque'; bankName?: string | null; accountTitle?: string | null; accountNo?: string | null; note?: string | null;
}

const DEFAULT_HEADS: [string, string, 'earning' | 'deduction', boolean, number][] = [
  ['BASIC', 'Basic pay', 'earning', true, 1], ['HOUSE_RENT', 'House rent allowance', 'earning', false, 10],
  ['CONVEYANCE', 'Conveyance allowance', 'earning', false, 11], ['MEDICAL', 'Medical allowance', 'earning', false, 12],
  ['BONUS', 'Bonus / arrears', 'earning', false, 30],
  ['ABSENCE', 'Unpaid absence', 'deduction', true, 60], ['EOBI', 'EOBI contribution', 'deduction', false, 61],
  ['PROVIDENT', 'Provident fund', 'deduction', false, 62], ['INCOME_TAX', 'Income tax', 'deduction', false, 63],
  ['ADVANCE', 'Advance recovery', 'deduction', true, 70], ['OTHER_DED', 'Other deduction', 'deduction', false, 80],
];

const r2 = (n: number) => Math.round(n * 100) / 100;
const rs = (n: number | string) => `Rs ${Math.round(Number(n)).toLocaleString('en-PK')}`;
const monthStart = (m: string) => `${m}-01`;
const daysIn = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
const monthEnd = (m: string) => `${m}-${String(daysIn(m)).padStart(2, '0')}`;
const monthLabel = (d: string) => new Date(String(d).slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * Payroll (SRS 15 Release 2 "payroll", separately approved): salary structures with history, advances, and a monthly
 * run prepared by one person and approved by another before it is paid. Staff see their own payslips once paid.
 */
@Injectable()
export class PayrollService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ settings and heads
  private async loadSettings(q: Q, tenantId: string): Promise<PayrollSettings> {
    const t = await q.one<{ settings: any }>('SELECT settings FROM tenant WHERE id = $1', [tenantId]);
    return { ...DEFAULT_PAYROLL, ...(t?.settings?.payroll ?? {}) };
  }
  settings(a: AuthCtx) { return this.db.tx(a.tenantId, q => this.loadSettings(q, a.tenantId)); }
  saveSettings(a: AuthCtx, b: PayrollSettings) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.loadSettings(q, a.tenantId);
      const next = { ...old, ...b };
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{payroll}', $2::jsonb) WHERE id = $1`, [a.tenantId, JSON.stringify(next)]);
      await audit(q, actor(a), 'payroll.settings_updated', 'tenant', a.tenantId, old, next);
      return next;
    });
  }

  /** Default pay heads are created the first time a school opens payroll. */
  private async ensureHeads(q: Q, tenantId: string) {
    const n = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM pay_head`))!.n;
    if (n) return;
    for (const [code, name, kind, system, sort] of DEFAULT_HEADS) {
      await q.exec(`INSERT INTO pay_head (tenant_id, code, name, kind, system, sort_order) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [tenantId, code, name, kind, system, sort]);
    }
  }
  private async head(q: Q, code: string) { return (await q.one<{ id: string; name: string }>(`SELECT id, name FROM pay_head WHERE code = $1`, [code]))!; }

  async heads(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureHeads(q, a.tenantId);
      return q.many(`SELECT id, code, name, kind, system, active, sort_order AS "sortOrder" FROM pay_head ORDER BY kind DESC, sort_order, name`);
    });
  }

  async addHead(a: AuthCtx, b: { code: string; name: string; kind: 'earning' | 'deduction' }) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureHeads(q, a.tenantId);
      if (await q.one(`SELECT 1 FROM pay_head WHERE code = $1`, [b.code])) throw Errors.field('code', 'A pay head with this code already exists');
      const h = (await q.one<{ id: string }>(`INSERT INTO pay_head (tenant_id, code, name, kind, sort_order) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [a.tenantId, b.code, b.name, b.kind, b.kind === 'earning' ? 20 : 75]))!;
      await audit(q, actor(a), 'payroll.head_added', 'pay_head', h.id, undefined, b);
      return { id: h.id };
    });
  }

  async updateHead(a: AuthCtx, id: string, b: { name?: string; active?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const h = await q.one(`SELECT * FROM pay_head WHERE id = $1`, [id]);
      if (!h) throw Errors.notFound('Pay head');
      if (h.system && b.active === false) throw Errors.conflict('Basic pay, unpaid absence and advance recovery are always used.');
      await q.exec(`UPDATE pay_head SET name = coalesce($2, name), active = coalesce($3, active) WHERE id = $1`, [id, b.name ?? null, b.active ?? null]);
      await audit(q, actor(a), 'payroll.head_updated', 'pay_head', id, { name: h.name, active: h.active }, b);
      return { id };
    });
  }

  // ================================================================ salary structures
  /** Structure in force on a date (latest effective_from on or before it). */
  private async structureOn(q: Q, staffId: string, date: string) {
    return q.one(`SELECT * FROM salary_structure WHERE staff_id = $1 AND effective_from <= $2 ORDER BY effective_from DESC LIMIT 1`, [staffId, date]);
  }

  private async lines(q: Q, structureId: string) {
    return q.many(
      `SELECT l.head_id AS "headId", h.code, h.name, h.kind, l.amount::float AS amount, l.percent::float AS percent
         FROM salary_structure_line l JOIN pay_head h ON h.id = l.head_id WHERE l.structure_id = $1 ORDER BY h.kind DESC, h.sort_order`, [structureId]);
  }

  /** Monthly amounts of a structure (before absences and part-month). */
  private totals(basic: number, lines: any[]) {
    const amt = (l: any) => r2(l.amount ?? (basic * l.percent) / 100);
    const earn = basic + lines.filter(l => l.kind === 'earning').reduce((n, l) => n + amt(l), 0);
    const ded = lines.filter(l => l.kind === 'deduction').reduce((n, l) => n + amt(l), 0);
    return { gross: r2(earn), deductions: r2(ded), net: r2(earn - ded) };
  }

  /** Staff with their current salary (for the "Staff salaries" list). */
  async staff(a: AuthCtx, f: { search?: string }) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureHeads(q, a.tenantId);
      const today = todayIn(a.timezone);
      const rows = await q.many(
        `SELECT st.id, st.employee_no AS "employeeNo", st.full_name AS name, st.designation, st.department, st.status, st.joining_date::text AS "joiningDate",
                ss.id AS "structureId", ss.basic::float AS basic, ss.effective_from::text AS "effectiveFrom", ss.payment_method AS "paymentMethod", ss.account_last4 AS "accountLast4",
                (SELECT count(*)::int FROM salary_advance ad WHERE ad.staff_id = st.id AND ad.status = 'active') AS advances
           FROM staff st
           LEFT JOIN LATERAL (SELECT * FROM salary_structure s WHERE s.staff_id = st.id AND s.effective_from <= $1 ORDER BY s.effective_from DESC LIMIT 1) ss ON true
          WHERE st.status <> 'left' AND ($2::text IS NULL OR st.full_name ILIKE '%' || $2 || '%' OR st.employee_no ILIKE '%' || $2 || '%')
          ORDER BY st.employee_no`, [today, f.search?.trim() || null]);
      for (const r of rows) {
        if (r.structureId) Object.assign(r, this.totals(r.basic, await this.lines(q, r.structureId)));
        delete r.structureId;
      }
      return rows;
    });
  }

  async staffSalary(a: AuthCtx, staffId: string) {
    return this.db.tx(a.tenantId, async q => {
      const st = await q.one(`SELECT id, employee_no AS "employeeNo", full_name AS name, designation, joining_date::text AS "joiningDate" FROM staff WHERE id = $1`, [staffId]);
      if (!st) throw Errors.notFound('Staff member');
      const history = await q.many(
        `SELECT s.id, s.effective_from::text AS "effectiveFrom", s.basic::float AS basic, s.payment_method AS "paymentMethod", s.bank_name AS "bankName",
                s.account_title AS "accountTitle", s.account_last4 AS "accountLast4", s.note, u.full_name AS "createdBy", s.created_at AS "createdAt"
           FROM salary_structure s JOIN app_user u ON u.id = s.created_by WHERE s.staff_id = $1 ORDER BY s.effective_from DESC`, [staffId]);
      for (const h of history) { h.lines = await this.lines(q, h.id); Object.assign(h, this.totals(h.basic, h.lines)); }
      const advances = await q.many(
        `SELECT id, amount::float AS amount, instalment::float AS instalment, recovered::float AS recovered, given_on::text AS "givenOn",
                to_char(start_month, 'YYYY-MM') AS "startMonth", reason, status FROM salary_advance WHERE staff_id = $1 ORDER BY given_on DESC`, [staffId]);
      return { ...st, history, advances };
    });
  }

  /** A change is a new structure from a date; earlier months keep the old one. Paid or approved months cannot be changed retroactively. */
  async setStructure(a: AuthCtx, staffId: string, b: StructureInput) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureHeads(q, a.tenantId);
      const st = await q.one(`SELECT id, status FROM staff WHERE id = $1`, [staffId]);
      if (!st) throw Errors.notFound('Staff member');
      const locked = await q.one<{ month: string }>(
        `SELECT to_char(month, 'YYYY-MM') AS month FROM payroll_run WHERE status IN ('approved','paid') AND month + interval '1 month' - interval '1 day' >= $1::date ORDER BY month DESC LIMIT 1`, [b.effectiveFrom]);
      if (locked) throw Errors.field('effectiveFrom', `Payroll for ${locked.month} is already approved; choose a date after it`);
      const heads = await q.many<{ id: string; kind: string; system: boolean; active: boolean }>(`SELECT id, kind, system, active FROM pay_head WHERE id = ANY($1)`, [b.lines.map(l => l.headId)]);
      if (heads.length !== new Set(b.lines.map(l => l.headId)).size || heads.some(h => h.system || !h.active)) throw Errors.field('lines', 'Choose active allowance or deduction heads');
      const prev = await this.structureOn(q, staffId, '9999-12-31');
      let accountNo: Buffer | null = null, last4: string | null = null;
      if (b.paymentMethod === 'bank') {
        const no = b.accountNo?.replace(/\s/g, '');
        if (no) { accountNo = encrypt(no); last4 = no.slice(-4); }
        else if (prev?.account_no) { accountNo = prev.account_no; last4 = prev.account_last4; }
        else throw Errors.field('accountNo', 'Enter the bank account number or IBAN', 'REQUIRED');
        if (!b.bankName?.trim()) throw Errors.field('bankName', 'Enter the bank name', 'REQUIRED');
      }
      if (await q.one(`SELECT 1 FROM salary_structure WHERE staff_id = $1 AND effective_from = $2`, [staffId, b.effectiveFrom])) {
        throw Errors.field('effectiveFrom', 'A salary already starts on this date; choose another date');
      }
      const s = (await q.one<{ id: string }>(
        `INSERT INTO salary_structure (tenant_id, staff_id, effective_from, basic, payment_method, bank_name, account_title, account_no, account_last4, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [a.tenantId, staffId, b.effectiveFrom, b.basic, b.paymentMethod, b.paymentMethod === 'bank' ? b.bankName?.trim() : null,
          b.paymentMethod === 'bank' ? (b.accountTitle?.trim() || null) : null, accountNo, last4, b.note ?? null, a.userId]))!;
      for (const l of b.lines) {
        await q.exec(`INSERT INTO salary_structure_line (tenant_id, structure_id, head_id, amount, percent) VALUES ($1,$2,$3,$4,$5)`,
          [a.tenantId, s.id, l.headId, l.percent ? null : (l.amount ?? 0), l.percent ?? null]);
      }
      await audit(q, actor(a), 'payroll.salary_set', 'salary_structure', s.id, prev ? { basic: prev.basic, from: prev.effective_from } : undefined,
        { staffId, effectiveFrom: b.effectiveFrom, basic: b.basic, lines: b.lines.length, paymentMethod: b.paymentMethod, accountChanged: !!b.accountNo });
      return { id: s.id };
    });
  }

  // ================================================================ advances
  async advances(a: AuthCtx, status?: string) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT ad.id, ad.staff_id AS "staffId", st.full_name AS staff, st.employee_no AS "employeeNo", ad.amount::float AS amount, ad.instalment::float AS instalment,
              ad.recovered::float AS recovered, ad.given_on::text AS "givenOn", to_char(ad.start_month, 'YYYY-MM') AS "startMonth", ad.reason, ad.status
         FROM salary_advance ad JOIN staff st ON st.id = ad.staff_id WHERE ($1::text IS NULL OR ad.status = $1) ORDER BY ad.given_on DESC LIMIT 300`, [status ?? null]));
  }

  async addAdvance(a: AuthCtx, b: { staffId: string; amount: number; instalment: number; givenOn: string; startMonth: string; reason: string }) {
    if (b.instalment > b.amount) throw Errors.field('instalment', 'The instalment cannot be more than the advance');
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one(`SELECT 1 FROM staff WHERE id = $1 AND status <> 'left'`, [b.staffId]))) throw Errors.notFound('Staff member');
      const locked = await q.one(`SELECT 1 FROM payroll_run WHERE status IN ('approved','paid') AND month >= $1::date`, [monthStart(b.startMonth)]);
      if (locked) throw Errors.field('startMonth', 'Payroll for this month is already approved; start recovery from a later month');
      const ad = (await q.one<{ id: string }>(
        `INSERT INTO salary_advance (tenant_id, staff_id, amount, instalment, given_on, start_month, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, b.staffId, b.amount, b.instalment, b.givenOn, monthStart(b.startMonth), b.reason, a.userId]))!;
      await audit(q, actor(a), 'payroll.advance_given', 'salary_advance', ad.id, undefined, b);
      return { id: ad.id, months: Math.ceil(b.amount / b.instalment) };
    });
  }

  async cancelAdvance(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const ad = await q.one(`SELECT * FROM salary_advance WHERE id = $1 FOR UPDATE`, [id]);
      if (!ad) throw Errors.notFound('Advance');
      if (ad.status !== 'active') throw Errors.conflict('Only an advance still being recovered can be cancelled.');
      await q.exec(`UPDATE salary_advance SET status = 'cancelled' WHERE id = $1`, [id]);
      await audit(q, actor(a), 'payroll.advance_cancelled', 'salary_advance', id, { recovered: ad.recovered }, { reason });
      return { id, status: 'cancelled' };
    });
  }

  // ================================================================ runs
  async runs(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT r.id, to_char(r.month, 'YYYY-MM') AS month, r.status, r.payment_date::text AS "paymentDate", pu.full_name AS "preparedBy", au.full_name AS "approvedBy",
              (SELECT count(*)::int FROM payslip p WHERE p.run_id = r.id) AS staff,
              (SELECT coalesce(sum(p.gross), 0)::float FROM payslip p WHERE p.run_id = r.id) AS gross,
              (SELECT coalesce(sum(p.net), 0)::float FROM payslip p WHERE p.run_id = r.id) AS net
         FROM payroll_run r JOIN app_user pu ON pu.id = r.prepared_by LEFT JOIN app_user au ON au.id = r.approved_by
        ORDER BY r.month DESC, r.prepared_at DESC LIMIT 60`));
  }

  private async run(q: Q, id: string, lock = false) {
    const r = await q.one(`SELECT *, to_char(month, 'YYYY-MM') AS ym FROM payroll_run WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
    if (!r) throw Errors.notFound('Payroll');
    return r;
  }

  async createRun(a: AuthCtx, month: string) {
    if (month > todayIn(a.timezone).slice(0, 7)) throw Errors.field('month', 'Payroll can be prepared for this month or an earlier one');
    return this.db.tx(a.tenantId, async q => {
      await this.ensureHeads(q, a.tenantId);
      if (await q.one(`SELECT 1 FROM payroll_run WHERE month = $1 AND status <> 'cancelled'`, [monthStart(month)])) {
        throw new ApiError(409, 'PAYROLL_EXISTS', 'Payroll exists', `Payroll for ${monthLabel(monthStart(month))} has already been prepared.`);
      }
      const run = (await q.one<{ id: string }>(`INSERT INTO payroll_run (tenant_id, month, prepared_by) VALUES ($1,$2,$3) RETURNING id`, [a.tenantId, monthStart(month), a.userId]))!;
      const r = await this.compute(q, a, run.id, month);
      await audit(q, actor(a), 'payroll.prepared', 'payroll_run', run.id, undefined, { month, ...r });
      return { id: run.id, ...r };
    });
  }

  async recalculate(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const run = await this.run(q, id, true);
      if (run.status !== 'draft') throw new ApiError(409, 'PAYROLL_LOCKED', 'Payroll locked', 'Only a draft payroll can be recalculated. Reopen it first.');
      const r = await this.compute(q, a, id, run.ym);
      await q.exec(`UPDATE payroll_run SET prepared_by = $2, prepared_at = now(), updated_at = now() WHERE id = $1`, [id, a.userId]);
      await audit(q, actor(a), 'payroll.recalculated', 'payroll_run', id, undefined, r);
      return { id, ...r };
    });
  }

  /**
   * (Re)works out every payslip of a draft run. Manual adjustments are kept; everything else comes from the salary structure
   * in force at the month's end, unpaid absences in staff attendance, part-month for new joiners and advance instalments.
   */
  private async compute(q: Q, a: AuthCtx, runId: string, month: string) {
    const s = await this.loadSettings(q, a.tenantId);
    const from = monthStart(month), to = monthEnd(month), dim = daysIn(month);
    const basicHead = await this.head(q, 'BASIC'), absenceHead = await this.head(q, 'ABSENCE'), advanceHead = await this.head(q, 'ADVANCE');
    await q.exec(`DELETE FROM payslip_line WHERE payslip_id IN (SELECT id FROM payslip WHERE run_id = $1) AND source <> 'adjustment'`, [runId]);
    const staff = await q.many(
      `SELECT st.id, st.employee_no, st.full_name, st.joining_date::text AS joining FROM staff st
        WHERE st.status <> 'left' AND (st.joining_date IS NULL OR st.joining_date <= $1) ORDER BY st.employee_no`, [to]);
    const missing: string[] = [];
    const processed: string[] = [];
    let seq = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM payslip WHERE run_id = $1`, [runId]))!.n;
    for (const st of staff) {
      const ss = await this.structureOn(q, st.id, to);
      if (!ss) { missing.push(st.full_name); continue; }
      processed.push(st.id);
      const lines = await this.lines(q, ss.id);
      const start = st.joining && st.joining > from ? st.joining : from;
      const payable = dim - (Number(start.slice(8, 10)) - 1);
      const factor = payable / dim;
      let slip = await q.one(`SELECT id FROM payslip WHERE run_id = $1 AND staff_id = $2`, [runId, st.id]);
      if (!slip) {
        slip = await q.one(
          `INSERT INTO payslip (tenant_id, run_id, staff_id, structure_id, slip_no, days_in_month, days_payable, payment_method, account_last4)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [a.tenantId, runId, st.id, ss.id, `PAY-${month.replace('-', '')}-${String(++seq).padStart(4, '0')}`, dim, payable, ss.payment_method, ss.account_last4]);
      }
      const add = (headId: string, kind: string, amount: number, source: string, note: string | null = null, advanceId: string | null = null) =>
        amount > 0 ? q.exec(`INSERT INTO payslip_line (tenant_id, payslip_id, head_id, kind, amount, source, note, advance_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [a.tenantId, slip.id, headId, kind, r2(amount), source, note, advanceId]) : Promise.resolve(0);
      // Earnings (part-month for new joiners)
      const basic = Number(ss.basic);
      await add(basicHead.id, 'earning', basic * factor, 'structure', factor < 1 ? `${payable} of ${dim} days` : null);
      let monthlyGross = basic;
      for (const l of lines) {
        const amt = r2(l.amount ?? (basic * l.percent) / 100);
        if (l.kind === 'earning') { monthlyGross += amt; await add(l.headId, 'earning', amt * factor, 'structure', l.percent ? `${l.percent}% of basic` : null); }
        else await add(l.headId, 'deduction', amt, 'structure', l.percent ? `${l.percent}% of basic` : null);
      }
      // Unpaid absences (absent without approved leave; approved leave is recorded as 'leave')
      let unpaid = 0;
      if (s.deductAbsence) {
        const att = (await q.one<{ absent: number; half: number }>(
          `SELECT count(*) FILTER (WHERE status = 'absent')::int AS absent, count(*) FILTER (WHERE status = 'half_day')::int AS half
             FROM staff_attendance WHERE staff_id = $1 AND on_date BETWEEN $2 AND $3`, [st.id, start, to]))!;
        unpaid = att.absent + (s.halfDayAsHalf ? att.half * 0.5 : 0);
        if (unpaid) await add(absenceHead.id, 'deduction', (monthlyGross / s.perDayDivisor) * unpaid, 'absence', `${unpaid} day(s) at ${rs(monthlyGross / s.perDayDivisor)} a day`);
      }
      // Advance instalments
      const adv = await q.many(`SELECT id, amount, instalment, recovered FROM salary_advance WHERE staff_id = $1 AND status = 'active' AND start_month <= $2 ORDER BY given_on`, [st.id, from]);
      for (const ad of adv) {
        const left = Number(ad.amount) - Number(ad.recovered);
        await add(advanceHead.id, 'deduction', Math.min(Number(ad.instalment), left), 'advance', `Balance before this month ${rs(left)}`, ad.id);
      }
      await q.exec(`UPDATE payslip SET structure_id = $2, days_payable = $3, unpaid_days = $4, payment_method = $5, account_last4 = $6 WHERE id = $1`,
        [slip.id, ss.id, payable, unpaid, ss.payment_method, ss.account_last4]);
      await this.totalSlip(q, slip.id);
    }
    // Staff who no longer qualify (left since the draft was made) drop out of the draft
    const gone = await q.many<{ id: string }>(`SELECT id FROM payslip WHERE run_id = $1 AND NOT (staff_id = ANY($2))`, [runId, processed]);
    for (const g of gone) {
      await q.exec(`DELETE FROM payslip_line WHERE payslip_id = $1`, [g.id]);
      await q.exec(`DELETE FROM payslip WHERE id = $1`, [g.id]);
    }
    const totals = (await q.one(`SELECT count(*)::int AS staff, coalesce(sum(net), 0)::float AS net, count(*) FILTER (WHERE net < 0)::int AS negative FROM payslip WHERE run_id = $1`, [runId]))!;
    return { ...totals, missing };
  }

  private async totalSlip(q: Q, slipId: string) {
    await q.exec(
      `UPDATE payslip p SET gross = t.e, deductions = t.d, net = t.e - t.d
         FROM (SELECT coalesce(sum(amount) FILTER (WHERE kind = 'earning'), 0) AS e, coalesce(sum(amount) FILTER (WHERE kind = 'deduction'), 0) AS d
                 FROM payslip_line WHERE payslip_id = $1) t WHERE p.id = $1`, [slipId]);
  }

  async getRun(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id);
      const slips = await q.many(
        `SELECT p.id, p.slip_no AS "slipNo", st.employee_no AS "employeeNo", st.full_name AS name, st.designation, p.gross::float AS gross,
                p.deductions::float AS deductions, p.net::float AS net, p.unpaid_days::float AS "unpaidDays", p.days_payable::float AS "daysPayable",
                p.days_in_month AS "daysInMonth", p.payment_method AS "paymentMethod", p.account_last4 AS "accountLast4",
                EXISTS (SELECT 1 FROM payslip_line l WHERE l.payslip_id = p.id AND l.source = 'adjustment') AS adjusted
           FROM payslip p JOIN staff st ON st.id = p.staff_id WHERE p.run_id = $1 ORDER BY st.employee_no`, [id]);
      const withSalary = new Set((await q.many<{ staff_id: string }>(`SELECT staff_id FROM payslip WHERE run_id = $1`, [id])).map(x => x.staff_id));
      const missing = r.status === 'draft' ? (await q.many<{ id: string; name: string }>(
        `SELECT st.id, st.full_name AS name FROM staff st WHERE st.status <> 'left' AND (st.joining_date IS NULL OR st.joining_date <= $1)
            AND NOT EXISTS (SELECT 1 FROM salary_structure s WHERE s.staff_id = st.id AND s.effective_from <= $1) ORDER BY st.full_name`, [monthEnd(r.ym)]))
        .filter(m => !withSalary.has(m.id)) : [];
      const users = await q.one(`SELECT (SELECT full_name FROM app_user WHERE id = $1) AS prepared, (SELECT full_name FROM app_user WHERE id = $2) AS approved,
                                        (SELECT full_name FROM app_user WHERE id = $3) AS paid`, [r.prepared_by, r.approved_by, r.paid_by]);
      const sum = (k: string) => r2(slips.reduce((n: number, s: any) => n + s[k], 0));
      const byMethod = ['bank', 'cash', 'cheque'].map(m => ({ method: m, staff: slips.filter((s: any) => s.paymentMethod === m).length,
        net: r2(slips.filter((s: any) => s.paymentMethod === m).reduce((n: number, s: any) => n + s.net, 0)) })).filter(x => x.staff);
      return {
        id, month: r.ym, label: monthLabel(r.month), status: r.status, note: r.note, paymentDate: r.payment_date, paymentRef: r.payment_ref,
        preparedBy: users.prepared, preparedAt: r.prepared_at, approvedBy: users.approved, approvedAt: r.approved_at, paidBy: users.paid, paidAt: r.paid_at,
        mine: r.prepared_by === a.userId, totals: { staff: slips.length, gross: sum('gross'), deductions: sum('deductions'), net: sum('net') }, byMethod,
        slips, missing, negative: slips.filter((s: any) => s.net < 0).map((s: any) => s.name),
      };
    });
  }

  private async slipRow(q: Q, a: AuthCtx, slipId: string, own = false) {
    const p = await q.one(
      `SELECT p.*, r.status AS run_status, r.month, to_char(r.month, 'YYYY-MM') AS ym, r.payment_date, st.full_name, st.employee_no, st.designation, st.department,
              st.user_id, ss.bank_name, ss.account_title
         FROM payslip p JOIN payroll_run r ON r.id = p.run_id JOIN staff st ON st.id = p.staff_id JOIN salary_structure ss ON ss.id = p.structure_id WHERE p.id = $1`, [slipId]);
    if (!p) throw Errors.notFound('Payslip');
    const manager = !!(a.perms['payroll.manage'] || a.perms['payroll.approve']);
    if (own || !manager) {
      if (p.staff_id !== a.staffId || p.run_status !== 'paid') throw Errors.notFound('Payslip');
    }
    return p;
  }

  async slip(a: AuthCtx, slipId: string) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.slipRow(q, a, slipId);
      const lines = await q.many(
        `SELECT l.id, h.code, h.name, l.kind, l.amount::float AS amount, l.source, l.note, u.full_name AS "addedBy"
           FROM payslip_line l JOIN pay_head h ON h.id = l.head_id LEFT JOIN app_user u ON u.id = l.created_by
          WHERE l.payslip_id = $1 ORDER BY l.kind DESC, h.sort_order, l.source`, [slipId]);
      return {
        id: p.id, slipNo: p.slip_no, month: p.ym, label: monthLabel(p.month), runStatus: p.run_status, paymentDate: p.payment_date,
        employeeNo: p.employee_no, name: p.full_name, designation: p.designation, department: p.department,
        daysInMonth: p.days_in_month, daysPayable: Number(p.days_payable), unpaidDays: Number(p.unpaid_days),
        gross: Number(p.gross), deductions: Number(p.deductions), net: Number(p.net),
        paymentMethod: p.payment_method, bankName: p.bank_name, accountLast4: p.account_last4, lines,
      };
    });
  }

  /** A one-off bonus, arrears or deduction on a draft payslip, with a note. */
  async addAdjustment(a: AuthCtx, slipId: string, b: { headId: string; amount: number; note: string }) {
    return this.db.tx(a.tenantId, async q => {
      const p = await this.slipRow(q, a, slipId);
      if (p.run_status !== 'draft') throw new ApiError(409, 'PAYROLL_LOCKED', 'Payroll locked', 'Adjustments can only be made while the payroll is a draft.');
      const h = await q.one(`SELECT id, kind, system, active FROM pay_head WHERE id = $1`, [b.headId]);
      if (!h || h.system || !h.active) throw Errors.field('headId', 'Choose an allowance or deduction head');
      await q.exec(`INSERT INTO payslip_line (tenant_id, payslip_id, head_id, kind, amount, source, note, created_by) VALUES ($1,$2,$3,$4,$5,'adjustment',$6,$7)`,
        [a.tenantId, slipId, b.headId, h.kind, b.amount, b.note, a.userId]);
      await this.totalSlip(q, slipId);
      await audit(q, actor(a), 'payroll.adjusted', 'payslip', slipId, undefined, b);
      return { id: slipId };
    });
  }

  async removeAdjustment(a: AuthCtx, lineId: string) {
    return this.db.tx(a.tenantId, async q => {
      const l = await q.one(`SELECT l.*, r.status FROM payslip_line l JOIN payslip p ON p.id = l.payslip_id JOIN payroll_run r ON r.id = p.run_id WHERE l.id = $1`, [lineId]);
      if (!l || l.source !== 'adjustment') throw Errors.notFound('Adjustment');
      if (l.status !== 'draft') throw new ApiError(409, 'PAYROLL_LOCKED', 'Payroll locked', 'Adjustments can only be removed while the payroll is a draft.');
      await q.exec(`DELETE FROM payslip_line WHERE id = $1`, [lineId]);
      await this.totalSlip(q, l.payslip_id);
      await audit(q, actor(a), 'payroll.adjustment_removed', 'payslip', l.payslip_id, { amount: l.amount, note: l.note }, undefined);
      return { id: l.payslip_id };
    });
  }

  /** Maker-checker: someone other than the person who prepared (or last recalculated) it approves. */
  async approve(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id, true);
      if (r.status !== 'draft') throw new ApiError(409, 'PAYROLL_LOCKED', 'Not a draft', 'Only a draft payroll can be approved.');
      if (r.prepared_by === a.userId) throw Errors.forbidden('Someone other than the person who prepared this payroll must approve it.');
      const n = (await q.one<{ n: number; neg: number }>(`SELECT count(*)::int AS n, count(*) FILTER (WHERE net < 0)::int AS neg FROM payslip WHERE run_id = $1`, [id]))!;
      if (!n.n) throw Errors.conflict('This payroll has no payslips.');
      if (n.neg) throw Errors.conflict(`${n.neg} payslip(s) have a negative net pay. Fix the deductions first.`);
      await q.exec(`UPDATE payroll_run SET status = 'approved', approved_by = $2, approved_at = now(), updated_at = now() WHERE id = $1`, [id, a.userId]);
      const preparer = await q.one<{ id: string }>(`SELECT id FROM app_user WHERE id = $1`, [r.prepared_by]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'PAYROLL_DECISION', dedupeKey: `payroll:${id}:approved:${Date.now()}`, toUsers: preparer ? [preparer.id] : [], link: `/payroll/${id}`,
        title: `Payroll approved: ${monthLabel(r.month)}`, body: 'The payroll is approved and can be paid.',
      });
      await audit(q, actor(a), 'payroll.approved', 'payroll_run', id, { status: 'draft' }, { status: 'approved' });
      return { id, status: 'approved' };
    });
  }

  async reopen(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id, true);
      if (r.status !== 'approved') throw new ApiError(409, 'PAYROLL_LOCKED', 'Cannot reopen', 'Only an approved payroll that is not yet paid can be reopened.');
      await q.exec(`UPDATE payroll_run SET status = 'draft', approved_by = NULL, approved_at = NULL, note = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'PAYROLL_DECISION', dedupeKey: `payroll:${id}:reopened:${Date.now()}`, toUsers: [r.prepared_by], link: `/payroll/${id}`,
        title: `Payroll sent back: ${monthLabel(r.month)}`, body: reason,
      });
      await audit(q, actor(a), 'payroll.reopened', 'payroll_run', id, { status: 'approved' }, { status: 'draft', reason });
      return { id, status: 'draft' };
    });
  }

  async submitForApproval(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id);
      if (r.status !== 'draft') throw new ApiError(409, 'PAYROLL_LOCKED', 'Not a draft', 'Only a draft payroll can be sent for approval.');
      const approvers = (await q.many<{ user_id: string }>(
        `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role ro ON ro.id = ur.role_id JOIN role_permission rp ON rp.role_id = ro.id AND rp.permission_code = 'payroll.approve'
           JOIN app_user u ON u.id = ur.user_id AND u.status = 'active' WHERE ur.valid_to IS NULL AND ur.user_id <> $1`, [a.userId])).map(x => x.user_id);
      await this.notifications.notify(q, a.tenantId, {
        event: 'PAYROLL_TO_APPROVE', dedupeKey: `payroll:${id}:submit:${Date.now()}`, toUsers: approvers, link: `/payroll/${id}`,
        title: `Payroll to approve: ${monthLabel(r.month)}`, body: 'Please check and approve this month\'s payroll.',
      });
      return { id, told: approvers.length };
    });
  }

  /** Marks the approved payroll paid: advances are recovered and staff can see their payslips. */
  async pay(a: AuthCtx, id: string, b: { paymentDate: string; reference?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id, true);
      if (r.status !== 'approved') throw new ApiError(409, 'PAYROLL_LOCKED', 'Not approved', 'Only an approved payroll can be marked paid.');
      for (const l of await q.many(`SELECT l.advance_id, l.amount FROM payslip_line l JOIN payslip p ON p.id = l.payslip_id WHERE p.run_id = $1 AND l.advance_id IS NOT NULL`, [id])) {
        await q.exec(`UPDATE salary_advance SET recovered = least(amount, recovered + $2), status = CASE WHEN recovered + $2 >= amount THEN 'recovered' ELSE status END WHERE id = $1`,
          [l.advance_id, l.amount]);
      }
      await q.exec(`UPDATE payroll_run SET status = 'paid', paid_by = $2, paid_at = now(), payment_date = $3, payment_ref = $4, updated_at = now() WHERE id = $1`,
        [id, a.userId, b.paymentDate, b.reference ?? null]);
      const users = (await q.many<{ user_id: string }>(`SELECT st.user_id FROM payslip p JOIN staff st ON st.id = p.staff_id WHERE p.run_id = $1 AND st.user_id IS NOT NULL`, [id])).map(x => x.user_id);
      await this.notifications.notify(q, a.tenantId, {
        event: 'PAYSLIP_READY', dedupeKey: `payroll:${id}:paid`, toUsers: users, link: '/payslips',
        title: `Payslip for ${monthLabel(r.month)}`, body: 'Your salary has been paid. Your payslip is in the portal.',
      });
      await audit(q, actor(a), 'payroll.paid', 'payroll_run', id, { status: 'approved' }, b);
      return { id, status: 'paid', staff: users.length };
    });
  }

  async cancelRun(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id, true);
      if (r.status !== 'draft') throw new ApiError(409, 'PAYROLL_LOCKED', 'Cannot cancel', 'Only a draft payroll can be cancelled.');
      await q.exec(`UPDATE payroll_run SET status = 'cancelled', note = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      await audit(q, actor(a), 'payroll.cancelled', 'payroll_run', id, { status: 'draft' }, { reason });
      return { id, status: 'cancelled' };
    });
  }

  // ================================================================ exports and staff view
  /** Bank transfer sheet with full account numbers (decrypted; download is audited). */
  async bankSheet(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id);
      if (r.status === 'draft' || r.status === 'cancelled') throw new ApiError(409, 'PAYROLL_LOCKED', 'Not approved', 'The bank sheet is available once the payroll is approved.');
      const rows = await q.many(
        `SELECT st.employee_no, st.full_name, ss.account_title, ss.bank_name, ss.account_no, p.net FROM payslip p JOIN staff st ON st.id = p.staff_id
           JOIN salary_structure ss ON ss.id = p.structure_id WHERE p.run_id = $1 AND p.payment_method = 'bank' AND p.net > 0 ORDER BY st.employee_no`, [id]);
      await audit(q, actor(a), 'payroll.bank_sheet', 'payroll_run', id, undefined, { rows: rows.length });
      return csv(['Employee no', 'Name', 'Account title', 'Bank', 'Account no / IBAN', 'Amount (Rs)', 'Narration'],
        rows.map(x => [x.employee_no, x.full_name, x.account_title ?? x.full_name, x.bank_name, decrypt(x.account_no), Number(x.net).toFixed(2), `Salary ${monthLabel(r.month)}`]));
    });
  }

  async register(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.run(q, id);
      const heads = await q.many(`SELECT DISTINCT h.id, h.name, h.kind, h.sort_order FROM payslip_line l JOIN pay_head h ON h.id = l.head_id JOIN payslip p ON p.id = l.payslip_id
                                   WHERE p.run_id = $1 ORDER BY h.kind DESC, h.sort_order`, [id]);
      const slips = await q.many(`SELECT p.id, p.slip_no, st.employee_no, st.full_name, st.designation, p.unpaid_days, p.gross, p.deductions, p.net, p.payment_method
                                    FROM payslip p JOIN staff st ON st.id = p.staff_id WHERE p.run_id = $1 ORDER BY st.employee_no`, [id]);
      const lines = await q.many(`SELECT l.payslip_id, l.head_id, sum(l.amount)::float AS amount FROM payslip_line l JOIN payslip p ON p.id = l.payslip_id WHERE p.run_id = $1 GROUP BY 1, 2`, [id]);
      const at = (s: string, h: string) => lines.find(l => l.payslip_id === s && l.head_id === h)?.amount ?? '';
      await audit(q, actor(a), 'payroll.register', 'payroll_run', id, undefined, { month: r.ym });
      return csv(['Slip no', 'Employee no', 'Name', 'Designation', 'Unpaid days', ...heads.map(h => h.name), 'Gross', 'Deductions', 'Net', 'Paid by'],
        slips.map(s => [s.slip_no, s.employee_no, s.full_name, s.designation, Number(s.unpaid_days), ...heads.map(h => at(s.id, h.id)), Number(s.gross), Number(s.deductions), Number(s.net), s.payment_method]));
    });
  }

  async slipPdf(a: AuthCtx, slipId: string) {
    const d = await this.slip(a, slipId);
    const school = await this.db.tx(a.tenantId, q => q.one<{ name: string }>(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    const earn = d.lines.filter((l: any) => l.kind === 'earning'), ded = d.lines.filter((l: any) => l.kind === 'deduction');
    const rows: (string | number)[][] = [];
    for (let i = 0; i < Math.max(earn.length, ded.length); i++) {
      const e = earn[i], x = ded[i];
      rows.push([e ? e.name + (e.note ? ` (${e.note})` : '') : '', e ? rs(e.amount) : '', x ? x.name + (x.note ? ` (${x.note})` : '') : '', x ? rs(x.amount) : '']);
    }
    rows.push(['Total earnings', rs(d.gross), 'Total deductions', rs(d.deductions)]);
    return tablePdf({
      school: school!.name, title: `Payslip — ${d.label}`,
      subtitle: `${d.name} · ${d.employeeNo} · ${d.designation}${d.department ? ` · ${d.department}` : ''} · ${d.slipNo}`,
      columns: [{ label: 'Earnings', width: 3.2 }, { label: 'Rs', width: 1.3, align: 'right' }, { label: 'Deductions', width: 3.2 }, { label: 'Rs', width: 1.3, align: 'right' }],
      rows,
      footnote: `Net pay ${rs(d.net)} · Days payable ${d.daysPayable} of ${d.daysInMonth}${d.unpaidDays ? ` · Unpaid days ${d.unpaidDays}` : ''} · Paid by ${d.paymentMethod}`
        + `${d.paymentMethod === 'bank' && d.accountLast4 ? ` to ${d.bankName ?? 'bank'} account ending ${d.accountLast4}` : ''}${d.paymentDate ? ` on ${d.paymentDate}` : ''}. Computer-generated payslip.`,
    });
  }

  /** Staff: own payslips of paid months. */
  async mine(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT p.id, p.slip_no AS "slipNo", to_char(r.month, 'YYYY-MM') AS month, r.payment_date::text AS "paymentDate", p.gross::float AS gross,
              p.deductions::float AS deductions, p.net::float AS net, p.payment_method AS "paymentMethod"
         FROM payslip p JOIN payroll_run r ON r.id = p.run_id WHERE p.staff_id = $1 AND r.status = 'paid' ORDER BY r.month DESC LIMIT 36`, [a.staffId ?? '00000000-0000-0000-0000-000000000000']));
  }

  async dashboardTiles(q: Q, a: AuthCtx, today: string) {
    const out: any[] = [];
    if (a.perms['payroll.approve']) {
      const n = (await q.one<{ n: number; id: string | null }>(`SELECT count(*)::int AS n, min(id::text) AS id FROM payroll_run WHERE status = 'draft' AND prepared_by <> $1`, [a.userId]))!;
      if (n.n) out.push({ key: 'payrollApprove', label: 'Payroll to approve', value: n.n, link: n.n === 1 ? `/payroll/${n.id}` : '/payroll' });
    }
    if (a.perms['payroll.manage']) {
      const m = today.slice(0, 7);
      const r = await q.one<{ id: string; status: string }>(`SELECT id, status FROM payroll_run WHERE month = $1 AND status <> 'cancelled'`, [monthStart(m)]);
      out.push({ key: 'payroll', label: `Payroll ${monthLabel(monthStart(m))}`, value: r ? r.status : 'not prepared', link: r ? `/payroll/${r.id}` : '/payroll' });
    }
    return out;
  }
}

