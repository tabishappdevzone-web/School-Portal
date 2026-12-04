import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req } from '@nestjs/common';
import { z } from 'zod';
import type { Request } from 'express';
import { parse, zMobileIn, zPassword, zPersonName } from '../common/validate';
import { Auth, AuthCtx, Public } from './auth.context';
import { AuthService, Meta } from './auth.service';
import { verifyPurpose } from './tokens';

const tenantCode = z.string().trim().min(3).max(32);
const meta = (req: Request & { requestId?: string }): Meta =>
  ({ ip: req.ip || null, requestId: req.requestId!, userAgent: String(req.headers['user-agent'] || '') });

@Controller()
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public() @Post('auth/sign-in') @HttpCode(200)
  signIn(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({ tenantCode, identifier: z.string().trim().min(3).max(254), password: z.string().min(1).max(128) }), body);
    return this.auth.signIn(b, meta(req));
  }

  @Public() @Post('auth/mfa/verify') @HttpCode(200)
  mfaVerify(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({ tenantCode, challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') }), body);
    return this.auth.mfaVerify(b, meta(req));
  }

  @Public() @Post('auth/otp/request') @HttpCode(200)
  async otpRequest(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({
      tenantCode, mobile: zMobileIn, channel: z.enum(['sms', 'whatsapp']).optional(),
      purpose: z.enum(['sign_in', 'admission', 'password_reset']).optional(),
    }), body);
    return (await this.auth.otpRequest(b, meta(req))) ?? { sent: true };
  }

  @Public() @Post('auth/otp/verify') @HttpCode(200)
  otpVerify(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({
      tenantCode, mobile: zMobileIn, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
      purpose: z.enum(['sign_in', 'admission']).optional(),
    }), body);
    return this.auth.otpVerify(b, meta(req));
  }

  @Public() @Post('auth/refresh') @HttpCode(200)
  refresh(@Body() body: unknown) {
    const b = parse(z.object({ refreshToken: z.string().min(20), role: z.string().optional() }), body);
    return this.auth.refresh(b.refreshToken, b.role);
  }

  @Post('auth/sign-out') @HttpCode(204)
  async signOut(@Auth() a: AuthCtx) {
    await this.auth.signOut(a);
  }

  @Public() @Post('auth/password/reset') @HttpCode(204)
  async resetPassword(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({ tenantCode, mobile: zMobileIn, code: z.string().regex(/^\d{6}$/), newPassword: zPassword }), body);
    await this.auth.resetWithOtp(b, meta(req));
  }

  /** Sign-in page: confirms a school code and shows the school's name (public information). */
  @Public() @Get('public/schools/:code')
  school(@Param('code') code: string, @Req() req: Request) {
    return this.auth.schoolByCode(parse(z.string().regex(/^[a-z0-9-]{3,32}$/i, 'School code not found'), code), req.ip || null);
  }

  @Public() @Get('auth/tokens/:token')
  describeToken(@Param('token') token: string) {
    return this.auth.describeToken(token);
  }

  @Public() @Post('auth/tokens/accept') @HttpCode(204)
  async acceptToken(@Body() body: unknown, @Req() req: Request) {
    const b = parse(z.object({ token: z.string().min(40), password: zPassword }), body);
    await this.auth.acceptToken(b.token, b.password, meta(req));
  }

  // ------------------------------------------------------------------ me
  @Get('me')
  me(@Auth() a: AuthCtx) {
    return this.auth.me(a);
  }

  @Patch('me')
  updateMe(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ fullName: zPersonName.optional(), preferredLanguage: z.enum(['en', 'ur']).optional() }), body);
    return this.auth.updateProfile(a, b);
  }

  /** FR-AUTH-06: a new mobile replaces the verified one only after its OTP is confirmed. */
  @Post('me/mobile/request') @HttpCode(200)
  mobileRequest(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ mobile: zMobileIn, currentPassword: z.string().max(128).optional() }), body);
    return this.auth.mobileChangeRequest(a, b);
  }

  @Post('me/mobile/verify') @HttpCode(200)
  mobileVerify(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ mobile: zMobileIn, code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit code') }), body);
    return this.auth.mobileChangeVerify(a, b);
  }

  @Put('me/active-role')
  switchRole(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ role: z.string().min(2), campusId: z.string().uuid().optional() }), body);
    return this.auth.switchRole(a, b.role, b.campusId);
  }

  @Put('me/password') @HttpCode(204)
  async changePassword(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ currentPassword: z.string().max(128).default(''), newPassword: zPassword }), body);
    await this.auth.changePassword(a, b.currentPassword, b.newPassword);
  }

  @Get('me/sessions')
  sessions(@Auth() a: AuthCtx) {
    return this.auth.sessions(a);
  }

  @Delete('me/sessions/:id') @HttpCode(204)
  async revokeSession(@Auth() a: AuthCtx, @Param('id') id: string) {
    parse(z.string().uuid(), id);
    await this.auth.revokeSession(a, id);
  }

  @Post('me/mfa/totp/setup')
  totpSetup(@Auth() a: AuthCtx) {
    return this.auth.totpSetup(a);
  }

  @Post('me/mfa/totp/enable') @HttpCode(204)
  async totpEnable(@Auth() a: AuthCtx, @Body() body: unknown) {
    const b = parse(z.object({ setupToken: z.string(), code: z.string().regex(/^\d{6}$/) }), body);
    await this.auth.totpEnable(a, b.setupToken, b.code, verifyPurpose(b.setupToken, 'totp_setup'));
  }
}
