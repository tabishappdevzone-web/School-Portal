// Library (SRS 5.14, Release 2): catalogue with duplicate-ISBN handling (FR-LIB-01); issue, return,
// renewals, fines, lost books, overdue reminders and retained history (FR-LIB-02).
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { api, signIn } from './helpers.mjs';

let admin, principal, librarian, teacher, parent, hamza, zoya;
const tok = u => ({ token: u.accessToken });

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  librarian = await signIn('bfschool', 'librarian@brightfuture.edu.pk');
  teacher = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  const kids = (await api('GET', '/students', tok(parent))).data.data;   // several seeded students share these names
  hamza = kids.find(s => s.fullName === 'Hamza Sheikh');
  zoya = kids.find(s => s.fullName === 'Zoya Sheikh');
});

test('catalogue: ISBN is validated, a second record for the same ISBN is refused and copies are added instead (FR-LIB-01)', async () => {
  const bad = await api('POST', '/library/books', { ...tok(librarian), body: { isbn: '978-0-306-40615-8', title: 'Bad ISBN', author: 'X', copies: 1 } });
  assert.equal(bad.status, 422, 'wrong check digit');

  const r = await api('POST', '/library/books', { ...tok(librarian), body: { isbn: '978-0-306-40615-7', title: 'Signal Processing Basics', author: 'Test Author', category: 'Science', rack: 'S-9', price: 750, copies: 2 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.accessionNos.length, 2);
  assert.match(r.data.accessionNos[0], /^ACC-\d{5}$/);

  const dup = await api('POST', '/library/books', { ...tok(librarian), body: { isbn: '9780306406157', title: 'Same book again', author: 'Someone', copies: 1 } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.code, 'DUPLICATE_ISBN');
  assert.equal(dup.data.errors[0].message, r.data.id, 'the existing book is named so the UI can add copies to it');

  const more = await api('POST', `/library/books/${r.data.id}/copies`, { ...tok(librarian), body: { count: 1 } });
  assert.equal(more.status, 201);
  const found = (await api('GET', '/library/books?isbn=978-0306406157', tok(principal))).data.books;
  assert.equal(found.length, 1);
  assert.equal(found[0].copies, 3);
  assert.equal(found[0].available, 3);

  assert.equal((await api('POST', '/library/books', { ...tok(principal), body: { title: 'x', author: 'y', copies: 1 } })).status, 403, 'Principal views only');
  assert.equal((await api('GET', '/library/books', tok(teacher))).status, 403, 'teachers have no catalogue management');
});

test('overdue reminders reach the borrower and guardians; families see their own loans only (FR-LIB-02, SRS 6.7)', async () => {
  const job = await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'library_overdue' } });
  assert.equal(job.status, 200, JSON.stringify(job.data));
  assert.ok(job.data.libraryOverdue >= 2, 'Hamza and a Class 3-A student have overdue books');
  await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'dispatch' } });
  const inbox = (await api('GET', '/notifications', tok(parent))).data.data;
  assert.ok(inbox.some(n => /Library book overdue: The Jungle Book/.test(n.title)), 'guardian told about Hamza’s overdue book');

  const mine = (await api('GET', '/library/mine', tok(parent))).data;
  assert.deepEqual(mine.map(m => m.name).sort(), ['Hamza Sheikh', 'Zoya Sheikh']);
  const h = mine.find(m => m.name === 'Hamza Sheikh');
  const overdue = h.loans.find(l => l.title === 'The Jungle Book');
  assert.equal(overdue.overdue, true);
  assert.equal(overdue.daysLate, 6);
  assert.equal(overdue.accruedFine, 30, '6 days × Rs 5');
  assert.ok(mine.find(m => m.name === 'Zoya Sheikh').loans.some(l => l.fineStatus === 'paid' && l.fineReceiptNo), 'history keeps paid fines');

  assert.equal((await api('GET', '/library/loans', tok(parent))).status, 403);
  const teacherOwn = (await api('GET', '/library/mine', tok(teacher))).data;
  assert.equal(teacherOwn.length, 1, 'staff see their own loans');
});

