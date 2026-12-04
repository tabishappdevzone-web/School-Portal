import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { InventoryService } from './inventory.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const qty = z.number().positive('Enter a quantity above 0').max(1_000_000);
const lines = z.array(z.object({ itemId: zUuid, qty, unitCost: z.number().min(0).max(10_000_000).optional() })).min(1, 'Add at least one item').max(100);
const reason = z.object({ reason: str(3, 300) });
const item = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9-]{1,19}$/, 'Code: 2–20 letters, digits or -'),
  name: str(2, 120), category: str(2, 40), unit: str(1, 20), reorderLevel: z.number().min(0).max(1_000_000).default(0),
  description: opt(str(1, 500)), active: z.boolean().optional(),
});
const supplier = z.object({
  name: str(2, 120), contactPerson: opt(str(1, 120)), phone: opt(z.string().trim().regex(/^\+?[0-9 -]{7,20}$/, 'Enter a valid phone number')),
  email: opt(z.string().trim().email('Enter a valid email')), address: opt(str(1, 300)), ntn: opt(str(3, 20)), active: z.boolean().optional(),
});
const period = (f?: string, t?: string) => {
  const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
  const from = f ? parse(zDate, f) : `${today.slice(0, 8)}01`, to = t ? parse(zDate, t) : today;
  return { from, to };
};

/**
 * Inventory (SRS 15 Release 2, separately approved). Store keeper runs the store; Principal / School Admin approve
 * requests above the school's limit; staff request items for their own use.
 */
@Controller('inventory')
export class InventoryController {
  constructor(private readonly svc: InventoryService) {}

  @Get('options') @Perm('inventory.manage', 'inventory.view', 'inventory.approve', 'inventory.request')
  options(@Auth() a: AuthCtx) { return this.svc.options(a); }

  @Get('settings') @Perm('inventory.manage', 'inventory.view')
  settings(@Auth() a: AuthCtx) { return this.svc.settings(a); }

  @Put('settings') @Perm('inventory.manage')
  saveSettings(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveSettings(a, parse(z.object({ approvalAbove: z.number().min(0).max(10_000_000) }), body)); }

  // ------------------------------------------------ stores and suppliers
  @Post('locations') @Perm('inventory.manage')
  addLocation(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.addLocation(a, parse(z.object({ name: str(2, 60), campusId: opt(zUuid) }), body)); }

  @Patch('locations/:id') @Perm('inventory.manage')
  updateLocation(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.updateLocation(a, parse(zUuid, id), parse(z.object({ name: str(2, 60).optional(), active: z.boolean().optional() }), body));
  }

  @Get('suppliers') @Perm('inventory.manage', 'inventory.view')
  suppliers(@Auth() a: AuthCtx) { return this.svc.suppliers(a); }

  @Post('suppliers') @Perm('inventory.manage')
  addSupplier(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveSupplier(a, null, parse(supplier, body)); }

  @Put('suppliers/:id') @Perm('inventory.manage')
  updateSupplier(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.saveSupplier(a, parse(zUuid, id), parse(supplier, body)); }

  // ------------------------------------------------ items
  @Get('items') @Perm('inventory.manage', 'inventory.view', 'inventory.approve', 'inventory.request')
  async items(@Auth() a: AuthCtx, @Query('q') search?: string, @Query('category') category?: string, @Query('location') location?: string,
    @Query('low') low?: string, @Query('all') all?: string) {
    const rows = await this.svc.items(a, { search, category, locationId: location ? parse(zUuid, location) : undefined, low: low === '1', includeInactive: all === '1' });
    if (a.perms['inventory.manage'] || a.perms['inventory.view'] || a.perms['inventory.approve']) return rows;
    // Staff choosing items for a request see what is in stock, not costs
    return rows.map((r: any) => ({ id: r.id, code: r.code, name: r.name, category: r.category, unit: r.unit, qty: r.qty, stores: r.stores }));
  }

  @Post('items') @Perm('inventory.manage')
  addItem(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveItem(a, null, parse(item, body)); }

  @Put('items/:id') @Perm('inventory.manage')
  updateItem(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.saveItem(a, parse(zUuid, id), parse(item, body)); }

  @Get('items/:id') @Perm('inventory.manage', 'inventory.view')
  getItem(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.item(a, parse(zUuid, id)); }

  @Get('items/:id/ledger.csv') @Perm('inventory.manage', 'inventory.view')
  async ledger(@Auth() a: AuthCtx, @Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const out = await this.svc.ledgerCsv(a, parse(zUuid, id));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stock-ledger.csv"');
    return out;
  }

