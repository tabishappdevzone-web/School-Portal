import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { emptyToUndef, parse, zDate, zUuid } from '../common/validate';
import { Auth, AuthCtx, Perm, Public } from '../auth/auth.context';
import { todayIn } from '../common/util';
import { rateLimit } from '../common/ops';
import { Errors } from '../common/errors';
import { TransportService } from './transport.service';

const opt = <T extends z.ZodTypeAny>(s: T) => z.preprocess(emptyToUndef, s.optional().nullable());
const str = (min: number, max: number) => z.string().trim().min(min).max(max);
const money = z.coerce.number().min(0).max(1_000_000);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const mobile = z.string().trim().regex(/^(\+92|0)3\d{2}[\s-]?\d{7}$/, 'Enter a Pakistani mobile number, e.g. 0300 1234567')
  .transform(v => '+92' + v.replace(/[\s-]/g, '').replace(/^(\+92|0)/, ''));

const vehicle = z.object({
  regNo: str(2, 20), makeModel: opt(str(1, 80)), capacity: z.coerce.number().int().min(1).max(120),
  fitnessExpiry: opt(zDate), insuranceExpiry: opt(zDate), active: z.boolean().optional(), notes: opt(str(1, 300)),
});
const driver = z.object({
  fullName: str(2, 100), mobile, licenceNo: opt(str(2, 40)), licenceExpiry: opt(zDate), active: z.boolean().optional(), notes: opt(str(1, 300)),
});
const route = z.object({
  code: str(1, 12), name: str(2, 100), vehicleId: opt(zUuid), driverId: opt(zUuid),
  attendantName: opt(str(2, 100)), attendantMobile: opt(mobile), monthlyFee: money, active: z.boolean().optional(),
});
const stop = z.object({
  name: str(2, 100), seq: opt(z.coerce.number().int().min(1).max(200)), landmark: opt(str(1, 150)),
  pickupTime: opt(time), dropTime: opt(time), fee: opt(money), active: z.boolean().optional(),
});

/** Transport (SRS 5.15, FR-TRN-01/02/03). Transport Manager and School Admin manage; Principal and Accountant view; families see their child's route. */
@Controller('transport')
export class TransportController {
  constructor(private readonly svc: TransportService) {}

  // ------------------------------------------------ settings
  @Get('settings') @Perm('transport.manage', 'transport.view')
  settings(@Auth() a: AuthCtx) { return this.svc.settings(a); }

  @Put('settings') @Perm('transport.manage')
  saveSettings(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.saveSettings(a, parse(z.object({
      gpsEnabled: z.boolean().optional(), gpsReviewNote: opt(str(1, 1000)),
      locationRetentionDays: z.coerce.number().int().min(1).max(90).optional(),
      showLocationToGuardians: z.boolean().optional(),
      expiryWarningDays: z.coerce.number().int().min(1).max(120).optional(),
    }), body) as any);
  }

  // ------------------------------------------------ vehicles and drivers
  @Get('vehicles') @Perm('transport.manage', 'transport.view')
  vehicles(@Auth() a: AuthCtx) { return this.svc.listVehicles(a); }

  @Post('vehicles') @Perm('transport.manage')
  addVehicle(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveVehicle(a, null, parse(vehicle, body) as any); }

  @Patch('vehicles/:id') @Perm('transport.manage')
  editVehicle(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.saveVehicle(a, parse(zUuid, id), parse(vehicle, body) as any); }

  @Post('vehicles/:id/tracker-key') @Perm('transport.manage') @HttpCode(200)
  trackerKey(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.trackerKey(a, parse(zUuid, id), parse(z.object({ revoke: z.boolean().optional() }), body ?? {}).revoke === true);
  }

  @Get('drivers') @Perm('transport.manage', 'transport.view')
  drivers(@Auth() a: AuthCtx) { return this.svc.listDrivers(a); }

  @Post('drivers') @Perm('transport.manage')
  addDriver(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveDriver(a, null, parse(driver, body) as any); }

  @Patch('drivers/:id') @Perm('transport.manage')
  editDriver(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.saveDriver(a, parse(zUuid, id), parse(driver, body) as any); }

  // ------------------------------------------------ routes and stops
  @Get('routes') @Perm('transport.manage', 'transport.view')
  routes(@Auth() a: AuthCtx) { return this.svc.listRoutes(a); }

