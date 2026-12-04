import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { nextCounter, todayIn } from '../common/util';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

/** Library rules a school can change (Library → Settings). Stored in tenant.settings.library. */
export interface LibrarySettings {
  loanDaysStudent: number; loanDaysStaff: number;
  maxBooksStudent: number; maxBooksStaff: number;
  maxRenewals: number;
  finePerDay: number;            // Rs per calendar day late
  maxFine: number | null;        // cap per loan; null = no cap
  lostBookCharge: number;        // used when a book has no price
  blockWhenOverdue: boolean;     // no new issue while the borrower has an overdue book or an unpaid fine
}
export const DEFAULT_LIBRARY: LibrarySettings = {
  loanDaysStudent: 14, loanDaysStaff: 30, maxBooksStudent: 2, maxBooksStaff: 5, maxRenewals: 1,
  finePerDay: 5, maxFine: 200, lostBookCharge: 500, blockWhenOverdue: true,
};

export type BorrowerKind = 'student' | 'staff';
export interface BookInput {
  isbn?: string | null; title: string; author: string; publisher?: string | null; publishedYear?: number | null;
  category?: string | null; language?: string | null; rack?: string | null; price?: number | null; notes?: string | null;
}

/** Normalises an ISBN-10/13 (strips spaces and hyphens) and checks its check digit. */
export function normaliseIsbn(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const s = raw.replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((n, ch, i) => n + (ch === 'X' ? 10 : Number(ch)) * (10 - i), 0);
    if (sum % 11 === 0) return s;
  } else if (/^\d{13}$/.test(s)) {
    const sum = [...s].reduce((n, ch, i) => n + Number(ch) * (i % 2 ? 3 : 1), 0);
    if (sum % 10 === 0) return s;
  }
  throw Errors.field('isbn', 'This is not a valid ISBN (check the digits).');
}

const addDays = (d: string, n: number) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const daysBetween = (from: string, to: string) => Math.round((Date.parse(to + 'T12:00:00Z') - Date.parse(from + 'T12:00:00Z')) / 86_400_000);

/** Overdue fine for a loan returned (or still open) on `on`. */
export function overdueFine(s: LibrarySettings, dueOn: string, on: string): { daysLate: number; amount: number } {
  const daysLate = Math.max(0, daysBetween(dueOn, on));
  let amount = daysLate * s.finePerDay;
  if (s.maxFine != null) amount = Math.min(amount, s.maxFine);
  return { daysLate, amount };
}

const BOOK_COLS = `b.id, b.isbn, b.title, b.author, b.publisher, b.published_year AS "publishedYear", b.category, b.language, b.rack,
  b.price::float AS price, b.notes, b.archived`;
const LOAN_COLS = `l.id, l.status, l.issued_on::text AS "issuedOn", l.due_on::text AS "dueOn", l.returned_on::text AS "returnedOn", l.renewals,
  l.return_condition AS "returnCondition", l.fine_amount::float AS "fineAmount", l.fine_status AS "fineStatus", l.fine_receipt_no AS "fineReceiptNo",
  l.fine_settled_on::text AS "fineSettledOn", l.fine_waive_reason AS "fineWaiveReason",
  l.borrower_kind AS "borrowerKind", l.student_id AS "studentId", l.staff_id AS "staffId",
  COALESCE(s.full_name, st.full_name) AS "borrowerName", COALESCE(s.gr_no, st.employee_no) AS "borrowerNo",
  (SELECT c.name || '-' || sec.name FROM enrolment e JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
    WHERE e.student_id = l.student_id AND e.status = 'active' LIMIT 1) AS "classSection",
  b.id AS "bookId", b.title, b.author, cp.accession_no AS "accessionNo"`;
const LOAN_FROM = `library_loan l JOIN library_book b ON b.id = l.book_id JOIN library_copy cp ON cp.id = l.copy_id
  LEFT JOIN student s ON s.id = l.student_id LEFT JOIN staff st ON st.id = l.staff_id`;