  // ------------------------------------------------ stock movements
  @Post('receipts') @Perm('inventory.manage')
  receive(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.receive(a, parse(z.object({
      supplierId: opt(zUuid), locationId: zUuid, receivedOn: zDate, invoiceNo: opt(str(1, 60)), note: opt(str(1, 300)), lines,
    }), body));
  }

  @Get('receipts') @Perm('inventory.manage', 'inventory.view')
  receipts(@Auth() a: AuthCtx, @Query('supplier') supplier?: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.receipts(a, { supplierId: supplier ? parse(zUuid, supplier) : undefined, from: from ? parse(zDate, from) : undefined, to: to ? parse(zDate, to) : undefined });
  }

  @Get('receipts/:id') @Perm('inventory.manage', 'inventory.view')
  receipt(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.receipt(a, parse(zUuid, id)); }

  @Post('issues') @Perm('inventory.manage') @HttpCode(200)
  issue(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.issue(a, parse(z.object({ locationId: zUuid, staffId: opt(zUuid), department: opt(str(2, 60)), note: opt(str(1, 300)), lines }), body));
  }

  @Post('returns') @Perm('inventory.manage') @HttpCode(200)
  returnItem(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.returnItem(a, parse(z.object({ itemId: zUuid, locationId: zUuid, qty, staffId: opt(zUuid), reason: str(3, 300) }), body));
  }

  @Post('adjustments') @Perm('inventory.manage') @HttpCode(200)
  adjust(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.adjust(a, parse(z.object({ itemId: zUuid, locationId: zUuid, qty: z.number().min(-1_000_000).max(1_000_000), reason: str(3, 300) }), body));
  }

  @Post('transfers') @Perm('inventory.manage') @HttpCode(200)
  transfer(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.transfer(a, parse(z.object({ itemId: zUuid, fromId: zUuid, toId: zUuid, qty, note: opt(str(1, 300)) }), body));
  }

  // ------------------------------------------------ requisitions
  @Get('requisitions') @Perm('inventory.manage', 'inventory.view', 'inventory.approve', 'inventory.request')
  requisitions(@Auth() a: AuthCtx, @Query('status') status?: string, @Query('mine') mine?: string) {
    return this.svc.requisitions(a, { status: status ? parse(z.string().regex(/^[a-z_,]{3,80}$/), status) : undefined, mine: mine === '1' });
  }

  @Post('requisitions') @Perm('inventory.request', 'inventory.manage')
  createRequisition(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.createRequisition(a, parse(z.object({
      locationId: zUuid, purpose: str(3, 300), neededBy: opt(zDate),
      lines: z.array(z.object({ itemId: zUuid, qty })).min(1, 'Add at least one item').max(50),
    }), body));
  }

  @Get('requisitions/:id') @Perm('inventory.manage', 'inventory.view', 'inventory.approve', 'inventory.request')
  requisition(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.requisition(a, parse(zUuid, id)); }

  @Post('requisitions/:id/decide') @Perm('inventory.approve') @HttpCode(200)
  decide(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.decide(a, parse(zUuid, id), parse(z.object({
      approve: z.boolean(), note: opt(str(1, 300)), lines: z.array(z.object({ lineId: zUuid, qty: z.number().min(0).max(1_000_000) })).max(50).optional(),
    }), body));
  }

  @Post('requisitions/:id/issue') @Perm('inventory.manage') @HttpCode(200)
  issueRequisition(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.issueRequisition(a, parse(zUuid, id), parse(z.object({
      lines: z.array(z.object({ lineId: zUuid, qty: z.number().min(0).max(1_000_000) })).min(1).max(50), note: opt(str(1, 300)),
    }), body));
  }

  @Post('requisitions/:id/cancel') @Perm('inventory.request', 'inventory.manage') @HttpCode(200)
  cancelRequisition(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.cancelRequisition(a, parse(zUuid, id), parse(reason, body).reason);
  }

  // ------------------------------------------------ reports
  @Get('reports/stock.csv') @Perm('inventory.manage', 'inventory.view')
  async stockCsv(@Auth() a: AuthCtx, @Res({ passthrough: true }) res: Response) {
    const out = await this.svc.stockCsv(a);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="stock-on-hand.csv"');
    return out;
  }

  @Get('reports/consumption') @Perm('inventory.manage', 'inventory.view')
  async consumption(@Auth() a: AuthCtx, @Query('from') from: string | undefined, @Query('to') to: string | undefined, @Query('by') by: string | undefined,
    @Query('format') format: string | undefined, @Res({ passthrough: true }) res: Response) {
    const f = { ...period(from, to), by: parse(z.enum(['department', 'staff', 'item']).default('department'), by) };
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="store-consumption.csv"');
      return this.svc.consumptionCsv(a, f);
    }
    return this.svc.consumption(a, f);
  }
}
