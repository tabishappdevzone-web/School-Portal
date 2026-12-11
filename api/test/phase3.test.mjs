// Phase 3 (Finance & Results) acceptance tests. Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { api, signIn, uuid, BASE, PNG } from './helpers.mjs';

let admin, principal, parent, accountant, ct3a, otherTeacher, hamza, term, dec, class3a;
const tok = u => ({ token: u.accessToken });
const pdfOk = async (path, user) => {
  const r = await fetch(BASE + path, { headers: { Authorization: `Bearer ${user.accessToken}` } });
  return { status: r.status, pdf: r.status === 200 && Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString() === '%PDF' };
};
const firstName = n => n.split(' ')[0].toLowerCase();

// Sandbox webhook signing (same derivation as the API) — used to replay and forge events.
const env = Object.fromEntries(fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter(l => /^\w+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest('hex');
const sandboxKey = tenantId => hmac(env.JWT_SECRET, `sandbox-webhook:${tenantId}`);
function sandboxEvent(tenantId, transactionId, amount, status, key = sandboxKey(tenantId), eventId = `evt_${uuid()}`) {
  const body = JSON.stringify({ eventId, tenantId, transactionId, amount, status, method: 'card' });
  const ts = String(Math.floor(Date.now() / 1000));
  return { body, headers: { 'Content-Type': 'application/json', 'x-sandbox-timestamp': ts, 'x-sandbox-signature': hmac(key, `${ts}.${body}`) } };
}

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  accountant = await signIn('bfschool', 'accounts@brightfuture.edu.pk');
  const secs = (await api('GET', '/sections', tok(admin))).data;
  class3a = secs.find(s => s.label === 'Class 3-A');
  ct3a = await signIn('bfschool', `${firstName(class3a.classTeacherName)}@brightfuture.edu.pk`);
  otherTeacher = await signIn('bfschool', `${firstName(secs.find(s => s.label === 'Class 6-A').classTeacherName)}@brightfuture.edu.pk`);
  hamza = (await api('GET', '/students?q=GR-00001', tok(admin))).data.data[0];
  const exams = (await api('GET', '/exams', tok(admin))).data;
  term = exams.find(e => e.name === 'First Term 2026');
  dec = exams.find(e => e.name === 'December Monthly Test');
});

// ----------------------------------------------------------- vouchers
test('vouchers: generation is previewable and never duplicates a period (FR-FEE-03/04)', async () => {
  const preview = await api('POST', '/fees/vouchers/generate', { ...tok(accountant), body: { periodLabel: '2027-01', issueDate: '2027-01-01', dueDate: '2027-01-10', dryRun: true } });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.ok(preview.data.created > 100, 'one voucher per active student');
  assert.equal((await api('GET', '/invoices?periodLabel=2027-01', tok(accountant))).data.length, 0, 'dry run stores nothing');
  // First run fills in students admitted after the seed (earlier test files); a second run creates nothing.
  const dec = { ...tok(accountant), body: { periodLabel: '2026-12', issueDate: '2026-12-01', dueDate: '2026-12-10' } };
  const first = await api('POST', '/fees/vouchers/generate', dec);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.ok(first.data.skipped > 100, 'existing December vouchers are skipped');
  const again = await api('POST', '/fees/vouchers/generate', dec);
  assert.equal(again.data.created, 0, 'running twice never duplicates');
  assert.equal((await api('POST', '/fees/vouchers/generate', { ...tok(parent), body: { periodLabel: '2027-01', issueDate: '2027-01-01', dueDate: '2027-01-10' } })).status, 403);
});

test('vouchers: guardians see only linked children; challan PDF has the 1Bill reference (FR-FEE-05/06)', async () => {
  const mine = await api('GET', '/guardians/me/invoices', tok(parent));
  assert.equal(mine.status, 200);
  const names = new Set(mine.data.map(i => i.studentName));
  assert.ok(names.has('Hamza Sheikh'));
  assert.ok([...names].every(n => ['Hamza Sheikh', 'Zoya Sheikh'].includes(n)), `unexpected children ${[...names]}`);
  const someoneElse = (await api('GET', '/invoices?q=GR-00010', tok(accountant))).data[0];
  assert.equal((await api('GET', `/invoices/${someoneElse.id}`, tok(parent))).status, 404);
  const own = mine.data[0];
  assert.ok(own.offlineRef, '1Bill / bank reference present');
  assert.deepEqual(await pdfOk(`/invoices/${own.id}/challan.pdf`, parent), { status: 200, pdf: true });
  // Zoya's sibling concession (10% tuition) is reflected on her voucher
  const zoyaInv = mine.data.find(i => i.studentName === 'Zoya Sheikh');
  if (zoyaInv) {
    const d = (await api('GET', `/invoices/${zoyaInv.id}`, tok(parent))).data;
    assert.ok(d.items.some(it => Number(it.discount) > 0), 'concession applied');
  }
});

