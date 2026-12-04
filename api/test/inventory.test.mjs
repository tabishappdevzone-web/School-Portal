// Inventory (Release 2, separately approved): the school store. Items, suppliers, goods received at weighted average
// cost, issues, returns, adjustments with a reason, transfers between stores; stock never below zero and the ledger is
// append-only. Staff requisitions: small ones go straight to the store, larger ones need the Principal / School Admin
// (never their own); issued in part or full. Low-stock alerts and reports.
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let admin, principal, store, accountant, usman, sana, amna, tenantId, opts;
const tok = u => ({ token: u.accessToken });
const pkToday = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);

async function sql(text, params = []) {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
    return (await c.query(text, params)).rows;
  } finally { await c.end(); }
}
const items = async (u = store, qs = '') => (await api('GET', `/inventory/items${qs}`, tok(u))).data;
const byCode = async (code, u = store) => (await items(u)).find(i => i.code === code);
const loc = name => opts.locations.find(l => l.name === name).id;

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  store = await signIn('bfschool', 'store@brightfuture.edu.pk');
  accountant = await signIn('bfschool', 'accounts@brightfuture.edu.pk');
  usman = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  sana = await signIn('bfschool', 'sana@brightfuture.edu.pk');
  amna = await signIn('bfschool', 'amna@brightfuture.edu.pk');
  tenantId = (await sql(`SELECT id FROM portal.tenant WHERE code = 'bfschool'`))[0].id;
  opts = (await api('GET', '/inventory/options', tok(store))).data;
});

test('stock on hand with weighted average cost; receipts move the average; low stock; only store staff see costs', async () => {
  const markers = await byCode('STA-001');
  // 40 @ 850 and later 20 @ 900 received: the average is between the two
  assert.ok(markers.avgCost > 850 && markers.avgCost < 900, String(markers.avgCost));
  assert.equal(markers.stores.length, 2, 'held in both stores');
  const low = await items(store, '?low=1');
  assert.ok(low.some(i => i.code === 'PRN-001') && low.some(i => i.code === 'LAB-001'));
  assert.ok(low.every(i => i.qty <= i.reorderLevel));

  // Teachers choose items for a request: quantities but no costs; and no access to receipts, suppliers or the ledger
  const t = await items(usman);
  assert.ok(t.length > 10);
  assert.equal(t[0].avgCost, undefined);
  assert.equal(t[0].value, undefined);
  assert.equal((await api('GET', '/inventory/suppliers', tok(usman))).status, 403);
  assert.equal((await api('GET', `/inventory/items/${markers.id}`, tok(usman))).status, 403);
  assert.equal((await api('POST', '/inventory/receipts', { ...tok(accountant), body: {} })).status, 403, 'accountant only views');
  assert.equal((await api('GET', '/inventory/reports/stock.csv', tok(accountant))).status, 200);

  // A new receipt at a higher price moves the average; the GRN total is quantity × cost
  const sup = opts.suppliers.find(s => s.name === 'Al-Noor Stationers').id;
  const before = await byCode('STA-001');
  const mainBefore = before.stores.find(s => s.locationId === loc('Main store')).qty;
  const rec = await api('POST', '/inventory/receipts', { ...tok(store), body: {
    supplierId: sup, locationId: loc('Main store'), receivedOn: pkToday, invoiceNo: 'AN-9001', lines: [{ itemId: before.id, qty: 10, unitCost: 1000 }] } });
  assert.equal(rec.status, 201, JSON.stringify(rec.data));
  assert.match(rec.data.receiptNo, /^GRN-\d{4}-\d{4}$/);
  assert.equal(rec.data.total, 10000);
  const d = (await api('GET', `/inventory/items/${before.id}`, tok(store))).data;
  const main = d.stores.find(s => s.locationId === loc('Main store'));
  assert.equal(main.qty, mainBefore + 10);
  assert.ok(main.avgCost > before.avgCost && main.avgCost < 1000);
  assert.equal(d.ledger[0].kind, 'receive');
  assert.equal(d.ledger[0].receiptNo, rec.data.receiptNo);
  assert.equal(d.ledger[0].balance, mainBefore + 10);

  // Validation: future date, inactive store/item, duplicate item on a receipt
  assert.equal((await api('POST', '/inventory/receipts', { ...tok(store), body: { locationId: loc('Main store'), receivedOn: '2099-01-01', lines: [{ itemId: before.id, qty: 1, unitCost: 1 }] } })).status, 422);
  assert.equal((await api('POST', '/inventory/receipts', { ...tok(store), body: { locationId: loc('Main store'), receivedOn: pkToday,
    lines: [{ itemId: before.id, qty: 1, unitCost: 1 }, { itemId: before.id, qty: 2, unitCost: 1 }] } })).status, 422);
});

