// Transport (SRS 5.15, Release 2): routes, stops, vehicles, drivers and date-aware student assignments (FR-TRN-01);
// transport charges on fee vouchers (FR-TRN-02); optional live bus location behind the safety/consent review (FR-TRN-03).
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let admin, principal, accountant, transport, teacher, parent, hamza, routes, tenantId, trackerKey;
const tok = u => ({ token: u.accessToken });
const today = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
const addD = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const byCode = code => routes.find(r => r.code === code);

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  accountant = await signIn('bfschool', 'accounts@brightfuture.edu.pk');
  transport = await signIn('bfschool', 'transport@brightfuture.edu.pk');
  teacher = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  hamza = (await api('GET', '/students', tok(parent))).data.data.find(s => s.fullName === 'Hamza Sheikh');
  routes = (await api('GET', '/transport/routes', tok(transport))).data;
});

test('routes, vehicles and drivers: capacity and duplicate checks; who may manage (FR-TRN-01)', async () => {
  assert.deepEqual(routes.map(r => r.code), ['R1', 'R2', 'R3']);
  assert.equal(byCode('R1').riders, 14);
  assert.equal(byCode('R1').capacity, 14);
  assert.equal(byCode('R3').riders, 8);

  const dup = await api('POST', '/transport/vehicles', { ...tok(transport), body: { regNo: 'leb 1234', capacity: 10 } });
  assert.equal(dup.status, 422);
  assert.equal(dup.data.errors[0].field, 'regNo');
  const coaster = (await api('GET', '/transport/vehicles', tok(transport))).data.find(v => v.regNo === 'LES-5678');
  const shrink = await api('PATCH', `/transport/vehicles/${coaster.id}`, { ...tok(transport), body: { regNo: coaster.regNo, capacity: 10 } });
  assert.equal(shrink.status, 422, '18 students ride on the coaster');
  const aslam = (await api('GET', '/transport/drivers', tok(transport))).data.find(d => d.fullName === 'Muhammad Aslam');
  const off = await api('PATCH', `/transport/drivers/${aslam.id}`, { ...tok(transport), body: { fullName: aslam.fullName, mobile: '03214455661', active: false } });
  assert.equal(off.status, 409, 'driver of an active route');

  assert.equal((await api('POST', '/transport/routes', { ...tok(principal), body: { code: 'X', name: 'Nope', monthlyFee: 1 } })).status, 403, 'Principal views only');
  assert.equal((await api('GET', '/transport/routes', tok(teacher))).status, 403);
  assert.equal((await api('GET', '/transport/reports', tok(accountant))).status, 200, 'Accountant sees transport fee status');
});

