import { Injectable } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { ApiError, Errors } from '../common/errors';
import { audit } from '../common/audit';
import { todayIn } from '../common/util';
import { addDays } from '../common/academic-scope';
import { hmac, randomToken } from '../common/crypto';
import { actor, AuthCtx } from '../auth/auth.context';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Transport rules a school can change (Transport → Settings), stored in tenant.settings.transport.
 * Live location (FR-TRN-03) stays off until the School Admin records the safety and consent review (OD-11).
 */
export interface TransportSettings {
  gpsEnabled: boolean;
  gpsReviewNote: string | null;       // who reviewed what (consent letters, provider contract, retention)
  gpsReviewedOn: string | null;
  gpsReviewedBy: string | null;
  locationRetentionDays: number;      // location points are deleted after this many days
  showLocationToGuardians: boolean;
  expiryWarningDays: number;          // warn this many days before fitness, insurance or licence expiry
}
export const DEFAULT_TRANSPORT: TransportSettings = {
  gpsEnabled: false, gpsReviewNote: null, gpsReviewedOn: null, gpsReviewedBy: null,
  locationRetentionDays: 30, showLocationToGuardians: true, expiryWarningDays: 30,
};
/** Trips left open longer than this are closed by the daily job (a forgotten "end trip"). */
const TRIP_MAX_HOURS = 4;

export interface VehicleInput { regNo: string; makeModel?: string | null; capacity: number; fitnessExpiry?: string | null; insuranceExpiry?: string | null; active?: boolean; notes?: string | null }
export interface DriverInput { fullName: string; mobile: string; licenceNo?: string | null; licenceExpiry?: string | null; active?: boolean; notes?: string | null }
export interface RouteInput { code: string; name: string; vehicleId?: string | null; driverId?: string | null; attendantName?: string | null; attendantMobile?: string | null; monthlyFee: number; active?: boolean }
export interface StopInput { name: string; seq?: number; landmark?: string | null; pickupTime?: string | null; dropTime?: string | null; fee?: number | null; active?: boolean }

const monthBounds = (period: string) => {
  const [y, m] = period.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { first: `${period}-01`, last: `${period}-${String(last).padStart(2, '0')}` };
};

/**
 * FR-TRN-02: the monthly transport charge for a student's voucher. A student on transport on any day of
 * the billing month pays that month: the stop fare when the stop has one, otherwise the route's monthly fee.
 * Used by fee voucher generation; concessions on the Transport head apply as for any other head.
 */
export async function transportCharge(q: Q, tenantId: string, studentId: string, period: string): Promise<{ headId: string; amount: number; routeCode: string } | null> {
  const { first, last } = monthBounds(period);
  const a = await q.one<{ fee: string; code: string }>(
    `SELECT COALESCE(sp.fee, r.monthly_fee) AS fee, r.code FROM transport_assignment ta
       JOIN transport_route r ON r.id = ta.route_id JOIN transport_stop sp ON sp.id = ta.stop_id
      WHERE ta.student_id = $1 AND ta.from_date <= $3 AND (ta.to_date IS NULL OR ta.to_date >= $2)
      ORDER BY ta.from_date DESC LIMIT 1`, [studentId, first, last]);
  if (!a || Number(a.fee) <= 0) return null;
  const head = await q.one<{ id: string }>(
    `INSERT INTO fee_head (tenant_id, code, name, counts_for_hold) VALUES ($1,'TRANSPORT','Transport fee',true)
     ON CONFLICT (tenant_id, code) DO UPDATE SET name = fee_head.name RETURNING id`, [tenantId]);
  return { headId: head!.id, amount: Number(a.fee), routeCode: a.code };
}

const VEHICLE_COLS = `v.id, v.reg_no AS "regNo", v.make_model AS "makeModel", v.capacity, v.fitness_expiry::text AS "fitnessExpiry",
  v.insurance_expiry::text AS "insuranceExpiry", v.active, v.notes, v.tracker_key_hint AS "trackerKeyHint", (v.tracker_key_hash IS NOT NULL) AS "hasTracker"`;
const DRIVER_COLS = `d.id, d.full_name AS "fullName", d.mobile, d.licence_no AS "licenceNo", d.licence_expiry::text AS "licenceExpiry", d.active, d.notes`;
const STOP_COLS = `sp.id, sp.route_id AS "routeId", sp.seq, sp.name, sp.landmark, to_char(sp.pickup_time, 'HH24:MI') AS "pickupTime",
  to_char(sp.drop_time, 'HH24:MI') AS "dropTime", sp.fee::float AS fee, sp.active`;
/** Assignments (alias ta) that cover the date in parameter $n. */
const onDate = (n = 1) => `ta.from_date <= $${n}::date AND (ta.to_date IS NULL OR ta.to_date >= $${n}::date)`;
const ON_DATE = onDate(1);

@Injectable()
export class TransportService {
  constructor(private readonly db: Db, private readonly notifications: NotificationsService) {}

  // ================================================================ settings
  private async loadSettings(q: Q, tenantId: string): Promise<TransportSettings> {
    const t = await q.one<{ settings: any }>('SELECT settings FROM tenant WHERE id = $1', [tenantId]);
    return { ...DEFAULT_TRANSPORT, ...(t?.settings?.transport ?? {}) };
  }
  settings(a: AuthCtx) { return this.db.tx(a.tenantId, q => this.loadSettings(q, a.tenantId)); }