test('issue desk: overdue book or unpaid fine blocks a new issue; return works out the fine; paying it issues a receipt (FR-LIB-02)', async () => {
  const b = (await api('GET', `/library/borrowers/student/${hamza.id}`, tok(librarian))).data;
  assert.equal(b.canIssue, false);
  assert.ok(b.blockers.some(x => /overdue/i.test(x)));
  const free = (await api('GET', '/library/books?q=Heidi&available=true', tok(librarian))).data.books[0];
  const heidi = (await api('GET', `/library/books/${free.id}`, tok(librarian))).data.copies.find(c => c.status === 'available');
  const blocked = await api('POST', '/library/loans', { ...tok(librarian), body: { accessionNo: heidi.accessionNo, borrowerKind: 'student', borrowerId: hamza.id } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'BORROWER_BLOCKED');

  const open = b.loans.find(l => l.title === 'The Jungle Book' && l.status === 'issued');
  const ret = await api('POST', `/library/loans/${open.id}/return`, { ...tok(librarian), body: {} });
  assert.equal(ret.status, 200, JSON.stringify(ret.data));
  assert.equal(ret.data.daysLate, 6);
  assert.equal(ret.data.fineAmount, 30);
  assert.equal(ret.data.fineStatus, 'due');

  const stillBlocked = await api('POST', '/library/loans', { ...tok(librarian), body: { accessionNo: heidi.accessionNo, borrowerKind: 'student', borrowerId: hamza.id } });
  assert.equal(stillBlocked.data.code, 'BORROWER_BLOCKED', 'unpaid fine blocks too');
  const paid = await api('POST', `/library/loans/${open.id}/fine`, { ...tok(librarian), body: { action: 'paid' } });
  assert.equal(paid.status, 200);
  assert.match(paid.data.receiptNo, /^LIB-\d{4}-\d{4}$/);
  assert.equal((await api('POST', `/library/loans/${open.id}/fine`, { ...tok(librarian), body: { action: 'paid' } })).status, 409, 'cannot pay twice');

  const issued = await api('POST', '/library/loans', { ...tok(librarian), body: { accessionNo: heidi.accessionNo.toLowerCase(), borrowerKind: 'student', borrowerId: hamza.id } });
  assert.equal(issued.status, 201, JSON.stringify(issued.data));
  const again = await api('POST', '/library/loans', { ...tok(librarian), body: { accessionNo: heidi.accessionNo, borrowerKind: 'student', borrowerId: zoya.id } });
  assert.equal(again.data.code, 'COPY_NOT_AVAILABLE', 'a copy is out on one loan at a time');

  // Limit: students may hold 2 books (Treasure Island + Heidi)
  const after = (await api('GET', `/library/borrowers/student/${hamza.id}`, tok(librarian))).data;
  assert.equal(after.openCount, 2);
  assert.equal(after.canIssue, false);
  assert.ok(after.blockers.some(x => /2 of 2/.test(x)));

  const history = (await api('GET', '/library/loans?view=history&q=Hamza', tok(principal))).data;
  assert.ok(history.some(l => l.title === 'The Jungle Book' && l.status === 'returned' && l.fineStatus === 'paid'), 'transaction history retained');
});

test('renewal once; overdue loans cannot be renewed; lost book charges the price; waiving needs a reason', async () => {
  const sig = (await api('GET', '/library/books?isbn=9780306406157', tok(librarian))).data.books[0];
  const copy = (await api('GET', `/library/books/${sig.id}`, tok(librarian))).data.copies[0];
  const teacherStaff = (await api('GET', '/library/borrowers?q=Usman', tok(librarian))).data.find(x => x.kind === 'staff');
  const loan = await api('POST', '/library/loans', { ...tok(librarian), body: { accessionNo: copy.accessionNo, borrowerKind: 'staff', borrowerId: teacherStaff.id } });
  assert.equal(loan.status, 201);
  const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
  const days = Math.round((Date.parse(loan.data.dueOn) - Date.parse(today)) / 86_400_000);
  assert.equal(days, 30, 'staff borrow for 30 days');

  const r1 = await api('POST', `/library/loans/${loan.data.id}/renew`, tok(librarian));
  assert.equal(r1.status, 200);
  assert.equal(r1.data.renewals, 1);
  const r2 = await api('POST', `/library/loans/${loan.data.id}/renew`, tok(librarian));
  assert.equal(r2.data.code, 'RENEWAL_LIMIT');

  const overdueLoan = (await api('GET', '/library/loans?view=overdue', tok(librarian))).data[0];
  assert.equal((await api('POST', `/library/loans/${overdueLoan.id}/renew`, tok(librarian))).data.code, 'LOAN_OVERDUE');

  const lost = await api('POST', `/library/loans/${loan.data.id}/lost`, { ...tok(librarian), body: { note: 'Left on the school bus' } });
  assert.equal(lost.status, 200);
  assert.equal(lost.data.fineAmount, 750, 'replacement charge = book price');
  const book = (await api('GET', `/library/books/${sig.id}`, tok(librarian))).data;
  assert.equal(book.copies.find(c => c.id === copy.id).status, 'lost');
  assert.equal((await api('POST', `/library/loans/${loan.data.id}/fine`, { ...tok(librarian), body: { action: 'waive' } })).status, 422, 'reason required');
  const w = await api('POST', `/library/loans/${loan.data.id}/fine`, { ...tok(librarian), body: { action: 'waive', reason: 'Book found later and returned' } });
  assert.equal(w.data.fineStatus, 'waived');

  const audit = (await api('GET', '/audit?action=library.fine_waived', tok(admin))).data;
  assert.ok((audit.data ?? audit).some(e => e.entityId === loan.data.id || e.entity_id === loan.data.id), 'waiver audited');
});

test('reports, settings and the librarian dashboard', async () => {
  const rep = (await api('GET', '/library/reports?from=2026-01-01&to=2027-12-31', tok(principal))).data;
  assert.ok(rep.totals.titles >= 23);
  assert.ok(rep.totals.issued >= 20);
  assert.ok(rep.totals.finesCollected >= 50, 'seeded Rs 20 + Hamza Rs 30');
  assert.ok(rep.topBooks.length > 0 && rep.byClass.some(c => c.className === 'Class 3'));

  assert.equal((await api('PUT', '/library/settings', { ...tok(principal), body: { maxBooksStudent: 3 } })).status, 403);
  const s = await api('PUT', '/library/settings', { ...tok(librarian), body: { maxBooksStudent: 3 } });
  assert.equal(s.data.maxBooksStudent, 3);
  const hb = (await api('GET', `/library/borrowers/student/${hamza.id}`, tok(librarian))).data;
  assert.equal(hb.canIssue, true, 'new limit applies straight away');
  await api('PUT', '/library/settings', { ...tok(librarian), body: { maxBooksStudent: 2 } });

  const dash = (await api('GET', '/dashboards/me', tok(librarian))).data;
  assert.deepEqual(dash.tiles.slice(0, 3).map(t => t.key), ['libIssued', 'libOverdue', 'libFines']);
});