test('assignments follow effective dates: a route change ends the old one the day before; full routes refuse (FR-TRN-01)', async () => {
  const van = await api('POST', '/transport/vehicles', { ...tok(transport), body: { regNo: 'LEA-4321', makeModel: 'Suzuki Every', capacity: 2 } });
  assert.equal(van.status, 201, JSON.stringify(van.data));
  const r4 = await api('POST', '/transport/routes', { ...tok(transport), body: { code: 'r4', name: 'Gulberg', vehicleId: van.data.id, monthlyFee: 3500 } });
  assert.equal(r4.status, 201, JSON.stringify(r4.data));
  const stop = await api('POST', `/transport/routes/${r4.data.id}/stops`, { ...tok(transport), body: { name: 'Liberty Market', pickupTime: '07:10', dropTime: '13:35' } });
  assert.equal(stop.status, 201);

  const r2 = (await api('GET', `/transport/routes/${byCode('R2').id}`, tok(transport))).data;
  assert.ok(r2.roster[0].guardians?.length, 'roster carries emergency contacts');
  const tomorrow = addD(today(), 1);
  const [s1, s2, s3] = r2.roster;
  for (const s of [s1, s2]) {
    const r = await api('POST', '/transport/assignments', { ...tok(transport), body: { studentId: s.studentId, routeId: r4.data.id, stopId: stop.data.id, fromDate: tomorrow } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.ok(r.data.endedPrevious, 'the R2 assignment ended');
  }
  const full = await api('POST', '/transport/assignments', { ...tok(transport), body: { studentId: s3.studentId, routeId: r4.data.id, stopId: stop.data.id, fromDate: tomorrow } });
  assert.equal(full.data.code, 'ROUTE_FULL');

  const st = (await api('GET', `/transport/students/${s1.studentId}`, tok(transport))).data;
  assert.equal(st.current.routeCode, 'R2', 'still on R2 today');
  assert.equal(st.current.toDate, today());
  assert.equal(st.upcoming[0].routeCode, 'R4');

  const r3 = (await api('GET', `/transport/routes/${byCode('R3').id}`, tok(transport))).data;
  const r3full = await api('POST', '/transport/assignments', { ...tok(transport), body: { studentId: s3.studentId, routeId: r3.id, stopId: r3.stops[0].id, fromDate: tomorrow } });
  assert.equal(r3full.data.code, 'ROUTE_FULL', 'R3 van has 8 seats');

  // Hamza moves to a farther stop on R1 from tomorrow; the family is told
  const r1 = (await api('GET', `/transport/routes/${byCode('R1').id}`, tok(transport))).data;
  const township = r1.stops.find(s => s.name === 'Township Sector A2');
  const move = await api('POST', '/transport/assignments', { ...tok(transport), body: { studentId: hamza.id, routeId: r1.id, stopId: township.id, fromDate: tomorrow } });
  assert.equal(move.status, 201, 'own seat on the same route does not count against capacity');
  const again = await api('POST', '/transport/assignments', { ...tok(transport), body: { studentId: hamza.id, routeId: r1.id, stopId: township.id, fromDate: tomorrow } });
  assert.equal(again.data.code, 'ASSIGNMENT_EXISTS');
  const mine = (await api('GET', '/transport/mine', tok(parent))).data;
  const h = mine.find(m => m.name === 'Hamza Sheikh');
  assert.equal(h.current.stopName, 'Faisal Town Block C');
  assert.equal(h.current.driverName, 'Muhammad Aslam');
  assert.equal(h.current.fee, 4500);
  assert.equal(mine.length, 2);
  await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'dispatch' } });
  const inbox = (await api('GET', '/notifications', tok(parent))).data.data;
  assert.ok(inbox.some(n => n.title === 'School transport: Route R1' && /Township Sector A2/.test(n.body)));

  const bad = await api('POST', `/transport/assignments/${move.data.id}/end`, { ...tok(transport), body: { toDate: today(), reason: 'Mistake' } });
  assert.equal(bad.status, 422, 'cannot end before it starts');
});

test('transport fare goes on the fee voucher and shows in the transport fee report (FR-TRN-02)', async () => {
  const gen = await api('POST', '/fees/vouchers/generate', { ...tok(accountant), body: { periodLabel: '2027-02', issueDate: '2027-02-01', dueDate: '2027-02-10' } });
  assert.equal(gen.status, 200, JSON.stringify(gen.data));
  const inv = (await api('GET', `/invoices?periodLabel=2027-02&q=${hamza.grNo}`, tok(accountant))).data[0];
  const d = (await api('GET', `/invoices/${inv.id}`, tok(accountant))).data;
  const line = d.items.find(i => i.code === 'TRANSPORT');
  assert.ok(line, 'Transport line on the voucher');
  assert.equal(Number(line.amount), 5000, 'stop fare from his new stop (Township)');

  const rep = (await api('GET', '/transport/reports?period=2026-12', tok(principal))).data;
  const r1 = rep.fees.find(f => f.code === 'R1');
  assert.ok(r1.billed >= 14 * 4500, 'December vouchers carry R1 fares');
  assert.ok(rep.expiring.some(e => e.document === 'Insurance' && e.expired), 'lapsed insurance listed');
  assert.ok(rep.routes.find(r => r.code === 'R3').riders === 8);
});