  saveSettings(a: AuthCtx, b: Partial<TransportSettings>) {
    return this.db.tx(a.tenantId, async q => {
      const old = await this.loadSettings(q, a.tenantId);
      const next: TransportSettings = { ...old, ...b };
      if (b.gpsEnabled !== undefined && b.gpsEnabled !== old.gpsEnabled) {
        // Turning live location on is the School Admin's decision after the review (OD-11).
        if (!a.perms['school.configure']) throw Errors.forbidden('Only the School Admin can turn live bus location on or off.');
        if (b.gpsEnabled) {
          const note = (b.gpsReviewNote ?? '').trim();
          if (note.length < 10) throw Errors.field('gpsReviewNote', 'Describe the safety and consent review (guardian consent, provider contract, who can see the location).');
          next.gpsReviewNote = note; next.gpsReviewedOn = todayIn(a.timezone); next.gpsReviewedBy = a.userId;
        }
      } else if (b.gpsReviewNote !== undefined) next.gpsReviewNote = old.gpsReviewNote;   // the review is recorded only when switching on
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{transport}', $2::jsonb) WHERE id = $1`, [a.tenantId, JSON.stringify(next)]);
      await audit(q, actor(a), 'transport.settings_updated', 'tenant', a.tenantId, old, next);
      if (!next.gpsEnabled && old.gpsEnabled) await q.exec(`UPDATE transport_trip SET ended_at = now() WHERE ended_at IS NULL`);
      return next;
    });
  }

