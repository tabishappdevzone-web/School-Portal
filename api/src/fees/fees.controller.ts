import { securityEvent } from '../common/ops';
import { Body, Controller, Get, Headers, HttpCode, Logger, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Errors } from '../common/errors';
import { rateLimit, requireIdempotencyKey, todayIn } from '../common/util';
import { Auth, AuthCtx, Perm, Public } from '../auth/auth.context';
import { FeesService } from './fees.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const nul = <T extends z.ZodTypeAny>(s: T) => z.preprocess(v => (v === '' ? null : v), s.nullable().optional());
const amount = z.union([z.string(), z.number()]).transform(v => String(v)).pipe(z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Enter an amount like 12500 or 12500.00'));
const methods = ['card', 'jazzcash', 'easypaisa', 'bank_account', 'raast', 'cash', 'bank_challan', 'other'] as const;

function sendFile(res: Response, name: string, r: { body: Buffer | string; type: string; ext?: string }) {
  res.setHeader('Content-Type', r.type);
  res.setHeader('Content-Disposition', `attachment; filename="${name}${r.ext ? '.' + r.ext : ''}"`);
  res.send(r.body);
}

@Controller()
export class FeesController {
  private readonly log = new Logger('Payments');
  constructor(private readonly fees: FeesService) {}

  // ------------------------------------------------------------ settings
  @Get('fees/settings') @Perm('fees.configure', 'fees.manage', 'fees.approve')
  settings(@Auth() a: AuthCtx) { return this.fees.getSettings(a); }

  @Put('fees/settings') @Perm('fees.configure')
  putSettings(@Auth() a: AuthCtx, @Body() body: unknown) {
    const num = (min: number, max: number) => z.number().min(min).max(max);
    return this.fees.putSettings(a, parse(z.object({
      fine: z.object({ graceDays: num(0, 60), fixed: num(0, 100000), perDay: num(0, 10000), max: num(0, 1000000) }).partial().optional(),
      reminders: z.object({ enabled: z.boolean() }).partial().optional(),
      bank: z.object({ name: z.string().max(80), accountTitle: z.string().max(80), accountNo: z.string().max(40) }).partial().optional(),
      resultHold: z.object({ enabled: z.boolean(), graceDays: num(0, 90), minAmount: num(0, 10000000) }).partial().optional(),
    }), body));
  }

  @Get('fees/gateway') @Perm('fees.configure')
  gateway(@Auth() a: AuthCtx) { return this.fees.getGateway(a); }

  @Put('fees/gateway') @Perm('fees.configure')
  putGateway(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.fees.putGateway(a, parse(z.object({
      provider: z.enum(['sandbox', 'stripe', 'local_gateway']), providerName: nul(z.string().max(40)),
      publicConfig: z.record(z.string(), z.string().max(300)).optional(), secret: z.record(z.string(), z.string().max(300)).optional(),
    }), body));
  }

  // -------------------------------------------------- heads and structure
  @Get('fee-heads') @Perm('fees.configure', 'fees.manage', 'fees.approve')
  heads(@Auth() a: AuthCtx) { return this.fees.listHeads(a); }

  @Post('fee-heads') @Perm('fees.configure')
  createHead(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.fees.saveHead(a, parse(z.object({ code: z.string().regex(/^[A-Za-z0-9_-]{2,12}$/, '2–12 letters or digits'), name: z.string().trim().min(2).max(60), countsForHold: z.boolean().default(true) }), body));
  }

  @Patch('fee-heads/:id') @Perm('fees.configure')
  updateHead(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ name: z.string().trim().min(2).max(60), countsForHold: z.boolean() }), body);
    return this.fees.saveHead(a, { id: parse(zUuid, id), code: '', ...b });
  }

  @Get('fees/structure') @Perm('fees.configure', 'fees.manage', 'fees.approve')
  structure(@Auth() a: AuthCtx, @Query('sessionId') sessionId?: string) { return this.fees.structure(a, parse(opt(zUuid), sessionId)); }

  @Put('fees/structure') @Perm('fees.configure')
  saveStructure(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.fees.saveStructure(a, parse(z.object({
      sessionId: zUuid,
      items: z.array(z.object({ classId: zUuid, feeHeadId: zUuid, amount: z.union([amount, z.null(), z.literal('')]), frequency: z.enum(['monthly', 'quarterly', 'annual', 'once']) })).max(2000),
    }), body));
  }

  // ------------------------------------------------------------ concessions
  @Get('fees/concessions') @Perm('fees.manage', 'fees.approve')
  concessions(@Auth() a: AuthCtx, @Query('status') s?: string) { return this.fees.listConcessions(a, s); }

  @Post('fees/concessions') @Perm('fees.manage', 'fees.approve')
  createConcession(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.fees.createConcession(a, parse(z.object({
      studentId: zUuid, feeHeadId: nul(zUuid), kind: z.enum(['percent', 'fixed']), value: amount, validFrom: zDate, validTo: nul(zDate), reason: z.string().trim().min(3).max(300),
    }).refine(v => v.kind !== 'percent' || Number(v.value) <= 100, { message: 'A percentage cannot exceed 100', path: ['value'] }), body));
  }

  @Post('fees/concessions/:id/decision') @Perm('fees.approve') @HttpCode(200)
  decideConcession(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.fees.decideConcession(a, parse(zUuid, id), parse(z.object({ decision: z.enum(['approved', 'rejected', 'ended']) }), body).decision);
  }

  // ------------------------------------------------------------- vouchers
  @Post('fees/vouchers/generate') @Perm('fees.manage') @HttpCode(200)
  generate(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.fees.generate(a, parse(z.object({
      periodLabel: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM'), issueDate: zDate, dueDate: zDate,
      classIds: z.array(zUuid).optional(), dryRun: z.boolean().optional(),
    }), body));
  }

  @Get('invoices') @Perm('fees.view', 'fees.manage')
  invoices(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    return this.fees.listInvoices(a, parse(z.object({ status: opt(z.string().max(20)), q: opt(z.string().max(80)), classId: opt(zUuid), periodLabel: opt(z.string().max(7)), studentId: opt(zUuid) }), qs));
  }

  /** Contract alias: invoices for the guardian's linked children. */
  @Get('guardians/me/invoices') @Perm('fees.view')
  myInvoices(@Auth() a: AuthCtx, @Query('status') status?: string) { return this.fees.listInvoices(a, { status }); }

  @Get('invoices/:id') @Perm('fees.view', 'fees.manage')
  invoice(@Auth() a: AuthCtx, @Param('id') id: string) { return this.fees.invoice(a, parse(zUuid, id)); }

  @Get('invoices/:id/challan.pdf') @Perm('fees.view', 'fees.manage')
  async challan(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    sendFile(res, 'fee-voucher.pdf', { body: await this.fees.challanPdf(a, parse(zUuid, id)), type: 'application/pdf' });
  }

  @Post('invoices/:id/adjustments') @Perm('fees.approve')
  adjust(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.fees.adjust(a, parse(zUuid, id), parse(z.object({ kind: z.enum(['waiver', 'fine_waiver', 'correction']), amount, reason: z.string().trim().min(3).max(300) }), body));
  }

  @Post('invoices/:id/cancel') @Perm('fees.approve') @HttpCode(200)
  cancel(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.fees.cancelInvoice(a, parse(zUuid, id), parse(z.object({ reason: z.string().trim().min(3).max(300) }), body).reason);
  }

  // ------------------------------------------------------------- payments
  @Post('payments/checkout') @Perm('fees.pay')
  checkout(@Auth() a: AuthCtx, @Headers('idempotency-key') idem: string, @Body() body: unknown) {
    return this.fees.checkout(a, requireIdempotencyKey(idem), parse(z.object({ invoiceIds: z.array(zUuid).min(1).max(20), returnUrl: z.string().url() }), body));
  }

  @Get('payments') @Perm('fees.manage', 'fees.approve')
  transactions(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    return this.fees.listTransactions(a, parse(z.object({ from: zDate.default(today.slice(0, 8) + '01'), to: zDate.default(today), status: opt(z.string().max(20)), method: opt(z.string().max(20)), provider: opt(z.string().max(20)) }), qs));
  }

  @Post('payments/offline') @Perm('fees.manage')
  offline(@Auth() a: AuthCtx, @Headers('idempotency-key') idem: string, @Body() body: unknown) {
    const raw = (body ?? {}) as any;
    const b = parse(z.object({ invoiceIds: z.array(zUuid).min(1).max(20), amount, method: z.enum(['cash', 'bank_challan', 'other']), reference: opt(z.string().trim().max(100)), paidOn: zDate }),
      { ...raw, amount: typeof raw.amount === 'object' && raw.amount ? raw.amount.amount : raw.amount });
    return this.fees.recordOffline(a, requireIdempotencyKey(idem), b);
  }

  @Get('payments/:id') @Perm('fees.view', 'fees.pay', 'fees.manage')
  status(@Auth() a: AuthCtx, @Param('id') id: string) { return this.fees.paymentStatus(a, parse(zUuid, id)); }

  @Post('payments/:id/refunds') @Perm('fees.approve')
  refund(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.fees.refund(a, parse(zUuid, id), parse(z.object({ amount, reason: z.string().trim().min(3).max(300) }), body));
  }

  @Post('payments/:id/reverse') @Perm('fees.approve') @HttpCode(200)
  reverse(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.fees.reverse(a, parse(zUuid, id), parse(z.object({ reason: z.string().trim().min(3).max(300) }), body).reason);
  }

  @Get('receipts/:id/pdf') @Perm('fees.view', 'fees.pay', 'fees.manage')
  async receipt(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    sendFile(res, 'receipt.pdf', { body: await this.fees.receiptPdf(a, parse(zUuid, id)), type: 'application/pdf' });
  }

  @Get('fees/reconciliation') @Perm('fees.manage')
  reconciliation(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({ from: zDate.default(today.slice(0, 8) + '01'), to: zDate.default(today) }), qs);
    return this.fees.reconciliation(a, f.from, f.to);
  }

  @Get('fees/reports') @Perm('fees.manage', 'fees.approve')
  async reports(@Auth() a: AuthCtx, @Query() qs: Record<string, string>, @Res({ passthrough: true }) res: Response) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({
      type: z.enum(['collections', 'defaulters', 'heads', 'classes']).default('collections'),
      from: zDate.default(today.slice(0, 8) + '01'), to: zDate.default(today), classId: opt(zUuid), format: z.enum(['json', 'pdf', 'csv', 'excel']).default('json'),
    }), qs);
    if (f.format === 'json') return this.fees.report(a, f);
    sendFile(res, `fees-${f.type}`, await this.fees.reportFile(a, f, f.format === 'pdf' ? 'pdf' : 'csv'));
  }

  // ------------------------------------------------------------- disputes
  @Post('payment-disputes') @Perm('fees.pay')
  createDispute(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.fees.createDispute(a, parse(z.object({
      invoiceId: zUuid, paidOn: zDate, method: z.enum(methods), transactionRef: opt(z.string().trim().max(100)), evidenceFileId: zUuid, note: opt(z.string().trim().max(300)),
    }), body));
  }

  @Get('payment-disputes') @Perm('fees.pay', 'fees.manage', 'fees.view')
  disputes(@Auth() a: AuthCtx, @Query('status') s?: string) { return this.fees.listDisputes(a, s); }

  @Patch('payment-disputes/:id') @Perm('fees.manage')
  resolve(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.fees.resolveDispute(a, parse(zUuid, id), parse(z.object({ outcome: z.enum(['in_review', 'resolved_paid', 'resolved_not_found']), reply: opt(z.string().trim().max(500)) }), body));
  }

  // ------------------------------------------------- provider callbacks (public)
  @Public() @Post('webhooks/payments/:provider') @HttpCode(200)
  async webhook(@Param('provider') provider: string, @Req() req: Request) {
    if (!Buffer.isBuffer(req.body)) throw Errors.badRequest('Expected the raw webhook body');
    try {
      return { received: true, ...(await this.fees.webhook(provider, req.body, req.headers as any)) };
    } catch (e: any) {
      this.log.warn(`Rejected ${provider} webhook: ${e?.detail ?? e?.message}`);
      securityEvent({ kind: 'webhook_rejected', severity: 'warning', ip: req.ip, requestId: (req as any).requestId, detail: { provider, reason: e?.detail ?? e?.message, source: 'payments' } });
      throw e;
    }
  }

  @Public() @Get('payments/sandbox/:id')
  sandbox(@Param('id') id: string, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ t: zUuid, s: z.string().length(64) }), qs);
    return this.fees.sandboxInfo(parse(zUuid, id), f.t, f.s);
  }

  @Public() @Post('payments/sandbox/:id/complete') @HttpCode(200)
  async sandboxComplete(@Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    await rateLimit(`sandbox:${req.ip}`, 30, 60);
    const b = parse(z.object({ t: zUuid, s: z.string().length(64), outcome: z.enum(['succeeded', 'failed']), method: z.enum(methods).default('card') }), body);
    return this.fees.sandboxComplete(parse(zUuid, id), b.t, b.s, b.outcome, b.method);
  }
}
