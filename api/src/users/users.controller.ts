import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { emptyToUndef, parse, zEmail, zMobileIn, zPersonName, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm } from '../auth/auth.context';
import { UsersService } from './users.service';

const roleAssign = z.object({ role: z.string().min(2).max(40), campusId: zUuid.nullable().optional() });
const scope = z.enum(['own', 'linked', 'assigned', 'campus', 'school']);
const permList = z.array(z.object({ code: z.string().min(3), scope })).max(100);

@Controller()
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get('users') @Perm('users.view', 'users.manage')
  list(@Auth() a: AuthCtx, @Query() qs: Record<string, string>) { return this.users.list(a, qs); }

  @Get('users/:id') @Perm('users.view', 'users.manage')
  get(@Auth() a: AuthCtx, @Param('id') id: string) { return this.users.get(a, parse(zUuid, id)); }

  @Post('users') @Perm('users.manage')
  invite(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({
      fullName: zPersonName,
      email: z.preprocess(emptyToUndef, zEmail.optional()),
      mobile: z.preprocess(emptyToUndef, zMobileIn.optional()),
      roles: z.array(roleAssign).min(1, 'Choose at least one role'),
    }).refine(v => v.email || v.mobile, { message: 'Enter an email or a mobile number', path: ['email'] }), body);
    return this.users.invite(a, b);
  }

  @Patch('users/:id') @Perm('users.manage')
  update(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.users.update(a, parse(zUuid, id), parse(z.object({
      fullName: zPersonName.optional(),
      email: z.preprocess(v => (v === '' ? null : v), zEmail.nullable().optional()),
      mobile: z.preprocess(v => (v === '' ? null : v), zMobileIn.nullable().optional()),
    }), body));
  }

  @Post('users/:id/status') @Perm('users.manage') @HttpCode(200)
  setStatus(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ status: z.enum(['active', 'suspended', 'deactivated']), reason: z.string().max(300).optional() }), body);
    return this.users.setStatus(a, parse(zUuid, id), b.status, b.reason);
  }

  @Post('users/:id/unlock') @Perm('users.manage') @HttpCode(200)
  unlock(@Auth() a: AuthCtx, @Param('id') id: string) { return this.users.unlock(a, parse(zUuid, id)); }

  @Put('users/:id/roles') @Perm('users.manage')
  setRoles(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ roles: z.array(roleAssign).min(1, 'A user needs at least one role') }), body);
    return this.users.setRoles(a, parse(zUuid, id), b.roles);
  }

  @Post('users/:id/reset-link') @Perm('users.manage') @HttpCode(200)
  resetLink(@Auth() a: AuthCtx, @Param('id') id: string) { return this.users.sendResetLink(a, parse(zUuid, id)); }

  @Get('permissions') @Perm('roles.manage', 'users.view')
  permissions(@Auth() a: AuthCtx) { return this.users.listPermissions(a); }

  @Get('roles') @Perm('roles.manage', 'users.view', 'users.manage')
  roles(@Auth() a: AuthCtx) { return this.users.listRoles(a); }

  @Post('roles') @Perm('roles.manage')
  createRole(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.users.createRole(a, parse(z.object({
      code: z.string().regex(/^[a-z][a-z0-9_]{2,39}$/, 'Lowercase letters, digits and _ (3–40)'),
      name: z.string().trim().min(3).max(60),
      permissions: permList.min(1, 'Choose at least one permission'),
    }), body));
  }

  @Patch('roles/:id') @Perm('roles.manage')
  updateRole(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.users.updateRole(a, parse(zUuid, id), parse(z.object({ name: z.string().trim().min(3).max(60).optional(), permissions: permList.optional() }), body));
  }
}