  // ================================================================ vehicles and drivers (FR-TRN-01)
  listVehicles(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT ${VEHICLE_COLS}, (SELECT string_agg(r.code, ', ' ORDER BY r.code) FROM transport_route r WHERE r.vehicle_id = v.id AND r.active) AS routes
         FROM transport_vehicle v ORDER BY v.active DESC, v.reg_no`));
  }

  saveVehicle(a: AuthCtx, id: string | null, b: VehicleInput) {
    return this.db.tx(a.tenantId, async q => {
      const regNo = b.regNo.trim().toUpperCase().replace(/\s+/g, '-');
      const clash = await q.one(`SELECT id FROM transport_vehicle WHERE upper(reg_no) = $1 AND ($2::uuid IS NULL OR id <> $2)`, [regNo, id]);
      if (clash) throw Errors.field('regNo', 'A vehicle with this registration number is already listed.');
      if (id) {
        const old = await q.one(`SELECT ${VEHICLE_COLS} FROM transport_vehicle v WHERE v.id = $1`, [id]);
        if (!old) throw Errors.notFound('Vehicle');
        if (b.capacity < old.capacity) {
          const most = await q.one<{ n: number }>(
            `SELECT COALESCE(max((SELECT count(*) FROM transport_assignment ta WHERE ta.route_id = r.id AND ${ON_DATE})), 0)::int AS n
               FROM transport_route r WHERE r.vehicle_id = $2 AND r.active`, [todayIn(a.timezone), id]);
          if (most!.n > b.capacity) throw Errors.field('capacity', `${most!.n} students already ride on this vehicle's route.`);
        }
        if (b.active === false && old.active) {
          const r = await q.one<{ code: string }>(`SELECT code FROM transport_route WHERE vehicle_id = $1 AND active LIMIT 1`, [id]);
          if (r) throw Errors.conflict(`Route ${r.code} uses this vehicle. Give the route another vehicle first.`);
        }
        await q.exec(`UPDATE transport_vehicle SET reg_no = $2, make_model = $3, capacity = $4, fitness_expiry = $5, insurance_expiry = $6, active = COALESCE($7, active), notes = $8 WHERE id = $1`,
          [id, regNo, b.makeModel ?? null, b.capacity, b.fitnessExpiry ?? null, b.insuranceExpiry ?? null, b.active ?? null, b.notes ?? null]);
        await audit(q, actor(a), 'transport.vehicle_updated', 'transport_vehicle', id, old, { ...b, regNo });
        return { id };
      }
      const row = await q.one<{ id: string }>(
        `INSERT INTO transport_vehicle (tenant_id, reg_no, make_model, capacity, fitness_expiry, insurance_expiry, notes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [a.tenantId, regNo, b.makeModel ?? null, b.capacity, b.fitnessExpiry ?? null, b.insuranceExpiry ?? null, b.notes ?? null]);
      await audit(q, actor(a), 'transport.vehicle_created', 'transport_vehicle', row!.id, undefined, { ...b, regNo });
      return { id: row!.id };
    });
  }

  /** New key for the vehicle's GPS tracker or driver app; shown once. Replaces any earlier key. */
  trackerKey(a: AuthCtx, id: string, revoke: boolean) {
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one(`SELECT 1 FROM transport_vehicle WHERE id = $1`, [id]))) throw Errors.notFound('Vehicle');
      if (revoke) {
        await q.exec(`UPDATE transport_vehicle SET tracker_key_hash = NULL, tracker_key_hint = NULL WHERE id = $1`, [id]);
        await audit(q, actor(a), 'transport.tracker_key_revoked', 'transport_vehicle', id, undefined, undefined);
        return { revoked: true };
      }
      const key = `trk_${randomToken(24)}`;
      await q.exec(`UPDATE transport_vehicle SET tracker_key_hash = $2, tracker_key_hint = $3 WHERE id = $1`, [id, hmac(key), key.slice(-4)]);
      await audit(q, actor(a), 'transport.tracker_key_issued', 'transport_vehicle', id, undefined, { hint: key.slice(-4) });
      return { key, hint: key.slice(-4), endpoint: `/api/v1/transport/tracker?t=${a.tenantId}` };
    });
  }

  listDrivers(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT ${DRIVER_COLS}, (SELECT string_agg(r.code, ', ' ORDER BY r.code) FROM transport_route r WHERE r.driver_id = d.id AND r.active) AS routes
         FROM transport_driver d ORDER BY d.active DESC, d.full_name`));
  }

  saveDriver(a: AuthCtx, id: string | null, b: DriverInput) {
    return this.db.tx(a.tenantId, async q => {
      if (id) {
        const old = await q.one(`SELECT ${DRIVER_COLS} FROM transport_driver d WHERE d.id = $1`, [id]);
        if (!old) throw Errors.notFound('Driver');
        if (b.active === false && old.active) {
          const r = await q.one<{ code: string }>(`SELECT code FROM transport_route WHERE driver_id = $1 AND active LIMIT 1`, [id]);
          if (r) throw Errors.conflict(`Route ${r.code} has this driver. Give the route another driver first.`);
        }
        await q.exec(`UPDATE transport_driver SET full_name = $2, mobile = $3, licence_no = $4, licence_expiry = $5, active = COALESCE($6, active), notes = $7 WHERE id = $1`,
          [id, b.fullName, b.mobile, b.licenceNo ?? null, b.licenceExpiry ?? null, b.active ?? null, b.notes ?? null]);
        await audit(q, actor(a), 'transport.driver_updated', 'transport_driver', id, old, b);
        return { id };
      }
      const row = await q.one<{ id: string }>(
        `INSERT INTO transport_driver (tenant_id, full_name, mobile, licence_no, licence_expiry, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [a.tenantId, b.fullName, b.mobile, b.licenceNo ?? null, b.licenceExpiry ?? null, b.notes ?? null]);
      await audit(q, actor(a), 'transport.driver_created', 'transport_driver', row!.id, undefined, b);
      return { id: row!.id };
    });
  }

  // ================================================================ routes and stops (FR-TRN-01)
  listRoutes(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => q.many(
      `SELECT r.id, r.code, r.name, r.active, r.monthly_fee::float AS "monthlyFee", r.attendant_name AS "attendantName", r.attendant_mobile AS "attendantMobile",
              r.vehicle_id AS "vehicleId", v.reg_no AS "vehicleRegNo", v.capacity, r.driver_id AS "driverId", d.full_name AS "driverName", d.mobile AS "driverMobile",
              (SELECT count(*)::int FROM transport_stop sp WHERE sp.route_id = r.id AND sp.active) AS stops,
              (SELECT count(*)::int FROM transport_assignment ta WHERE ta.route_id = r.id AND ${ON_DATE}) AS riders,
              EXISTS (SELECT 1 FROM transport_trip t WHERE t.route_id = r.id AND t.ended_at IS NULL) AS "tripOpen"
         FROM transport_route r LEFT JOIN transport_vehicle v ON v.id = r.vehicle_id LEFT JOIN transport_driver d ON d.id = r.driver_id
        ORDER BY r.active DESC, r.code`, [todayIn(a.timezone)]));
  }

  getRoute(a: AuthCtx, id: string, on?: string) {
    return this.db.tx(a.tenantId, async q => {
      const date = on ?? todayIn(a.timezone);
      const r = await q.one(
        `SELECT r.id, r.code, r.name, r.active, r.monthly_fee::float AS "monthlyFee", r.attendant_name AS "attendantName", r.attendant_mobile AS "attendantMobile",
                r.vehicle_id AS "vehicleId", v.reg_no AS "vehicleRegNo", v.capacity, v.make_model AS "vehicleModel",
                r.driver_id AS "driverId", d.full_name AS "driverName", d.mobile AS "driverMobile"
           FROM transport_route r LEFT JOIN transport_vehicle v ON v.id = r.vehicle_id LEFT JOIN transport_driver d ON d.id = r.driver_id WHERE r.id = $1`, [id]);
      if (!r) throw Errors.notFound('Route');
      const stops = await q.many(`SELECT ${STOP_COLS},
          (SELECT count(*)::int FROM transport_assignment ta WHERE ta.stop_id = sp.id AND ${onDate(2)}) AS riders
        FROM transport_stop sp WHERE sp.route_id = $1 ORDER BY sp.active DESC, sp.seq`, [id, date]);
      // Roster with emergency contacts (SRS 4.2.1: transport manager sees students on assigned routes)
      const roster = await q.many(
        `SELECT ta.id AS "assignmentId", ta.student_id AS "studentId", s.full_name AS "studentName", s.gr_no AS "grNo", ta.direction,
                ta.from_date::text AS "fromDate", ta.to_date::text AS "toDate", ta.stop_id AS "stopId", sp.name AS "stopName", sp.seq AS "stopSeq",
                (SELECT c.name || '-' || sec.name FROM enrolment e JOIN section sec ON sec.id = e.section_id JOIN school_class c ON c.id = sec.class_id
                  WHERE e.student_id = s.id AND e.status = 'active' LIMIT 1) AS "classSection",
                (SELECT json_agg(json_build_object('name', g.full_name, 'mobile', g.mobile, 'relationship', sg.relationship) ORDER BY sg.contact_priority)
                   FROM student_guardian sg JOIN guardian g ON g.id = sg.guardian_id WHERE sg.student_id = s.id AND sg.access_status = 'active') AS guardians
           FROM transport_assignment ta JOIN student s ON s.id = ta.student_id JOIN transport_stop sp ON sp.id = ta.stop_id
          WHERE ta.route_id = $1 AND ${onDate(2)}
          ORDER BY sp.seq, s.full_name`, [id, date]);
      const trip = await this.openTrip(q, id);
      return { ...r, date, stops, roster, trip };
    });
  }

  private async checkRouteRefs(q: Q, b: RouteInput) {
    if (b.vehicleId && !(await q.one(`SELECT 1 FROM transport_vehicle WHERE id = $1 AND active`, [b.vehicleId]))) throw Errors.field('vehicleId', 'Choose an active vehicle.');
    if (b.driverId && !(await q.one(`SELECT 1 FROM transport_driver WHERE id = $1 AND active`, [b.driverId]))) throw Errors.field('driverId', 'Choose an active driver.');
  }

  saveRoute(a: AuthCtx, id: string | null, b: RouteInput) {
    return this.db.tx(a.tenantId, async q => {
      const code = b.code.trim().toUpperCase();
      if (await q.one(`SELECT 1 FROM transport_route WHERE upper(code) = $1 AND ($2::uuid IS NULL OR id <> $2)`, [code, id])) throw Errors.field('code', 'Another route already has this code.');
      await this.checkRouteRefs(q, b);
      const today = todayIn(a.timezone);
      if (id) {
        const old = await q.one<any>(`SELECT * FROM transport_route WHERE id = $1`, [id]);
        if (!old) throw Errors.notFound('Route');
        const riders = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM transport_assignment ta WHERE ta.route_id = $2 AND ${ON_DATE}`, [today, id]))!.n;
        if (b.active === false && old.active && riders) throw Errors.conflict(`${riders} students ride on this route. Move them to another route first.`);
        if (b.vehicleId && b.vehicleId !== old.vehicle_id) {
          const cap = (await q.one<{ capacity: number }>(`SELECT capacity FROM transport_vehicle WHERE id = $1`, [b.vehicleId]))!.capacity;
          if (riders > cap) throw Errors.field('vehicleId', `This vehicle has ${cap} seats; ${riders} students ride on the route.`);
        }
        await q.exec(`UPDATE transport_route SET code = $2, name = $3, vehicle_id = $4, driver_id = $5, attendant_name = $6, attendant_mobile = $7, monthly_fee = $8, active = COALESCE($9, active) WHERE id = $1`,
          [id, code, b.name, b.vehicleId ?? null, b.driverId ?? null, b.attendantName ?? null, b.attendantMobile ?? null, b.monthlyFee, b.active ?? null]);
        await audit(q, actor(a), 'transport.route_updated', 'transport_route', id, old, { ...b, code });
        return { id };
      }
      const row = await q.one<{ id: string }>(
        `INSERT INTO transport_route (tenant_id, code, name, vehicle_id, driver_id, attendant_name, attendant_mobile, monthly_fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, code, b.name, b.vehicleId ?? null, b.driverId ?? null, b.attendantName ?? null, b.attendantMobile ?? null, b.monthlyFee]);
      await audit(q, actor(a), 'transport.route_created', 'transport_route', row!.id, undefined, { ...b, code });
      return { id: row!.id };
    });
  }

  saveStop(a: AuthCtx, routeId: string, stopId: string | null, b: StopInput) {
    return this.db.tx(a.tenantId, async q => {
      if (!(await q.one(`SELECT 1 FROM transport_route WHERE id = $1`, [routeId]))) throw Errors.notFound('Route');
      if (stopId) {
        const old = await q.one<any>(`SELECT * FROM transport_stop WHERE id = $1 AND route_id = $2`, [stopId, routeId]);
        if (!old) throw Errors.notFound('Stop');
        if (b.active === false && old.active) {
          const n = (await q.one<{ n: number }>(`SELECT count(*)::int AS n FROM transport_assignment ta WHERE ta.stop_id = $2 AND ${ON_DATE}`, [todayIn(a.timezone), stopId]))!.n;
          if (n) throw Errors.conflict(`${n} students use this stop. Move them to another stop first.`);
        }
        await q.exec(`UPDATE transport_stop SET name = $2, seq = COALESCE($3, seq), landmark = $4, pickup_time = $5, drop_time = $6, fee = $7, active = COALESCE($8, active) WHERE id = $1`,
          [stopId, b.name, b.seq ?? null, b.landmark ?? null, b.pickupTime ?? null, b.dropTime ?? null, b.fee ?? null, b.active ?? null]);
        await audit(q, actor(a), 'transport.stop_updated', 'transport_stop', stopId, old, b);
        return { id: stopId };
      }
      const seq = b.seq ?? (await q.one<{ n: number }>(`SELECT COALESCE(max(seq), 0)::int + 1 AS n FROM transport_stop WHERE route_id = $1`, [routeId]))!.n;
      const row = await q.one<{ id: string }>(
        `INSERT INTO transport_stop (tenant_id, route_id, seq, name, landmark, pickup_time, drop_time, fee) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, routeId, seq, b.name, b.landmark ?? null, b.pickupTime ?? null, b.dropTime ?? null, b.fee ?? null]);
      await audit(q, actor(a), 'transport.stop_created', 'transport_stop', row!.id, undefined, b);
      return { id: row!.id };
    });
  }

  // ================================================================ student assignments (FR-TRN-01)
  /** A student's current route and history (staff with students.view / transport.view). */
  studentTransport(a: AuthCtx, studentId: string) {
    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      const rows = await q.many(
        `SELECT ta.id, ta.route_id AS "routeId", r.code AS "routeCode", r.name AS "routeName", ta.stop_id AS "stopId", sp.name AS "stopName",
                to_char(sp.pickup_time, 'HH24:MI') AS "pickupTime", to_char(sp.drop_time, 'HH24:MI') AS "dropTime",
                COALESCE(sp.fee, r.monthly_fee)::float AS fee, ta.direction, ta.from_date::text AS "fromDate", ta.to_date::text AS "toDate",
                ta.end_reason AS "endReason", se.name AS "sessionName"
           FROM transport_assignment ta JOIN transport_route r ON r.id = ta.route_id JOIN transport_stop sp ON sp.id = ta.stop_id
           JOIN academic_session se ON se.id = ta.session_id
          WHERE ta.student_id = $1 ORDER BY ta.from_date DESC, ta.created_at DESC`, [studentId]);
      const current = rows.find(r => r.fromDate <= today && (!r.toDate || r.toDate >= today)) ?? null;
      const upcoming = rows.filter(r => r.fromDate > today);
      return { current, upcoming, history: rows };
    });
  }

  assign(a: AuthCtx, b: { studentId: string; routeId: string; stopId: string; direction: 'both' | 'pickup' | 'drop'; fromDate: string }) {
    return this.db.tx(a.tenantId, async q => {
      const st = await q.one<{ full_name: string; status: string; user_id: string | null }>(`SELECT full_name, status, user_id FROM student WHERE id = $1 FOR UPDATE`, [b.studentId]);
      if (!st) throw Errors.notFound('Student');
      if (st.status !== 'active') throw Errors.conflict('Only active students can be given transport.');
      const se = await q.one<{ id: string; starts_on: string; ends_on: string }>(
        `SELECT id, starts_on::text, ends_on::text FROM academic_session WHERE starts_on <= $1 AND ends_on >= $1 ORDER BY is_active DESC LIMIT 1`, [b.fromDate]);
      if (!se) throw Errors.field('fromDate', 'This date is not inside an academic session.');
      const route = await q.one<{ code: string; name: string; active: boolean; capacity: number | null }>(
        `SELECT r.code, r.name, r.active, v.capacity FROM transport_route r LEFT JOIN transport_vehicle v ON v.id = r.vehicle_id WHERE r.id = $1`, [b.routeId]);
      if (!route || !route.active) throw Errors.field('routeId', 'Choose an active route.');
      const stop = await q.one<{ name: string; pickup_time: string | null }>(`SELECT name, to_char(pickup_time, 'HH24:MI') AS pickup_time FROM transport_stop WHERE id = $1 AND route_id = $2 AND active`, [b.stopId, b.routeId]);
      if (!stop) throw Errors.field('stopId', 'Choose a stop on this route.');

      // The assignment covering the start date (if any) ends the day before; a later one blocks the change.
      const later = await q.one(`SELECT 1 FROM transport_assignment WHERE student_id = $1 AND from_date >= $2`, [b.studentId, b.fromDate]);
      if (later) throw new ApiError(409, 'ASSIGNMENT_EXISTS', 'Transport already set from this date', 'This student already has a route starting on or after this date. End or change that one instead.');
      const cur = await q.one<{ id: string; route_id: string; from_date: string }>(
        `SELECT id, route_id, from_date::text FROM transport_assignment ta WHERE ta.student_id = $2 AND ${ON_DATE}`, [b.fromDate, b.studentId]);

      if (route.capacity != null) {
        const riders = (await q.one<{ n: number }>(
          `SELECT count(*)::int AS n FROM transport_assignment ta WHERE ta.route_id = $2 AND ta.student_id <> $3 AND ${ON_DATE}`, [b.fromDate, b.routeId, b.studentId]))!.n;
        if (riders >= route.capacity) throw new ApiError(409, 'ROUTE_FULL', 'Route is full', `Route ${route.code} has ${route.capacity} seats and all are taken on ${b.fromDate}.`);
      }
      if (cur) {
        await q.exec(`UPDATE transport_assignment SET to_date = $2, end_reason = 'Changed route or stop', ended_by = $3 WHERE id = $1`, [cur.id, addDays(b.fromDate, -1), a.userId]);
      }
      const row = await q.one<{ id: string }>(
        `INSERT INTO transport_assignment (tenant_id, student_id, session_id, route_id, stop_id, direction, from_date, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [a.tenantId, b.studentId, se.id, b.routeId, b.stopId, b.direction, b.fromDate, a.userId]);
      await audit(q, actor(a), 'transport.assigned', 'transport_assignment', row!.id, cur ? { assignmentId: cur.id } : undefined, b);
      const gs = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [b.studentId])).map(g => g.guardian_id);
      await this.notifications.notify(q, a.tenantId, {
        event: 'TRANSPORT_ASSIGNED', dedupeKey: `trnasg:${row!.id}`, toGuardians: gs, toUsers: st.user_id ? [st.user_id] : undefined,
        title: `School transport: Route ${route.code}`,
        body: `${st.full_name} rides Route ${route.code} (${route.name}) from ${b.fromDate}, stop ${stop.name}${stop.pickup_time ? `, pickup ${stop.pickup_time}` : ''}.`,
        link: '/transport',
      });
      return { id: row!.id, endedPrevious: cur?.id ?? null };
    });
  }

  endAssignment(a: AuthCtx, id: string, b: { toDate: string; reason: string }) {
    return this.db.tx(a.tenantId, async q => {
      const x = await q.one<{ from_date: string; to_date: string | null }>(`SELECT from_date::text, to_date::text FROM transport_assignment WHERE id = $1 FOR UPDATE`, [id]);
      if (!x) throw Errors.notFound('Assignment');
      if (x.to_date && x.to_date <= b.toDate) throw Errors.conflict('This assignment has already ended.');
      if (b.toDate < x.from_date) throw Errors.field('toDate', 'The last day cannot be before the start date.');
      await q.exec(`UPDATE transport_assignment SET to_date = $2, end_reason = $3, ended_by = $4 WHERE id = $1`, [id, b.toDate, b.reason, a.userId]);
      await audit(q, actor(a), 'transport.assignment_ended', 'transport_assignment', id, { toDate: x.to_date }, b);
      return { id, toDate: b.toDate };
    });
  }

  // ================================================================ route alerts (SRS 4.2.1: notices for assigned routes)
  notifyRoute(a: AuthCtx, routeId: string, b: { title: string; body: string }) {
    return this.db.tx(a.tenantId, async q => {
      const r = await q.one<{ code: string }>(`SELECT code FROM transport_route WHERE id = $1`, [routeId]);
      if (!r) throw Errors.notFound('Route');
      const today = todayIn(a.timezone);
      const rows = await q.many<{ guardian_id: string; user_id: string | null }>(
        `SELECT DISTINCT sg.guardian_id, s.user_id FROM transport_assignment ta JOIN student s ON s.id = ta.student_id
           JOIN student_guardian sg ON sg.student_id = s.id AND sg.access_status = 'active'
          WHERE ta.route_id = $2 AND ${ON_DATE}`, [today, routeId]);
      const guardians = [...new Set(rows.map(x => x.guardian_id))];
      const users = [...new Set(rows.map(x => x.user_id).filter(Boolean) as string[])];
      if (!guardians.length) throw Errors.conflict('No students ride on this route today.');
      const stamp = Date.now();
      await this.notifications.notify(q, a.tenantId, {
        event: 'TRANSPORT_ALERT', dedupeKey: `trnalert:${routeId}:${stamp}`, toGuardians: guardians, toUsers: users,
        title: `Route ${r.code}: ${b.title}`, body: b.body, link: '/transport', priority: 'urgent',
      });
      await audit(q, actor(a), 'transport.route_alert', 'transport_route', routeId, undefined, { ...b, guardians: guardians.length });
      return { guardians: guardians.length };
    });
  }

  // ================================================================ trips and live location (FR-TRN-03)
  private async openTrip(q: Q, routeId: string) {
    const t = await q.one<any>(
      `SELECT t.id, t.direction, t.started_at AS "startedAt", t.vehicle_id AS "vehicleId",
              (SELECT json_build_object('lat', l.lat, 'lng', l.lng, 'speedKmh', l.speed_kmh, 'recordedAt', l.recorded_at)
                 FROM transport_location l WHERE l.trip_id = t.id ORDER BY l.recorded_at DESC LIMIT 1) AS "last"
         FROM transport_trip t WHERE t.route_id = $1 AND t.ended_at IS NULL`, [routeId]);
    return t ?? null;
  }

  private async startTripQ(q: Q, tenantId: string, routeId: string, vehicleId: string, direction: 'pickup' | 'drop', by: string) {
    const open = await q.one<{ id: string }>(`SELECT id FROM transport_trip WHERE route_id = $1 AND ended_at IS NULL`, [routeId]);
    if (open) return { id: open.id, alreadyOpen: true };
    const row = await q.one<{ id: string }>(`INSERT INTO transport_trip (tenant_id, route_id, vehicle_id, direction, started_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [tenantId, routeId, vehicleId, direction, by]);
    return { id: row!.id, alreadyOpen: false };
  }

  /** Staff start or end a run from the route page (e.g. when the driver app is not used). */
  trip(a: AuthCtx, routeId: string, b: { action: 'start' | 'end'; direction?: 'pickup' | 'drop' }) {
    return this.db.tx(a.tenantId, async q => {
      const s = await this.loadSettings(q, a.tenantId);
      if (!s.gpsEnabled) throw new ApiError(409, 'GPS_DISABLED', 'Live location is off', 'The School Admin has not turned on live bus location (Transport → Settings).');
      const r = await q.one<{ vehicle_id: string | null }>(`SELECT vehicle_id FROM transport_route WHERE id = $1 AND active`, [routeId]);
      if (!r) throw Errors.notFound('Route');
      if (b.action === 'start') {
        if (!r.vehicle_id) throw Errors.conflict('Give the route a vehicle first.');
        const t = await this.startTripQ(q, a.tenantId, routeId, r.vehicle_id, b.direction ?? 'pickup', a.userId);
        await audit(q, actor(a), 'transport.trip_started', 'transport_trip', t.id, undefined, { routeId, direction: b.direction });
        return t;
      }
      const n = await q.exec(`UPDATE transport_trip SET ended_at = now() WHERE route_id = $1 AND ended_at IS NULL`, [routeId]);
      return { ended: n };
    });
  }

  /**
   * Public endpoint for the vehicle's GPS tracker or driver app (X-Tracker-Key). Location is accepted only
   * while live location is on and a trip is open; "start"/"end" open and close the run.
   */
  tracker(tenantId: string, key: string, b: { action: 'start' | 'end' | 'ping'; direction?: 'pickup' | 'drop'; lat?: number; lng?: number; speedKmh?: number | null; recordedAt?: string | null }) {
    return this.db.tx(tenantId, async q => {
      const v = await q.one<{ id: string }>(`SELECT id FROM transport_vehicle WHERE tracker_key_hash = $1 AND active`, [hmac(key)]);
      if (!v) throw Errors.unauthenticated('Unknown or revoked tracker key.');
      const s = await this.loadSettings(q, tenantId);
      if (!s.gpsEnabled) throw new ApiError(409, 'GPS_DISABLED', 'Live location is off', 'The school has not turned on live bus location.');
      const route = await q.one<{ id: string }>(`SELECT id FROM transport_route WHERE vehicle_id = $1 AND active ORDER BY code LIMIT 1`, [v.id]);
      if (!route) throw Errors.conflict('This vehicle is not on an active route.');
      if (b.action === 'start') return this.startTripQ(q, tenantId, route.id, v.id, b.direction ?? 'pickup', 'tracker');
      if (b.action === 'end') return { ended: await q.exec(`UPDATE transport_trip SET ended_at = now() WHERE vehicle_id = $1 AND ended_at IS NULL`, [v.id]) };
      const trip = await q.one<{ id: string }>(`SELECT id FROM transport_trip WHERE vehicle_id = $1 AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`, [v.id]);
      if (!trip) throw new ApiError(409, 'NO_TRIP', 'No trip in progress', 'Location is recorded only during a school run. Start the trip first.');
      const at = b.recordedAt ? new Date(b.recordedAt) : new Date();
      if (Number.isNaN(at.getTime()) || at.getTime() > Date.now() + 120_000) throw Errors.field('recordedAt', 'Invalid time.');
      await q.exec(`INSERT INTO transport_location (tenant_id, trip_id, vehicle_id, lat, lng, speed_kmh, recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [tenantId, trip.id, v.id, b.lat, b.lng, b.speedKmh ?? null, at.toISOString()]);
      return { recorded: true, tripId: trip.id };
    });
  }

  // ================================================================ families
  /** Parents and students: each child's route, stop, times, vehicle, driver and (when allowed) the bus location. */
  mine(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const s = await this.loadSettings(q, a.tenantId);
      const today = todayIn(a.timezone);
      const ids: string[] = [];
      if (a.studentId) ids.push(a.studentId);
      if (a.guardianId) {
        for (const r of await q.many<{ student_id: string }>(
          `SELECT sg.student_id FROM student_guardian sg JOIN student s ON s.id = sg.student_id
            WHERE sg.guardian_id = $1 AND sg.access_status = 'active' ORDER BY s.full_name`, [a.guardianId])) if (!ids.includes(r.student_id)) ids.push(r.student_id);
      }
      const out: any[] = [];
      for (const id of ids) {
        const st = await q.one<{ full_name: string }>(`SELECT full_name FROM student WHERE id = $1`, [id]);
        const cur = await q.one<any>(
          `SELECT ta.id, ta.direction, ta.from_date::text AS "fromDate", ta.to_date::text AS "toDate", r.id AS "routeId", r.code AS "routeCode", r.name AS "routeName",
                  sp.name AS "stopName", sp.landmark, to_char(sp.pickup_time, 'HH24:MI') AS "pickupTime", to_char(sp.drop_time, 'HH24:MI') AS "dropTime",
                  COALESCE(sp.fee, r.monthly_fee)::float AS fee, v.reg_no AS "vehicleRegNo", v.make_model AS "vehicleModel",
                  d.full_name AS "driverName", d.mobile AS "driverMobile", r.attendant_name AS "attendantName", r.attendant_mobile AS "attendantMobile"
             FROM transport_assignment ta JOIN transport_route r ON r.id = ta.route_id JOIN transport_stop sp ON sp.id = ta.stop_id
             LEFT JOIN transport_vehicle v ON v.id = r.vehicle_id LEFT JOIN transport_driver d ON d.id = r.driver_id
            WHERE ta.student_id = $2 AND ${ON_DATE}`, [today, id]);
        const next = cur ? null : await q.one<any>(
          `SELECT ta.from_date::text AS "fromDate", r.code AS "routeCode", r.name AS "routeName", sp.name AS "stopName"
             FROM transport_assignment ta JOIN transport_route r ON r.id = ta.route_id JOIN transport_stop sp ON sp.id = ta.stop_id
            WHERE ta.student_id = $1 AND ta.from_date > $2 ORDER BY ta.from_date LIMIT 1`, [id, today]);
        let live: any = null;
        if (cur && s.gpsEnabled && s.showLocationToGuardians) {
          const t = await this.openTrip(q, cur.routeId);
          live = t ? { direction: t.direction, startedAt: t.startedAt, last: t.last } : { direction: null };
        }
        out.push({ studentId: id, name: st?.full_name, current: cur, upcoming: next, live, gpsEnabled: s.gpsEnabled && s.showLocationToGuardians });
      }
      return out;
    });
  }

  // ================================================================ reports and dashboard
  reports(a: AuthCtx, period: string) {
    return this.db.tx(a.tenantId, async q => {
      const today = todayIn(a.timezone);
      const s = await this.loadSettings(q, a.tenantId);
      const routes = await q.many(
        `SELECT r.id, r.code, r.name, v.reg_no AS "vehicleRegNo", v.capacity,
                (SELECT count(*)::int FROM transport_assignment ta WHERE ta.route_id = r.id AND ${ON_DATE}) AS riders
           FROM transport_route r LEFT JOIN transport_vehicle v ON v.id = r.vehicle_id WHERE r.active ORDER BY r.code`, [today]);
      // FR-TRN-02: transport charges on this month's vouchers, by the route the student rode that month
      const { first, last } = monthBounds(period);
      const fees = await q.many(
        `SELECT r.id AS "routeId", r.code, count(DISTINCT i.id)::int AS vouchers,
                COALESCE(sum(ii.amount - ii.discount), 0)::float AS billed,
                COALESCE(sum((SELECT COALESCE(sum(pa.amount), 0) FROM payment_allocation pa JOIN payment_transaction t ON t.id = pa.transaction_id
                               WHERE pa.invoice_item_id = ii.id AND t.status = 'succeeded')), 0)::float AS collected
           FROM invoice_item ii JOIN fee_head fh ON fh.id = ii.fee_head_id AND fh.code = 'TRANSPORT'
           JOIN invoice i ON i.id = ii.invoice_id AND i.period_label = $1 AND i.status <> 'cancelled'
           JOIN enrolment e ON e.id = i.enrolment_id
           JOIN LATERAL (SELECT ta.route_id FROM transport_assignment ta WHERE ta.student_id = e.student_id AND ta.from_date <= $3 AND (ta.to_date IS NULL OR ta.to_date >= $2)
                          ORDER BY ta.from_date DESC LIMIT 1) x ON true
           JOIN transport_route r ON r.id = x.route_id
          GROUP BY r.id, r.code ORDER BY r.code`, [period, first, last]);
      const expiring = await this.expiringDocs(q, today, s.expiryWarningDays);
      const changes = await q.one(
        `SELECT (SELECT count(*)::int FROM transport_assignment WHERE from_date BETWEEN $1 AND $2) AS started,
                (SELECT count(*)::int FROM transport_assignment WHERE to_date BETWEEN $1 AND $2) AS ended`, [first, last]);
      return { period, routes, fees, expiring, changes };
    });
  }

  private async expiringDocs(q: Q, today: string, days: number) {
    const until = addDays(today, days);
    return q.many<{ kind: string; id: string; name: string; document: string; expiresOn: string; expired: boolean }>(
      `SELECT * FROM (
         SELECT 'vehicle' AS kind, id, reg_no AS name, 'Fitness certificate' AS document, fitness_expiry::text AS "expiresOn" FROM transport_vehicle WHERE active AND fitness_expiry <= $2
         UNION ALL SELECT 'vehicle', id, reg_no, 'Insurance', insurance_expiry::text FROM transport_vehicle WHERE active AND insurance_expiry <= $2
         UNION ALL SELECT 'driver', id, full_name, 'Driving licence', licence_expiry::text FROM transport_driver WHERE active AND licence_expiry <= $2
       ) x CROSS JOIN LATERAL (SELECT x."expiresOn" < $1 AS expired) e ORDER BY "expiresOn"`, [today, until]);
  }

  async dashboardTiles(q: Q, tenantId: string, today: string) {
    const s = await this.loadSettings(q, tenantId);
    const n = await q.one<any>(
      `SELECT (SELECT count(DISTINCT ta.student_id)::int FROM transport_assignment ta WHERE ${ON_DATE}) AS riders,
              (SELECT count(*)::int FROM transport_route WHERE active) AS routes,
              (SELECT COALESCE(sum(v.capacity), 0)::int FROM transport_route r JOIN transport_vehicle v ON v.id = r.vehicle_id WHERE r.active) AS seats`, [today]);
    const docs = await this.expiringDocs(q, today, s.expiryWarningDays);
    return [
      { key: 'trnRiders', label: 'Students on transport', value: n.riders, sub: `${n.routes} routes · ${Math.max(0, n.seats - n.riders)} seats free`, link: '/transport' },
      { key: 'trnDocs', label: 'Documents expiring', value: docs.length, sub: docs.some(d => d.expired) ? `${docs.filter(d => d.expired).length} already expired` : `next ${s.expiryWarningDays} days`, link: '/transport?tab=reports' },
    ];
  }

  // ================================================================ daily job
  /** Expiry warnings to transport managers, closing forgotten trips and deleting old location points. */
  async daily(q: Q, tenantId: string, date: string) {
    const s = await this.loadSettings(q, tenantId);
    const docs = await this.expiringDocs(q, date, s.expiryWarningDays);
    let warned = 0;
    if (docs.length) {
      const users = (await q.many<{ user_id: string }>(
        `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role_permission rp ON rp.role_id = ur.role_id JOIN app_user u ON u.id = ur.user_id
          WHERE rp.permission_code = 'transport.manage' AND u.status = 'active' AND ur.valid_from <= current_date AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(r => r.user_id);
      for (const d of docs) {
        if (!users.length) break;
        // One warning when the document enters the window and one when it expires
        await this.notifications.notify(q, tenantId, {
          event: 'TRANSPORT_DOC_EXPIRY', dedupeKey: `trnexp:${d.kind}:${d.id}:${d.document}:${d.expiresOn}:${d.expired ? 'expired' : 'soon'}`, toUsers: users,
          title: d.expired ? `${d.document} expired: ${d.name}` : `${d.document} expires ${d.expiresOn}: ${d.name}`,
          body: `${d.kind === 'vehicle' ? 'Vehicle' : 'Driver'} ${d.name}: ${d.document.toLowerCase()} ${d.expired ? 'expired on' : 'expires on'} ${d.expiresOn}. Renew it and update the record in Transport.`,
          link: '/transport?tab=reports',
        });
        warned++;
      }
    }
    const closed = await q.exec(`UPDATE transport_trip SET ended_at = started_at + interval '${TRIP_MAX_HOURS} hours' WHERE ended_at IS NULL AND started_at < now() - interval '${TRIP_MAX_HOURS} hours'`);
    const purged = await q.exec(`DELETE FROM transport_location WHERE received_at < now() - ($1 || ' days')::interval`, [String(s.locationRetentionDays)]);
    return { warned, closedTrips: closed, locationPointsDeleted: purged };
  }
}