test('concessions need approval by someone with fees.approve (FR-FEE-02)', async () => {
  const st = (await api('GET', '/students?q=GR-00020', tok(admin))).data.data[0];
  const heads = (await api('GET', '/fee-heads', tok(accountant))).data;
  const c = await api('POST', '/fees/concessions', { ...tok(accountant), body: { studentId: st.id, feeHeadId: heads.find(h => h.code === 'TUITION').id, kind: 'percent', value: 25, validFrom: '2027-01-01', reason: 'Staff child' } });
  assert.equal(c.status, 201, JSON.stringify(c.data));
  const pending = (await api('GET', '/fees/concessions?status=pending', tok(accountant))).data.find(x => x.id === c.data.id);
  assert.equal(pending.status, 'pending');
  assert.equal((await api('POST', `/fees/concessions/${c.data.id}/decision`, { ...tok(accountant), body: { decision: 'approved' } })).status, 403);
  const ok = await api('POST', `/fees/concessions/${c.data.id}/decision`, { ...tok(principal), body: { decision: 'approved' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.status, 'approved');
  assert.equal((await api('POST', '/fees/concessions', { ...tok(accountant), body: { studentId: st.id, kind: 'percent', value: 120, validFrom: '2027-01-01', reason: 'Too much' } })).status, 422);
});

// ------------------------------------------------- result hold + dispute
test('result hold: held result shows only the fee notice; report card refused (FR-HOLD-01..04)', async () => {
  const list = await api('GET', `/students/${hamza.id}/results`, tok(parent));
  assert.equal(list.status, 200);
  assert.equal(list.data.find(r => r.examId === term.id).held, true);
  const r = await api('GET', `/students/${hamza.id}/results/${term.id}`, tok(parent));
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'on_hold');
  assert.ok(r.data.feeNotice.amountDue.amount > 0);
  assert.equal(r.data.subjects, undefined, 'no marks leak while held');
  assert.equal(r.data.percentage, undefined);
  assert.equal((await pdfOk(`/students/${hamza.id}/results/${term.id}/report-card.pdf`, parent)).status, 403);
  // Staff still see the full result
  const staff = await api('GET', `/students/${hamza.id}/results/${term.id}`, tok(admin));
  assert.ok(staff.data.subjects?.length > 0);
});

test('payment dispute: guardian raises a ticket; confirming payment lifts the hold (FR-HOLD-07/08)', async () => {
  const held = (await api('GET', `/students/${hamza.id}/results/${term.id}`, tok(parent))).data;
  const invoiceId = held.feeNotice.invoiceId;
  const up = await api('POST', '/files', { ...tok(parent), body: { fileName: 'slip.png', mimeType: 'image/png', sizeBytes: PNG.length } });
  assert.equal(up.status, 201, JSON.stringify(up.data));
  assert.equal((await fetch('http://localhost:3000' + up.data.uploadUrl, { method: 'PUT', body: PNG, headers: { 'Content-Type': 'image/png' } })).status, 200);
  const noRef = await api('POST', '/payment-disputes', { ...tok(parent), body: { invoiceId, paidOn: '2026-11-08', method: 'jazzcash', evidenceFileId: up.data.fileId } });
  assert.equal(noRef.status, 422, 'online methods need a transaction reference');
  const d = await api('POST', '/payment-disputes', { ...tok(parent), body: { invoiceId, paidOn: '2026-11-08', method: 'bank_challan', transactionRef: 'HBL-778812', evidenceFileId: up.data.fileId, note: 'Paid at HBL Gulberg' } });
  assert.equal(d.status, 201, JSON.stringify(d.data));
  assert.match(d.data.ticketNo, /^PD-\d{5}$/);
  assert.equal((await api('POST', '/payment-disputes', { ...tok(parent), body: { invoiceId, paidOn: '2026-11-08', method: 'cash', evidenceFileId: up.data.fileId } })).status, 409, 'one open ticket per voucher');
  const queue = (await api('GET', '/payment-disputes', tok(accountant))).data.find(x => x.id === d.data.id);
  assert.equal(queue.resultHeld, true);
  assert.equal((await api('PATCH', `/payment-disputes/${d.data.id}`, { ...tok(accountant), body: { outcome: 'resolved_paid' } })).status, 422, 'reply required');
  const res = await api('PATCH', `/payment-disputes/${d.data.id}`, { ...tok(accountant), body: { outcome: 'resolved_paid', reply: 'Payment found in the HBL statement. Thank you.' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const now = await api('GET', `/students/${hamza.id}/results/${term.id}`, tok(parent));
  assert.notEqual(now.data.status, 'on_hold');
  assert.ok(now.data.subjects.length > 0, 'marks visible after the hold is lifted');
  assert.deepEqual(await pdfOk(`/students/${hamza.id}/results/${term.id}/report-card.pdf`, parent), { status: 200, pdf: true });
  const inv = (await api('GET', `/invoices/${invoiceId}`, tok(parent))).data;
  assert.equal(inv.status, 'paid');
});

// ------------------------------------------------------ online payments
test('checkout: refuses off-portal return URLs and vouchers with nothing to pay (FR-FEE-07)', async () => {
  const mine = (await api('GET', '/guardians/me/invoices', tok(parent))).data;
  const open = mine.find(i => i.status !== 'paid');
  const paid = mine.find(i => i.status === 'paid');
  const evil = await api('POST', '/payments/checkout', { ...tok(parent), headers: { 'Idempotency-Key': uuid() }, body: { invoiceIds: [open.id], returnUrl: 'https://evil.example/steal' } });
  assert.equal(evil.status, 422);
  const none = await api('POST', '/payments/checkout', { ...tok(parent), headers: { 'Idempotency-Key': uuid() }, body: { invoiceIds: [paid.id], returnUrl: 'http://localhost:5173/fees' } });
  assert.equal(none.status, 422);
  assert.equal((await api('POST', '/payments/checkout', { ...tok(parent), body: { invoiceIds: [open.id], returnUrl: 'http://localhost:5173/fees' } })).status, 422, 'Idempotency-Key required');
});

test('checkout: one payment for several children → receipt per child; duplicate/forged webhooks are harmless (FR-FEE-08/14/17)', async () => {
  const mine = (await api('GET', '/guardians/me/invoices', tok(parent))).data.filter(i => !['paid', 'cancelled'].includes(i.status));
  assert.ok(mine.length > 0, 'parent has an unpaid voucher');
  const children = new Set(mine.map(i => i.studentId)).size;
  const key = uuid();
  const body = { invoiceIds: mine.map(i => i.id), returnUrl: 'http://localhost:5173/fees/payment' };
  const co = await api('POST', '/payments/checkout', { ...tok(parent), headers: { 'Idempotency-Key': key }, body });
  assert.equal(co.status, 201, JSON.stringify(co.data));
  const again = await api('POST', '/payments/checkout', { ...tok(parent), headers: { 'Idempotency-Key': key }, body });
  assert.equal(again.data.transactionId, co.data.transactionId, 'same key → same checkout');
  assert.equal((await api('POST', '/payments/checkout', { ...tok(parent), headers: { 'Idempotency-Key': uuid() }, body })).status, 409, 'pending payment blocks a second checkout');

  const url = new URL(co.data.checkoutUrl);
  const t = url.searchParams.get('t'), s = url.searchParams.get('s'), txId = co.data.transactionId;
  const info = await api('GET', `/payments/sandbox/${txId}?t=${t}&s=${s}`);
  assert.equal(info.status, 200);
  assert.equal(info.data.status, 'pending');
  assert.equal((await api('GET', `/payments/sandbox/${txId}?t=${t}&s=${'0'.repeat(64)}`)).status, 404, 'link signature checked');

  assert.equal((await api('GET', `/payments/${txId}`, tok(parent))).data.status, 'pending', 'not paid until the provider confirms');
  // Forged event (wrong key) is rejected
  const forged = sandboxEvent(t, txId, info.data.amount, 'succeeded', 'wrong-key');
  assert.equal((await api('POST', '/webhooks/payments/sandbox', { raw: forged.body, headers: forged.headers })).status, 401);
  // Amount mismatch is not settled
  const wrongAmt = sandboxEvent(t, txId, '1.00', 'succeeded');
  const wa = await api('POST', '/webhooks/payments/sandbox', { raw: wrongAmt.body, headers: wrongAmt.headers });
  assert.equal(wa.data.mismatch, true);

  const done = await api('POST', `/payments/sandbox/${txId}/complete`, { body: { t, s, outcome: 'succeeded', method: 'jazzcash' } });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const st = (await api('GET', `/payments/${txId}`, tok(parent))).data;
  assert.equal(st.status, 'succeeded');
  assert.equal(st.method, 'jazzcash');
  assert.equal(st.receipts.length, children, 'one receipt per child');
  assert.ok(st.vouchers.every(v => v.status === 'paid'));
  // Replayed event with a new id after success, and the same event id twice → no extra receipts
  const replay = sandboxEvent(t, txId, info.data.amount, 'succeeded', undefined, 'evt_fixed_' + txId);
  await api('POST', '/webhooks/payments/sandbox', { raw: replay.body, headers: replay.headers });
  const dup = await api('POST', '/webhooks/payments/sandbox', { raw: replay.body, headers: replay.headers });
  assert.equal(dup.data.duplicate, true);
  assert.equal((await api('GET', `/payments/${txId}`, tok(parent))).data.receipts.length, children);
  assert.deepEqual(await pdfOk(`/receipts/${st.receipts[0].id}/pdf`, parent), { status: 200, pdf: true });
});

// ----------------------------------------------- offline, refunds, reversal
test('offline payment: cannot exceed the balance; idempotent; lifts that student\'s hold (FR-FEE-11, FR-HOLD-05)', async () => {
  const holds = (await api('GET', '/result-holds', tok(accountant))).data;
  assert.ok(holds.length > 0);
  const h = holds[0];
  const inv = (await api('GET', `/invoices?q=${h.grNo}&status=overdue`, tok(accountant))).data[0];
  assert.ok(inv, 'overdue voucher for the held student');
  const balance = (await api('GET', `/invoices/${inv.id}`, tok(accountant))).data.balance;
  const amt = typeof balance === 'object' ? balance.amount : balance;
  const over = await api('POST', '/payments/offline', { ...tok(accountant), headers: { 'Idempotency-Key': uuid() }, body: { invoiceIds: [inv.id], amount: Number(amt) + 1, method: 'cash', paidOn: '2026-12-01' } });
  assert.equal(over.status, 422);
  // From 11 Dec the seeded December voucher (due 10 Dec) is overdue too: clear the student's other
  // overdue vouchers first, so the payment below is the one that settles the dues.
  const others = (await api('GET', `/invoices?q=${h.grNo}&status=overdue`, tok(accountant))).data.filter(x => x.id !== inv.id);
  for (const o of others) {
    const b = (await api('GET', `/invoices/${o.id}`, tok(accountant))).data.balance;
    const r = await api('POST', '/payments/offline', { ...tok(accountant), headers: { 'Idempotency-Key': uuid() },
      body: { invoiceIds: [o.id], amount: typeof b === 'object' ? b.amount : b, method: 'cash', paidOn: '2026-12-11' } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  }
  const key = uuid();
  const body = { invoiceIds: [inv.id], amount: amt, method: 'bank_challan', reference: 'BANK-TEST-1', paidOn: '2026-12-01' };
  const ok = await api('POST', '/payments/offline', { ...tok(accountant), headers: { 'Idempotency-Key': key }, body });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const rep = await api('POST', '/payments/offline', { ...tok(accountant), headers: { 'Idempotency-Key': key }, body });
  assert.equal(rep.data.transactionId, ok.data.transactionId);
  assert.ok(!(await api('GET', '/result-holds', tok(accountant))).data.some(x => x.id === h.id), 'hold released');

  // Refund and reversal need fees.approve
  const tx = ok.data.transactionId;
  assert.equal((await api('POST', `/payments/${tx}/refunds`, { ...tok(accountant), body: { amount: 100, reason: 'Overcharged' } })).status, 403);
  assert.equal((await api('POST', `/payments/${tx}/refunds`, { ...tok(principal), body: { amount: Number(amt) + 1, reason: 'Too much' } })).status, 422);
  const rf = await api('POST', `/payments/${tx}/refunds`, { ...tok(principal), body: { amount: 100, reason: 'Overcharged computer fee' } });
  assert.equal(rf.status, 201, JSON.stringify(rf.data));
  assert.equal(rf.data.status, 'processed');
  const after = (await api('GET', `/invoices/${inv.id}`, tok(accountant))).data;
  assert.notEqual(after.status, 'paid', 'refund reopens the balance');
  const rv = await api('POST', `/payments/${tx}/reverse`, { ...tok(principal), body: { reason: 'Cheque bounced' } });
  assert.equal(rv.status, 200);
  const status = (await api('GET', `/payments/${tx}`, tok(accountant))).data;
  assert.equal(status.status, 'reversed');
  assert.ok(status.receipts.every(r => r.voidedAt), 'receipts voided');
});

test('finance reports, reconciliation and settings are role-gated (FR-FEE-12/13)', async () => {
  for (const type of ['collections', 'heads', 'classes', 'defaulters']) {
    const r = await api('GET', `/fees/reports?type=${type}&from=2026-11-01&to=2026-12-31`, tok(accountant));
    assert.equal(r.status, 200, type);
    assert.ok(r.data.rows.length > 0, `${type} has rows`);
  }
  assert.deepEqual(await pdfOk('/fees/reports?type=defaulters&format=pdf', accountant), { status: 200, pdf: true });
  const csv = await fetch(`${BASE}/fees/reports?type=collections&from=2026-11-01&format=csv`, { headers: { Authorization: `Bearer ${accountant.accessToken}` } });
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const rec = await api('GET', '/fees/reconciliation?from=2026-11-01', tok(accountant));
  assert.equal(rec.status, 200);
  assert.ok(Array.isArray(rec.data.webhookProblems));
  assert.ok(rec.data.webhookProblems.some(w => /mismatch/.test(w.error ?? w.processError ?? JSON.stringify(w))), 'amount mismatch is surfaced');
  assert.equal((await api('GET', '/fees/reconciliation', tok(parent))).status, 403);
  assert.equal((await api('GET', '/fees/reports', tok(ct3a))).status, 403);
  const gw = await api('GET', '/fees/gateway', tok(accountant));
  assert.equal(gw.status, 200);
  const put = await api('PUT', '/fees/gateway', { ...tok(accountant), body: { provider: 'stripe', publicConfig: {}, secret: { secretKey: 'sk_test_123', webhookSecret: 'whsec_123' } } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const back = (await api('GET', '/fees/gateway', tok(accountant))).data;
  assert.equal(JSON.stringify(back).includes('sk_test_123'), false, 'secrets never returned');
  assert.equal(back.secretsSet.secretKey, true);
  await api('PUT', '/fees/gateway', { ...tok(accountant), body: { provider: 'sandbox' } });
});

// -------------------------------------------------------------- exams
test('marks entry: teacher scope, max marks, completeness on submit (FR-EXM-01/03/10)', async () => {
  const subs = (await api('GET', `/exams/${dec.id}/subjects`, tok(ct3a))).data;
  assert.ok(subs.length > 0, 'class teacher sees own subjects');
  const es = subs[0];
  assert.equal((await api('GET', `/exams/${dec.id}/subjects`, tok(otherTeacher))).data.length, 0, 'other teacher sees none of 3-A');
  const sheet = (await api('GET', `/exam-subjects/${es.id}/marks`, tok(ct3a))).data;
  assert.equal(sheet.maxMarks, 25);
  assert.equal(sheet.editable, true);
  const rows = sheet.rows;
  assert.equal((await api('PUT', `/exam-subjects/${es.id}/marks`, { ...tok(otherTeacher), body: { entries: [], submit: false } })).status, 403);
  const tooMany = await api('PUT', `/exam-subjects/${es.id}/marks`, { ...tok(ct3a), body: { entries: [{ enrolmentId: rows[0].enrolmentId, obtained: 26, attendance: 'present' }], submit: false } });
  assert.equal(tooMany.status, 422);
  const partial = await api('PUT', `/exam-subjects/${es.id}/marks`, { ...tok(ct3a), body: { entries: [{ enrolmentId: rows[0].enrolmentId, obtained: 20, attendance: 'present' }], submit: true } });
  assert.equal(partial.status, 422, 'every student needs marks or absent/exempt before submitting');
  const draft = await api('PUT', `/exam-subjects/${es.id}/marks`, { ...tok(ct3a), body: { entries: [{ enrolmentId: rows[0].enrolmentId, obtained: 20, attendance: 'present' }], submit: false } });
  assert.equal(draft.status, 200, JSON.stringify(draft.data));
  assert.equal((await api('POST', `/exams/${dec.id}/publish`, tok(principal))).status, 409, 'cannot publish before all marks are submitted');
});

test('publish and correction: positions, versioning, analytics, report cards (FR-EXM-04..09)', async () => {
  const subs = (await api('GET', `/exams/${dec.id}/subjects`, tok(admin))).data;
  for (const es of subs) {
    const sheet = (await api('GET', `/exam-subjects/${es.id}/marks`, tok(admin))).data;
    const entries = sheet.rows.map((r, i) => i === 1 ? { enrolmentId: r.enrolmentId, obtained: null, attendance: 'absent' } : { enrolmentId: r.enrolmentId, obtained: 10 + ((i * 7) % 15), attendance: 'present' });
    const r = await api('PUT', `/exam-subjects/${es.id}/marks`, { ...tok(admin), body: { entries, submit: true } });
    assert.equal(r.status, 200, `${es.subjectName}: ${JSON.stringify(r.data)}`);
    const locked = await api('PUT', `/exam-subjects/${es.id}/marks`, { ...tok(admin), body: { entries, submit: false } });
    assert.equal(locked.status, 409, 'submitted marks are read-only until returned');
  }
  const review = await api('GET', `/exams/${dec.id}/review`, tok(principal));
  assert.equal(review.status, 200);
  assert.equal((await api('POST', `/exams/${dec.id}/publish`, tok(ct3a))).status, 403);
  const pub = await api('POST', `/exams/${dec.id}/publish`, tok(principal));
  assert.equal(pub.status, 200, JSON.stringify(pub.data));
  const results = (await api('GET', `/exams/${dec.id}/results?sectionId=${class3a.id}`, tok(principal))).data;
  assert.ok(results.length > 5);
  assert.equal(results.find(r => r.position === 1) !== undefined, true);
  const sorted = [...results].sort((a, b) => a.position - b.position);
  for (let i = 1; i < sorted.length; i++) assert.ok(Number(sorted[i - 1].percentage) >= Number(sorted[i].percentage), 'position follows percentage');
  assert.ok(results.some(r => r.passed === false), 'absent student fails');
  assert.equal((await api('POST', `/exams/${dec.id}/republish`, { ...tok(principal), body: { reason: 'x' } })).status, 422, 'correction needs a reason');
  const re = await api('POST', `/exams/${dec.id}/republish`, { ...tok(principal), body: { reason: 'Science paper re-checked' } });
  assert.equal(re.status, 200, JSON.stringify(re.data));
  const v2 = (await api('GET', `/exams/${dec.id}/results?sectionId=${class3a.id}`, tok(principal))).data;
  assert.ok(v2.every(r => r.version === 2 && r.correctionReason === 'Science paper re-checked'));
  const an = await api('GET', `/exams/${dec.id}/analytics`, tok(principal));
  assert.equal(an.status, 200);
  assert.equal(an.data.sections.length, 1);
  assert.deepEqual(await pdfOk(`/exams/${dec.id}/report-cards.pdf?sectionId=${class3a.id}`, principal), { status: 200, pdf: true });
  assert.deepEqual(await pdfOk(`/exams/${term.id}/admit-cards.pdf?sectionId=${class3a.id}`, admin), { status: 200, pdf: true });
  // Teacher can see own section results; parent sees the child's published result
  assert.equal((await api('GET', `/students/${hamza.id}/results/${dec.id}`, tok(parent))).status, 200);
});

test('manual hold release by Principal sticks (FR-HOLD-06)', async () => {
  const holds = (await api('GET', '/result-holds', tok(principal))).data;
  const h = holds[0];
  assert.ok(h);
  assert.equal((await api('POST', `/result-holds/${h.id}/release`, { ...tok(accountant), body: { reason: 'Family hardship' } })).status, 403);
  const r = await api('POST', `/result-holds/${h.id}/release`, { ...tok(principal), body: { reason: 'Hardship case approved by Principal' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(!(await api('GET', '/result-holds', tok(principal))).data.some(x => x.id === h.id));
  const st = (await api('GET', `/students/${h.studentId}/results/${term.id}`, tok(admin))).data;
  assert.ok(st.subjects.length > 0);
});

test('dashboards show finance and results tiles', async () => {
  const acc = await api('GET', '/dashboards/me', tok(accountant));
  assert.equal(acc.status, 200);
  assert.ok(JSON.stringify(acc.data).match(/Collected/i));
  const par = await api('GET', '/dashboards/me', tok(parent));
  assert.equal(par.status, 200);
  assert.ok(JSON.stringify(par.data).match(/dues|result/i));
});
