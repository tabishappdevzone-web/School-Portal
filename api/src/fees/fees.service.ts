import { Injectable, Logger } from '@nestjs/common';
import crypto from 'node:crypto';
import PDFDocument from 'pdfkit';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { decrypt, encrypt } from '../common/crypto';
import { addDays, assertStudent, isWorkingDay } from '../common/academic-scope';
import { csv, tablePdf } from '../common/pdf';
import { idempotent, nextCounter, todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';
import { releaseHoldsIfCleared } from '../results/hold';
import { createCheckout, GatewayConfig, ProviderEvent, sandboxEvent, verifySandboxLink, verifyWebhook } from './gateways';
import { transportCharge } from '../transport/transport.service';

export const cents = (v: unknown) => Math.round(Number(v ?? 0) * 100);
export const money = (c: number) => (c / 100).toFixed(2);
const fmtRs = (c: number) => `Rs ${(c / 100).toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

export const DEFAULT_FEE_SETTINGS = {
  // FR-FEE-04: late fine; SRS leaves values to the school — demo default Rs 300 once the due date passes.
  fine: { graceDays: 0, fixed: 300, perDay: 0, max: 300 },
  // FR-FEE-09 / SRS 1.8 reminder schedule
  reminders: { enabled: true, daysBefore: [7, 1], onDueDate: true, everyDaysAfter: 3, maxAfter: 6 },
  bank: { name: 'Bank Alfalah', accountTitle: 'School Fee Collection', accountNo: '0000-0000000000' },
};

type InvoiceRow = { id: string; voucher_no: string; enrolment_id: string; due_date: string; status: string; billed: string; paid: string; adjusted: string };

@Injectable()
export class FeesService {
  private readonly log = new Logger('Fees');
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------ settings
  async settings(q: Q, tenantId: string) {
    const t = await q.one(`SELECT settings FROM tenant WHERE id = $1`, [tenantId]);
    const f = t.settings?.fees ?? {};
    return {
      fine: { ...DEFAULT_FEE_SETTINGS.fine, ...f.fine }, reminders: { ...DEFAULT_FEE_SETTINGS.reminders, ...f.reminders },
      bank: { ...DEFAULT_FEE_SETTINGS.bank, ...f.bank },
      resultHold: { enabled: t.settings?.resultHold?.enabled !== false, graceDays: Number(t.settings?.resultHold?.graceDays ?? 7), minAmount: Number(t.settings?.resultHold?.minAmount ?? 0) },
      accounts: t.settings?.accounts ?? {},
    };
  }

  getSettings(a: AuthCtx) { return this.db.tx(a.tenantId, q => this.settings(q, a.tenantId)); }

  async putSettings(a: AuthCtx, b: { fine?: any; reminders?: any; bank?: any; resultHold?: any }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.settings(q, a.tenantId);
      const fees = { fine: { ...old.fine, ...b.fine }, reminders: { ...old.reminders, ...b.reminders }, bank: { ...old.bank, ...b.bank } };
      const resultHold = { ...old.resultHold, ...b.resultHold };
      await q.exec(`UPDATE tenant SET settings = settings || jsonb_build_object('fees', $2::jsonb, 'resultHold', $3::jsonb), updated_at = now() WHERE id = $1`,
        [a.tenantId, JSON.stringify(fees), JSON.stringify(resultHold)]);
      // FR-HOLD-02: changes audited
      await audit(q, actor(a), 'fees.settings_changed', 'tenant', a.tenantId, { fine: old.fine, resultHold: old.resultHold }, { fine: fees.fine, resultHold });
      return this.settings(q, a.tenantId);
    });
  }

  // ------------------------------------------------------------- gateway
  async gateway(q: Q, tenantId: string): Promise<GatewayConfig> {
    const g = await q.one(`SELECT provider, provider_name, public_config, secret FROM payment_gateway_config WHERE tenant_id = $1`, [tenantId]);
    if (!g) return { provider: 'sandbox', publicConfig: {}, secret: {} };
    return { provider: g.provider, providerName: g.provider_name, publicConfig: g.public_config, secret: g.secret ? JSON.parse(decrypt(g.secret)!) : {} };
  }

  async getGateway(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const g = await this.gateway(q, a.tenantId);
      // Secrets are never returned — only whether each one is set.
      return { provider: g.provider, providerName: g.providerName ?? null, publicConfig: g.publicConfig,
        secretsSet: Object.fromEntries(Object.entries(g.secret).map(([k, v]) => [k, !!v])),
        webhookUrl: `${config.publicWebUrl}/api/v1/webhooks/payments/${g.provider}` };
    });
  }

  async putGateway(a: AuthCtx, b: { provider: 'sandbox' | 'stripe' | 'local_gateway'; providerName?: string | null; publicConfig?: Record<string, string>; secret?: Record<string, string> }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.gateway(q, a.tenantId);
      const secret = { ...(old.provider === b.provider ? old.secret : {}), ...Object.fromEntries(Object.entries(b.secret ?? {}).filter(([, v]) => v)) };
      if (b.provider === 'stripe' && (!secret.secretKey || !secret.webhookSecret)) throw Errors.field('secret', 'Stripe needs a secret key and a webhook signing secret');
      if (b.provider === 'local_gateway' && (!b.publicConfig?.checkoutUrl || !b.publicConfig?.merchantId || !secret.secretKey)) {
        throw Errors.field('publicConfig', 'The local gateway needs the checkout URL, merchant ID and secret key from the provider');
      }
      await q.exec(
        `INSERT INTO payment_gateway_config (tenant_id, provider, provider_name, public_config, secret, updated_by) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (tenant_id) DO UPDATE SET provider = EXCLUDED.provider, provider_name = EXCLUDED.provider_name, public_config = EXCLUDED.public_config,
           secret = EXCLUDED.secret, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, b.provider, b.providerName ?? null, JSON.stringify(b.publicConfig ?? {}), Object.keys(secret).length ? encrypt(JSON.stringify(secret)) : null, a.userId]);
      await audit(q, actor(a), 'fees.gateway_changed', 'tenant', a.tenantId, { provider: old.provider }, { provider: b.provider, providerName: b.providerName, publicConfig: b.publicConfig });
      return this.getGateway(a);
    });
  }

  // -------------------------------------------------- heads and structure
  listHeads(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(`SELECT id, code, name, counts_for_hold AS "countsForHold" FROM fee_head ORDER BY code = 'LATE', name`));
  }

  async saveHead(a: AuthCtx, b: { id?: string; code: string; name: string; countsForHold: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const row = b.id
        ? await q.one(`UPDATE fee_head SET name = $2, counts_for_hold = $3 WHERE id = $1 RETURNING id`, [b.id, b.name, b.countsForHold])
        : await q.one(`INSERT INTO fee_head (tenant_id, code, name, counts_for_hold) VALUES ($1,$2,$3,$4) RETURNING id`, [a.tenantId, b.code.toUpperCase(), b.name, b.countsForHold]);
      if (!row) throw Errors.notFound('Fee head');
      await audit(q, actor(a), b.id ? 'fees.head_updated' : 'fees.head_created', 'fee_head', row.id, undefined, b);
      return row;
    });
  }

  async structure(a: AuthCtx, sessionId?: string) {
    return this.db.tx(a.tenantId, async q => {
      const se = sessionId ? await q.one(`SELECT id, name FROM academic_session WHERE id = $1`, [sessionId]) : await q.one(`SELECT id, name FROM academic_session WHERE is_active`);
      if (!se) throw Errors.notFound('Academic session');
      const classes = await q.many(`SELECT c.id, c.name, cp.name AS "campusName" FROM school_class c JOIN campus cp ON cp.id = c.campus_id ORDER BY cp.name, c.sort_order`);
      const heads = await q.many(`SELECT id, code, name FROM fee_head WHERE code <> 'LATE' ORDER BY name`);
      const items = await q.many(`SELECT class_id AS "classId", fee_head_id AS "feeHeadId", amount, frequency FROM fee_structure_item WHERE session_id = $1`, [se.id]);
      return { sessionId: se.id, sessionName: se.name, classes, heads, items };
    });
  }

  async saveStructure(a: AuthCtx, b: { sessionId: string; items: { classId: string; feeHeadId: string; amount: string | null; frequency: string }[] }) {
    return this.db.tx(a.tenantId, async q => {
      let changed = 0;
      for (const it of b.items) {
        if (it.amount === null || it.amount === '') {
          changed += await q.exec(`DELETE FROM fee_structure_item WHERE session_id = $1 AND class_id = $2 AND fee_head_id = $3`, [b.sessionId, it.classId, it.feeHeadId]);
        } else {
          changed += await q.exec(
            `INSERT INTO fee_structure_item (tenant_id, session_id, class_id, fee_head_id, amount, frequency) VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (session_id, class_id, fee_head_id) DO UPDATE SET amount = EXCLUDED.amount, frequency = EXCLUDED.frequency`,
            [a.tenantId, b.sessionId, it.classId, it.feeHeadId, it.amount, it.frequency]);
        }
      }
      await audit(q, actor(a), 'fees.structure_changed', 'academic_session', b.sessionId, undefined, { items: b.items.length });
      return { changed };
    });
  }

  // --------------------------------------------------- concessions (FR-FEE-03)
  listConcessions(a: AuthCtx, status?: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT c.id, c.student_id AS "studentId", s.full_name AS "studentName", s.gr_no AS "grNo", fh.name AS "feeHead", c.kind, c.value, c.valid_from AS "validFrom",
              c.valid_to AS "validTo", c.reason, c.status, ru.full_name AS "requestedBy", au.full_name AS "approvedBy", c.created_at AS "createdAt"
         FROM fee_concession c JOIN student s ON s.id = c.student_id LEFT JOIN fee_head fh ON fh.id = c.fee_head_id
         JOIN app_user ru ON ru.id = c.requested_by LEFT JOIN app_user au ON au.id = c.approved_by
        WHERE ($1::text IS NULL OR c.status = $1) ORDER BY (c.status = 'pending') DESC, c.created_at DESC LIMIT 300`, [status || null]));
  }

  async createConcession(a: AuthCtx, b: { studentId: string; feeHeadId?: string | null; kind: 'percent' | 'fixed'; value: string; validFrom: string; validTo?: string | null; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const autoApprove = !!a.perms['fees.approve'];
      const row = await q.one(
        `INSERT INTO fee_concession (tenant_id, student_id, fee_head_id, kind, value, valid_from, valid_to, reason, status, requested_by, approved_by, approved_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id, status`,
        [a.tenantId, b.studentId, b.feeHeadId ?? null, b.kind, b.value, b.validFrom, b.validTo ?? null, b.reason, autoApprove ? 'approved' : 'pending',
          a.userId, autoApprove ? a.userId : null, autoApprove ? new Date() : null]);
      await audit(q, actor(a), 'fees.concession_created', 'fee_concession', row.id, undefined, b);
      return row;
    });
  }

  async decideConcession(a: AuthCtx, id: string, decision: 'approved' | 'rejected' | 'ended') {
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one(`SELECT * FROM fee_concession WHERE id = $1 FOR UPDATE`, [id]);
      if (!c) throw Errors.notFound('Concession');
      if (decision !== 'ended' && c.status !== 'pending') throw Errors.conflict('This concession has already been decided.');
      if (decision !== 'ended' && c.requested_by === a.userId) throw Errors.forbidden('Another person must approve your own request.');
      await q.exec(`UPDATE fee_concession SET status = $2, approved_by = $3, approved_at = now(), valid_to = CASE WHEN $2 = 'ended' THEN current_date ELSE valid_to END WHERE id = $1`,
        [id, decision, a.userId]);
      await audit(q, actor(a), `fees.concession_${decision}`, 'fee_concession', id, { status: c.status }, { status: decision });
      return { id, status: decision };
    });
  }

  // ----------------------------------------------- voucher generation (FR-FEE-02)
  private async lateHead(q: Q, tenantId: string) {
    return (await q.one(
      `INSERT INTO fee_head (tenant_id, code, name, counts_for_hold) VALUES ($1,'LATE','Late payment fine',true)
       ON CONFLICT (tenant_id, code) DO UPDATE SET name = fee_head.name RETURNING id`, [tenantId])).id as string;
  }

  async generate(a: AuthCtx, b: { periodLabel: string; issueDate: string; dueDate: string; classIds?: string[]; dryRun?: boolean }) {
    if (b.dueDate < b.issueDate) throw Errors.field('dueDate', 'Due date must be on or after the issue date');
    return this.db.tx(a.tenantId, async q => {
      const se = await q.one(`SELECT id, starts_on FROM academic_session WHERE is_active`);
      if (!se) throw Errors.conflict('There is no active academic session.');
      const [py, pm] = b.periodLabel.split('-').map(Number);
      const [sy, sm] = se.starts_on.split('-').map(Number);
      const monthsSince = (py - sy) * 12 + (pm - sm);
      if (monthsSince < 0 || monthsSince > 11) throw Errors.field('periodLabel', 'The billing month must be inside the active session');
      const enrols = await q.many(
        `SELECT e.id, e.student_id, s.full_name, sec.class_id, c.name AS class_name
           FROM enrolment e JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE e.session_id = $1 AND e.status = 'active' AND s.status = 'active' AND ($2::uuid[] IS NULL OR sec.class_id = ANY($2))`,
        [se.id, b.classIds?.length ? b.classIds : null]);
      const structure = await q.many(`SELECT class_id, fee_head_id, amount, frequency FROM fee_structure_item WHERE session_id = $1`, [se.id]);
      const t = await q.one(`SELECT code FROM tenant WHERE id = $1`, [a.tenantId]);
      let created = 0, skipped = 0, totalCents = 0;
      // Head-specific concession wins over an all-heads concession
      const concessionOn = async (studentId: string, headId: string, amount: number) => {
        const conc = await q.one(
          `SELECT kind, value FROM fee_concession WHERE student_id = $1 AND status = 'approved' AND (fee_head_id = $2 OR fee_head_id IS NULL)
              AND valid_from <= $3 AND (valid_to IS NULL OR valid_to >= $3) ORDER BY fee_head_id IS NULL, created_at DESC LIMIT 1`,
          [studentId, headId, b.issueDate]);
        return !conc ? 0 : conc.kind === 'percent' ? Math.round((amount * Number(conc.value)) / 100) : Math.min(amount, cents(conc.value));
      };
      const byClass: Record<string, { className: string; vouchers: number; amount: number }> = {};
      for (const e of enrols) {
        if (await q.one(`SELECT 1 FROM invoice WHERE enrolment_id = $1 AND period_label = $2`, [e.id, b.periodLabel])) { skipped++; continue; }
        const lines: { headId: string; amount: number; discount: number }[] = [];
        for (const s of structure.filter(x => x.class_id === e.class_id)) {
          const due = s.frequency === 'monthly' || (s.frequency === 'quarterly' && monthsSince % 3 === 0) || (s.frequency === 'annual' && monthsSince === 0)
            || (s.frequency === 'once' && !(await q.one(
              `SELECT 1 FROM invoice_item ii JOIN invoice i ON i.id = ii.invoice_id JOIN enrolment e2 ON e2.id = i.enrolment_id
                WHERE e2.student_id = $1 AND ii.fee_head_id = $2 AND i.status <> 'cancelled' LIMIT 1`, [e.student_id, s.fee_head_id])));
          if (!due) continue;
          const amount = cents(s.amount);
          lines.push({ headId: s.fee_head_id, amount, discount: await concessionOn(e.student_id, s.fee_head_id, amount) });
        }
        // Transport (FR-TRN-02): the route or stop fare for a student on school transport in this month
        const trn = await transportCharge(q, a.tenantId, e.student_id, b.periodLabel);
        if (trn && !lines.some(l => l.headId === trn.headId)) {
          const amount = cents(trn.amount);
          lines.push({ headId: trn.headId, amount, discount: await concessionOn(e.student_id, trn.headId, amount) });
        }
        if (!lines.length) { skipped++; continue; }
        const net = lines.reduce((n, l) => n + l.amount - l.discount, 0);
        byClass[e.class_id] ??= { className: e.class_name, vouchers: 0, amount: 0 };
        byClass[e.class_id].vouchers++; byClass[e.class_id].amount += net;
        totalCents += net; created++;
        if (b.dryRun) continue;
        const seq = await nextCounter(q, a.tenantId, `voucher:${b.periodLabel}`);
        const voucherNo = `V-${b.periodLabel}-${String(seq).padStart(4, '0')}`;
        // 1Bill-style reference for bank/wallet payment (FR-FEE-19)
        const ref = `9${String(Math.abs(crypto.createHash('sha1').update(a.tenantId).digest().readUInt32BE(0)) % 10000).padStart(4, '0')}${String(await nextCounter(q, a.tenantId, 'onebill')).padStart(10, '0')}`;
        const inv = await q.one(
          `INSERT INTO invoice (tenant_id, voucher_no, enrolment_id, period_label, issue_date, due_date, offline_ref) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [a.tenantId, voucherNo, e.id, b.periodLabel, b.issueDate, b.dueDate, ref]);
        for (const l of lines) {
          await q.exec(`INSERT INTO invoice_item (tenant_id, invoice_id, fee_head_id, amount, discount) VALUES ($1,$2,$3,$4,$5)`,
            [a.tenantId, inv.id, l.headId, money(l.amount), money(l.discount)]);
        }
        const gs = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [e.student_id])).map(g => g.guardian_id);
        await this.notifications.notify(q, a.tenantId, {
          event: 'FEE_VOUCHER_ISSUED', dedupeKey: `voucher:${inv.id}`, toGuardians: gs,
          title: `Fee voucher ${voucherNo}`, body: `${e.full_name}: ${fmtRs(net)} due ${b.dueDate}. Pay online or at the bank (ref ${ref}).`, link: `/fees?student=${e.student_id}`,
          text: { en: `${e.full_name}'s fee voucher ${voucherNo}: ${fmtRs(net)}, due ${b.dueDate}. Pay in one tap: ${config.publicWebUrl}/fees?student=${e.student_id} or at the bank with reference ${ref}.`,
            ur: `${e.full_name} کا فیس واؤچر ${voucherNo}: ${fmtRs(net)}، آخری تاریخ ${b.dueDate}۔ آن لائن ادائیگی: ${config.publicWebUrl}/fees?student=${e.student_id} یا بینک میں ریفرنس ${ref} سے ادا کریں۔` },
        });
      }
      if (!b.dryRun) await audit(q, actor(a), 'fees.vouchers_generated', 'invoice', null, undefined, { ...b, created, skipped, total: money(totalCents) });
      return { dryRun: !!b.dryRun, created, skipped, total: money(totalCents),
        byClass: Object.values(byClass).map(c => ({ className: c.className, vouchers: c.vouchers, amount: money(c.amount) })) };
    });
  }

  /** Recomputes an invoice's status from its live balance (FR-FEE-08/11). */
  async refreshInvoice(q: Q, id: string, today: string) {
    const r = await q.one<InvoiceRow>(`SELECT i.id, i.status, i.due_date, b.billed, b.paid, b.adjusted FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id WHERE i.id = $1`, [id]);
    if (!r || ['cancelled', 'refunded'].includes(r.status)) return;
    const bal = cents(r.billed) - cents(r.paid) - cents(r.adjusted);
    const status = bal <= 0 ? 'paid' : cents(r.paid) > 0 ? 'partially_paid' : r.due_date < today ? 'overdue' : 'issued';
    if (status !== r.status) await q.exec(`UPDATE invoice SET status = $2 WHERE id = $1`, [id, status]);
  }

  /** FR-FEE-04: late fine as an invoice item (so it can be paid and allocated). Runs daily. */
  async applyFines(q: Q, tenantId: string, today: string) {
    const s = await this.settings(q, tenantId);
    if (!s.fine.fixed && !s.fine.perDay) return 0;
    const late = await this.lateHead(q, tenantId);
    const rows = await q.many(
      `SELECT i.id, i.due_date, (b.billed - b.paid - b.adjusted) AS balance,
              (SELECT id FROM invoice_item WHERE invoice_id = i.id AND fee_head_id = $2) AS fine_item, i.fine_amount
         FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id
        WHERE i.status NOT IN ('paid','cancelled','refunded') AND i.due_date + $3::int < $1::date AND (b.billed - b.paid - b.adjusted) > 0`,
      [today, late, s.fine.graceDays]);
    let n = 0;
    for (const r of rows) {
      const days = Math.round((Date.parse(today) - Date.parse(r.due_date)) / 86400_000) - s.fine.graceDays;
      const fine = Math.min(cents(s.fine.max || 1e9), cents(s.fine.fixed) + cents(s.fine.perDay) * Math.max(0, days - 1));
      if (fine <= cents(r.fine_amount)) continue;
      if (r.fine_item) await q.exec(`UPDATE invoice_item SET amount = $2 WHERE id = $1`, [r.fine_item, money(fine)]);
      else await q.exec(`INSERT INTO invoice_item (tenant_id, invoice_id, fee_head_id, amount) VALUES ($1,$2,$3,$4)`, [tenantId, r.id, late, money(fine)]);
      await q.exec(`UPDATE invoice SET fine_amount = $2 WHERE id = $1`, [r.id, money(fine)]);
      n++;
    }
    for (const r of await q.many(`SELECT id FROM invoice WHERE status IN ('issued','partially_paid') AND due_date < $1`, [today])) await this.refreshInvoice(q, r.id, today);
    return n;
  }

  /** FR-FEE-09: 7 and 1 days before, on the due date, then every 3 days (max 6) — 09:00–20:00 only. */
  async sendReminders(q: Q, tenantId: string, today: string) {
    const s = await this.settings(q, tenantId);
    if (!s.reminders.enabled) return 0;
    const rows = await q.many(
      `SELECT i.id, i.voucher_no, i.due_date, (b.billed - b.paid - b.adjusted) AS balance, s.id AS student_id, s.full_name
         FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id JOIN student s ON s.id = e.student_id
        WHERE i.status NOT IN ('paid','cancelled','refunded') AND (b.billed - b.paid - b.adjusted) > 0`);
    let sent = 0;
    for (const r of rows) {
      const offset = Math.round((Date.parse(r.due_date) - Date.parse(today)) / 86400_000);
      const after = -offset;
      const due = (offset > 0 && s.reminders.daysBefore.includes(offset)) || (offset === 0 && s.reminders.onDueDate)
        || (after > 0 && after % s.reminders.everyDaysAfter === 0 && after / s.reminders.everyDaysAfter <= s.reminders.maxAfter);
      if (!due) continue;
      const gs = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [r.student_id])).map(g => g.guardian_id);
      const when = offset > 0 ? `due in ${offset} day${offset === 1 ? '' : 's'}` : offset === 0 ? 'due today' : `overdue by ${after} days`;
      await this.notifications.notify(q, tenantId, {
        event: 'FEE_REMINDER', dedupeKey: `feerem:${r.id}:${offset}`, toGuardians: gs,
        title: `Fee reminder: ${r.voucher_no}`, body: `${r.full_name}: ${fmtRs(cents(r.balance))} ${when}.`, link: `/fees?student=${r.student_id}`,
        text: { en: `Fee reminder: ${r.full_name}'s voucher ${r.voucher_no} — ${fmtRs(cents(r.balance))} ${when}. Pay now: ${config.publicWebUrl}/fees?student=${r.student_id}`,
          ur: `فیس یاد دہانی: ${r.full_name} کا واؤچر ${r.voucher_no} — ${fmtRs(cents(r.balance))}۔ ابھی ادا کریں: ${config.publicWebUrl}/fees?student=${r.student_id}` },
      });
      await q.exec(`UPDATE invoice SET reminders_sent = reminders_sent + 1 WHERE id = $1`, [r.id]);
      sent++;
    }
    return sent;
  }

  // ------------------------------------------------------------- invoices
  private invoiceSelect = `
    SELECT i.id, i.voucher_no AS "voucherNo", s.id AS "studentId", s.full_name AS "studentName", s.gr_no AS "grNo", c.name || '-' || sec.name AS "classSection",
           i.period_label AS "periodLabel", i.issue_date AS "issueDate", i.due_date AS "dueDate", i.status, i.offline_ref AS "offlineRef",
           b.billed, b.paid, b.adjusted, (b.billed - b.paid - b.adjusted)::numeric(12,2) AS balance, i.fine_amount AS fine
      FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id JOIN student s ON s.id = e.student_id
      JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id`;

  async listInvoices(a: AuthCtx, f: { status?: string; q?: string; classId?: string; periodLabel?: string; studentId?: string; limit?: number }) {
    return this.db.tx(a.tenantId, async q => {
      const scope = a.perms['fees.view'] ?? (a.perms['fees.manage'] ? 'school' : null);
      if (!scope) throw Errors.forbidden();
      let studentIds: string[] | null = null;
      if (scope === 'linked') studentIds = (await q.many(`SELECT student_id FROM student_guardian WHERE guardian_id = $1 AND access_status = 'active'`, [a.guardianId])).map(r => r.student_id);
      if (scope === 'own') studentIds = a.studentId ? [a.studentId] : [];
      const statuses = f.status === 'unpaid' ? ['issued', 'partially_paid', 'overdue'] : f.status ? [f.status] : null;
      return q.many(
        `${this.invoiceSelect}
          WHERE ($1::uuid[] IS NULL OR s.id = ANY($1)) AND ($2::text[] IS NULL OR i.status = ANY($2)) AND ($3::uuid IS NULL OR sec.class_id = $3)
            AND ($4::text IS NULL OR i.period_label = $4) AND ($5::uuid IS NULL OR s.id = $5)
            AND ($6::text IS NULL OR s.full_name ILIKE '%' || $6 || '%' OR s.gr_no ILIKE '%' || $6 || '%' OR i.voucher_no ILIKE '%' || $6 || '%')
          ORDER BY i.due_date DESC, s.full_name LIMIT $7`,
        [studentIds, statuses, f.classId || null, f.periodLabel || null, f.studentId || null, f.q || null, Math.min(f.limit ?? 200, 500)]);
    });
  }

  private async assertInvoiceAccess(q: Q, a: AuthCtx, invoiceId: string) {
    const r = await q.one(`SELECT e.student_id FROM invoice i JOIN enrolment e ON e.id = i.enrolment_id WHERE i.id = $1`, [invoiceId]);
    if (!r) throw Errors.notFound('Voucher');
    if (a.perms['fees.manage'] || a.perms['fees.view'] === 'school') return r.student_id as string;
    await assertStudent(q, a, r.student_id, 'fees.view');
    return r.student_id as string;
  }

  async invoice(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      await this.assertInvoiceAccess(q, a, id);
      const inv = await q.one(`${this.invoiceSelect} WHERE i.id = $1`, [id]);
      inv.items = await q.many(`SELECT ii.id, fh.code, fh.name, ii.amount, ii.discount, (ii.amount - ii.discount)::numeric(12,2) AS net FROM invoice_item ii JOIN fee_head fh ON fh.id = ii.fee_head_id WHERE ii.invoice_id = $1 ORDER BY fh.code = 'LATE', fh.name`, [id]);
      inv.payments = await q.many(
        `SELECT t.id, t.provider, t.method, t.status, sum(pa.amount)::numeric(12,2) AS amount, t.confirmed_at AS "confirmedAt", t.paid_on AS "paidOn", t.provider_ref AS reference,
                (SELECT r.id FROM receipt r WHERE r.transaction_id = t.id AND r.enrolment_id = $2 LIMIT 1) AS "receiptId",
                (SELECT r.receipt_no FROM receipt r WHERE r.transaction_id = t.id AND r.enrolment_id = $2 LIMIT 1) AS "receiptNo"
           FROM payment_allocation pa JOIN invoice_item ii ON ii.id = pa.invoice_item_id JOIN payment_transaction t ON t.id = pa.transaction_id
          WHERE ii.invoice_id = $1 GROUP BY t.id ORDER BY t.created_at`, [id, (await q.one(`SELECT enrolment_id FROM invoice WHERE id = $1`, [id])).enrolment_id]);
      inv.adjustments = await q.many(`SELECT a.kind, a.amount, a.reason, u.full_name AS "approvedBy", a.created_at AS "createdAt" FROM fee_adjustment a JOIN app_user u ON u.id = a.approved_by WHERE a.invoice_id = $1`, [id]);
      return inv;
    });
  }

  // ------------------------------------------------------- payments online
  async checkout(a: AuthCtx, idemKey: string, b: { invoiceIds: string[]; returnUrl: string }) {
    if (!b.returnUrl.startsWith(config.publicWebUrl)) throw Errors.field('returnUrl', 'Return address must be on this portal');
    return this.db.tx(a.tenantId, q => idempotent(q, a.tenantId, 'POST /payments/checkout', idemKey, b, async () => {
      const intent: { invoiceId: string; amount: string }[] = [];
      let total = 0;
      for (const id of [...new Set(b.invoiceIds)]) {
        await this.assertInvoiceAccess(q, a, id);
        const r = await q.one(`SELECT i.status, i.voucher_no, (b.billed - b.paid - b.adjusted) AS balance FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id WHERE i.id = $1`, [id]);
        if (['cancelled', 'refunded', 'paid'].includes(r.status) || cents(r.balance) <= 0) throw Errors.field('invoiceIds', `Voucher ${r.voucher_no} has nothing to pay`);
        const pending = await q.one(`SELECT 1 FROM payment_transaction WHERE status = 'pending' AND intent @> $1::jsonb AND created_at > now() - interval '30 minutes'`,
          [JSON.stringify([{ invoiceId: id }])]);
        if (pending) throw new ApiError(409, 'PAYMENT_PENDING', 'Payment still awaiting provider confirmation', `A payment for ${r.voucher_no} is still being confirmed. Please wait a few minutes.`);
        intent.push({ invoiceId: id, amount: money(cents(r.balance)) });
        total += cents(r.balance);
      }
      const g = await this.gateway(q, a.tenantId);
      const me = await q.one(`SELECT email, mobile FROM app_user WHERE id = $1`, [a.userId]);
      const tx = await q.one(
        `INSERT INTO payment_transaction (tenant_id, provider, provider_name, provider_ref, payer_guardian_id, amount, idempotency_key, intent)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, g.provider, g.providerName ?? null, `pending_${crypto.randomUUID()}`, a.guardianId, money(total), idemKey, JSON.stringify(intent)]);
      const c = await createCheckout(g, { tenantId: a.tenantId, transactionId: tx.id, amount: money(total), currency: 'PKR',
        description: `School fee — ${intent.length} voucher(s)`, returnUrl: `${b.returnUrl}`, customerEmail: me.email, customerMobile: me.mobile });
      await q.exec(`UPDATE payment_transaction SET provider_ref = $2, checkout_url = $3 WHERE id = $1`, [tx.id, c.providerRef, c.redirectUrl]);
      await audit(q, actor(a), 'payment.checkout_started', 'payment_transaction', tx.id, undefined, { provider: g.provider, amount: money(total), intent });
      return { transactionId: tx.id, checkoutUrl: c.redirectUrl, amount: { amount: money(total), currency: 'PKR' } };
    }));
  }

  /** Data for the sandbox hosted page (public, link-signed). */
  async sandboxInfo(txId: string, tenantId: string, sig: string) {
    return this.db.tx(tenantId, async q => {
      const t = await q.one(`SELECT t.amount, t.status, t.intent, tn.name FROM payment_transaction t JOIN tenant tn ON tn.id = t.tenant_id WHERE t.id = $1 AND t.provider = 'sandbox'`, [txId]);
      if (!t || !verifySandboxLink(tenantId, txId, t.amount, sig)) throw Errors.notFound('Payment');
      return { schoolName: t.name, amount: t.amount, currency: 'PKR', status: t.status, vouchers: t.intent.length };
    });
  }

  /** Sandbox "Pay" / "Fail": builds a signed provider event and sends it through the normal webhook path. */
  async sandboxComplete(txId: string, tenantId: string, sig: string, outcome: 'succeeded' | 'failed', method: string) {
    const info = await this.sandboxInfo(txId, tenantId, sig);
    if (info.status !== 'pending') return { status: info.status };
    const ev = sandboxEvent(tenantId, txId, info.amount, outcome, method);
    return this.webhook('sandbox', ev.body, ev.headers);
  }

  /** FR-FEE-08/14: verified, idempotent provider callback. */
  async webhook(provider: string, raw: Buffer, headers: Record<string, any>) {
    const ev = await verifyWebhook(provider, raw, headers, tenantId => this.db.tx(tenantId, q => this.gateway(q, tenantId)));
    return this.processEvent(provider, ev);
  }

  private async processEvent(provider: string, ev: ProviderEvent) {
    return this.db.tx(ev.tenantId, async q => {
      const ins = await q.one(
        `INSERT INTO provider_webhook_event (provider, event_id, tenant_id, event_type, signature_ok, payload) VALUES ($1,$2,$3,$4,true,$5)
         ON CONFLICT (provider, event_id) DO NOTHING RETURNING id`, [provider, ev.eventId, ev.tenantId, `payment.${ev.status}`, JSON.stringify(ev.raw)]);
      if (!ins) return { duplicate: true };
      const tx = ev.transactionId ? await q.one(`SELECT * FROM payment_transaction WHERE id = $1 FOR UPDATE`, [ev.transactionId]) : null;
      const done = (err?: string) => q.exec(`UPDATE provider_webhook_event SET processed_at = now(), process_error = $2 WHERE id = $1`, [ins.id, err ?? null]);
      if (!tx || tx.provider !== provider) { await done('no matching transaction'); return { unmatched: true }; }
      if (tx.status !== 'pending') { await done(); return { status: tx.status }; }
      if (ev.status === 'succeeded') {
        if (ev.amount && cents(ev.amount) !== cents(tx.amount)) {
          await done(`amount mismatch: provider ${ev.amount}, portal ${tx.amount}`);
          return { status: 'pending', mismatch: true };
        }
        const tz = (await q.one(`SELECT timezone FROM tenant WHERE id = $1`, [ev.tenantId])).timezone;
        await this.settle(q, ev.tenantId, tz, tx, ev.method ?? 'card', null);
      } else if (ev.status === 'failed') {
        await q.exec(`UPDATE payment_transaction SET status = 'failed', failure_reason = 'declined or cancelled at provider' WHERE id = $1`, [tx.id]);
      }
      await done();
      return { status: ev.status };
    });
  }

  /** Marks a transaction succeeded, allocates it, issues one receipt per child and lifts result holds. */
  private async settle(q: Q, tenantId: string, tz: string, tx: any, method: string, actorId: string | null) {
    const allowed = ['card', 'jazzcash', 'easypaisa', 'bank_account', 'raast', 'cash', 'bank_challan', 'other'];
    await q.exec(`UPDATE payment_transaction SET status = 'succeeded', confirmed_at = now(), method = $2 WHERE id = $1`, [tx.id, allowed.includes(method) ? method : 'other']);
    let unallocated = 0;
    const touched: string[] = [];
    for (const it of tx.intent as { invoiceId: string; amount: string }[]) {
      let left = cents(it.amount);
      const items = await q.many(
        `SELECT ii.id, (ii.amount - ii.discount) AS net,
                COALESCE((SELECT sum(pa.amount) FROM payment_allocation pa JOIN payment_transaction t ON t.id = pa.transaction_id
                           WHERE pa.invoice_item_id = ii.id AND t.status = 'succeeded' AND t.id <> $2), 0) AS allocated
           FROM invoice_item ii JOIN fee_head fh ON fh.id = ii.fee_head_id WHERE ii.invoice_id = $1 ORDER BY fh.code = 'LATE', ii.id`, [it.invoiceId, tx.id]);
      for (const i of items) {
        const room = cents(i.net) - cents(i.allocated);
        const take = Math.min(room, left);
        if (take <= 0) continue;
        await q.exec(`INSERT INTO payment_allocation (tenant_id, transaction_id, invoice_item_id, amount) VALUES ($1,$2,$3,$4)`, [tenantId, tx.id, i.id, money(take)]);
        left -= take;
      }
      unallocated += left;
      touched.push(it.invoiceId);
    }
    if (unallocated > 0) await q.exec(`UPDATE payment_transaction SET failure_reason = $2 WHERE id = $1`, [tx.id, `unallocated ${money(unallocated)} (voucher paid elsewhere) — review in reconciliation`]);
    const today = todayIn(tz);
    for (const id of touched) await this.refreshInvoice(q, id, today);

    // Receipts: one per child per payment (FR-FEE-17)
    const perChild = await q.many(
      `SELECT i.enrolment_id, e.student_id, s.full_name, sum(pa.amount)::numeric(12,2) AS amount
         FROM payment_allocation pa JOIN invoice_item ii ON ii.id = pa.invoice_item_id JOIN invoice i ON i.id = ii.invoice_id
         JOIN enrolment e ON e.id = i.enrolment_id JOIN student s ON s.id = e.student_id
        WHERE pa.transaction_id = $1 GROUP BY i.enrolment_id, e.student_id, s.full_name`, [tx.id]);
    const year = today.slice(0, 4);
    for (const c of perChild) {
      const no = `R-${year}-${String(await nextCounter(q, tenantId, `receipt:${year}`)).padStart(5, '0')}`;
      const r = await q.one(`INSERT INTO receipt (tenant_id, receipt_no, transaction_id, enrolment_id, amount) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [tenantId, no, tx.id, c.enrolment_id, c.amount]);
      const gs = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [c.student_id])).map(g => g.guardian_id);
      await this.notifications.notify(q, tenantId, {
        event: 'PAYMENT_RECEIPT', dedupeKey: `receipt:${r.id}`, toGuardians: gs, priority: 'urgent', // receipts are exempt from quiet hours
        title: `Payment received — ${no}`, body: `${fmtRs(cents(c.amount))} received for ${c.full_name}. Receipt ${no}.`, link: `/fees?student=${c.student_id}`,
        text: { en: `Payment received: ${fmtRs(cents(c.amount))} for ${c.full_name}. Receipt ${no}. ${config.publicWebUrl}/fees?student=${c.student_id}`,
          ur: `ادائیگی موصول: ${c.full_name} کے لیے ${fmtRs(cents(c.amount))}۔ رسید ${no}۔` },
      });
    }
    await audit(q, { tenantId, userId: actorId }, 'payment.succeeded', 'payment_transaction', tx.id, undefined, { amount: tx.amount, method, receipts: perChild.length });
    // FR-HOLD-05: lift holds within a minute of confirmation (same transaction)
    await releaseHoldsIfCleared(q, this.notifications, tenantId, tz, perChild.map(c => c.student_id), tx.failure_reason === 'dispute' ? 'dispute_confirmed' : 'payment', actorId);
  }

  /**
   * Payment provider hardening (Phase 4): pending online payments are re-checked
   * with the provider (missed webhooks) and expire after 24 hours unconfirmed.
   */
  async verifyPending(q: Q, tenantId: string) {
    const out = { checked: 0, settled: 0, expired: 0 };
    const tz = (await q.one(`SELECT timezone FROM tenant WHERE id = $1`, [tenantId])).timezone;
    const g = await this.gateway(q, tenantId);
    const rows = await q.many(
      `SELECT * FROM payment_transaction WHERE status = 'pending' AND provider IN ('stripe','local_gateway','sandbox') AND created_at < now() - interval '10 minutes'
          AND (last_checked_at IS NULL OR last_checked_at < now() - interval '5 minutes') ORDER BY created_at LIMIT 50 FOR UPDATE SKIP LOCKED`);
    for (const tx of rows) {
      out.checked++;
      await q.exec(`UPDATE payment_transaction SET last_checked_at = now(), check_attempts = check_attempts + 1 WHERE id = $1`, [tx.id]);
      if (tx.provider === 'stripe' && g.provider === 'stripe' && g.secret.secretKey && !String(tx.provider_ref).startsWith('pending_')) {
        try {
          const s: any = await fetch(`https://api.stripe.com/v1/checkout/sessions/${tx.provider_ref}`, { headers: { Authorization: `Bearer ${g.secret.secretKey}` } }).then(r => r.json());
          if (s?.payment_status === 'paid' && Math.round(Number(tx.amount) * 100) === s.amount_total) {
            await this.settle(q, tenantId, tz, tx, 'card', null);
            await audit(q, { tenantId, userId: null }, 'payment.recovered', 'payment_transaction', tx.id, undefined, { via: 'provider status check' });
            out.settled++;
            continue;
          }
          if (s?.status === 'expired') {
            await q.exec(`UPDATE payment_transaction SET status = 'failed', failure_reason = 'checkout expired at provider' WHERE id = $1`, [tx.id]);
            out.expired++;
            continue;
          }
        } catch { /* provider unreachable: try again later */ }
      }
      if (new Date(tx.created_at).getTime() < Date.now() - 24 * 3600_000) {
        await q.exec(`UPDATE payment_transaction SET status = 'failed', failure_reason = 'expired: no confirmation from the provider within 24 hours' WHERE id = $1`, [tx.id]);
        out.expired++;
      }
    }
    return out;
  }

  async paymentStatus(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const t = await q.one(`SELECT id, status, amount, provider, method, intent, payer_guardian_id, confirmed_at AS "confirmedAt", created_at AS "createdAt", failure_reason AS "failureReason" FROM payment_transaction WHERE id = $1`, [id]);
      if (!t) throw Errors.notFound('Payment');
      if (!(a.perms['fees.manage'] || a.perms['fees.view'] === 'school' || (a.guardianId && t.payer_guardian_id === a.guardianId))) throw Errors.notFound('Payment');
      const receipts = await q.many(
        `SELECT r.id, r.receipt_no AS "receiptNo", r.amount, s.full_name AS "studentName", r.voided_at AS "voidedAt"
           FROM receipt r JOIN enrolment e ON e.id = r.enrolment_id JOIN student s ON s.id = e.student_id WHERE r.transaction_id = $1`, [id]);
      const vouchers = await q.many(`SELECT voucher_no AS "voucherNo", status FROM invoice WHERE id = ANY($1)`, [t.intent.map((x: any) => x.invoiceId)]);
      delete t.payer_guardian_id; delete t.intent;
      // FR-FEE-18: "Paid" only from verified provider status
      return { transactionId: t.id, ...t, receipts, vouchers };
    });
  }

  // ------------------------------------------------------ offline payments
  async recordOffline(a: AuthCtx, idemKey: string, b: { invoiceIds: string[]; amount: string; method: 'cash' | 'bank_challan' | 'other' | string; reference?: string; paidOn: string }, opts: { viaDispute?: string } = {}) {
    return this.db.tx(a.tenantId, q => idempotent(q, a.tenantId, 'POST /payments/offline', idemKey, b, () => this.recordOfflineIn(q, a, b, opts)));
  }

  private async recordOfflineIn(q: Q, a: AuthCtx, b: { invoiceIds: string[]; amount: string; method: string; reference?: string; paidOn: string }, opts: { viaDispute?: string } = {}) {
    if (b.paidOn > todayIn(a.timezone)) throw Errors.field('paidOn', 'Payment date cannot be in the future');
    const invs = await q.many(
      `SELECT i.id, i.voucher_no, i.status, i.due_date, (b.billed - b.paid - b.adjusted) AS balance FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id
        WHERE i.id = ANY($1) ORDER BY i.due_date`, [b.invoiceIds]);
    if (invs.length !== new Set(b.invoiceIds).size) throw Errors.field('invoiceIds', 'Voucher not found');
    const totalDue = invs.reduce((n, i) => n + Math.max(0, cents(i.balance)), 0);
    const amount = cents(b.amount);
    if (amount <= 0) throw Errors.field('amount', 'Enter the amount received');
    if (amount > totalDue) throw Errors.field('amount', `Amount is more than the balance due (${money(totalDue)})`);
    // Oldest voucher first (FR-FEE-11 allocation order)
    let left = amount;
    const intent = invs.filter(i => cents(i.balance) > 0).map(i => { const take = Math.min(left, cents(i.balance)); left -= take; return { invoiceId: i.id, amount: money(take) }; }).filter(x => cents(x.amount) > 0);
    const tx = await q.one(
      `INSERT INTO payment_transaction (tenant_id, provider, provider_ref, amount, method, status, idempotency_key, intent, paid_on, recorded_by, failure_reason)
       VALUES ($1,'offline',$2,$3,$4,'pending',$5,$6,$7,$8,$9) RETURNING *`,
      [a.tenantId, b.reference?.trim() || `OFF-${crypto.randomUUID().slice(0, 8)}`, money(amount), b.method, crypto.randomUUID(), JSON.stringify(intent), b.paidOn, a.userId,
        opts.viaDispute ? 'dispute' : null]);
    await this.settle(q, a.tenantId, a.timezone, tx, b.method, a.userId);
    if (opts.viaDispute) await q.exec(`UPDATE payment_transaction SET failure_reason = NULL WHERE id = $1`, [tx.id]);
    await audit(q, actor(a), 'payment.offline_recorded', 'payment_transaction', tx.id, undefined, b);
    return { transactionId: tx.id, status: 'succeeded' };
  }

  // ---------------------------------------- refunds, reversals, adjustments
  async refund(a: AuthCtx, txId: string, b: { amount: string; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const t = await q.one(`SELECT * FROM payment_transaction WHERE id = $1 FOR UPDATE`, [txId]);
      if (!t) throw Errors.notFound('Payment');
      if (t.status !== 'succeeded') throw Errors.conflict('Only successful payments can be refunded.');
      const done = cents((await q.one(`SELECT COALESCE(sum(amount),0) AS s FROM refund WHERE transaction_id = $1 AND status <> 'failed'`, [txId])).s);
      if (cents(b.amount) + done > cents(t.amount)) throw Errors.field('amount', `At most ${money(cents(t.amount) - done)} can still be refunded`);
      let status = 'processed', providerRef: string | null = null;
      if (t.provider === 'stripe') {
        const g = await this.gateway(q, a.tenantId);
        const s = await fetch(`https://api.stripe.com/v1/checkout/sessions/${t.provider_ref}`, { headers: { Authorization: `Bearer ${g.secret.secretKey}` } }).then(r => r.json()) as any;
        const r = await fetch('https://api.stripe.com/v1/refunds', { method: 'POST', headers: { Authorization: `Bearer ${g.secret.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ payment_intent: s.payment_intent, amount: String(cents(b.amount)) }) });
        const j: any = await r.json();
        if (!r.ok) throw Errors.conflict(`Refund failed at the provider: ${j?.error?.message ?? r.status}`);
        providerRef = j.id;
      } else if (t.provider === 'local_gateway') {
        status = 'requested'; // processed in the provider's merchant portal, then marked processed
      }
      const row = await q.one(
        `INSERT INTO refund (tenant_id, transaction_id, amount, reason, approved_by, status, processed_at, provider_ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, txId, b.amount, b.reason, a.userId, status, status === 'processed' ? new Date() : null, providerRef]);
      const invs = (await q.many(`SELECT DISTINCT ii.invoice_id FROM payment_allocation pa JOIN invoice_item ii ON ii.id = pa.invoice_item_id WHERE pa.transaction_id = $1`, [txId])).map(r => r.invoice_id);
      for (const id of invs) await this.refreshInvoice(q, id, todayIn(a.timezone));
      await audit(q, actor(a), 'payment.refunded', 'payment_transaction', txId, undefined, { ...b, status });
      return { id: row.id, status };
    });
  }

  async reverse(a: AuthCtx, txId: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const t = await q.one(`SELECT * FROM payment_transaction WHERE id = $1 FOR UPDATE`, [txId]);
      if (!t) throw Errors.notFound('Payment');
      if (t.status !== 'succeeded') throw Errors.conflict('Only successful payments can be reversed.');
      await q.exec(`UPDATE payment_transaction SET status = 'reversed', reversed_reason = $2, reversed_by = $3, reversed_at = now() WHERE id = $1`, [txId, reason, a.userId]);
      await q.exec(`UPDATE receipt SET voided_at = now() WHERE transaction_id = $1`, [txId]);
      const invs = (await q.many(`SELECT DISTINCT ii.invoice_id FROM payment_allocation pa JOIN invoice_item ii ON ii.id = pa.invoice_item_id WHERE pa.transaction_id = $1`, [txId])).map(r => r.invoice_id);
      for (const id of invs) await this.refreshInvoice(q, id, todayIn(a.timezone));
      await audit(q, actor(a), 'payment.reversed', 'payment_transaction', txId, { status: 'succeeded' }, { status: 'reversed', reason });
      return { id: txId, status: 'reversed' };
    });
  }

  async adjust(a: AuthCtx, invoiceId: string, b: { kind: 'waiver' | 'fine_waiver' | 'correction'; amount: string; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(`SELECT i.status, e.student_id, i.fine_amount, (b.billed - b.paid - b.adjusted) AS balance FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id
                              JOIN enrolment e ON e.id = i.enrolment_id WHERE i.id = $1`, [invoiceId]);
      if (!r) throw Errors.notFound('Voucher');
      if (['cancelled', 'refunded'].includes(r.status)) throw Errors.conflict('This voucher is closed.');
      if (cents(b.amount) > cents(r.balance)) throw Errors.field('amount', `At most the balance (${money(cents(r.balance))})`);
      if (b.kind === 'fine_waiver' && cents(b.amount) > cents(r.fine_amount)) throw Errors.field('amount', `The fine on this voucher is ${money(cents(r.fine_amount))}`);
      const row = await q.one(`INSERT INTO fee_adjustment (tenant_id, invoice_id, kind, amount, reason, approved_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [a.tenantId, invoiceId, b.kind, b.amount, b.reason, a.userId]);
      await this.refreshInvoice(q, invoiceId, todayIn(a.timezone));
      await releaseHoldsIfCleared(q, this.notifications, a.tenantId, a.timezone, [r.student_id], 'payment', a.userId);
      await audit(q, actor(a), `fees.${b.kind}`, 'invoice', invoiceId, undefined, b);
      return { id: row.id };
    });
  }

  async cancelInvoice(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(`SELECT i.status, b.paid FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id WHERE i.id = $1 FOR UPDATE OF i`, [id]);
      if (!r) throw Errors.notFound('Voucher');
      if (cents(r.paid) > 0) throw Errors.conflict('A voucher with payments cannot be cancelled; refund or adjust it instead.');
      if (r.status === 'cancelled') throw Errors.conflict('Already cancelled.');
      await q.exec(`UPDATE invoice SET status = 'cancelled', cancel_reason = $2 WHERE id = $1`, [id, reason]);
      await audit(q, actor(a), 'fees.voucher_cancelled', 'invoice', id, { status: r.status }, { status: 'cancelled', reason });
      return { id, status: 'cancelled' };
    });
  }

  // --------------------------------------------------------- transactions
  listTransactions(a: AuthCtx, f: { from: string; to: string; status?: string; method?: string; provider?: string }) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT t.id, t.provider, t.method, t.status, t.amount, t.provider_ref AS reference, t.created_at AS "createdAt", t.confirmed_at AS "confirmedAt", t.paid_on AS "paidOn",
              g.full_name AS "payer", u.full_name AS "recordedBy", t.failure_reason AS "note", t.reversed_reason AS "reversedReason",
              COALESCE((SELECT sum(amount) FROM refund r WHERE r.transaction_id = t.id AND r.status <> 'failed'), 0) AS refunded,
              (SELECT string_agg(r.receipt_no, ', ') FROM receipt r WHERE r.transaction_id = t.id) AS receipts
         FROM payment_transaction t LEFT JOIN guardian g ON g.id = t.payer_guardian_id LEFT JOIN app_user u ON u.id = t.recorded_by
        WHERE t.created_at::date BETWEEN $1 AND $2 AND ($3::text IS NULL OR t.status = $3) AND ($4::text IS NULL OR t.method = $4) AND ($5::text IS NULL OR t.provider = $5)
        ORDER BY t.created_at DESC LIMIT 500`, [f.from, f.to, f.status || null, f.method || null, f.provider || null]));
  }

  /** FR-FEE-13: what does not match between the portal and the provider. */
  async reconciliation(a: AuthCtx, from: string, to: string) {
    return this.db.tx(a.tenantId, async q => ({
      pending: await q.many(`SELECT id, provider, amount, created_at AS "createdAt", provider_ref AS reference FROM payment_transaction
                              WHERE status = 'pending' AND created_at < now() - interval '30 minutes' ORDER BY created_at`),
      failed: await q.many(`SELECT id, provider, amount, created_at AS "createdAt", failure_reason AS reason FROM payment_transaction WHERE status = 'failed' AND created_at::date BETWEEN $1 AND $2`, [from, to]),
      unallocated: await q.many(`SELECT id, provider, amount, failure_reason AS reason, confirmed_at AS "confirmedAt" FROM payment_transaction WHERE status = 'succeeded' AND failure_reason LIKE 'unallocated%'`),
      webhookProblems: await q.many(`SELECT provider, event_id AS "eventId", event_type AS "eventType", process_error AS error, received_at AS "receivedAt"
                                       FROM provider_webhook_event WHERE process_error IS NOT NULL AND received_at::date BETWEEN $1 AND $2 ORDER BY received_at DESC`, [from, to]),
      possibleDuplicates: await q.many(
        `SELECT t1.id AS "firstId", t2.id AS "secondId", t1.amount, g.full_name AS payer, t1.confirmed_at AS "firstAt", t2.confirmed_at AS "secondAt"
           FROM payment_transaction t1 JOIN payment_transaction t2 ON t2.payer_guardian_id = t1.payer_guardian_id AND t2.id > t1.id AND t2.amount = t1.amount
                AND t2.status = 'succeeded' AND abs(extract(epoch FROM t2.confirmed_at - t1.confirmed_at)) < 900
           LEFT JOIN guardian g ON g.id = t1.payer_guardian_id
          WHERE t1.status = 'succeeded' AND t1.confirmed_at::date BETWEEN $1 AND $2`, [from, to]),
      totals: await q.many(
        `SELECT provider, COALESCE(method, '—') AS method, count(*)::int AS count, sum(amount)::numeric(12,2) AS amount
           FROM payment_transaction WHERE status = 'succeeded' AND confirmed_at::date BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 1, 2`, [from, to]),
    }));
  }

  // -------------------------------------------------------- reports (FR-FEE-10)
  async report(a: AuthCtx, f: { type: 'collections' | 'defaulters' | 'heads' | 'classes'; from: string; to: string; classId?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      if (f.type === 'collections') {
        return { type: f.type, columns: ['Date', 'Method', 'Payments', 'Amount'], rows: (await q.many(
          `SELECT (t.confirmed_at AT TIME ZONE $3)::date::text AS d, COALESCE(t.method, t.provider) AS m, count(*)::int AS n, sum(t.amount)::numeric(12,2) AS amt
             FROM payment_transaction t WHERE t.status = 'succeeded' AND (t.confirmed_at AT TIME ZONE $3)::date BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 1, 2`,
          [f.from, f.to, a.timezone])).map(r => [r.d, r.m, r.n, r.amt]) };
      }
      if (f.type === 'heads') {
        return { type: f.type, columns: ['Fee head', 'Billed', 'Collected'], rows: (await q.many(
          `SELECT fh.name, sum(ii.amount - ii.discount)::numeric(12,2) AS billed,
                  COALESCE(sum((SELECT sum(pa.amount) FROM payment_allocation pa JOIN payment_transaction t ON t.id = pa.transaction_id WHERE pa.invoice_item_id = ii.id AND t.status = 'succeeded')), 0)::numeric(12,2) AS collected
             FROM invoice_item ii JOIN invoice i ON i.id = ii.invoice_id JOIN fee_head fh ON fh.id = ii.fee_head_id
            WHERE i.status <> 'cancelled' AND i.issue_date BETWEEN $1 AND $2 GROUP BY fh.name ORDER BY fh.name`, [f.from, f.to])).map(r => [r.name, r.billed, r.collected]) };
      }
      if (f.type === 'classes') {
        return { type: f.type, columns: ['Class', 'Vouchers', 'Billed', 'Collected', 'Outstanding'], rows: (await q.many(
          `SELECT c.name, count(*)::int AS n, sum(b.billed)::numeric(12,2) AS billed, sum(b.paid)::numeric(12,2) AS paid, sum(b.billed - b.paid - b.adjusted)::numeric(12,2) AS bal
             FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id JOIN section s ON s.id = e.section_id JOIN school_class c ON c.id = s.class_id
            WHERE i.status <> 'cancelled' AND i.issue_date BETWEEN $1 AND $2 GROUP BY c.name, c.sort_order ORDER BY c.sort_order`, [f.from, f.to])).map(r => [r.name, r.n, r.billed, r.paid, r.bal]) };
      }
      return { type: 'defaulters', columns: ['Student', 'GR', 'Class', 'Guardian', 'Mobile', 'Vouchers', 'Oldest due', 'Outstanding'], rows: (await q.many(
        `SELECT s.full_name, s.gr_no, c.name || '-' || sec.name AS cls,
                (SELECT g.full_name FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = s.id AND sg.access_status = 'active' ORDER BY sg.contact_priority LIMIT 1) AS guardian,
                (SELECT g.mobile FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = s.id AND sg.access_status = 'active' ORDER BY sg.contact_priority LIMIT 1) AS mobile,
                count(*)::int AS n, min(i.due_date)::text AS oldest, sum(b.billed - b.paid - b.adjusted)::numeric(12,2) AS bal
           FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id JOIN student s ON s.id = e.student_id
           JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE i.status NOT IN ('paid','cancelled','refunded') AND i.due_date < $1 AND (b.billed - b.paid - b.adjusted) > 0 AND ($2::uuid IS NULL OR sec.class_id = $2)
          GROUP BY s.id, s.full_name, s.gr_no, c.name, sec.name, c.sort_order ORDER BY c.sort_order, sec.name, s.full_name`, [today, f.classId || null]))
        .map(r => [r.full_name, r.gr_no, r.cls, r.guardian, r.mobile, r.n, r.oldest, r.bal]) };
    });
  }

  async reportFile(a: AuthCtx, f: Parameters<FeesService['report']>[1], format: 'pdf' | 'csv') {
    const r = await this.report(a, f);
    if (format === 'csv') return { body: csv(r.columns, r.rows), type: 'text/csv; charset=utf-8', ext: 'csv' };
    const school = await this.db.tx(a.tenantId, q => q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId]));
    const titles: Record<string, string> = { collections: 'Collections by day and method', heads: 'Billed and collected by fee head', classes: 'Fees by class', defaulters: 'Defaulters' };
    return { body: await tablePdf({ school: school.name, title: titles[r.type], subtitle: r.type === 'defaulters' ? `As of ${todayIn(a.timezone)}` : `${f.from} to ${f.to}`,
      columns: r.columns.map((c, i) => ({ label: c, width: i === 0 ? 3 : 1.6, align: /Amount|Billed|Collected|Outstanding|Payments|Vouchers/.test(c) ? 'right' as const : 'left' as const })),
      rows: r.rows, landscape: r.columns.length > 5 }), type: 'application/pdf', ext: 'pdf' };
  }

  // ------------------------------------------------------------------ PDFs
  /** Printable voucher / bank challan in three copies with the 1Bill reference (FR-FEE-19). */
  async challanPdf(a: AuthCtx, id: string): Promise<Buffer> {
    const inv = await this.invoice(a, id);
    const s = await this.db.tx(a.tenantId, async q => ({ ...(await this.settings(q, a.tenantId)), school: (await q.one(`SELECT name, settings FROM tenant WHERE id = $1`, [a.tenantId])) }));
    return new Promise(resolve => {
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 24 });
      const chunks: Buffer[] = [];
      doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks)));
      const w = (doc.page.width - 48 - 24) / 3;
      ['School copy', 'Bank copy', 'Parent copy'].forEach((copy, k) => {
        const x = 24 + k * (w + 12);
        let y = 24;
        doc.rect(x, y, w, doc.page.height - 48).stroke('#DCE3E9');
        doc.font('Helvetica-Bold').fontSize(12).fillColor('#243B53').text(s.school.name, x + 10, y + 10, { width: w - 20 });
        doc.font('Helvetica').fontSize(8).fillColor('#66788A').text(copy.toUpperCase(), x + 10, doc.y + 2);
        y = doc.y + 8;
        const line = (l: string, v: string, bold = false) => {
          doc.font('Helvetica').fontSize(8.5).fillColor('#4B5B6B').text(l, x + 10, y, { width: w * 0.42 });
          doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fillColor('#1B2733').text(v, x + 10 + w * 0.42, y, { width: w * 0.55 - 20 });
          y = Math.max(doc.y, y + 12) + 2;
        };
        line('Voucher no.', inv.voucherNo, true); line('1Bill / bank ref', inv.offlineRef ?? '—', true);
        line('Student', `${inv.studentName} (${inv.grNo})`); line('Class', inv.classSection); line('Month', inv.periodLabel);
        line('Issue date', inv.issueDate); line('Due date', inv.dueDate, true);
        y += 6; doc.moveTo(x + 10, y).lineTo(x + w - 10, y).stroke('#DCE3E9'); y += 6;
        for (const it of inv.items) line(it.name, `Rs ${Number(it.net).toLocaleString('en-PK')}${Number(it.discount) > 0 ? ` (less ${Number(it.discount).toLocaleString('en-PK')})` : ''}`);
        y += 4; line('Total', `Rs ${Number(inv.billed).toLocaleString('en-PK')}`, true);
        if (Number(inv.paid) > 0) line('Paid', `Rs ${Number(inv.paid).toLocaleString('en-PK')}`);
        line('Payable', `Rs ${Number(inv.balance).toLocaleString('en-PK')}`, true);
        y += 8;
        doc.font('Helvetica').fontSize(7.5).fillColor('#4B5B6B').text(
          `Pay at ${s.bank.name} (A/C ${s.bank.accountTitle}, ${s.bank.accountNo}), any 1Bill-enabled bank/wallet with the reference above, or online in the parent portal. ` +
          `A late fine of Rs ${s.fine.fixed}${s.fine.perDay ? ` + Rs ${s.fine.perDay}/day` : ''} applies after the due date.`, x + 10, y, { width: w - 20 });
        doc.font('Helvetica').fontSize(7).fillColor('#66788A').text(`Accounts: ${s.accounts.phone ?? ''} · ${s.accounts.hours ?? ''}`, x + 10, doc.page.height - 60, { width: w - 20 });
      });
      doc.end();
    });
  }

  async receiptPdf(a: AuthCtx, receiptId: string): Promise<Buffer> {
    const r = await this.db.tx(a.tenantId, async q => {
      const row = await q.one(
        `SELECT r.receipt_no, r.amount, r.issued_at, r.voided_at, e.student_id, s.full_name, s.gr_no, c.name || '-' || sec.name AS cls, t.method, t.provider, t.provider_ref, t.paid_on, t.confirmed_at,
                t.id AS tx_id, t.payer_guardian_id, tn.name AS school
           FROM receipt r JOIN enrolment e ON e.id = r.enrolment_id JOIN student s ON s.id = e.student_id JOIN section sec ON sec.id = e.section_id
           JOIN school_class c ON c.id = sec.class_id JOIN payment_transaction t ON t.id = r.transaction_id JOIN tenant tn ON tn.id = r.tenant_id WHERE r.id = $1`, [receiptId]);
      if (!row) throw Errors.notFound('Receipt');
      if (!(a.perms['fees.manage'] || a.perms['fees.view'] === 'school')) await assertStudent(q, a, row.student_id, 'fees.view');
      row.lines = await q.many(
        `SELECT i.voucher_no, i.period_label, fh.name, sum(pa.amount)::numeric(12,2) AS amount FROM payment_allocation pa JOIN invoice_item ii ON ii.id = pa.invoice_item_id
           JOIN invoice i ON i.id = ii.invoice_id JOIN fee_head fh ON fh.id = ii.fee_head_id WHERE pa.transaction_id = $1 AND i.enrolment_id = (SELECT enrolment_id FROM receipt WHERE id = $2)
          GROUP BY i.voucher_no, i.period_label, fh.name ORDER BY i.voucher_no, fh.name`, [row.tx_id, receiptId]);
      return row;
    });
    return tablePdf({
      school: r.school, title: `Payment receipt ${r.receipt_no}${r.voided_at ? ' — VOID' : ''}`,
      subtitle: `${r.full_name} (${r.gr_no}) · ${r.cls} · ${r.provider === 'offline' ? `Paid ${r.paid_on} · ${r.method}` : `Paid online ${new Date(r.confirmed_at).toLocaleString('en-GB', { timeZone: a.timezone })} · ${r.method ?? r.provider}`} · Ref ${r.provider_ref}`,
      columns: [{ label: 'Voucher', width: 2 }, { label: 'Month', width: 1.2 }, { label: 'Fee head', width: 3 }, { label: 'Amount (Rs)', width: 1.6, align: 'right' }],
      rows: [...r.lines.map((l: any) => [l.voucher_no, l.period_label, l.name, Number(l.amount).toLocaleString('en-PK')]), ['', '', 'Total', Number(r.amount).toLocaleString('en-PK')]],
      footnote: 'Computer-generated receipt; no signature required',
    });
  }

  // ----------------------------------------- payment disputes (FR-HOLD-06..08)
  async createDispute(a: AuthCtx, b: { invoiceId: string; paidOn: string; method: string; transactionRef?: string; evidenceFileId: string; note?: string }) {
    if (b.paidOn > todayIn(a.timezone)) throw Errors.field('paidOn', 'Payment date cannot be in the future');
    if (['card', 'jazzcash', 'easypaisa', 'bank_account', 'raast'].includes(b.method) && !b.transactionRef?.trim()) throw Errors.field('transactionRef', 'Enter the transaction reference for online payments', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      if (!a.guardianId) throw Errors.forbidden('Payment disputes are raised by guardians.');
      const studentId = await this.assertInvoiceAccess(q, a, b.invoiceId);
      const f = await q.one(`SELECT uploaded_by FROM stored_file WHERE id = $1`, [b.evidenceFileId]);
      if (!f || f.uploaded_by !== a.userId) throw Errors.field('evidenceFileId', 'Upload the receipt or bank slip again');
      const open = await q.one(`SELECT ticket_no FROM payment_dispute WHERE invoice_id = $1 AND status IN ('open','in_review')`, [b.invoiceId]);
      if (open) throw Errors.conflict(`Ticket ${open.ticket_no} is already open for this voucher.`);
      const hold = await q.one(
        `SELECT h.id FROM result_hold h JOIN result r ON r.id = h.result_id JOIN enrolment e ON e.id = r.enrolment_id WHERE e.student_id = $1 AND h.released_at IS NULL LIMIT 1`, [studentId]);
      let due = todayIn(a.timezone);
      do { due = addDays(due, 1); } while (!(await isWorkingDay(q, a.tenantId, due)));
      const no = `PD-${String(await nextCounter(q, a.tenantId, 'dispute_no')).padStart(5, '0')}`;
      const d = await q.one(
        `INSERT INTO payment_dispute (tenant_id, ticket_no, invoice_id, result_hold_id, guardian_id, paid_on, method, transaction_ref, evidence_file_id, note, due_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, due_by`,
        [a.tenantId, no, b.invoiceId, hold?.id ?? null, a.guardianId, b.paidOn, b.method, b.transactionRef ?? null, b.evidenceFileId, b.note ?? null, `${due}T17:00:00+05:00`]);
      const accounts = (await q.many<{ user_id: string }>(
        `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE r.code IN ('accountant','school_admin','principal') AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
      await this.notifications.notify(q, a.tenantId, { event: 'PAYMENT_DISPUTE', dedupeKey: `dispute:${d.id}:open`, toUsers: accounts, priority: 'urgent',
        title: `Payment dispute ${no}`, body: `Guardian says the voucher was paid on ${b.paidOn} (${b.method}). Respond within 1 working day.`, link: '/fees/disputes' });
      await this.notifications.notify(q, a.tenantId, { event: 'PAYMENT_DISPUTE', dedupeKey: `dispute:${d.id}:ack`, toGuardians: [a.guardianId], priority: 'urgent',
        title: `Ticket ${no} received`, body: `Accounts will check your payment and reply by ${due}.`, link: '/fees',
        text: { en: `We received your payment query. Ticket ${no}. The accounts office will reply by ${due}.`, ur: `آپ کی ادائیگی کی درخواست موصول ہو گئی۔ ٹکٹ ${no}۔ اکاؤنٹس آفس ${due} تک جواب دے گا۔` } });
      await audit(q, actor(a), 'payment_dispute.opened', 'payment_dispute', d.id, undefined, b);
      return { id: d.id, ticketNo: no, status: 'open', dueBy: d.due_by };
    });
  }

  listDisputes(a: AuthCtx, status?: string) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT d.id, d.ticket_no AS "ticketNo", d.status, d.paid_on AS "paidOn", d.method, d.transaction_ref AS "transactionRef", d.note, d.reply,
              d.evidence_file_id AS "evidenceFileId", d.due_by AS "dueBy", d.created_at AS "createdAt", d.resolved_at AS "resolvedAt", (d.status IN ('open','in_review') AND d.due_by < now()) AS overdue,
              i.voucher_no AS "voucherNo", i.id AS "invoiceId", (b.billed - b.paid - b.adjusted)::numeric(12,2) AS balance, s.full_name AS "studentName", g.full_name AS "guardianName", g.mobile,
              u.full_name AS "resolvedBy", d.result_hold_id IS NOT NULL AS "resultHeld"
         FROM payment_dispute d JOIN invoice i ON i.id = d.invoice_id JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id
         JOIN student s ON s.id = e.student_id JOIN guardian g ON g.id = d.guardian_id LEFT JOIN app_user u ON u.id = d.resolved_by
        WHERE ($1::text IS NULL OR d.status = $1) AND ($2 OR d.guardian_id = $3)
        ORDER BY (d.status IN ('open','in_review')) DESC, d.due_by LIMIT 200`,
      [status || null, !!(a.perms['fees.manage'] || a.perms['fees.view'] === 'school'), a.guardianId ?? '00000000-0000-0000-0000-000000000000']));
  }

  async resolveDispute(a: AuthCtx, id: string, b: { outcome: 'in_review' | 'resolved_paid' | 'resolved_not_found'; reply?: string }) {
    if (b.outcome !== 'in_review' && !b.reply?.trim()) throw Errors.field('reply', 'Write a reply to the guardian', 'REQUIRED');
    return this.db.tx(a.tenantId, async q => {
      const d = await q.one(`SELECT d.*, i.voucher_no, (bal.billed - bal.paid - bal.adjusted) AS balance FROM payment_dispute d JOIN invoice i ON i.id = d.invoice_id
                              JOIN invoice_balance bal ON bal.invoice_id = i.id WHERE d.id = $1 FOR UPDATE OF d`, [id]);
      if (!d) throw Errors.notFound('Ticket');
      if (!['open', 'in_review'].includes(d.status)) throw Errors.conflict('This ticket is already resolved.');
      if (b.outcome === 'resolved_paid' && cents(d.balance) > 0) {
        // Payment found → record it against the voucher; this lifts the hold (FR-HOLD-08).
        await this.recordOfflineIn(q, a, { invoiceIds: [d.invoice_id], amount: money(cents(d.balance)), method: d.method, reference: d.transaction_ref || d.ticket_no, paidOn: d.paid_on }, { viaDispute: id });
      }
      await q.exec(`UPDATE payment_dispute SET status = $2, reply = COALESCE($3, reply), resolved_by = CASE WHEN $2 LIKE 'resolved%' THEN $4::uuid ELSE resolved_by END,
                      resolved_at = CASE WHEN $2 LIKE 'resolved%' THEN now() ELSE resolved_at END WHERE id = $1`, [id, b.outcome, b.reply ?? null, a.userId]);
      if (b.outcome !== 'in_review') {
        await this.notifications.notify(q, a.tenantId, { event: 'PAYMENT_DISPUTE', dedupeKey: `dispute:${id}:${b.outcome}`, toGuardians: [d.guardian_id], priority: 'urgent',
          title: `Ticket ${d.ticket_no}: ${b.outcome === 'resolved_paid' ? 'payment confirmed' : 'payment not found'}`, body: b.reply!, link: '/fees',
          text: { en: `Ticket ${d.ticket_no} (voucher ${d.voucher_no}): ${b.reply}`, ur: `ٹکٹ ${d.ticket_no} (واؤچر ${d.voucher_no}): ${b.reply}` } });
      }
      await audit(q, actor(a), `payment_dispute.${b.outcome}`, 'payment_dispute', id, { status: d.status }, b);
      return { id, status: b.outcome };
    });
  }

  /** FR-HOLD-08: overdue tickets escalate to the Principal (daily job). */
  async escalateDisputes(q: Q, tenantId: string) {
    const late = await q.many(`SELECT id, ticket_no FROM payment_dispute WHERE status IN ('open','in_review') AND due_by < now()`);
    if (!late.length) return 0;
    const principals = (await q.many<{ user_id: string }>(
      `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE r.code = 'principal' AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
    for (const d of late) {
      await this.notifications.notify(q, tenantId, { event: 'PAYMENT_DISPUTE', dedupeKey: `dispute:${d.id}:escalated`, toUsers: principals, priority: 'urgent',
        title: `Overdue payment ticket ${d.ticket_no}`, body: 'No response within 1 working day — escalated to you.', link: '/fees/disputes' });
    }
    return late.length;
  }

  // ------------------------------------------------- accountant dashboard data
  async financeSummary(q: Q, tz: string) {
    const today = todayIn(tz);
    return {
      today: await q.many(`SELECT COALESCE(method, provider) AS method, count(*)::int AS n, sum(amount)::numeric(12,2) AS amount FROM payment_transaction
                            WHERE status = 'succeeded' AND (confirmed_at AT TIME ZONE $2)::date = $1 GROUP BY 1 ORDER BY 3 DESC`, [today, tz]),
      month: (await q.one(`SELECT COALESCE(sum(amount),0)::numeric(12,2) AS s FROM payment_transaction WHERE status = 'succeeded' AND to_char(confirmed_at AT TIME ZONE $2, 'YYYY-MM') = $1`, [today.slice(0, 7), tz])).s,
      dueThisMonth: (await q.one(`SELECT COALESCE(sum(b.billed - b.adjusted),0)::numeric(12,2) AS s FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id WHERE i.status <> 'cancelled' AND to_char(i.due_date, 'YYYY-MM') = $1`, [today.slice(0, 7)])).s,
      defaulters: await q.one(`SELECT count(DISTINCT i.enrolment_id)::int AS n, COALESCE(sum(b.billed - b.paid - b.adjusted),0)::numeric(12,2) AS amount
                                 FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id WHERE i.status NOT IN ('paid','cancelled','refunded') AND i.due_date < $1 AND (b.billed - b.paid - b.adjusted) > 0`, [today]),
      unmatched: (await q.one(`SELECT count(*)::int AS n FROM payment_transaction WHERE (status = 'pending' AND created_at < now() - interval '30 minutes') OR failure_reason LIKE 'unallocated%'`)).n
        + (await q.one(`SELECT count(*)::int AS n FROM provider_webhook_event WHERE process_error IS NOT NULL AND received_at > now() - interval '30 days'`)).n,
      openDisputes: (await q.one(`SELECT count(*)::int AS n FROM payment_dispute WHERE status IN ('open','in_review')`)).n,
      upcomingDue: (await q.one(`SELECT count(*)::int AS n FROM invoice WHERE status IN ('issued','partially_paid') AND due_date BETWEEN $1 AND $1::date + 7`, [today])).n,
      heldResults: (await q.one(`SELECT count(*)::int AS n FROM result_hold WHERE released_at IS NULL`)).n,
    };
  }
}