test('issues, returns, adjustments and transfers: never below zero, adjustments need a reason, ledger is append-only', async () => {
  const toner = await byCode('PRN-001');
  const main = loc('Main store'), north = loc('North Campus store');
  const have = toner.stores.find(s => s.locationId === main)?.qty ?? 0;
  const over = await api('POST', '/inventory/issues', { ...tok(store), body: { locationId: main, department: 'Administration', lines: [{ itemId: toner.id, qty: have + 1 }] } });
  assert.equal(over.status, 409);
  assert.equal(over.data.code, 'INSUFFICIENT_STOCK');
  assert.equal((await api('POST', '/inventory/issues', { ...tok(store), body: { locationId: main, lines: [{ itemId: toner.id, qty: 1 }] } })).status, 422, 'who receives it');
  const usmanStaff = opts.staff.find(s => s.name === 'Usman Tariq').id;
  const iss = await api('POST', '/inventory/issues', { ...tok(store), body: { locationId: main, staffId: usmanStaff, note: 'Computer lab printer', lines: [{ itemId: toner.id, qty: 1 }] } });
  assert.equal(iss.status, 200);
  assert.ok(iss.data.value > 6000, 'issued at average cost');
  const ret = await api('POST', '/inventory/returns', { ...tok(store), body: { itemId: toner.id, locationId: main, qty: 1, staffId: usmanStaff, reason: 'Wrong model' } });
  assert.equal(ret.status, 200);
  assert.equal(ret.data.balance, have);

  // Adjustment: needs a reason; cannot go below zero
  assert.equal((await api('POST', '/inventory/adjustments', { ...tok(store), body: { itemId: toner.id, locationId: main, qty: -1 } })).status, 422);
  assert.equal((await api('POST', '/inventory/adjustments', { ...tok(store), body: { itemId: toner.id, locationId: main, qty: -(have + 5), reason: 'Count' } })).status, 409);
  const adj = await api('POST', '/inventory/adjustments', { ...tok(store), body: { itemId: toner.id, locationId: main, qty: 1, reason: 'Found in the office cupboard (stock count)' } });
  assert.equal(adj.status, 200);
  assert.equal(adj.data.balance, have + 1);

  // Transfer keeps the cost and moves stock between stores
  const chalk = await byCode('STA-003');
  const tr = await api('POST', '/inventory/transfers', { ...tok(store), body: { itemId: chalk.id, fromId: main, toId: north, qty: 2, note: 'Requested by North Campus' } });
  assert.equal(tr.status, 200);
  const legs = await sql(`SELECT location_id, qty::float AS qty, unit_cost::float AS cost FROM portal.inv_movement WHERE transfer_id = $1 ORDER BY qty`, [tr.data.transferId]);
  assert.deepEqual(legs.map(l => l.qty), [-2, 2]);
  assert.equal(legs[0].cost, legs[1].cost);
  assert.equal((await api('POST', '/inventory/transfers', { ...tok(store), body: { itemId: chalk.id, fromId: main, toId: main, qty: 1 } })).status, 422);

  // The ledger and stock always agree, and the ledger cannot be edited
  const mismatch = await sql(`SELECT s.item_id FROM portal.inv_stock s
      WHERE s.qty <> coalesce((SELECT sum(m.qty) FROM portal.inv_movement m WHERE m.item_id = s.item_id AND m.location_id = s.location_id), 0)`);
  assert.deepEqual(mismatch, [], 'balance = sum of the ledger for every item and store');
  const grants = (await sql(`SELECT has_table_privilege('portal_app', 'portal.inv_movement', 'UPDATE') AS u, has_table_privilege('portal_app', 'portal.inv_movement', 'DELETE') AS d`))[0];
  assert.deepEqual(grants, { u: false, d: false }, 'the app cannot edit or delete ledger lines');
});

