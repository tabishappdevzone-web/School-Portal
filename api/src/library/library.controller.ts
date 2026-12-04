import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { todayIn } from '../common/util';
import { LibraryService } from './library.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const money = z.coerce.number().min(0).max(1_000_000);

const book = {
  isbn: opt(z.string().trim().max(20)),
  title: str(1, 200), author: str(1, 150),
  publisher: opt(str(1, 120)), publishedYear: opt(z.coerce.number().int().min(1450).max(2100)),
  category: opt(str(1, 60)), language: opt(str(1, 40)), rack: opt(str(1, 40)),
  price: opt(money), notes: opt(str(1, 500)),
};
const kind = z.enum(['student', 'staff']);

/** Library (SRS 5.14, FR-LIB-01/02). Librarian and School Admin manage; the Principal views; families see their own loans. */
@Controller('library')
export class LibraryController {
  constructor(private readonly svc: LibraryService) {}

  // ------------------------------------------------ settings
  @Get('settings') @Perm('library.manage', 'library.view')
  settings(@Auth() a: AuthCtx) { return this.svc.settings(a); }

  @Put('settings') @Perm('library.manage')
  saveSettings(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.saveSettings(a, parse(z.object({
      loanDaysStudent: z.coerce.number().int().min(1).max(120).optional(),
      loanDaysStaff: z.coerce.number().int().min(1).max(365).optional(),
      maxBooksStudent: z.coerce.number().int().min(1).max(20).optional(),
      maxBooksStaff: z.coerce.number().int().min(1).max(50).optional(),
      maxRenewals: z.coerce.number().int().min(0).max(10).optional(),
      finePerDay: money.optional(),
      maxFine: z.preprocess(emptyToUndef, money.nullable().optional()),
      lostBookCharge: money.optional(),
      blockWhenOverdue: z.boolean().optional(),
    }), body) as any);
  }

  // ------------------------------------------------ catalogue
  @Get('books') @Perm('library.manage', 'library.view')
  books(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ q: opt(z.string().max(100)), category: opt(z.string().max(60)), isbn: opt(z.string().max(20)),
      available: opt(z.enum(['true', 'false'])), archived: opt(z.enum(['true', 'false'])) }), qs);
    return this.svc.listBooks(a, { q: f.q ?? undefined, category: f.category ?? undefined, isbn: f.isbn ?? undefined,
      available: f.available === 'true', archived: f.archived === 'true' });
  }

  @Post('books') @Perm('library.manage')
  createBook(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.createBook(a, parse(z.object({ ...book, copies: z.coerce.number().int().min(1).max(200), acquiredOn: opt(zDate) }), body) as any);
  }

  @Get('books/:id') @Perm('library.manage', 'library.view')
  book(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.getBook(a, parse(zUuid, id)); }

  @Patch('books/:id') @Perm('library.manage')
  updateBook(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ ...Object.fromEntries(Object.entries(book).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])), archived: z.boolean().optional() }), body);
    return this.svc.updateBook(a, parse(zUuid, id), b as any);
  }

  @Post('books/:id/copies') @Perm('library.manage')
  addCopies(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ count: z.coerce.number().int().min(1).max(200), acquiredOn: opt(zDate) }), body);
    return this.svc.addBookCopies(a, parse(zUuid, id), b.count, b.acquiredOn);
  }

  @Patch('copies/:id') @Perm('library.manage')
  copy(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ status: z.enum(['available', 'damaged', 'withdrawn']), note: opt(str(1, 300)) }), body);
    return this.svc.setCopyStatus(a, parse(zUuid, id), b.status, b.note);
  }

  @Get('copies/lookup') @Perm('library.manage', 'library.view')
  lookup(@Auth() a: AuthCtx, @Query('accessionNo') acc: string) {
    return this.svc.lookupCopy(a, parse(str(1, 40), acc ?? ''));
  }

  // ------------------------------------------------ borrowers
  @Get('borrowers') @Perm('library.manage', 'library.view')
  borrowers(@Auth() a: AuthCtx, @Query('q') q: string) { return this.svc.searchBorrowers(a, parse(str(2, 80), q ?? '')); }

  @Get('borrowers/:kind/:id') @Perm('library.manage', 'library.view')
  borrower(@Auth() a: AuthCtx, @Param('kind') k: string, @Param('id') id: string) {
    return this.svc.borrower(a, parse(kind, k), parse(zUuid, id));
  }

  // ------------------------------------------------ loans
  @Get('loans') @Perm('library.manage', 'library.view')
  loans(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const f = parse(z.object({ view: z.enum(['issued', 'overdue', 'fines', 'history']).default('issued'), q: opt(z.string().max(100)) }), qs);
    return this.svc.listLoans(a, { view: f.view, q: f.q ?? undefined });
  }

  @Post('loans') @Perm('library.manage')
  issue(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.issue(a, parse(z.object({ accessionNo: str(1, 40), borrowerKind: kind, borrowerId: zUuid, dueOn: opt(zDate) }), body));
  }

  @Post('loans/:id/return') @Perm('library.manage') @HttpCode(200)
  returnBook(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ returnedOn: opt(zDate), condition: z.enum(['ok', 'damaged']).optional(), note: opt(str(1, 300)) }), body ?? {});
    return this.svc.returnBook(a, parse(zUuid, id), b);
  }

  @Post('loans/:id/renew') @Perm('library.manage') @HttpCode(200)
  renew(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.renew(a, parse(zUuid, id)); }

  @Post('loans/:id/lost') @Perm('library.manage') @HttpCode(200)
  lost(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.markLost(a, parse(zUuid, id), parse(z.object({ note: opt(str(1, 300)) }), body ?? {}).note);
  }

  @Post('loans/:id/fine') @Perm('library.manage') @HttpCode(200)
  fine(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.settleFine(a, parse(zUuid, id), parse(z.object({ action: z.enum(['paid', 'waive']), reason: opt(str(5, 300)) }), body));
  }

  @Get('reports') @Perm('library.manage', 'library.view')
  reports(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) {
    const today = todayIn(a.timezone);
    const f = parse(z.object({ from: opt(zDate), to: opt(zDate) }), qs);
    return this.svc.reports(a, { from: f.from ?? `${today.slice(0, 7)}-01`, to: f.to ?? today });
  }

  /** Signed-in parents, students and staff: their own (or their children's) library books and fines. */
  @Get('mine')
  mine(@Auth() a: AuthCtx) { return this.svc.mine(a); }
}
