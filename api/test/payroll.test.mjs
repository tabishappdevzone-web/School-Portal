// Payroll (Release 2, separately approved): salary structures with history, advances recovered in instalments, a monthly
// run worked out from the structure, unpaid absences and advances, prepared by one person and approved by another
// (maker-checker), then paid; staff see only their own paid payslips; bank details stay encrypted.
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let admin, principal, accountant, usman, sana, tenantId;
const tok = u => ({ token: u.accessToken });
const pkNow = new Date(Date.now() + 5 * 3600_000);
const thisMonth = pkNow.toISOString().slice(0, 7);
const nextMonth = (() => { const d = new Date(Date.UTC(pkNow.getUTCFullYear(), pkNow.getUTCMonth() + 1, 1)); return d.toISOString().slice(0, 7); })();

async function sql(text, params = []) {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, false)`, [tenantId]);
    return (await c.query(text, params)).rows;
  } finally { await c.end(); }
}
const staffId = async name => (await sql(`SELECT id FROM portal.staff WHERE full_name = $1`, [name]))[0].id;
let decRun;

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  accountant = await signIn('bfschool', 'accounts@brightfuture.edu.pk');
  usman = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  sana = await signIn('bfschool', 'sana@brightfuture.edu.pk');
  tenantId = (await sql(`SELECT id FROM portal.tenant WHERE code = 'bfschool'`))[0].id;
});

test('salary setup: structures with history, encrypted bank details, advances, and only payroll roles see it', async () => {
  const staff = (await api('GET', '/payroll/staff', tok(accountant))).data;
  const active = (await sql(`SELECT count(*)::int AS n FROM portal.staff WHERE status <> 'left'`))[0].n;   // other suites may add staff
  assert.equal(staff.length, active);
  assert.equal(staff.filter(s => s.basic != null).length, 20, 'every seeded staff member has a salary');
  const u = staff.find(s => s.name === 'Usman Tariq');
  assert.equal(u.basic, 62000, 'the October raise is in force');
  assert.equal(u.gross, 62000 + 24800 + 5000 + 3000);
  assert.equal(u.advances, 1);
  assert.match(u.accountLast4, /^\d{4}$/);
  const hist = (await api('GET', `/payroll/staff/${u.id}/salary`, tok(accountant))).data;
  assert.deepEqual(hist.history.map(h => h.effectiveFrom), ['2026-10-01', '2026-04-01']);
  assert.equal(hist.history[0].accountNo, undefined, 'the full account number is never sent to the screen');
  assert.equal(hist.advances[0].recovered, 20000);
  const raw = (await sql(`SELECT account_no FROM portal.salary_structure WHERE staff_id = $1 LIMIT 1`, [u.id]))[0].account_no;
  assert.ok(!raw.toString('latin1').includes('PK'), 'stored encrypted');

  // Only payroll roles
  assert.equal((await api('GET', '/payroll/staff', tok(usman))).status, 403);
  assert.equal((await api('GET', '/payroll/runs', tok(usman))).status, 403);
  assert.equal((await api('GET', '/payroll/staff', tok(principal))).status, 200, 'approvers can look');
  assert.equal((await api('PUT', `/payroll/staff/${u.id}/salary`, { ...tok(principal), body: { effectiveFrom: `${nextMonth}-01`, basic: 1, paymentMethod: 'cash' } })).status, 403);

  // A change before a paid month is refused; bank needs an account number the first time
  const heads = (await api('GET', '/payroll/heads', tok(accountant))).data;
  const hra = heads.find(h => h.code === 'HOUSE_RENT');
  const back = await api('PUT', `/payroll/staff/${u.id}/salary`, { ...tok(accountant), body: { effectiveFrom: '2026-11-15', basic: 70000, paymentMethod: 'cash' } });
  assert.equal(back.status, 422);
  assert.ok(JSON.stringify(back.data).includes('effectiveFrom'));
  const sysHead = await api('PUT', `/payroll/staff/${u.id}/salary`, { ...tok(accountant), body: { effectiveFrom: `${nextMonth}-01`, basic: 70000, paymentMethod: 'cash',
    lines: [{ headId: heads.find(h => h.code === 'BASIC').id, amount: 1 }] } });
  assert.equal(sysHead.status, 422, 'system heads are worked out by the run');
  const both = await api('PUT', `/payroll/staff/${u.id}/salary`, { ...tok(accountant), body: { effectiveFrom: `${nextMonth}-01`, basic: 70000, paymentMethod: 'cash',
    lines: [{ headId: hra.id, amount: 100, percent: 10 }] } });
  assert.equal(both.status, 422);
  // Rashid (cash) moves to bank without an account → refused; with one → saved, earlier structure untouched
  const rashid = await staffId('Rashid Mehmood');
  const noAcct = await api('PUT', `/payroll/staff/${rashid}/salary`, { ...tok(accountant), body: { effectiveFrom: `${nextMonth}-01`, basic: 38000, paymentMethod: 'bank', bankName: 'HBL' } });
  assert.equal(noAcct.status, 422);
  const ok = await api('PUT', `/payroll/staff/${rashid}/salary`, { ...tok(accountant), body: {
    effectiveFrom: `${nextMonth}-01`, basic: 38000, paymentMethod: 'bank', bankName: 'HBL', accountNo: 'PK12 HABB 0000 1234 5678 9012', lines: [{ headId: hra.id, percent: 40 }] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const rh = (await api('GET', `/payroll/staff/${rashid}/salary`, tok(admin))).data;
  assert.equal(rh.history[0].accountLast4, '9012');
  assert.equal(rh.history[1].paymentMethod, 'cash');
  const dup = await api('PUT', `/payroll/staff/${rashid}/salary`, { ...tok(accountant), body: { effectiveFrom: `${nextMonth}-01`, basic: 1, paymentMethod: 'cash' } });
  assert.equal(dup.status, 422);

  // Advances: instalment cannot exceed the amount; recovery cannot start in a paid month
  const sanaId = await staffId('Sana Malik');
  assert.equal((await api('POST', '/payroll/advances', { ...tok(accountant), body: { staffId: sanaId, amount: 5000, instalment: 6000, givenOn: '2026-11-20', startMonth: thisMonth, reason: 'School fees' } })).status, 422);
  assert.equal((await api('POST', '/payroll/advances', { ...tok(accountant), body: { staffId: sanaId, amount: 15000, instalment: 5000, givenOn: '2026-11-20', startMonth: '2026-11', reason: 'School fees' } })).status, 422);
  const adv = await api('POST', '/payroll/advances', { ...tok(accountant), body: { staffId: sanaId, amount: 15000, instalment: 5000, givenOn: '2026-11-20', startMonth: thisMonth, reason: 'Children’s school fees' } });
  assert.equal(adv.status, 201);
  assert.equal(adv.data.months, 3);

  // The seeded history: October and November paid
  const runs = (await api('GET', '/payroll/runs', tok(principal))).data;
  assert.deepEqual(runs.filter(r => r.month < thisMonth).slice(0, 2).map(r => [r.month, r.status]), [['2026-11', 'paid'], ['2026-10', 'paid']]);
});

test('monthly run: computed from structures, absences and advances; adjustments survive recalculation; maker-checker', async () => {
  assert.equal((await api('POST', '/payroll/runs', { ...tok(accountant), body: { month: nextMonth } })).status, 422, 'not a future month');
  const made = await api('POST', '/payroll/runs', { ...tok(accountant), body: { month: thisMonth } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  decRun = made.data.id;
  const noSalary = (await sql(`SELECT st.full_name FROM portal.staff st WHERE st.status <> 'left'
      AND NOT EXISTS (SELECT 1 FROM portal.salary_structure s WHERE s.staff_id = st.id) ORDER BY 1`)).map(r => r.full_name);
  assert.equal(made.data.staff, 20);
  assert.deepEqual([...made.data.missing].sort(), noSalary, 'staff without a salary are listed, not paid');
  assert.equal((await api('POST', '/payroll/runs', { ...tok(admin), body: { month: thisMonth } })).status, 409, 'one live run a month');

  const run = (await api('GET', `/payroll/runs/${decRun}`, tok(accountant))).data;
  assert.equal(run.status, 'draft');
  assert.equal(run.mine, true);
  const slipOf = name => run.slips.find(s => s.name === name);
  const us = (await api('GET', `/payroll/slips/${slipOf('Usman Tariq').id}`, tok(accountant))).data;
  const line = (s, code) => s.lines.filter(l => l.code === code).reduce((n, l) => n + l.amount, 0);
  assert.equal(line(us, 'BASIC'), 62000);
  assert.equal(line(us, 'HOUSE_RENT'), 24800, '40% of basic');
  assert.equal(line(us, 'ADVANCE'), 10000, 'last instalment of the advance');
  assert.equal(line(us, 'PROVIDENT'), 3100);
  assert.equal(us.net, us.gross - us.deductions);
  const sn = (await api('GET', `/payroll/slips/${slipOf('Sana Malik').id}`, tok(accountant))).data;
  assert.equal(line(sn, 'ADVANCE'), 5000, 'the new advance starts this month');

  // Unpaid absence: absent days in staff attendance cost (gross ÷ 30) a day
  const kamran = await staffId('Kamran Akhtar');
  const unpaidOf = async id => Number((await sql(`SELECT count(*) FILTER (WHERE status = 'absent') + 0.5 * count(*) FILTER (WHERE status = 'half_day') AS n
      FROM portal.staff_attendance WHERE staff_id = $1 AND to_char(on_date, 'YYYY-MM') = $2`, [id, thisMonth]))[0].n);
  const absent = await unpaidOf(kamran);
  const ks = (await api('GET', `/payroll/slips/${slipOf('Kamran Akhtar').id}`, tok(accountant))).data;
  assert.equal(ks.unpaidDays, absent);
  const kGross = line(ks, 'BASIC') + line(ks, 'HOUSE_RENT') + line(ks, 'CONVEYANCE') + line(ks, 'MEDICAL');
  assert.ok(Math.abs(line(ks, 'ABSENCE') - Math.round(kGross / 30 * absent * 100) / 100) < 0.02);

  // A one-off adjustment, kept when the run is recalculated after a new absence
  const bonus = (await api('GET', '/payroll/heads', tok(accountant))).data.find(h => h.code === 'BONUS');
  const absenceHead = (await api('GET', '/payroll/heads', tok(accountant))).data.find(h => h.code === 'ABSENCE');
  const sysAdj = await api('POST', `/payroll/slips/${us.id}/adjustments`, { ...tok(accountant), body: { headId: absenceHead.id, amount: 100, note: 'Not allowed' } });
  assert.equal(sysAdj.status, 422);
  assert.equal((await api('POST', `/payroll/slips/${us.id}/adjustments`, { ...tok(accountant), body: { headId: bonus.id, amount: 4000, note: 'Exam invigilation' } })).status, 201);
  await sql(`INSERT INTO portal.staff_attendance (tenant_id, staff_id, on_date, status, source, marked_by)
             SELECT $1, $2, ($3 || '-01')::date + 1, 'absent', 'admin', id FROM portal.app_user WHERE email = 'admin@brightfuture.edu.pk'
             ON CONFLICT (staff_id, on_date) DO UPDATE SET status = 'absent'`, [tenantId, await staffId('Usman Tariq'), thisMonth]);
  // Admin recalculates: the admin is now the preparer and cannot approve their own work
  const rc = await api('POST', `/payroll/runs/${decRun}/recalculate`, tok(admin));
  assert.equal(rc.status, 200);
  const us2 = (await api('GET', `/payroll/slips/${us.id}`, tok(admin))).data;
  assert.equal(line(us2, 'BONUS'), 4000, 'adjustment kept');
  assert.equal(us2.unpaidDays, await unpaidOf(await staffId('Usman Tariq')));
  assert.ok(us2.unpaidDays >= 1);
  assert.ok(line(us2, 'ABSENCE') > 0);
  assert.equal((await api('POST', `/payroll/runs/${decRun}/approve`, tok(admin))).status, 403, 'preparer cannot approve');
  assert.equal((await api('POST', `/payroll/runs/${decRun}/approve`, tok(accountant))).status, 403, 'accountant has no approval right');

  // Sent for approval → principal is told and sees a dashboard tile
  const sub = await api('POST', `/payroll/runs/${decRun}/submit`, tok(admin));
  assert.equal(sub.status, 200);
  assert.ok(sub.data.told >= 1);
  const dash = (await api('GET', '/dashboards/me', tok(principal))).data;
  assert.ok(dash.tiles.some(t => t.key === 'payrollApprove' && t.value === 1));
  assert.ok((await sql(`SELECT 1 FROM portal.notification_job WHERE event_code = 'PAYROLL_TO_APPROVE' AND dedupe_key LIKE $1`, [`payroll:${decRun}:submit:%`])).length);

  // Bank sheet only once approved
  assert.equal((await api('GET', `/payroll/runs/${decRun}/bank.csv`, tok(accountant))).status, 409);
  // Staff cannot see a draft payslip, not even their own
  assert.equal((await api('GET', `/payroll/slips/${us.id}`, tok(usman))).status, 404);
  assert.ok(!(await api('GET', '/payroll/my', tok(usman))).data.some(s => s.month === thisMonth));
});

test('approve, reopen, approve again, then pay: advances recovered, payslips released, exports', async () => {
  const ap = await api('POST', `/payroll/runs/${decRun}/approve`, tok(principal));
  assert.equal(ap.status, 200, JSON.stringify(ap.data));
  const slips = (await api('GET', `/payroll/runs/${decRun}`, tok(principal))).data.slips;
  const us = slips.find(s => s.name === 'Usman Tariq');
  assert.equal((await api('POST', `/payroll/slips/${us.id}/adjustments`, { ...tok(accountant), body: { headId: (await api('GET', '/payroll/heads', tok(accountant))).data.find(h => h.code === 'BONUS').id, amount: 1, note: 'late' } })).status, 409, 'locked once approved');
  assert.equal((await api('POST', `/payroll/runs/${decRun}/recalculate`, tok(accountant))).status, 409);
  assert.equal((await api('POST', `/payroll/runs/${decRun}/cancel`, { ...tok(accountant), body: { reason: 'Mistake' } })).status, 409);

  // Approved months lock salary changes dated inside them
  const sanaId = await staffId('Sana Malik');
  const late = await api('PUT', `/payroll/staff/${sanaId}/salary`, { ...tok(accountant), body: { effectiveFrom: `${thisMonth}-15`, basic: 60000, paymentMethod: 'cash' } });
  assert.equal(late.status, 422);

  // Bank sheet: full account numbers (decrypted), bank-paid staff only; download is audited
  const bank = await api('GET', `/payroll/runs/${decRun}/bank.csv`, tok(accountant));
  assert.equal(bank.status, 200);
  assert.match(bank.data, /PK\d{2}MEZN00\d{14}/);
  assert.ok(!bank.data.includes('Rashid Mehmood'), 'cash-paid staff are not on the bank sheet');
  assert.ok((await sql(`SELECT 1 FROM portal.audit_log WHERE action = 'payroll.bank_sheet' AND entity_id = $1`, [decRun])).length);
  const reg = await api('GET', `/payroll/runs/${decRun}/register.csv`, tok(principal));
  assert.equal(reg.status, 200);
  assert.ok(reg.data.includes('House rent allowance') && reg.data.includes('Usman Tariq'));

  // Reopen (approved → draft) and approve again
  assert.equal((await api('POST', `/payroll/runs/${decRun}/reopen`, { ...tok(principal), body: { reason: 'Check Kamran’s absence' } })).status, 200);
  assert.equal((await api('POST', `/payroll/runs/${decRun}/pay`, { ...tok(principal), body: { paymentDate: `${thisMonth}-28` } })).status, 409, 'a draft cannot be paid');
  assert.equal((await api('POST', `/payroll/runs/${decRun}/approve`, tok(principal))).status, 200);

  const paid = await api('POST', `/payroll/runs/${decRun}/pay`, { ...tok(principal), body: { paymentDate: `${thisMonth}-28`, reference: 'MEZN-BULK-TEST' } });
  assert.equal(paid.status, 200, JSON.stringify(paid.data));
  assert.equal(paid.data.status, 'paid');
  const adv = await sql(`SELECT ad.status, ad.recovered::float AS recovered, st.full_name FROM portal.salary_advance ad JOIN portal.staff st ON st.id = ad.staff_id ORDER BY ad.given_on`);
  assert.deepEqual(adv.map(a => [a.full_name, a.status, a.recovered]),
    [['Hira Malik', 'recovered', 12000], ['Usman Tariq', 'recovered', 30000], ['Sana Malik', 'active', 5000]]);

  // Staff see their own payslip (and its PDF), never anyone else's
  const mine = (await api('GET', '/payroll/my', tok(usman))).data;
  assert.deepEqual(mine.map(m => m.month).slice(0, 3), [thisMonth, '2026-11', '2026-10']);
  const own = await api('GET', `/payroll/slips/${mine[0].id}`, tok(usman));
  assert.equal(own.status, 200);
  assert.equal(own.data.name, 'Usman Tariq');
  assert.ok(own.data.lines.some(l => l.code === 'BONUS'));
  const pdf = await fetch(`http://localhost:3000/api/v1/payroll/slips/${mine[0].id}/pdf`, { headers: { Authorization: `Bearer ${usman.accessToken}` } });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal((await api('GET', `/payroll/slips/${mine[0].id}`, tok(sana))).status, 404, 'not another teacher’s slip');
  assert.ok((await sql(`SELECT 1 FROM portal.notification_job WHERE event_code = 'PAYSLIP_READY' AND dedupe_key LIKE $1`, [`payroll:${decRun}:paid%`])).length);
  assert.equal((await api('POST', `/payroll/runs/${decRun}/reopen`, { ...tok(principal), body: { reason: 'Too late' } })).status, 409, 'paid is final');
});