@Injectable()
export class LibraryService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ settings
  private async loadSettings(q: Q, tenantId: string): Promise<LibrarySettings> {
    const t = await q.one<{ settings: any }>('SELECT settings FROM tenant WHERE id = $1', [tenantId]);
    return { ...DEFAULT_LIBRARY, ...(t?.settings?.library ?? {}) };
  }
  settings(a: AuthCtx) { return this.db.tx(a.tenantId, q => this.loadSettings(q, a.tenantId)); }
  saveSettings(a: AuthCtx, b: Partial<LibrarySettings>) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.loadSettings(q, a.tenantId);
      const next = { ...old, ...b };
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{library}', $2::jsonb) WHERE id = $1`, [a.tenantId, JSON.stringify(next)]);
      await audit(q, actor(a), 'library.settings_updated', 'tenant', a.tenantId, old, next);
      return next;
    });
  }

  // ================================================================ catalogue (FR-LIB-01)
  listBooks(a: AuthCtx, f: { q?: string; category?: string; isbn?: string; available?: boolean; archived?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const isbn = f.isbn ? normaliseIsbn(f.isbn) : null;
      const books = await q.many(
        `SELECT ${BOOK_COLS},
                count(cp.id) FILTER (WHERE cp.status <> 'withdrawn')::int AS copies,
                count(cp.id) FILTER (WHERE cp.status = 'available')::int AS available,
                count(cp.id) FILTER (WHERE cp.status = 'issued')::int AS issued
           FROM library_book b LEFT JOIN library_copy cp ON cp.book_id = b.id
          WHERE b.archived = $1
            AND ($2::text IS NULL OR b.title ILIKE '%' || $2 || '%' OR b.author ILIKE '%' || $2 || '%' OR b.isbn = replace($2, '-', '')
                 OR EXISTS (SELECT 1 FROM library_copy c2 WHERE c2.book_id = b.id AND c2.accession_no ILIKE $2))
            AND ($3::text IS NULL OR b.category = $3)
            AND ($4::text IS NULL OR b.isbn = $4)
          GROUP BY b.id
         HAVING NOT $5 OR count(cp.id) FILTER (WHERE cp.status = 'available') > 0
          ORDER BY lower(b.title) LIMIT 300`,
        [!!f.archived, f.q?.trim() || null, f.category || null, isbn, !!f.available]);
      const categories = (await q.many<{ category: string }>(
        `SELECT DISTINCT category FROM library_book WHERE category IS NOT NULL AND NOT archived ORDER BY category`)).map(r => r.category);
      return { books, categories };
    });
  }

  getBook(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const book = await q.one(`SELECT ${BOOK_COLS} FROM library_book b WHERE b.id = $1`, [id]);
      if (!book) throw Errors.notFound('Book');
      const copies = await q.many(
        `SELECT cp.id, cp.accession_no AS "accessionNo", cp.status, cp.acquired_on::text AS "acquiredOn", cp.condition_note AS "conditionNote",
                (SELECT json_build_object('loanId', l.id, 'borrowerName', COALESCE(s.full_name, st.full_name), 'dueOn', l.due_on::text)
                   FROM library_loan l LEFT JOIN student s ON s.id = l.student_id LEFT JOIN staff st ON st.id = l.staff_id
                  WHERE l.copy_id = cp.id AND l.status = 'issued') AS "openLoan"
           FROM library_copy cp WHERE cp.book_id = $1 ORDER BY cp.accession_no`, [id]);
      const history = await q.many(`SELECT ${LOAN_COLS} FROM ${LOAN_FROM} WHERE l.book_id = $1 ORDER BY l.issued_on DESC, l.created_at DESC LIMIT 100`, [id]);
      return { ...book, copies, history };
    });
  }

  private async addCopies(q: Q, a: AuthCtx, bookId: string, count: number, acquiredOn?: string | null) {
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const n = await nextCounter(q, a.tenantId, 'library:accession');
      const acc = `ACC-${String(n).padStart(5, '0')}`;
      await q.exec(`INSERT INTO library_copy (tenant_id, book_id, accession_no, acquired_on) VALUES ($1,$2,$3,COALESCE($4::date, current_date))`,
        [a.tenantId, bookId, acc, acquiredOn ?? null]);
      out.push(acc);
    }
    return out;
  }

  /** New title with its first copies. A second record for the same ISBN is refused with the existing book named (FR-LIB-01). */
  createBook(a: AuthCtx, b: BookInput & { copies: number; acquiredOn?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const isbn = normaliseIsbn(b.isbn);
      if (isbn) {
        const dup = await q.one<{ id: string; title: string }>(`SELECT id, title FROM library_book WHERE isbn = $1`, [isbn]);
        if (dup) throw new ApiError(409, 'DUPLICATE_ISBN', 'ISBN already in the catalogue',
          `This ISBN is already in the catalogue as “${dup.title}”. Add copies to that book instead.`,
          [{ field: 'isbn', code: 'DUPLICATE_ISBN', message: dup.id }]);
      }
      const row = await q.one<{ id: string }>(
        `INSERT INTO library_book (tenant_id, isbn, title, author, publisher, published_year, category, language, rack, price, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,'English'),$9,$10,$11,$12) RETURNING id`,
        [a.tenantId, isbn, b.title, b.author, b.publisher ?? null, b.publishedYear ?? null, b.category ?? null, b.language ?? null,
          b.rack ?? null, b.price ?? null, b.notes ?? null, a.userId]);
      const accessionNos = await this.addCopies(q, a, row!.id, b.copies, b.acquiredOn);
      await audit(q, actor(a), 'library.book_created', 'library_book', row!.id, null, { ...b, isbn, accessionNos });
      return { id: row!.id, accessionNos };
    });
  }

  updateBook(a: AuthCtx, id: string, b: Partial<BookInput> & { archived?: boolean }) {
    return this.db.tx(a.tenantId, async q => {
      const old = await q.one<any>(`SELECT ${BOOK_COLS} FROM library_book b WHERE b.id = $1`, [id]);
      if (!old) throw Errors.notFound('Book');
      const isbn = b.isbn !== undefined ? normaliseIsbn(b.isbn) : old.isbn;
      if (isbn && isbn !== old.isbn) {
        const dup = await q.one<{ title: string }>(`SELECT title FROM library_book WHERE isbn = $1 AND id <> $2`, [isbn, id]);
        if (dup) throw new ApiError(409, 'DUPLICATE_ISBN', 'ISBN already in the catalogue', `This ISBN belongs to “${dup.title}”.`);
      }
      if (b.archived && !old.archived) {
        const out = await q.one(`SELECT 1 FROM library_copy WHERE book_id = $1 AND status = 'issued' LIMIT 1`, [id]);
        if (out) throw Errors.conflict('A copy of this book is still issued. Take it back before archiving the book.');
      }
      const v = { ...old, ...b, isbn };
      await q.exec(
        `UPDATE library_book SET isbn = $2, title = $3, author = $4, publisher = $5, published_year = $6, category = $7, language = $8, rack = $9,
                price = $10, notes = $11, archived = $12, updated_at = now() WHERE id = $1`,
        [id, v.isbn, v.title, v.author, v.publisher, v.publishedYear, v.category, v.language || 'English', v.rack, v.price, v.notes, !!v.archived]);
      await audit(q, actor(a), 'library.book_updated', 'library_book', id, old, v);
      return { id };
    });
  }

  addBookCopies(a: AuthCtx, id: string, count: number, acquiredOn?: string | null) {
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one(`SELECT 1 FROM library_book WHERE id = $1`, [id]))) throw Errors.notFound('Book');
      const accessionNos = await this.addCopies(q, a, id, count, acquiredOn);
      await audit(q, actor(a), 'library.copies_added', 'library_book', id, null, { accessionNos });
      return { accessionNos };
    });
  }

  /** Mark a copy damaged / withdrawn / available again (not while it is issued; lost copies are set through the loan). */
  setCopyStatus(a: AuthCtx, id: string, status: 'available' | 'damaged' | 'withdrawn', note?: string | null) {
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one<{ status: string; accession_no: string }>(`SELECT status, accession_no FROM library_copy WHERE id = $1`, [id]);
      if (!c) throw Errors.notFound('Copy');
      if (c.status === 'issued') throw Errors.conflict('This copy is issued. Record the return first.');
      await q.exec(`UPDATE library_copy SET status = $2, condition_note = COALESCE($3, condition_note) WHERE id = $1`, [id, status, note ?? null]);
      await audit(q, actor(a), 'library.copy_status', 'library_copy', id, { status: c.status }, { status, note });
      return { id, status };
    });
  }

  /** Issue/return desk: find a copy by accession number. */
  lookupCopy(a: AuthCtx, accessionNo: string) {
    return this.db.tx(a.tenantId, async q => {
      const c = await q.one<any>(
        `SELECT cp.id, cp.accession_no AS "accessionNo", cp.status, b.id AS "bookId", b.title, b.author, b.rack
           FROM library_copy cp JOIN library_book b ON b.id = cp.book_id WHERE upper(cp.accession_no) = upper($1)`, [accessionNo.trim()]);
      if (!c) throw Errors.notFound('Copy with this accession number');
      const loan = await q.one(`SELECT ${LOAN_COLS} FROM ${LOAN_FROM} WHERE l.copy_id = $1 AND l.status = 'issued'`, [c.id]);
      return { ...c, openLoan: loan ? this.withAccrued(loan, await this.loadSettings(q, a.tenantId), todayIn(a.timezone)) : null };
    });
  }

  // ================================================================ borrowers
  searchBorrowers(a: AuthCtx, term: string) {
    return this.db.tx(a.tenantId, async q => {
      const t = term.trim();
      const students = await q.many(
        `SELECT 'student' AS kind, s.id, s.full_name AS name, s.gr_no AS "number", c.name || '-' || sec.name AS detail
           FROM student s JOIN enrolment e ON e.student_id = s.id AND e.status = 'active'
           JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
          WHERE s.status = 'active' AND (s.full_name ILIKE '%' || $1 || '%' OR s.gr_no ILIKE $1 || '%')
          ORDER BY s.full_name LIMIT 15`, [t]);
      const staff = await q.many(
        `SELECT 'staff' AS kind, st.id, st.full_name AS name, st.employee_no AS "number", st.designation AS detail
           FROM staff st WHERE st.status <> 'left' AND (st.full_name ILIKE '%' || $1 || '%' OR st.employee_no ILIKE $1 || '%')
          ORDER BY st.full_name LIMIT 10`, [t]);
      return [...students, ...staff];
    });
  }

  private withAccrued(loan: any, s: LibrarySettings, today: string) {
    if (loan.status !== 'issued') return { ...loan, overdue: false, daysLate: 0, accruedFine: 0 };
    const f = overdueFine(s, loan.dueOn, today);
    return { ...loan, overdue: f.daysLate > 0, daysLate: f.daysLate, accruedFine: f.amount };
  }

  private async borrowerRow(q: Q, kind: BorrowerKind, id: string) {
    const b = kind === 'student'
      ? await q.one<any>(
        `SELECT s.id, s.full_name AS name, s.gr_no AS "number", s.status, s.photo_file_id AS "photoFileId",
                (SELECT c.name || '-' || sec.name FROM enrolment e JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
                  WHERE e.student_id = s.id AND e.status = 'active' LIMIT 1) AS detail
           FROM student s WHERE s.id = $1`, [id])
      : await q.one<any>(`SELECT st.id, st.full_name AS name, st.employee_no AS "number", st.status, st.designation AS detail FROM staff st WHERE st.id = $1`, [id]);
    if (!b) throw Errors.notFound(kind === 'student' ? 'Student' : 'Staff member');
    return { kind, ...b };
  }

  private async borrowerState(q: Q, a: { tenantId: string; timezone: string }, kind: BorrowerKind, id: string) {
    const s = await this.loadSettings(q, a.tenantId);
    const today = todayIn(a.timezone);
    const col = kind === 'student' ? 'student_id' : 'staff_id';
    const loans = (await q.many(`SELECT ${LOAN_COLS} FROM ${LOAN_FROM} WHERE l.${col} = $1 ORDER BY (l.status = 'issued') DESC, l.issued_on DESC, l.created_at DESC LIMIT 200`, [id]))
      .map(l => this.withAccrued(l, s, today));
    const open = loans.filter(l => l.status === 'issued');
    const finesDue = loans.filter(l => l.fineStatus === 'due').reduce((n, l) => n + l.fineAmount, 0);
    const limit = kind === 'student' ? s.maxBooksStudent : s.maxBooksStaff;
    const blockers: string[] = [];
    if (open.length >= limit) blockers.push(`Already has ${open.length} of ${limit} books allowed.`);
    if (s.blockWhenOverdue && open.some(l => l.overdue)) blockers.push('Has an overdue book. Take it back first.');
    if (s.blockWhenOverdue && finesDue > 0) blockers.push(`Has an unpaid library fine of Rs ${finesDue}.`);
    return { loans, open, finesDue, limit, blockers, settings: s, today };
  }

  borrower(a: AuthCtx, kind: BorrowerKind, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const b = await this.borrowerRow(q, kind, id);
      const st = await this.borrowerState(q, a, kind, id);
      return { ...b, loans: st.loans, openCount: st.open.length, limit: st.limit, finesDue: st.finesDue, canIssue: st.blockers.length === 0 && b.status !== 'left' && b.status !== 'withdrawn', blockers: st.blockers };
    });
  }

  // ================================================================ issue / return (FR-LIB-02)
  issue(a: AuthCtx, b: { accessionNo: string; borrowerKind: BorrowerKind; borrowerId: string; dueOn?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const copy = await q.one<{ id: string; status: string; book_id: string; title: string; archived: boolean }>(
        `SELECT cp.id, cp.status, cp.book_id, b.title, b.archived FROM library_copy cp JOIN library_book b ON b.id = cp.book_id
          WHERE upper(cp.accession_no) = upper($1) FOR UPDATE OF cp`, [b.accessionNo.trim()]);
      if (!copy) throw Errors.field('accessionNo', 'No copy has this accession number.');
      if (copy.status !== 'available') throw new ApiError(409, 'COPY_NOT_AVAILABLE', 'Copy not available', `This copy is ${copy.status}.`);
      const who = await this.borrowerRow(q, b.borrowerKind, b.borrowerId);
      if ((b.borrowerKind === 'student' && who.status !== 'active') || (b.borrowerKind === 'staff' && who.status === 'left'))
        throw Errors.conflict(`${who.name} is no longer active and cannot borrow books.`);
      const st = await this.borrowerState(q, a, b.borrowerKind, b.borrowerId);
      if (st.blockers.length) throw new ApiError(409, 'BORROWER_BLOCKED', 'Cannot issue to this borrower', st.blockers.join(' '));
      const dueOn = b.dueOn ?? addDays(st.today, b.borrowerKind === 'student' ? st.settings.loanDaysStudent : st.settings.loanDaysStaff);
      if (dueOn < st.today) throw Errors.field('dueOn', 'The due date cannot be in the past.');
      const row = await q.one<{ id: string }>(
        `INSERT INTO library_loan (tenant_id, copy_id, book_id, borrower_kind, student_id, staff_id, issued_on, due_on, issued_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [a.tenantId, copy.id, copy.book_id, b.borrowerKind, b.borrowerKind === 'student' ? b.borrowerId : null,
          b.borrowerKind === 'staff' ? b.borrowerId : null, st.today, dueOn, a.userId]);
      await q.exec(`UPDATE library_copy SET status = 'issued' WHERE id = $1`, [copy.id]);
      await audit(q, actor(a), 'library.issued', 'library_loan', row!.id, null, { accessionNo: b.accessionNo, borrower: who.name, dueOn });
      return { id: row!.id, title: copy.title, borrowerName: who.name, dueOn };
    });
  }

  private async openLoan(q: Q, id: string) {
    const l = await q.one<any>(
      `SELECT l.id, l.copy_id, l.book_id, l.status, l.due_on::text AS due_on, l.renewals, l.borrower_kind, l.student_id, l.staff_id, b.price::float AS price, b.title
         FROM library_loan l JOIN library_book b ON b.id = l.book_id WHERE l.id = $1 FOR UPDATE OF l`, [id]);
    if (!l) throw Errors.notFound('Loan');
    if (l.status !== 'issued') throw Errors.conflict('This book has already been returned or marked lost.');
    return l;
  }

  /** Return: the overdue fine (if any) becomes due and is collected or waived at the desk. */
  returnBook(a: AuthCtx, id: string, b: { returnedOn?: string | null; condition?: 'ok' | 'damaged'; note?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.openLoan(q, id);
      const s = await this.loadSettings(q, a.tenantId);
      const today = todayIn(a.timezone);
      const on = b.returnedOn ?? today;
      if (on > today) throw Errors.field('returnedOn', 'The return date cannot be in the future.');
      const fine = overdueFine(s, l.due_on, on);
      const condition = b.condition ?? 'ok';
      await q.exec(
        `UPDATE library_loan SET status = 'returned', returned_on = $2, returned_by = $3, return_condition = $4,
                fine_amount = $5::numeric, fine_status = CASE WHEN $5::numeric > 0 THEN 'due' ELSE 'none' END WHERE id = $1`,
        [id, on, a.userId, condition, fine.amount]);
      await q.exec(`UPDATE library_copy SET status = $2, condition_note = COALESCE($3, condition_note) WHERE id = $1`,
        [l.copy_id, condition === 'damaged' ? 'damaged' : 'available', b.note ?? null]);
      await audit(q, actor(a), 'library.returned', 'library_loan', id, { status: 'issued' }, { returnedOn: on, condition, fine: fine.amount, daysLate: fine.daysLate });
      return { id, title: l.title, daysLate: fine.daysLate, fineAmount: fine.amount, fineStatus: fine.amount > 0 ? 'due' : 'none' };
    });
  }

  renew(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.openLoan(q, id);
      const s = await this.loadSettings(q, a.tenantId);
      const today = todayIn(a.timezone);
      if (l.renewals >= s.maxRenewals) throw new ApiError(409, 'RENEWAL_LIMIT', 'Renewal limit reached', `A loan can be renewed ${s.maxRenewals} time(s).`);
      if (l.due_on < today) throw new ApiError(409, 'LOAN_OVERDUE', 'Overdue loans cannot be renewed', 'Take the book back (the fine is worked out) and issue it again.');
      const dueOn = addDays(today, l.borrower_kind === 'student' ? s.loanDaysStudent : s.loanDaysStaff);
      await q.exec(`UPDATE library_loan SET due_on = $2, renewals = renewals + 1 WHERE id = $1`, [id, dueOn]);
      await audit(q, actor(a), 'library.renewed', 'library_loan', id, { dueOn: l.due_on }, { dueOn });
      return { id, dueOn, renewals: l.renewals + 1 };
    });
  }

  /** Lost book: the copy is marked lost and the replacement charge becomes the fine. */
  markLost(a: AuthCtx, id: string, note?: string | null) {
    return this.db.tx(a.tenantId, async q => {
      const l = await this.openLoan(q, id);
      const s = await this.loadSettings(q, a.tenantId);
      const charge = l.price ?? s.lostBookCharge;
      await q.exec(`UPDATE library_loan SET status = 'lost', returned_on = $2, returned_by = $3, fine_amount = $4::numeric,
                           fine_status = CASE WHEN $4::numeric > 0 THEN 'due' ELSE 'none' END WHERE id = $1`, [id, todayIn(a.timezone), a.userId, charge]);
      await q.exec(`UPDATE library_copy SET status = 'lost', condition_note = COALESCE($2, condition_note) WHERE id = $1`, [l.copy_id, note ?? null]);
      await audit(q, actor(a), 'library.lost', 'library_loan', id, { status: 'issued' }, { charge, note });
      return { id, fineAmount: charge };
    });
  }

  /** Collect (with a receipt number) or waive (with a reason) a library fine. */
  settleFine(a: AuthCtx, id: string, b: { action: 'paid' | 'waive'; reason?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const l = await q.one<{ fine_status: string; fine_amount: number }>(`SELECT fine_status, fine_amount::float AS fine_amount FROM library_loan WHERE id = $1 FOR UPDATE`, [id]);
      if (!l) throw Errors.notFound('Loan');
      if (l.fine_status !== 'due') throw Errors.conflict('There is no unpaid fine on this loan.');
      if (b.action === 'waive' && !b.reason?.trim()) throw Errors.field('reason', 'Give a reason for waiving the fine.');
      const today = todayIn(a.timezone);
      let receiptNo: string | null = null;
      if (b.action === 'paid') {
        const n = await nextCounter(q, a.tenantId, `library:receipt:${today.slice(0, 4)}`);
        receiptNo = `LIB-${today.slice(0, 4)}-${String(n).padStart(4, '0')}`;
      }
      await q.exec(`UPDATE library_loan SET fine_status = $2, fine_receipt_no = $3, fine_settled_on = $4, fine_settled_by = $5, fine_waive_reason = $6 WHERE id = $1`,
        [id, b.action === 'paid' ? 'paid' : 'waived', receiptNo, today, a.userId, b.action === 'waive' ? b.reason!.trim() : null]);
      await audit(q, actor(a), b.action === 'paid' ? 'library.fine_paid' : 'library.fine_waived', 'library_loan', id,
        { fineStatus: 'due', amount: l.fine_amount }, { receiptNo, reason: b.reason ?? null });
      return { id, fineStatus: b.action === 'paid' ? 'paid' : 'waived', receiptNo, amount: l.fine_amount };
    });
  }

  listLoans(a: AuthCtx, f: { view: 'issued' | 'overdue' | 'fines' | 'history'; q?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const s = await this.loadSettings(q, a.tenantId);
      const today = todayIn(a.timezone);
      const where = {
        issued: `l.status = 'issued' AND $2::date IS NOT NULL`,
        overdue: `l.status = 'issued' AND l.due_on < $2::date`,
        fines: `l.fine_status = 'due' AND $2::date IS NOT NULL`,
        history: `$2::date IS NOT NULL`,
      }[f.view];
      const rows = await q.many(
        `SELECT ${LOAN_COLS} FROM ${LOAN_FROM}
          WHERE ${where} AND ($1::text IS NULL OR b.title ILIKE '%' || $1 || '%' OR s.full_name ILIKE '%' || $1 || '%' OR st.full_name ILIKE '%' || $1 || '%'
                OR s.gr_no ILIKE $1 || '%' OR cp.accession_no ILIKE $1)
          ORDER BY ${f.view === 'history' ? 'l.created_at DESC' : 'l.due_on, l.created_at'} LIMIT 300`,
        [f.q?.trim() || null, today]);
      return rows.map(l => this.withAccrued(l, s, today));
    });
  }

  reports(a: AuthCtx, f: { from: string; to: string }) {
    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      const totals = await q.one(
        `SELECT (SELECT count(*)::int FROM library_book WHERE NOT archived) AS titles,
                (SELECT count(*)::int FROM library_copy WHERE status <> 'withdrawn') AS copies,
                (SELECT count(*)::int FROM library_copy WHERE status = 'available') AS available,
                (SELECT count(*)::int FROM library_loan WHERE status = 'issued') AS "issuedNow",
                (SELECT count(*)::int FROM library_loan WHERE status = 'issued' AND due_on < $3::date) AS overdue,
                (SELECT count(*)::int FROM library_loan WHERE issued_on BETWEEN $1 AND $2) AS issued,
                (SELECT count(*)::int FROM library_loan WHERE status = 'returned' AND returned_on BETWEEN $1 AND $2) AS returned,
                (SELECT count(*)::int FROM library_loan WHERE status = 'lost' AND returned_on BETWEEN $1 AND $2) AS lost,
                (SELECT COALESCE(sum(fine_amount), 0)::float FROM library_loan WHERE fine_status = 'paid' AND fine_settled_on BETWEEN $1 AND $2) AS "finesCollected",
                (SELECT COALESCE(sum(fine_amount), 0)::float FROM library_loan WHERE fine_status = 'waived' AND fine_settled_on BETWEEN $1 AND $2) AS "finesWaived",
                (SELECT COALESCE(sum(fine_amount), 0)::float FROM library_loan WHERE fine_status = 'due') AS "finesOutstanding"`,
        [f.from, f.to, today]);
      const topBooks = await q.many(
        `SELECT b.id, b.title, b.author, count(*)::int AS loans FROM library_loan l JOIN library_book b ON b.id = l.book_id
          WHERE l.issued_on BETWEEN $1 AND $2 GROUP BY b.id ORDER BY loans DESC, b.title LIMIT 10`, [f.from, f.to]);
      const byClass = await q.many(
        `SELECT c.name AS "className", count(*)::int AS loans FROM library_loan l
           JOIN enrolment e ON e.student_id = l.student_id AND e.status = 'active' JOIN section sec ON sec.id = e.section_id
           JOIN school_class c ON c.id = sec.class_id
          WHERE l.issued_on BETWEEN $1 AND $2 GROUP BY c.id, c.name, c.sort_order ORDER BY c.sort_order`, [f.from, f.to]);
      const byCategory = await q.many(
        `SELECT COALESCE(b.category, 'Uncategorised') AS category, count(*)::int AS loans FROM library_loan l JOIN library_book b ON b.id = l.book_id
          WHERE l.issued_on BETWEEN $1 AND $2 GROUP BY 1 ORDER BY loans DESC`, [f.from, f.to]);
      return { from: f.from, to: f.to, totals, topBooks, byClass, byCategory };
    });
  }

  /** Family and staff self-service: the caller's own loans, or each linked child's. */
  mine(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const out: any[] = [];
      const targets: { kind: BorrowerKind; id: string }[] = [];
      if (a.studentId) targets.push({ kind: 'student', id: a.studentId });
      if (a.guardianId) {
        for (const r of await q.many<{ student_id: string }>(
          `SELECT sg.student_id FROM student_guardian sg JOIN student s ON s.id = sg.student_id
            WHERE sg.guardian_id = $1 AND sg.access_status = 'active' ORDER BY s.full_name`, [a.guardianId])) targets.push({ kind: 'student', id: r.student_id });
      }
      if (a.staffId) targets.push({ kind: 'staff', id: a.staffId });
      for (const t of targets) {
        const b = await this.borrowerRow(q, t.kind, t.id);
        const st = await this.borrowerState(q, a, t.kind, t.id);
        out.push({ kind: t.kind, id: t.id, name: b.name, detail: b.detail, limit: st.limit, finesDue: st.finesDue, loans: st.loans.slice(0, 50) });
      }
      return out;
    });
  }

  // ================================================================ daily job
  /** Overdue reminders once a day to the borrower (student and guardians, or the staff member). SRS 6.7 "Library overdue". */
  async sendOverdueReminders(q: Q, tenantId: string, date: string) {
    const rows = await q.many<any>(
      `SELECT l.id, l.borrower_kind, l.due_on::text AS due_on, b.title, s.id AS student_id, s.user_id AS student_user, st.user_id AS staff_user,
              COALESCE(s.full_name, st.full_name) AS name,
              (SELECT array_agg(sg.guardian_id) FROM student_guardian sg WHERE sg.student_id = s.id AND sg.access_status = 'active') AS guardians
         FROM library_loan l JOIN library_book b ON b.id = l.book_id
         LEFT JOIN student s ON s.id = l.student_id LEFT JOIN staff st ON st.id = l.staff_id
        WHERE l.status = 'issued' AND l.due_on < $1::date`, [date]);
    const s = await this.loadSettings(q, tenantId);
    for (const r of rows) {
      const f = overdueFine(s, r.due_on, date);
      const users = [r.student_user, r.staff_user].filter(Boolean);
      await this.notifications.notify(q, tenantId, {
        event: 'LIBRARY_OVERDUE', dedupeKey: `libod:${r.id}:${date}`, toUsers: users, toGuardians: r.guardians ?? undefined,
        title: `Library book overdue: ${r.title}`,
        body: `${r.name} should have returned “${r.title}” on ${r.due_on} (${f.daysLate} day(s) late${f.amount ? `, fine so far Rs ${f.amount}` : ''}). Please return it to the library.`,
        link: '/library',
      });
    }
    return rows.length;
  }

  /** Dashboard tiles for the librarian (and anyone with library.manage). */
  async dashboardTiles(q: Q, today: string) {
    const n = await q.one<any>(
      `SELECT (SELECT count(*)::int FROM library_loan WHERE status = 'issued') AS issued,
              (SELECT count(*)::int FROM library_loan WHERE status = 'issued' AND due_on < $1::date) AS overdue,
              (SELECT count(*)::int FROM library_loan WHERE issued_on = $1::date) AS today,
              (SELECT COALESCE(sum(fine_amount), 0)::float FROM library_loan WHERE fine_status = 'due') AS fines,
              (SELECT count(*)::int FROM library_copy WHERE status = 'available') AS available`, [today]);
    return [
      { key: 'libIssued', label: 'Books issued', value: n.issued, sub: `${n.today} today · ${n.available} on shelf`, link: '/library?tab=loans' },
      { key: 'libOverdue', label: 'Overdue books', value: n.overdue, link: '/library?tab=loans&view=overdue' },
      { key: 'libFines', label: 'Library fines due', value: `Rs ${Number(n.fines).toLocaleString('en-PK')}`, link: '/library?tab=loans&view=fines' },
    ];
  }
}