  @Post('routes') @Perm('transport.manage')
  addRoute(@Auth() a: AuthCtx, @Body() body: unknown) { return this.svc.saveRoute(a, null, parse(route, body) as any); }

  @Get('routes/:id') @Perm('transport.manage', 'transport.view')
  route(@Auth() a: AuthCtx, @Param('id') id: string, @Query('on') on?: string) {
    return this.svc.getRoute(a, parse(zUuid, id), on ? parse(zDate, on) : undefined);
  }

  @Patch('routes/:id') @Perm('transport.manage')
  editRoute(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.saveRoute(a, parse(zUuid, id), parse(route, body) as any); }

  @Post('routes/:id/stops') @Perm('transport.manage')
  addStop(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) { return this.svc.saveStop(a, parse(zUuid, id), null, parse(stop, body) as any); }

  @Patch('routes/:id/stops/:stopId') @Perm('transport.manage')
  editStop(@Auth() a: AuthCtx, @Param('id') id: string, @Param('stopId') stopId: string, @Body() body: unknown) {
    return this.svc.saveStop(a, parse(zUuid, id), parse(zUuid, stopId), parse(stop, body) as any);
  }

  @Post('routes/:id/alert') @Perm('transport.manage') @HttpCode(200)
  alert(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.notifyRoute(a, parse(zUuid, id), parse(z.object({ title: str(3, 80), body: str(5, 500) }), body));
  }

  @Post('routes/:id/trip') @Perm('transport.manage') @HttpCode(200)
  trip(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.trip(a, parse(zUuid, id), parse(z.object({ action: z.enum(['start', 'end']), direction: z.enum(['pickup', 'drop']).optional() }), body));
  }

  // ------------------------------------------------ student assignments
  @Get('students/:id') @Perm('transport.manage', 'transport.view')
  student(@Auth() a: AuthCtx, @Param('id') id: string) { return this.svc.studentTransport(a, parse(zUuid, id)); }

  @Post('assignments') @Perm('transport.manage')
  assign(@Auth() a: AuthCtx, @Body() body: unknown) {
    return this.svc.assign(a, parse(z.object({
      studentId: zUuid, routeId: zUuid, stopId: zUuid, direction: z.enum(['both', 'pickup', 'drop']).default('both'),
      fromDate: zDate.default(todayIn(a.timezone)),
    }), body));
  }

  @Post('assignments/:id/end') @Perm('transport.manage') @HttpCode(200)
  end(@Auth() a: AuthCtx, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.endAssignment(a, parse(zUuid, id), parse(z.object({ toDate: zDate, reason: str(3, 200) }), body));
  }

  // ------------------------------------------------ reports, families
  @Get('reports') @Perm('transport.manage', 'transport.view')
  reports(@Auth() a: AuthCtx, @Query('period') period?: string) {
    return this.svc.reports(a, period ? parse(z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), period) : todayIn(a.timezone).slice(0, 7));
  }

  /** Parents and students: their child's route, stop, times, driver and (when the school allows) the bus location. */
  @Get('mine')
  mine(@Auth() a: AuthCtx) { return this.svc.mine(a); }

  /**
   * GPS tracker or driver app (FR-TRN-03): POST /transport/tracker?t=<school id> with header X-Tracker-Key.
   * Body {action:"start"|"end", direction} or {action:"ping", lat, lng, speedKmh?, recordedAt?}.
   */
  @Public() @Post('tracker') @HttpCode(200)
  async tracker(@Query('t') t: string, @Headers('x-tracker-key') key: string | undefined, @Body() body: unknown, @Req() req: Request) {
    await rateLimit(`trk:${req.ip}`, 240, 60);
    if (!key || key.length < 20) throw Errors.unauthenticated('X-Tracker-Key header missing.');
    const b = parse(z.object({
      action: z.enum(['start', 'end', 'ping']).default('ping'), direction: z.enum(['pickup', 'drop']).optional(),
      lat: z.coerce.number().min(-90).max(90).optional(), lng: z.coerce.number().min(-180).max(180).optional(),
      speedKmh: z.coerce.number().min(0).max(200).optional().nullable(), recordedAt: z.string().max(40).optional().nullable(),
    }).refine(v => v.action !== 'ping' || (v.lat !== undefined && v.lng !== undefined), { message: 'lat and lng are required', path: ['lat'] }), body);
    return this.svc.tracker(parse(zUuid, t ?? ''), key, b);
  }
}