test('requisitions: small ones go to the store, larger ones need approval (not by the requester); partial issue', async () => {
  const markers = await byCode('STA-001', sana), glue = await byCode('STA-007', sana), tubes = await byCode('LAB-001', amna);
  // Small request → approved at once, store keeper told
  const small = await api('POST', '/inventory/requisitions', { ...tok(sana), body: { locationId: loc('Main store'), purpose: 'Class 4 display board', lines: [{ itemId: markers.id, qty: 1 }, { itemId: glue.id, qty: 2 }] } });
  assert.equal(small.status, 201, JSON.stringify(small.data));
  assert.equal(small.data.status, 'approved');
  assert.equal(small.data.needsApproval, false);
  assert.ok((await sql(`SELECT 1 FROM portal.notification_job WHERE event_code = 'REQUISITION_SUBMITTED' AND dedupe_key = $1`, [`invreq:${small.data.id}:submitted`])).length);

  // Others cannot see Sana's request; she sees only her own list
  assert.equal((await api('GET', `/inventory/requisitions/${small.data.id}`, tok(usman))).status, 404);
  const mine = (await api('GET', '/inventory/requisitions', tok(sana))).data;
  assert.ok(mine.length >= 2 && mine.every(r => r.mine));

  // Store issues it in full → issued, Sana told
  const d = (await api('GET', `/inventory/requisitions/${small.data.id}`, tok(store))).data;
  const iss = await api('POST', `/inventory/requisitions/${small.data.id}/issue`, { ...tok(store), body: { lines: d.lines.map(l => ({ lineId: l.id, qty: l.approved })) } });
  assert.equal(iss.status, 200, JSON.stringify(iss.data));
  assert.equal(iss.data.status, 'issued');
  const mv = await sql(`SELECT m.issued_to_staff_id IS NOT NULL AS named, m.department FROM portal.inv_movement m WHERE m.requisition_id = $1`, [small.data.id]);
  assert.ok(mv.length === 2 && mv.every(m => m.named && m.department === 'Teaching'));

  // Large request (above Rs 5,000) → pending; the Principal decides; the requester cannot approve their own
  const big = await api('POST', '/inventory/requisitions', { ...tok(amna), body: { locationId: loc('Main store'), purpose: 'Board practical exam', neededBy: pkToday, lines: [{ itemId: tubes.id, qty: 15 }] } });
  assert.equal(big.status, 201);
  assert.equal(big.data.status, 'pending');
  assert.equal((await api('POST', `/inventory/requisitions/${big.data.id}/issue`, { ...tok(store), body: { lines: [{ lineId: big.data.id, qty: 1 }] } })).status, 409, 'not before approval');
  assert.equal((await api('POST', `/inventory/requisitions/${big.data.id}/decide`, { ...tok(store), body: { approve: true } })).status, 403, 'store keeper does not approve');
  const dash = (await api('GET', '/dashboards/me', tok(principal))).data;
  assert.ok(dash.tiles.some(t => t.key === 'invApprove' && t.value >= 1));
  assert.equal((await api('POST', `/inventory/requisitions/${big.data.id}/decide`, { ...tok(principal), body: { approve: false } })).status, 422, 'rejection needs a reason');
  const bd = (await api('GET', `/inventory/requisitions/${big.data.id}`, tok(principal))).data;
  const tooMany = await api('POST', `/inventory/requisitions/${big.data.id}/decide`, { ...tok(principal), body: { approve: true, lines: [{ lineId: bd.lines[0].id, qty: 20 }] } });
  assert.equal(tooMany.status, 422);
  const ok = await api('POST', `/inventory/requisitions/${big.data.id}/decide`, { ...tok(principal), body: { approve: true, note: 'Approved 10 for now', lines: [{ lineId: bd.lines[0].id, qty: 10 }] } });
  assert.equal(ok.status, 200);
  assert.ok((await sql(`SELECT 1 FROM portal.notification_job WHERE event_code = 'REQUISITION_DECISION' AND dedupe_key = $1`, [`invreq:${big.data.id}:approved`])).length);

  // Only a few test tubes are in stock: more than the stock is refused; a part issue leaves it partly issued
  const inStore = (await api('GET', `/inventory/requisitions/${big.data.id}`, tok(store))).data.lines[0].inStore;
  assert.ok(inStore < 10);
  assert.equal((await api('POST', `/inventory/requisitions/${big.data.id}/issue`, { ...tok(store), body: { lines: [{ lineId: bd.lines[0].id, qty: 10 }] } })).status, 409);
  const part = await api('POST', `/inventory/requisitions/${big.data.id}/issue`, { ...tok(store), body: { lines: [{ lineId: bd.lines[0].id, qty: inStore }] } });
  assert.equal(part.status, 200);
  assert.equal(part.data.status, 'partly_issued');
  assert.equal((await api('POST', `/inventory/requisitions/${big.data.id}/issue`, { ...tok(store), body: { lines: [{ lineId: bd.lines[0].id, qty: 11 - inStore }] } })).status, 422, 'not more than approved');
  // The store closes the rest
  const close = await api('POST', `/inventory/requisitions/${big.data.id}/cancel`, { ...tok(store), body: { reason: 'Rest out of stock; new order placed' } });
  assert.equal(close.data.status, 'issued');

  // A requester cancels their own pending request; not someone else's
  const own = await api('POST', '/inventory/requisitions', { ...tok(amna), body: { locationId: loc('Main store'), purpose: 'Spare litmus', lines: [{ itemId: (await byCode('LAB-002', amna)).id, qty: 1 }] } });
  assert.equal((await api('POST', `/inventory/requisitions/${own.data.id}/cancel`, { ...tok(usman), body: { reason: 'Not mine' } })).status, 404);
  assert.equal((await api('POST', `/inventory/requisitions/${own.data.id}/cancel`, { ...tok(amna), body: { reason: 'Found some in the lab' } })).data.status, 'cancelled');

  // Approval limit is a school setting
  assert.equal((await api('PUT', '/inventory/settings', { ...tok(principal), body: { approvalAbove: 0 } })).status, 403);
  assert.equal((await api('PUT', '/inventory/settings', { ...tok(store), body: { approvalAbove: 0 } })).status, 200);
  const nowPending = await api('POST', '/inventory/requisitions', { ...tok(usman), body: { locationId: loc('Main store'), purpose: 'One glue stick', lines: [{ itemId: glue.id, qty: 1 }] } });
  assert.equal(nowPending.data.status, 'pending');
  await api('PUT', '/inventory/settings', { ...tok(store), body: { approvalAbove: 5000 } });
});

