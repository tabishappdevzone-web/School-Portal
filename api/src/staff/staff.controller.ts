import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zCnic, zDate, zEmail, zMobileIn, zPersonName, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { StaffService } from './staff.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional());
const nul = <T extends z.ZodTypeAny>(s: T) => z.preprocess(v => (v === '' ? null : v), s.nullable().optional());

export const staffCreateSchema = z.object({
  campusId: zUuid,
  fullName: zPersonName,
  designation: z.string().trim().min(2).max(60),
  department: opt(z.string().trim().max(60)),
  qualification: opt(z.string().trim().max(120)),
  gender: opt(z.enum(['male', 'female'])),
  joiningDate: opt(zDate),
  cnicNo: opt(zCnic),
  employeeNo: opt(z.string().trim().regex(/^[A-Za-z0-9-]{2,20}$/, '2–20 letters, digits or -')),
  email: opt(zEmail),
  mobile: opt(zMobileIn),
  maxPeriodsDay: z.number().int().min(1).max(12).optional(),
  createLogin: z.boolean().optional(),
  roles: z.array(z.string().min(2)).optional(),
}).refine(v => !v.createLogin || v.email || v.mobile, { message: 'An email or mobile is needed to create a login', path: ['email'] });

@Controller('staff')
export class StaffController {
  constructor(private readonly staff: StaffService) {}

  @Get() @Perm('staff.view', 'staff.manage')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) { return this.staff.list(a, qs); }

  @Get('departments') @Perm('staff.view', 'staff.manage')
  departments(@Auth() a: AuthCtx) { return this.staff.departments(a); }

  @Get(':id') @Perm('staff.view', 'staff.manage')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.staff.get(a, parse(zUuid, id)); }

  @Post() @Perm('staff.manage')
  create(@Auth() a: AuthCtx, @Body() body: unknown) { return this.staff.create(a, parse(staffCreateSchema, body)); }

  @Patch(':id') @Perm('staff.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.staff.update(a, parse(zUuid, id), parse(z.object({
      campusId: zUuid.optional(), fullName: zPersonName.optional(), designation: z.string().trim().min(2).max(60).optional(),
      department: nul(z.string().trim().max(60)), qualification: nul(z.string().trim().max(120)),
      gender: opt(z.enum(['male', 'female'])), joiningDate: nul(zDate), cnicNo: nul(zCnic),
      maxPeriodsDay: z.number().int().min(1).max(12).optional(), status: z.enum(['active', 'on_leave', 'left']).optional(),
    }), body));
  }
}
