import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { PayrollService } from './payroll.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const money = z.number().min(0).max(10_000_000);
const reason = z.object({ reason: str(3, 300) });

const structure = z.object({
  effectiveFrom: zDate,
  basic: money,
  lines: z.array(z.object({
    headId: zUuid, amount: opt(money), percent: opt(z.number().gt(0).max(100)),
  }).refine(l => (l.amount == null) !== (l.percent == null), 'Give an amount or a percentage of basic, not both')).max(30).default([]),
  paymentMethod: z.enum(['bank', 'cash', 'cheque']).default('bank'),
  bankName: opt(str(2, 80)), accountTitle: opt(str(2, 120)),
  accountNo: opt(z.string().trim().regex(/^[A-Za-z0-9 -]{6,34}$/, 'Account number or IBAN: 6–34 letters and digits')),
  note: opt(str(1, 300)),
});

/**
 * Payroll (SRS 15 Release 2, separately approved). The accountant sets salaries and prepares the month; the principal
 * or school admin approves it (not the person who prepared it) and marks it paid; staff see their own payslips.
 */
@Controller('payroll')
export class PayrollController {
  constructor(private readonly svc: PayrollService) {}

  // ------------------------------------------------ setup
  @Get('heads') @Perm('payroll.manage', 'payroll.approve')
  heads(@Auth() a: AuthCtx) { return this.svc.heads(a); }

  @Post('heads') @Perm('payroll.manage')
  addHead(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.addHead(a, parse(z.object({
      code: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{1,19}$/, 'Code: 2–20 capital letters, digits or _'),
      name: str(2, 60), kind: z.enum(['earning', 'deduction']),
    }), body));
  }

  @Patch('heads/:id') @Perm('payroll.manage')
  updateHead(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.updateHead(a, parse(zUuid, id), parse(z.object({ name: str(2, 60).optional(), active: z.boolean().optional() }), body));
  }

  @Get('settings') @Perm('payroll.manage', 'payroll.approve')
  settings(@Auth() a: AuthCtx) { return this.svc.settings(a); }

  @Put('settings') @Perm('payroll.manage')
  saveSettings(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.saveSettings(a, parse(z.object({
      perDayDivisor: z.number().int().min(20).max(31), deductAbsence: z.boolean(), halfDayAsHalf: z.boolean(),
    }), body));
  }

  // ------------------------------------------------ staff salaries
  @Get('staff') @Perm('payroll.manage', 'payroll.approve')
  staff(@Auth() a: AuthCtx, @Query('q') search?: string) { return this.svc.staff(a, { search: search?.trim() || undefined }); }

  @Get('staff/:id/salary') @Perm('payroll.manage', 'payroll.approve')
  staffSalary(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.staffSalary(a, parse(zUuid, id)); }

  @Put('staff/:id/salary') @Perm('payroll.manage')
  setStructure(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.setStructure(a, parse(zUuid, id), parse(structure, body) as any);
  }

  // ------------------------------------------------ advances
  @Get('advances') @Perm('payroll.manage', 'payroll.approve')
  advances(@Auth() a: AuthCtx, @Query('status') status?: string) {
    return this.svc.advances(a, status ? parse(z.enum(['active', 'recovered', 'cancelled']), status) : undefined);
  }

  @Post('advances') @Perm('payroll.manage')
  addAdvance(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.addAdvance(a, parse(z.object({
      staffId: zUuid, amount: z.number().positive().max(10_000_000), instalment: z.number().positive().max(10_000_000),
      givenOn: zDate, startMonth: month, reason: str(3, 300),
    }).refine(b => b.instalment <= b.amount, { message: 'The instalment cannot be more than the advance', path: ['instalment'] }), body));
  }

  @Post('advances/:id/cancel') @Perm('payroll.manage') @HttpCode(200)
  cancelAdvance(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.cancelAdvance(a, parse(zUuid, id), parse(reason, body).reason);
  }

  // ------------------------------------------------ monthly runs
  @Get('runs') @Perm('payroll.manage', 'payroll.approve')
  runs(@Auth() a: AuthCtx) { return this.svc.runs(a); }

  @Post('runs') @Perm('payroll.manage')
  createRun(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.createRun(a, parse(z.object({ month }), body).month); }

  @Get('runs/:id') @Perm('payroll.manage', 'payroll.approve')
  getRun(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.getRun(a, parse(zUuid, id)); }

  @Post('runs/:id/recalculate') @Perm('payroll.manage') @HttpCode(200)
  recalculate(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.recalculate(a, parse(zUuid, id)); }

  @Post('runs/:id/submit') @Perm('payroll.manage') @HttpCode(200)
  submit(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.submitForApproval(a, parse(zUuid, id)); }

  @Post('runs/:id/approve') @Perm('payroll.approve') @HttpCode(200)
  approve(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.approve(a, parse(zUuid, id)); }

  @Post('runs/:id/reopen') @Perm('payroll.approve') @HttpCode(200)
  reopen(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.reopen(a, parse(zUuid, id), parse(reason, body).reason); }

  @Post('runs/:id/pay') @Perm('payroll.approve') @HttpCode(200)
  pay(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.pay(a, parse(zUuid, id), parse(z.object({ paymentDate: zDate, reference: opt(str(1, 120)) }), body));
  }

  @Post('runs/:id/cancel') @Perm('payroll.manage') @HttpCode(200)
  cancelRun(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.cancelRun(a, parse(zUuid, id), parse(reason, body).reason); }

  @Get('runs/:id/bank.csv') @Perm('payroll.manage', 'payroll.approve')
  async bankSheet(@Auth() a: AuthCtx, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const out = await this.svc.bankSheet(a, parse(zUuid, id));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="payroll-bank-sheet.csv"');
    return out;
  }

  @Get('runs/:id/register.csv') @Perm('payroll.manage', 'payroll.approve')
  async register(@Auth() a: AuthCtx, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const out = await this.svc.register(a, parse(zUuid, id));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="payroll-register.csv"');
    return out;
  }

  // ------------------------------------------------ payslips
  @Get('slips/:id') @Perm('payroll.manage', 'payroll.approve', 'payroll.payslips')
  slip(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.slip(a, parse(zUuid, id)); }

  @Get('slips/:id/pdf') @Perm('payroll.manage', 'payroll.approve', 'payroll.payslips')
  async slipPdf(@Auth() a: AuthCtx, @Param('id') id: string, @Res() res: Response) {
    const buf = await this.svc.slipPdf(a, parse(zUuid, id));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="payslip.pdf"');
    res.send(buf);
  }

  @Post('slips/:id/adjustments') @Perm('payroll.manage')
  addAdjustment(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.addAdjustment(a, parse(zUuid, id), parse(z.object({
      headId: zUuid, amount: z.number().positive().max(10_000_000), note: str(3, 200),
    }), body));
  }

  @Post('adjustments/:id/remove') @Perm('payroll.manage') @HttpCode(200)
  removeAdjustment(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.removeAdjustment(a, parse(zUuid, id)); }

  @Get('my') @Perm('payroll.payslips')
  mine(@Auth() a: AuthCtx) { return this.svc.mine(a); }
}