test('items, suppliers, stores; reports; daily low-stock alert', async () => {
  const add = await api('POST', '/inventory/items', { ...tok(store), body: { code: 'sta-099', name: 'Highlighter', category: 'Stationery', unit: 'pcs', reorderLevel: 10 } });
  assert.equal(add.status, 201);
  assert.equal((await api('POST', '/inventory/items', { ...tok(store), body: { code: 'STA-099', name: 'Dup', category: 'Stationery', unit: 'pcs' } })).status, 422);
  const hl = await byCode('STA-099');
  assert.equal(hl.qty, 0);
  assert.equal(hl.low, true, 'nothing in stock is below the reorder level');
  assert.equal((await api('POST', '/inventory/suppliers', { ...tok(store), body: { name: 'Al-Noor Stationers' } })).status, 422);
  const sup = await api('POST', '/inventory/suppliers', { ...tok(store), body: { name: 'City Paper House', phone: '+92 42 1234567', email: 'orders@citypaper.example.pk' } });
  assert.equal(sup.status, 201);
  const sups = (await api('GET', '/inventory/suppliers', tok(accountant))).data;
  assert.ok(sups.find(s => s.name === 'Al-Noor Stationers').receipts >= 2);

  // A store with stock cannot be closed
  assert.equal((await api('PATCH', `/inventory/locations/${loc('North Campus store')}`, { ...tok(store), body: { active: false } })).status, 409);
  const lab = await api('POST', '/inventory/locations', { ...tok(store), body: { name: 'Science lab store' } });
  assert.equal(lab.status, 201);
  assert.equal((await api('PATCH', `/inventory/locations/${lab.data.id}`, { ...tok(store), body: { active: false } })).status, 200);

  // Reports
  const stockCsv = await api('GET', '/inventory/reports/stock.csv', tok(store));
  assert.ok(stockCsv.data.includes('Main store') && stockCsv.data.includes('Printer toner HP 85A'));
  const cons = (await api('GET', `/inventory/reports/consumption?from=2026-09-01&to=${pkToday}&by=department`, tok(principal))).data;
  assert.ok(cons.rows.some(r => r.label === 'Maintenance') && cons.rows.some(r => r.label === 'Teaching'));
  assert.ok(cons.total > 0);
  assert.equal(Math.round(cons.rows.reduce((n, r) => n + r.value, 0) * 100) / 100, cons.total);
  const byItem = (await api('GET', `/inventory/reports/consumption?from=2026-09-01&to=${pkToday}&by=item&format=csv`, tok(store))).data;
  assert.ok(byItem.includes('Floor cleaner'));
  const toner = await byCode('PRN-001');
  const led = await api('GET', `/inventory/items/${toner.id}/ledger.csv`, tok(accountant));
  assert.equal(led.status, 200);
  assert.ok(led.data.includes('receive') && led.data.includes('GRN-2026-'));

  // Store keeper dashboard and the daily alert
  const dash = (await api('GET', '/dashboards/me', tok(store))).data;
  assert.ok(dash.tiles.some(t => t.key === 'invLow' && t.value >= 3));
  assert.ok(dash.tiles.some(t => t.key === 'invIssue'));
  const run = await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'inventory_low' } });
  assert.equal(run.status, 200, JSON.stringify(run.data));
  assert.ok(run.data.inventoryLow >= 3);
  assert.ok((await sql(`SELECT 1 FROM portal.notification_job WHERE event_code = 'INVENTORY_LOW_STOCK'`)).length);
});
