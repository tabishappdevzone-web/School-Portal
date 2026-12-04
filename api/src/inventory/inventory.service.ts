import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { csv } from '../common/pdf';
import { nextCounter, todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

/** Store rules (Inventory → Settings). */
export interface InventorySettings {
  approvalAbove: number;          // requisitions worth more than this (Rs, at average cost) need the Principal or School Admin
}
export const DEFAULT_INVENTORY: InventorySettings = { approvalAbove: 5000 };
export const CATEGORIES = ['Stationery', 'Cleaning', 'Science lab', 'Computer lab', 'Sports', 'Art & craft', 'First aid', 'Printing', 'Kitchen', 'Maintenance', 'Other'];

const r2 = (n: number) => Math.round(n * 100) / 100;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const rs = (n: number) => `Rs ${Math.round(n).toLocaleString('en-PK')}`;

type Line = { itemId: string; qty: number; unitCost?: number };
type MoveOpts = {
  kind: 'receive' | 'issue' | 'return' | 'adjust' | 'transfer'; unitCost?: number; receiptId?: string | null; requisitionId?: string | null;
  staffId?: string | null; department?: string | null; transferId?: string | null; reason?: string | null;
};

/**
 * Inventory (SRS 15 Release 2, separately approved): the school store. Stock moves only through the ledger (inv_movement),
 * with the balance per store kept in inv_stock under row locks; cost is the weighted average. Staff request items;
 * requests above the school's limit are approved by the Principal or School Admin; the store keeper issues them.
 */
@Injectable()
export class InventoryService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ settings and options
  private async loadSettings(q: Q, tenantId: string): Promise<InventorySettings> {
    const t = await q.one<{ settings: any }>('SELECT settings FROM tenant WHERE id = $1', [tenantId]);
    return { ...DEFAULT_INVENTORY, ...(t?.settings?.inventory ?? {}) };
  }
  settings(a: AuthCtx) { return this.db.tx(a.tenantId, q => this.loadSettings(q, a.tenantId)); }
  saveSettings(a: AuthCtx, b: InventorySettings) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.loadSettings(q, a.tenantId);
      const next = { ...old, ...b };
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{inventory}', $2::jsonb) WHERE id = $1`, [a.tenantId, JSON.stringify(next)]);
      await audit(q, actor(a), 'inventory.settings_updated', 'tenant', a.tenantId, old, next);
      return next;
    });
  }

  /** A school's first store is created the first time inventory is opened. */
  private async ensureLocation(q: Q, tenantId: string) {
    if ((await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM inv_location`))!.n) return;
    await q.exec(`INSERT INTO inv_location (tenant_id, name) VALUES ($1, 'Main store') ON CONFLICT DO NOTHING`, [tenantId]);
  }

  async options(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureLocation(q, a.tenantId);
      const locations = await q.many(`SELECT l.id, l.name, l.active, l.campus_id AS "campusId", c.name AS campus FROM inv_location l LEFT JOIN campus c ON c.id = l.campus_id ORDER BY l.name`);
      const manage = !!(a.perms['inventory.manage'] || a.perms['inventory.view']);
      const suppliers = manage ? await q.many(`SELECT id, name FROM inv_supplier WHERE active ORDER BY name`) : [];
      const staff = manage ? await q.many(`SELECT id, full_name AS name, employee_no AS "employeeNo", department FROM staff WHERE status <> 'left' ORDER BY full_name`) : [];
      const campuses = manage ? await q.many(`SELECT id, name FROM campus ORDER BY name`) : [];
      const used = (await q.many<{ category: string }>(`SELECT DISTINCT category FROM inv_item ORDER BY 1`)).map(r => r.category);
      return { locations, suppliers, staff, campuses, categories: [...new Set([...CATEGORIES, ...used])], settings: await this.loadSettings(q, a.tenantId) };
    });
  }

  // ================================================================ locations and suppliers
  async addLocation(a: AuthCtx, b: { name: string; campusId?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      if (await q.one(`SELECT 1 FROM inv_location WHERE lower(name) = lower($1)`, [b.name])) throw Errors.field('name', 'A store with this name already exists');
      const l = (await q.one<{ id: string }>(`INSERT INTO inv_location (tenant_id, name, campus_id) VALUES ($1,$2,$3) RETURNING id`, [a.tenantId, b.name, b.campusId ?? null]))!;
      await audit(q, actor(a), 'inventory.location_added', 'inv_location', l.id, undefined, b);
      return { id: l.id };
    });
  }

  async updateLocation(a: AuthCtx, id: string, b: { name?: string; active?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const l = await q.one(`SELECT * FROM inv_location WHERE id = $1`, [id]);
      if (!l) throw Errors.notFound('Store');
      if (b.active === false) {
        const held = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM inv_stock WHERE location_id = $1 AND qty > 0`, [id]))!.n;
        if (held) throw Errors.conflict(`This store still holds ${held} item(s). Transfer the stock out first.`);
      }
      if (b.name && await q.one(`SELECT 1 FROM inv_location WHERE lower(name) = lower($1) AND id <> $2`, [b.name, id])) throw Errors.field('name', 'A store with this name already exists');
      await q.exec(`UPDATE inv_location SET name = coalesce($2, name), active = coalesce($3, active) WHERE id = $1`, [id, b.name ?? null, b.active ?? null]);
      await audit(q, actor(a), 'inventory.location_updated', 'inv_location', id, { name: l.name, active: l.active }, b);
      return { id };
    });
  }

  async suppliers(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT s.id, s.name, s.contact_person AS "contactPerson", s.phone, s.email, s.address, s.ntn, s.active,
              (SELECT count(*)::int FROM inv_receipt r WHERE r.supplier_id = s.id) AS receipts,
              (SELECT coalesce(sum(r.total), 0)::float FROM inv_receipt r WHERE r.supplier_id = s.id AND r.received_on >= current_date - 365) AS "lastYear",
              (SELECT max(r.received_on)::text FROM inv_receipt r WHERE r.supplier_id = s.id) AS "lastReceipt"
         FROM inv_supplier s ORDER BY s.active DESC, s.name`));
  }

  async saveSupplier(a: AuthCtx, id: string | null, b: { name: string; contactPerson?: string | null; phone?: string | null; email?: string | null; address?: string | null; ntn?: string | null; active?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      if (await q.one(`SELECT 1 FROM inv_supplier WHERE lower(name) = lower($1) AND id IS DISTINCT FROM $2::uuid`, [b.name, id])) throw Errors.field('name', 'A supplier with this name already exists');
      const vals = [b.name, b.contactPerson ?? null, b.phone ?? null, b.email ?? null, b.address ?? null, b.ntn ?? null];
      if (!id) {
        const s = (await q.one<{ id: string }>(`INSERT INTO inv_supplier (tenant_id, name, contact_person, phone, email, address, ntn) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [a.tenantId, ...vals]))!;
        await audit(q, actor(a), 'inventory.supplier_added', 'inv_supplier', s.id, undefined, b);
        return { id: s.id };
      }
      const old = await q.one(`SELECT * FROM inv_supplier WHERE id = $1`, [id]);
      if (!old) throw Errors.notFound('Supplier');
      await q.exec(`UPDATE inv_supplier SET name = $2, contact_person = $3, phone = $4, email = $5, address = $6, ntn = $7, active = coalesce($8, active) WHERE id = $1`, [id, ...vals, b.active ?? null]);
      await audit(q, actor(a), 'inventory.supplier_updated', 'inv_supplier', id, { name: old.name, active: old.active }, b);
      return { id };
    });
  }

  // ================================================================ items
  async items(a: AuthCtx, f: { search?: string; category?: string; locationId?: string; low?: boolean; includeInactive?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      await this.ensureLocation(q, a.tenantId);
      const rows = await q.many(
        `SELECT i.id, i.code, i.name, i.category, i.unit, i.reorder_level::float AS "reorderLevel", i.description, i.active,
                coalesce(sum(s.qty) FILTER (WHERE $3::uuid IS NULL OR s.location_id = $3), 0)::float AS qty,
                coalesce(sum(s.qty * s.avg_cost) FILTER (WHERE $3::uuid IS NULL OR s.location_id = $3), 0)::float AS value,
                coalesce(json_agg(json_build_object('locationId', s.location_id, 'qty', s.qty::float)) FILTER (WHERE s.qty > 0), '[]') AS stores
           FROM inv_item i LEFT JOIN inv_stock s ON s.item_id = i.id
          WHERE ($1::text IS NULL OR i.name ILIKE '%' || $1 || '%' OR i.code ILIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR i.category = $2) AND ($4 OR i.active)
          GROUP BY i.id ORDER BY i.category, i.name`,
        [f.search?.trim() || null, f.category || null, f.locationId || null, !!f.includeInactive]);
      for (const r of rows) {
        r.avgCost = r.qty ? r4(r.value / r.qty) : await this.lastCost(q, r.id);
        r.value = r2(r.value);
        r.low = r.active && r.reorderLevel > 0 && r.qty <= r.reorderLevel;
      }
      return f.low ? rows.filter(r => r.low) : rows;
    });
  }

  private async lastCost(q: Q, itemId: string) {
    const r = await q.one<{ c: string }>(`SELECT unit_cost AS c FROM inv_movement WHERE item_id = $1 AND kind = 'receive' ORDER BY created_at DESC LIMIT 1`, [itemId]);
    return r ? Number(r.c) : 0;
  }

  async saveItem(a: AuthCtx, id: string | null, b: { code: string; name: string; category: string; unit: string; reorderLevel: number; description?: string | null; active?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      if (await q.one(`SELECT 1 FROM inv_item WHERE upper(code) = upper($1) AND id IS DISTINCT FROM $2::uuid`, [b.code, id])) throw Errors.field('code', 'An item with this code already exists');
      if (!id) {
        const i = (await q.one<{ id: string }>(
          `INSERT INTO inv_item (tenant_id, code, name, category, unit, reorder_level, description) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [a.tenantId, b.code, b.name, b.category, b.unit, b.reorderLevel, b.description ?? null]))!;
        await audit(q, actor(a), 'inventory.item_added', 'inv_item', i.id, undefined, b);
        return { id: i.id };
      }
      const old = await q.one(`SELECT * FROM inv_item WHERE id = $1`, [id]);
      if (!old) throw Errors.notFound('Item');
      await q.exec(`UPDATE inv_item SET code = $2, name = $3, category = $4, unit = $5, reorder_level = $6, description = $7, active = coalesce($8, active) WHERE id = $1`,
        [id, b.code, b.name, b.category, b.unit, b.reorderLevel, b.description ?? null, b.active ?? null]);
      await audit(q, actor(a), 'inventory.item_updated', 'inv_item', id, { code: old.code, name: old.name, reorder: old.reorder_level, active: old.active }, b);
      return { id };
    });
  }

  async item(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const i = await q.one(`SELECT id, code, name, category, unit, reorder_level::float AS "reorderLevel", description, active FROM inv_item WHERE id = $1`, [id]);
      if (!i) throw Errors.notFound('Item');
      const stores = await q.many(
        `SELECT l.id AS "locationId", l.name AS location, coalesce(s.qty, 0)::float AS qty, coalesce(s.avg_cost, 0)::float AS "avgCost"
           FROM inv_location l LEFT JOIN inv_stock s ON s.location_id = l.id AND s.item_id = $1 WHERE l.active OR s.qty > 0 ORDER BY l.name`, [id]);
      const ledger = await q.many(
        `SELECT m.id, m.created_at AS at, m.kind, m.qty::float AS qty, m.unit_cost::float AS "unitCost", m.value::float AS value, m.balance_after::float AS balance,
                l.name AS location, m.reason, m.department, st.full_name AS "issuedTo", u.full_name AS by, r.receipt_no AS "receiptNo", sp.name AS supplier, rq.req_no AS "reqNo"
           FROM inv_movement m JOIN inv_location l ON l.id = m.location_id JOIN app_user u ON u.id = m.created_by
           LEFT JOIN staff st ON st.id = m.issued_to_staff_id LEFT JOIN inv_receipt r ON r.id = m.receipt_id LEFT JOIN inv_supplier sp ON sp.id = r.supplier_id
           LEFT JOIN inv_requisition rq ON rq.id = m.requisition_id
          WHERE m.item_id = $1 ORDER BY m.created_at DESC, m.id LIMIT 300`, [id]);
      const qty = stores.reduce((n: number, s: any) => n + s.qty, 0), value = stores.reduce((n: number, s: any) => n + s.qty * s.avgCost, 0);
      return { ...i, qty, value: r2(value), avgCost: qty ? r4(value / qty) : await this.lastCost(q, id), low: i.reorderLevel > 0 && qty <= i.reorderLevel, stores, ledger };
    });
  }

  // ================================================================ stock movements (the only way stock changes)
  /** Applies one ledger line under a row lock; returns the movement. Stock never goes below zero. */
  private async move(q: Q, a: AuthCtx, itemId: string, locationId: string, qty: number, o: MoveOpts) {
    await q.exec(`INSERT INTO inv_stock (tenant_id, item_id, location_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [a.tenantId, itemId, locationId]);
    const s = (await q.one<{ qty: string; avg_cost: string }>(`SELECT qty, avg_cost FROM inv_stock WHERE item_id = $1 AND location_id = $2 FOR UPDATE`, [itemId, locationId]))!;
    const have = Number(s.qty), avg = Number(s.avg_cost);
    const after = r2(have + qty);
    if (after < 0) {
      const it = await q.one<{ name: string; unit: string }>(`SELECT name, unit FROM inv_item WHERE id = $1`, [itemId]);
      throw new ApiError(409, 'INSUFFICIENT_STOCK', 'Not enough stock', `Only ${have} ${it?.unit ?? ''} of ${it?.name ?? 'this item'} in this store.`.replace(/\s+/g, ' '));
    }
    // Into the store at a given cost (receipts, transfers in) moves the average; everything else uses the current average.
    let unit = avg, nextAvg = avg;
    if (qty > 0 && o.unitCost != null) {
      unit = o.unitCost;
      nextAvg = after ? r4((have * avg + qty * unit) / after) : unit;
    } else if (qty > 0 && !have && !avg) {
      unit = nextAvg = await this.lastCost(q, itemId);
    }
    await q.exec(`UPDATE inv_stock SET qty = $3, avg_cost = $4 WHERE item_id = $1 AND location_id = $2`, [itemId, locationId, after, nextAvg]);
    const m = (await q.one<{ id: string }>(
      `INSERT INTO inv_movement (tenant_id, item_id, location_id, kind, qty, unit_cost, value, balance_after, receipt_id, requisition_id, issued_to_staff_id, department, transfer_id, reason, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
      [a.tenantId, itemId, locationId, o.kind, qty, unit, r2(qty * unit), after, o.receiptId ?? null, o.requisitionId ?? null, o.staffId ?? null,
        o.department ?? null, o.transferId ?? null, o.reason ?? null, a.userId]))!;
    return { id: m.id, unitCost: unit, balance: after };
  }

  private async activeLocation(q: Q, id: string) {
    const l = await q.one(`SELECT id, name, active FROM inv_location WHERE id = $1`, [id]);
    if (!l || !l.active) throw Errors.field('locationId', 'Choose an active store');
    return l;
  }
  private async activeItems(q: Q, ids: string[]) {
    const rows = await q.many<{ id: string; active: boolean }>(`SELECT id, active FROM inv_item WHERE id = ANY($1)`, [ids]);
    if (rows.length !== new Set(ids).size || rows.some(r => !r.active)) throw Errors.field('lines', 'Choose active items');
    if (new Set(ids).size !== ids.length) throw Errors.field('lines', 'Each item can appear only once');
  }

  /** Goods received note: stock in from a supplier at the invoice cost. */
  async receive(a: AuthCtx, b: { supplierId?: string | null; locationId: string; receivedOn: string; invoiceNo?: string | null; note?: string | null; lines: Line[] }) {
    if (b.receivedOn > todayIn(a.timezone)) throw Errors.field('receivedOn', 'The date cannot be in the future');
    return this.db.tx(a.tenantId, async q => {
      await this.activeLocation(q, b.locationId);
      await this.activeItems(q, b.lines.map(l => l.itemId));
      if (b.supplierId && !(await q.one(`SELECT 1 FROM inv_supplier WHERE id = $1 AND active`, [b.supplierId]))) throw Errors.field('supplierId', 'Choose an active supplier');
      const no = `GRN-${b.receivedOn.slice(0, 4)}-${String(await nextCounter(q, a.tenantId, `inv_grn_${b.receivedOn.slice(0, 4)}`)).padStart(4, '0')}`;
      const total = r2(b.lines.reduce((n, l) => n + l.qty * (l.unitCost ?? 0), 0));
      const r = (await q.one<{ id: string }>(
        `INSERT INTO inv_receipt (tenant_id, receipt_no, supplier_id, location_id, received_on, invoice_no, total, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [a.tenantId, no, b.supplierId ?? null, b.locationId, b.receivedOn, b.invoiceNo ?? null, total, b.note ?? null, a.userId]))!;
      for (const l of b.lines) await this.move(q, a, l.itemId, b.locationId, l.qty, { kind: 'receive', unitCost: l.unitCost ?? 0, receiptId: r.id });
      await audit(q, actor(a), 'inventory.received', 'inv_receipt', r.id, undefined, { receiptNo: no, lines: b.lines.length, total });
      return { id: r.id, receiptNo: no, total };
    });
  }

  async receipts(a: AuthCtx, f: { supplierId?: string; from?: string; to?: string }) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT r.id, r.receipt_no AS "receiptNo", r.received_on::text AS "receivedOn", r.invoice_no AS "invoiceNo", r.total::float AS total, r.note,
              s.name AS supplier, l.name AS location, u.full_name AS "receivedBy", (SELECT count(*)::int FROM inv_movement m WHERE m.receipt_id = r.id) AS lines
         FROM inv_receipt r JOIN inv_location l ON l.id = r.location_id JOIN app_user u ON u.id = r.created_by LEFT JOIN inv_supplier s ON s.id = r.supplier_id
        WHERE ($1::uuid IS NULL OR r.supplier_id = $1) AND ($2::date IS NULL OR r.received_on >= $2) AND ($3::date IS NULL OR r.received_on <= $3)
        ORDER BY r.received_on DESC, r.receipt_no DESC LIMIT 300`, [f.supplierId || null, f.from || null, f.to || null]));
  }

  async receipt(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one(
        `SELECT r.id, r.receipt_no AS "receiptNo", r.received_on::text AS "receivedOn", r.invoice_no AS "invoiceNo", r.total::float AS total, r.note,
                s.name AS supplier, l.name AS location, u.full_name AS "receivedBy", r.created_at AS "createdAt"
           FROM inv_receipt r JOIN inv_location l ON l.id = r.location_id JOIN app_user u ON u.id = r.created_by LEFT JOIN inv_supplier s ON s.id = r.supplier_id WHERE r.id = $1`, [id]);
      if (!r) throw Errors.notFound('Receipt');
      r.lines = await q.many(`SELECT i.code, i.name, i.unit, m.qty::float AS qty, m.unit_cost::float AS "unitCost", m.value::float AS value
                                FROM inv_movement m JOIN inv_item i ON i.id = m.item_id WHERE m.receipt_id = $1 ORDER BY i.name`, [id]);
      return r;
    });
  }

  /** Correction after a stock count, breakage, expiry or loss; always with a reason. */
  async adjust(a: AuthCtx, b: { itemId: string; locationId: string; qty: number; reason: string }) {
    if (!b.qty) throw Errors.field('qty', 'Enter a quantity to add or remove');
    return this.db.tx(a.tenantId, async q => {
      await this.activeLocation(q, b.locationId);
      const m = await this.move(q, a, b.itemId, b.locationId, b.qty, { kind: 'adjust', reason: b.reason });
      await audit(q, actor(a), 'inventory.adjusted', 'inv_item', b.itemId, undefined, { ...b, unitCost: m.unitCost });
      return { id: m.id, balance: m.balance };
    });
  }

  async transfer(a: AuthCtx, b: { itemId: string; fromId: string; toId: string; qty: number; note?: string | null }) {
    if (b.fromId === b.toId) throw Errors.field('toId', 'Choose a different store');
    return this.db.tx(a.tenantId, async q => {
      await this.activeLocation(q, b.fromId); await this.activeLocation(q, b.toId);
      const tid = randomUUID();
      const out = await this.move(q, a, b.itemId, b.fromId, -b.qty, { kind: 'transfer', transferId: tid, reason: b.note ?? null });
      await this.move(q, a, b.itemId, b.toId, b.qty, { kind: 'transfer', transferId: tid, unitCost: out.unitCost, reason: b.note ?? null });
      await audit(q, actor(a), 'inventory.transferred', 'inv_item', b.itemId, undefined, b);
      return { transferId: tid };
    });
  }

  /** Hand items over without a written request (counter issue), to a staff member or a department. */
  async issue(a: AuthCtx, b: { locationId: string; staffId?: string | null; department?: string | null; note?: string | null; lines: Line[] }) {
    if (!b.staffId && !b.department?.trim()) throw Errors.field('staffId', 'Choose who receives the items, or a department');
    return this.db.tx(a.tenantId, async q => {
      await this.activeLocation(q, b.locationId);
      await this.activeItems(q, b.lines.map(l => l.itemId));
      const st = b.staffId ? await q.one(`SELECT id, department, user_id FROM staff WHERE id = $1`, [b.staffId]) : null;
      if (b.staffId && !st) throw Errors.field('staffId', 'Choose a staff member');
      let value = 0;
      for (const l of b.lines) {
        const m = await this.move(q, a, l.itemId, b.locationId, -l.qty, { kind: 'issue', staffId: b.staffId ?? null, department: b.department?.trim() || st?.department || null, reason: b.note ?? null });
        value += l.qty * m.unitCost;
      }
      await audit(q, actor(a), 'inventory.issued', 'inv_location', b.locationId, undefined, { ...b, value: r2(value) });
      return { lines: b.lines.length, value: r2(value) };
    });
  }

  /** Unused items brought back to the store, at the current average cost. */
  async returnItem(a: AuthCtx, b: { itemId: string; locationId: string; qty: number; staffId?: string | null; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      await this.activeLocation(q, b.locationId);
      const st = b.staffId ? await q.one<{ department: string | null }>(`SELECT department FROM staff WHERE id = $1`, [b.staffId]) : null;
      const m = await this.move(q, a, b.itemId, b.locationId, b.qty, { kind: 'return', staffId: b.staffId ?? null, department: st?.department ?? null, reason: b.reason });
      await audit(q, actor(a), 'inventory.returned', 'inv_item', b.itemId, undefined, b);
      return { id: m.id, balance: m.balance };
    });
  }

  // ================================================================ requisitions
  private async userIdsWith(q: Q, perm: string, except?: string) {
    return (await q.many<{ user_id: string }>(
      `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role_permission rp ON rp.role_id = ur.role_id AND rp.permission_code = $1
         JOIN app_user u ON u.id = ur.user_id AND u.status = 'active' WHERE ur.valid_to IS NULL AND ur.user_id IS DISTINCT FROM $2::uuid`, [perm, except ?? null])).map(r => r.user_id);
  }

  async requisitions(a: AuthCtx, f: { status?: string; mine?: boolean }) {
    const all = !!(a.perms['inventory.manage'] || a.perms['inventory.view'] || a.perms['inventory.approve']) && !f.mine;
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT r.id, r.req_no AS "reqNo", r.status, r.purpose, r.needed_by::text AS "neededBy", r.est_value::float AS "estValue", r.needs_approval AS "needsApproval",
              r.created_at AS "createdAt", u.full_name AS "requestedBy", st.department, l.name AS location, d.full_name AS "decidedBy", r.decision_note AS "decisionNote",
              (SELECT count(*)::int FROM inv_requisition_line x WHERE x.requisition_id = r.id) AS lines, r.requested_by = $3 AS mine
         FROM inv_requisition r JOIN app_user u ON u.id = r.requested_by JOIN inv_location l ON l.id = r.location_id
         LEFT JOIN staff st ON st.id = r.staff_id LEFT JOIN app_user d ON d.id = r.decided_by
        WHERE ($1::text IS NULL OR r.status = ANY(string_to_array($1, ','))) AND ($2 OR r.requested_by = $3)
        ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 WHEN 'partly_issued' THEN 2 ELSE 3 END, r.created_at DESC LIMIT 300`,
      [f.status || null, all, a.userId]));
  }

  private async reqRow(q: Q, a: AuthCtx, id: string, lock = false) {
    const r = await q.one(`SELECT * FROM inv_requisition WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
    const staffView = !!(a.perms['inventory.manage'] || a.perms['inventory.view'] || a.perms['inventory.approve']);
    if (!r || (!staffView && r.requested_by !== a.userId)) throw Errors.notFound('Requisition');
    return r;
  }

  async requisition(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.reqRow(q, a, id);
      const head = await q.one(
        `SELECT u.full_name AS "requestedBy", st.department, st.designation, l.name AS location, d.full_name AS "decidedBy" FROM inv_requisition r
           JOIN app_user u ON u.id = r.requested_by JOIN inv_location l ON l.id = r.location_id LEFT JOIN staff st ON st.id = r.staff_id LEFT JOIN app_user d ON d.id = r.decided_by
          WHERE r.id = $1`, [id]);
      const lines = await q.many(
        `SELECT x.id, x.item_id AS "itemId", i.code, i.name, i.unit, x.qty_requested::float AS requested, x.qty_approved::float AS approved, x.qty_issued::float AS issued,
                coalesce(s.qty, 0)::float AS "inStore", coalesce(nullif(s.avg_cost, 0), 0)::float AS "avgCost"
           FROM inv_requisition_line x JOIN inv_item i ON i.id = x.item_id LEFT JOIN inv_stock s ON s.item_id = x.item_id AND s.location_id = $2
          WHERE x.requisition_id = $1 ORDER BY i.name`, [id, r.location_id]);
      return {
        id, reqNo: r.req_no, status: r.status, purpose: r.purpose, neededBy: r.needed_by, estValue: Number(r.est_value), needsApproval: r.needs_approval,
        createdAt: r.created_at, decidedAt: r.decided_at, decisionNote: r.decision_note, locationId: r.location_id, mine: r.requested_by === a.userId, ...head, lines,
      };
    });
  }

  /** A staff request. Worth up to the school's limit it goes straight to the store; above it the Principal or School Admin decides. */
  async createRequisition(a: AuthCtx, b: { locationId: string; purpose: string; neededBy?: string | null; lines: { itemId: string; qty: number }[] }) {
    if (b.neededBy && b.neededBy < todayIn(a.timezone)) throw Errors.field('neededBy', 'The date cannot be in the past');
    return this.db.tx(a.tenantId, async q => {
      await this.activeLocation(q, b.locationId);
      await this.activeItems(q, b.lines.map(l => l.itemId));
      const s = await this.loadSettings(q, a.tenantId);
      let est = 0;
      for (const l of b.lines) {
        const st = await q.one<{ avg: string }>(`SELECT nullif(avg_cost, 0) AS avg FROM inv_stock WHERE item_id = $1 AND location_id = $2`, [l.itemId, b.locationId]);
        est += l.qty * (st?.avg != null ? Number(st.avg) : await this.lastCost(q, l.itemId));
      }
      est = r2(est);
      const needs = est > s.approvalAbove;
      const no = `REQ-${todayIn(a.timezone).slice(0, 4)}-${String(await nextCounter(q, a.tenantId, `inv_req_${todayIn(a.timezone).slice(0, 4)}`)).padStart(4, '0')}`;
      const r = (await q.one<{ id: string }>(
        `INSERT INTO inv_requisition (tenant_id, req_no, requested_by, staff_id, location_id, purpose, needed_by, status, needs_approval, est_value)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [a.tenantId, no, a.userId, a.staffId, b.locationId, b.purpose, b.neededBy ?? null, needs ? 'pending' : 'approved', needs, est]))!;
      for (const l of b.lines) {
        await q.exec(`INSERT INTO inv_requisition_line (tenant_id, requisition_id, item_id, qty_requested, qty_approved) VALUES ($1,$2,$3,$4,$5)`,
          [a.tenantId, r.id, l.itemId, l.qty, needs ? null : l.qty]);
      }
      const who = (await q.one<{ full_name: string }>(`SELECT full_name FROM app_user WHERE id = $1`, [a.userId]))!.full_name;
      await this.notifications.notify(q, a.tenantId, needs
        ? { event: 'REQUISITION_SUBMITTED', dedupeKey: `invreq:${r.id}:submitted`, toUsers: await this.userIdsWith(q, 'inventory.approve', a.userId), link: `/inventory?tab=requisitions&id=${r.id}`,
            title: `Store request to approve: ${no}`, body: `${who} asks for ${b.lines.length} item(s), about ${rs(est)}: ${b.purpose}` }
        : { event: 'REQUISITION_SUBMITTED', dedupeKey: `invreq:${r.id}:submitted`, toUsers: await this.userIdsWith(q, 'inventory.manage', a.userId), link: `/inventory?tab=requisitions&id=${r.id}`,
            title: `Store request to issue: ${no}`, body: `${who} asks for ${b.lines.length} item(s): ${b.purpose}` });
      await audit(q, actor(a), 'inventory.requested', 'inv_requisition', r.id, undefined, { reqNo: no, lines: b.lines.length, est, needsApproval: needs });
      return { id: r.id, reqNo: no, status: needs ? 'pending' : 'approved', estValue: est, needsApproval: needs };
    });
  }

  /** Approve (optionally fewer than asked) or reject. Nobody decides their own request. */
  async decide(a: AuthCtx, id: string, b: { approve: boolean; note?: string | null; lines?: { lineId: string; qty: number }[] }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.reqRow(q, a, id, true);
      if (r.status !== 'pending') throw Errors.conflict('Only a request waiting for approval can be decided.');
      if (r.requested_by === a.userId) throw Errors.forbidden('Someone else must approve your own request.');
      if (!b.approve && !b.note?.trim()) throw Errors.field('note', 'Give a reason for the person who asked', 'REQUIRED');
      const lines = await q.many(`SELECT id, qty_requested FROM inv_requisition_line WHERE requisition_id = $1`, [id]);
      if (b.approve) {
        for (const l of lines) {
          const c = b.lines?.find(x => x.lineId === l.id);
          const qty = c ? c.qty : Number(l.qty_requested);
          if (qty > Number(l.qty_requested)) throw Errors.field('lines', 'You can approve up to the quantity asked for');
          await q.exec(`UPDATE inv_requisition_line SET qty_approved = $2 WHERE id = $1`, [l.id, qty]);
        }
        if (lines.every(l => (b.lines?.find(x => x.lineId === l.id)?.qty ?? 1) === 0)) throw Errors.field('lines', 'Approve at least one item, or reject the request');
      }
      const status = b.approve ? 'approved' : 'rejected';
      await q.exec(`UPDATE inv_requisition SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4, updated_at = now() WHERE id = $1`, [id, status, a.userId, b.note ?? null]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'REQUISITION_DECISION', dedupeKey: `invreq:${id}:${status}`, toUsers: [r.requested_by], link: `/inventory?tab=requisitions&id=${id}`,
        title: `Store request ${status}: ${r.req_no}`, body: b.note?.trim() || (b.approve ? 'Collect the items from the store when you are told they are ready.' : 'Your request was not approved.'),
      });
      if (b.approve) {
        await this.notifications.notify(q, a.tenantId, {
          event: 'REQUISITION_SUBMITTED', dedupeKey: `invreq:${id}:to_issue`, toUsers: await this.userIdsWith(q, 'inventory.manage', a.userId), link: `/inventory?tab=requisitions&id=${id}`,
          title: `Store request to issue: ${r.req_no}`, body: r.purpose,
        });
      }
      await audit(q, actor(a), `inventory.requisition_${status}`, 'inv_requisition', id, { status: 'pending' }, { status, note: b.note, lines: b.lines });
      return { id, status };
    });
  }

  /** Issue an approved request from its store, in full or in part. */
  async issueRequisition(a: AuthCtx, id: string, b: { lines: { lineId: string; qty: number }[]; note?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.reqRow(q, a, id, true);
      if (!['approved', 'partly_issued'].includes(r.status)) throw Errors.conflict('Only an approved request can be issued.');
      const st = r.staff_id ? await q.one<{ department: string | null }>(`SELECT department FROM staff WHERE id = $1`, [r.staff_id]) : null;
      const lines = await q.many(`SELECT id, item_id, qty_approved, qty_issued FROM inv_requisition_line WHERE requisition_id = $1 FOR UPDATE`, [id]);
      let issued = 0;
      for (const x of b.lines) {
        if (!x.qty) continue;
        const l = lines.find(y => y.id === x.lineId);
        if (!l) throw Errors.field('lines', 'Unknown line');
        const left = Number(l.qty_approved) - Number(l.qty_issued);
        if (x.qty > left) throw Errors.field('lines', `At most ${left} more can be issued for this item`);
        await this.move(q, a, l.item_id, r.location_id, -x.qty, { kind: 'issue', requisitionId: id, staffId: r.staff_id, department: st?.department ?? null, reason: b.note ?? null });
        await q.exec(`UPDATE inv_requisition_line SET qty_issued = qty_issued + $2 WHERE id = $1`, [l.id, x.qty]);
        issued++;
      }
      if (!issued) throw Errors.field('lines', 'Enter a quantity to issue');
      const done = (await q.one<{ open: number }>(`SELECT count(*) FILTER (WHERE qty_issued < qty_approved)::int AS open FROM inv_requisition_line WHERE requisition_id = $1`, [id]))!.open === 0;
      const status = done ? 'issued' : 'partly_issued';
      await q.exec(`UPDATE inv_requisition SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
      await this.notifications.notify(q, a.tenantId, {
        event: 'REQUISITION_ISSUED', dedupeKey: `invreq:${id}:issued:${Date.now()}`, toUsers: [r.requested_by], link: `/inventory?tab=requisitions&id=${id}`,
        title: `Store items ready: ${r.req_no}`, body: done ? 'All items on your request have been issued.' : 'Part of your request has been issued; the rest follows when stock arrives.',
      });
      await audit(q, actor(a), 'inventory.requisition_issued', 'inv_requisition', id, { status: r.status }, { status, lines: b.lines });
      return { id, status };
    });
  }

  async cancelRequisition(a: AuthCtx, id: string, reason: string) {
    return this.db.tx(a.tenantId, async q => {
      const r = await this.reqRow(q, a, id, true);
      const manager = !!a.perms['inventory.manage'];
      if (r.requested_by !== a.userId && !manager) throw Errors.forbidden();
      if (r.status === 'partly_issued' && manager) {
        // The rest will not be issued: close it as issued with what was handed over
        await q.exec(`UPDATE inv_requisition_line SET qty_approved = qty_issued WHERE requisition_id = $1`, [id]);
        await q.exec(`UPDATE inv_requisition SET status = 'issued', decision_note = coalesce(decision_note || ' · ', '') || $2, updated_at = now() WHERE id = $1`, [id, `Rest not issued: ${reason}`]);
        await audit(q, actor(a), 'inventory.requisition_closed', 'inv_requisition', id, { status: r.status }, { status: 'issued', reason });
        return { id, status: 'issued' };
      }
      if (!['pending', 'approved'].includes(r.status)) throw Errors.conflict('Only a request that has not been issued can be cancelled.');
      await q.exec(`UPDATE inv_requisition SET status = 'cancelled', decision_note = $2, updated_at = now() WHERE id = $1`, [id, reason]);
      if (r.requested_by !== a.userId) {
        await this.notifications.notify(q, a.tenantId, {
          event: 'REQUISITION_DECISION', dedupeKey: `invreq:${id}:cancelled`, toUsers: [r.requested_by], link: `/inventory?tab=requisitions&id=${id}`,
          title: `Store request cancelled: ${r.req_no}`, body: reason,
        });
      }
      await audit(q, actor(a), 'inventory.requisition_cancelled', 'inv_requisition', id, { status: r.status }, { status: 'cancelled', reason });
      return { id, status: 'cancelled' };
    });
  }

  // ================================================================ reports
  async stockCsv(a: AuthCtx) {
    const items = await this.items(a, { includeInactive: false });
    const locs = await this.db.tx(a.tenantId, q => q.many<{ id: string; name: string }>(`SELECT id, name FROM inv_location WHERE active ORDER BY name`));
    return csv(['Code', 'Item', 'Category', 'Unit', ...locs.map(l => l.name), 'Total', 'Reorder level', 'Average cost (Rs)', 'Value (Rs)', 'Low stock'],
      items.map((i: any) => [i.code, i.name, i.category, i.unit, ...locs.map(l => i.stores.find((s: any) => s.locationId === l.id)?.qty ?? 0), i.qty, i.reorderLevel,
        i.avgCost.toFixed(2), i.value.toFixed(2), i.low ? 'yes' : '']));
  }

  /** Items used in a period (issues less returns), by department, staff member or item. */
  async consumption(a: AuthCtx, f: { from: string; to: string; by: 'department' | 'staff' | 'item' }) {
    const key = f.by === 'staff' ? `coalesce(st.full_name, 'Not named')` : f.by === 'item' ? `i.name || ' (' || i.unit || ')'` : `coalesce(m.department, 'Not set')`;
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT ${key} AS label, count(DISTINCT m.item_id)::int AS items, sum(-m.qty)::float AS qty, sum(-m.value)::float AS value
           FROM inv_movement m JOIN inv_item i ON i.id = m.item_id LEFT JOIN staff st ON st.id = m.issued_to_staff_id
          WHERE m.kind IN ('issue','return') AND m.created_at >= $1::date AND m.created_at < $2::date + 1
          GROUP BY 1 HAVING sum(-m.value) <> 0 ORDER BY 4 DESC`, [f.from, f.to]);
      const total = r2(rows.reduce((n: number, r: any) => n + r.value, 0));
      return { ...f, rows: rows.map((r: any) => ({ ...r, value: r2(r.value), qty: r2(r.qty) })), total };
    });
  }

  async consumptionCsv(a: AuthCtx, f: { from: string; to: string; by: 'department' | 'staff' | 'item' }) {
    const r = await this.consumption(a, f);
    return csv([f.by === 'item' ? 'Item' : f.by === 'staff' ? 'Staff member' : 'Department', 'Different items', 'Quantity', 'Value (Rs)'],
      [...r.rows.map((x: any) => [x.label, x.items, x.qty, x.value.toFixed(2)]), ['Total', '', '', r.total.toFixed(2)]]);
  }

  async ledgerCsv(a: AuthCtx, itemId: string) {
    const d = await this.item(a, itemId);
    return csv(['Date', 'Store', 'Movement', 'Quantity', 'Unit cost (Rs)', 'Value (Rs)', 'Balance', 'Reference', 'Issued to', 'Department', 'Reason', 'By'],
      d.ledger.map((m: any) => [new Date(m.at).toISOString().slice(0, 16).replace('T', ' '), m.location, m.kind, m.qty, Number(m.unitCost).toFixed(2), Number(m.value).toFixed(2), m.balance,
        m.receiptNo ?? m.reqNo ?? '', m.issuedTo ?? '', m.department ?? '', m.reason ?? (m.supplier ? `Supplier: ${m.supplier}` : ''), m.by]));
  }

  // ================================================================ alerts and dashboards
  private async lowItems(q: Q) {
    return q.many<{ id: string; name: string; unit: string; qty: number; reorder: number }>(
      `SELECT i.id, i.name, i.unit, coalesce(sum(s.qty), 0)::float AS qty, i.reorder_level::float AS reorder FROM inv_item i LEFT JOIN inv_stock s ON s.item_id = i.id
        WHERE i.active AND i.reorder_level > 0 GROUP BY i.id HAVING coalesce(sum(s.qty), 0) <= i.reorder_level ORDER BY i.name`);
  }

  /** Daily: one low-stock alert to the store (scheduler, from 08:00). */
  async lowStockDaily(q: Q, tenantId: string, date: string) {
    const low = await this.lowItems(q);
    if (!low.length) return 0;
    const users = await this.userIdsWith(q, 'inventory.manage');
    const list = low.slice(0, 6).map(i => `${i.name} (${i.qty} ${i.unit})`).join(', ') + (low.length > 6 ? ` and ${low.length - 6} more` : '');
    await this.notifications.notify(q, tenantId, {
      event: 'INVENTORY_LOW_STOCK', dedupeKey: `invlow:${date}`, toUsers: users, link: '/inventory?low=1',
      title: `${low.length} item(s) at or below reorder level`, body: list,
    });
    return low.length;
  }

  async dashboardTiles(q: Q, a: AuthCtx) {
    const out: any[] = [];
    if (a.perms['inventory.manage']) {
      const n = (await q.one<{ issue: number }>(`SELECT count(*) FILTER (WHERE status IN ('approved','partly_issued'))::int AS issue FROM inv_requisition`))!;
      out.push({ key: 'invIssue', label: 'Store requests to issue', value: n.issue, link: '/inventory?tab=requisitions' });
      out.push({ key: 'invLow', label: 'Items low in stock', value: (await this.lowItems(q)).length, link: '/inventory?low=1' });
    }
    if (a.perms['inventory.approve']) {
      const n = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM inv_requisition WHERE status = 'pending' AND requested_by <> $1`, [a.userId]))!.n;
      if (n) out.push({ key: 'invApprove', label: 'Store requests to approve', value: n, link: '/inventory?tab=requisitions' });
    }
    return out;
  }
}