test('live location stays off until the School Admin records the review; only during a trip; families see their bus (FR-TRN-03)', async () => {
  const hiace = (await api('GET', '/transport/vehicles', tok(transport))).data.find(v => v.regNo === 'LEB-1234');
  const k = await api('POST', `/transport/vehicles/${hiace.id}/tracker-key`, { ...tok(transport), body: {} });
  assert.equal(k.status, 200);
  trackerKey = k.data.key;
  tenantId = new URL('http://x' + k.data.endpoint).searchParams.get('t');
  const ping = body => api('POST', `/transport/tracker?t=${tenantId}`, { body, headers: { 'X-Tracker-Key': trackerKey } });

  assert.equal((await api('POST', `/transport/tracker?t=${tenantId}`, { body: { action: 'ping', lat: 31.5, lng: 74.3 }, headers: { 'X-Tracker-Key': 'trk_wrong_key_wrong_key_wrong' } })).status, 401);
  assert.equal((await ping({ action: 'ping', lat: 31.48, lng: 74.32 })).data.code, 'GPS_DISABLED');
  assert.equal((await api('PUT', '/transport/settings', { ...tok(transport), body: { gpsEnabled: true, gpsReviewNote: 'Reviewed by the transport manager alone' } })).status, 403, 'School Admin decides');
  assert.equal((await api('PUT', '/transport/settings', { ...tok(admin), body: { gpsEnabled: true } })).status, 422, 'review note required');
  const on = await api('PUT', '/transport/settings', { ...tok(admin), body: { gpsEnabled: true, gpsReviewNote: 'Guardian consent letters collected; tracker provider contract signed; 30-day retention; only guardians of riders see the bus.' } });
  assert.equal(on.status, 200);
  assert.ok(on.data.gpsReviewedOn);

  assert.equal((await ping({ action: 'ping', lat: 31.48, lng: 74.32 })).data.code, 'NO_TRIP', 'no location outside a school run');
  assert.equal((await ping({ action: 'start', direction: 'pickup' })).status, 200);
  const p = await ping({ action: 'ping', lat: 31.4812, lng: 74.3221, speedKmh: 28 });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const h = (await api('GET', '/transport/mine', tok(parent))).data.find(m => m.name === 'Hamza Sheikh');
  assert.equal(h.live.direction, 'pickup');
  assert.equal(h.live.last.lat, 31.4812);
  const r1 = (await api('GET', `/transport/routes/${byCode('R1').id}`, tok(principal))).data;
  assert.equal(r1.trip.last.lng, 74.3221);

  assert.equal((await ping({ action: 'end' })).data.ended, 1);
  assert.equal((await api('GET', '/transport/mine', tok(parent))).data.find(m => m.name === 'Hamza Sheikh').live.direction, null, 'nothing shown between runs');
  await api('POST', `/transport/vehicles/${hiace.id}/tracker-key`, { ...tok(transport), body: { revoke: true } });
  assert.equal((await ping({ action: 'start' })).status, 401, 'revoked key refused');
});

test('route alerts reach guardians; daily job warns about expiring documents and deletes old locations; dashboard', async () => {
  const r1 = byCode('R1');
  const alert = await api('POST', `/transport/routes/${r1.id}/alert`, { ...tok(transport), body: { title: 'Running 15 minutes late', body: 'Traffic on Ferozepur Road. The van will reach stops about 15 minutes late.' } });
  assert.equal(alert.status, 200, JSON.stringify(alert.data));
  assert.ok(alert.data.guardians >= 10);
  await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'dispatch' } });
  assert.ok((await api('GET', '/notifications', tok(parent))).data.data.some(n => n.title === 'Route R1: Running 15 minutes late'));

  // An old location point (past the 30-day retention) is deleted by the daily job
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const trip = (await c.query(`SELECT id, vehicle_id FROM transport_trip ORDER BY started_at DESC LIMIT 1`)).rows[0];
    await c.query(`INSERT INTO transport_location (tenant_id, trip_id, vehicle_id, lat, lng, recorded_at, received_at) VALUES ($1,$2,$3,31.5,74.3, now() - interval '40 days', now() - interval '40 days')`,
      [tenantId, trip.id, trip.vehicle_id]);
    await c.query('COMMIT');
  } finally { await c.end(); }

  const job = await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'transport_daily' } });
  assert.equal(job.status, 200, JSON.stringify(job.data));
  assert.ok(job.data.transport.warned >= 3, 'fitness, insurance and licence');
  assert.equal(job.data.transport.locationPointsDeleted, 1, 'only the point past retention');
  await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'dispatch' } });
  const inbox = (await api('GET', '/notifications', tok(transport))).data.data;
  assert.ok(inbox.some(n => n.title === 'Insurance expired: LEC-9012'));

  const dash = (await api('GET', '/dashboards/me', tok(transport))).data;
  assert.deepEqual(dash.tiles.slice(0, 2).map(t => t.key), ['trnRiders', 'trnDocs']);
  const audit = (await api('GET', '/audit?action=transport.settings_updated', tok(admin))).data;
  assert.ok((audit.data ?? audit).length >= 1, 'live location decision audited');
});