test('pay heads and settings; a draft can be cancelled and the month prepared again', async () => {
  const add = await api('POST', '/payroll/heads', { ...tok(accountant), body: { code: 'science_allow', name: 'Science lab allowance', kind: 'earning' } });
  assert.equal(add.status, 201);
  assert.equal((await api('POST', '/payroll/heads', { ...tok(accountant), body: { code: 'SCIENCE_ALLOW', name: 'Again', kind: 'earning' } })).status, 422);
  const heads = (await api('GET', '/payroll/heads', tok(accountant))).data;
  assert.equal(heads.find(h => h.code === 'SCIENCE_ALLOW').name, 'Science lab allowance');
  assert.equal((await api('PATCH', `/payroll/heads/${heads.find(h => h.code === 'ABSENCE').id}`, { ...tok(accountant), body: { active: false } })).status, 409);
  assert.equal((await api('PATCH', `/payroll/heads/${add.data.id}`, { ...tok(accountant), body: { active: false } })).status, 200);

  const s = await api('PUT', '/payroll/settings', { ...tok(accountant), body: { perDayDivisor: 26, deductAbsence: true, halfDayAsHalf: false } });
  assert.equal(s.status, 200);
  assert.equal((await api('GET', '/payroll/settings', tok(principal))).data.perDayDivisor, 26);
  assert.equal((await api('PUT', '/payroll/settings', { ...tok(principal), body: { perDayDivisor: 30, deductAbsence: true, halfDayAsHalf: true } })).status, 403);
  await api('PUT', '/payroll/settings', { ...tok(accountant), body: { perDayDivisor: 30, deductAbsence: true, halfDayAsHalf: true } });

  // September (never prepared) — prepare, cancel, prepare again
  const sep = await api('POST', '/payroll/runs', { ...tok(accountant), body: { month: '2026-09' } });
  assert.equal(sep.status, 201);
  assert.equal((await api('POST', `/payroll/runs/${sep.data.id}/cancel`, { ...tok(accountant), body: { reason: 'Prepared by mistake' } })).status, 200);
  const again = await api('POST', '/payroll/runs', { ...tok(accountant), body: { month: '2026-09' } });
  assert.equal(again.status, 201);
  await api('POST', `/payroll/runs/${again.data.id}/cancel`, { ...tok(accountant), body: { reason: 'Not needed' } });
});
