// Super Admin panel: every school with its numbers, and the changes the platform may make to one school.
// Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let superAdmin, admin, schools;

/** Count rows in one school straight from the database (other test files add students as they run). */
async function dbCount(code, sql) {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    await c.query('BEGIN');
    const t = (await c.query(`SELECT id FROM tenant WHERE code = $1`, [code])).rows[0].id;
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [t]);
    return (await c.query(sql)).rows[0].n;
  } finally { await c.query('ROLLBACK').catch(() => {}); await c.end(); }
}
const ACTIVE = `SELECT count(*)::int AS n FROM student WHERE status = 'active'`;
const tok = u => ({ token: u.accessToken });
const school = code => schools.find(s => s.code === code);

before(async () => {
  superAdmin = await signIn('platform', 'superadmin@schoolportal.pk');
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  const o = await api('GET', '/platform/tenants/overview', tok(superAdmin));
  assert.equal(o.status, 200);
  schools = o.data.schools;
});

test('the Super Admin sees every school with student, teacher and parent counts and platform totals', async () => {
  const o = await api('GET', '/platform/tenants/overview', tok(superAdmin));
  assert.ok(!o.data.schools.some(s => s.code === 'platform'), 'the platform tenant is not listed as a school');
  const bf = o.data.schools.find(s => s.code === 'bfschool'), gv = o.data.schools.find(s => s.code === 'gvschool');
  assert.equal(bf.students, await dbCount('bfschool', ACTIVE));
  assert.ok(bf.students >= 142);
  assert.ok(bf.teachers >= 10 && bf.teachers <= bf.staff);
  assert.ok(bf.parents >= 120);
  assert.equal(bf.campuses, 2);
  assert.equal(bf.admins[0].email, 'admin@brightfuture.edu.pk');
  assert.equal(gv.students, 3);
  assert.equal(gv.teachers, 2);
  assert.equal(school('citymodel').status, 'suspended');
  assert.match(school('citymodel').statusReason, /subscription/);
  const t = o.data.totals;
  assert.equal(t.schools, o.data.schools.length);
  assert.equal(t.students, o.data.schools.reduce((n, s) => n + s.students, 0));
  assert.equal(t.suspended, o.data.schools.filter(s => s.status === 'suspended').length);
  // Aggregates only: no pupil names or records leave the school.
  assert.ok(!JSON.stringify(o.data).includes('Hamza'));
});

test('school detail gives numbers by campus, accounts by role and the School Admins', async () => {
  const d = await api('GET', `/platform/tenants/${school('bfschool').id}`, tok(superAdmin));
  assert.equal(d.status, 200);
  assert.equal(d.data.code, 'bfschool');
  assert.equal(d.data.campuses.reduce((n, c) => n + c.students, 0), await dbCount('bfschool', `SELECT count(DISTINCT e.student_id)::int AS n FROM enrolment e JOIN student s ON s.id = e.student_id AND s.status = 'active' WHERE e.status = 'active'`));
  assert.ok(d.data.usersByRole.some(r => r.code === 'teacher' && r.n > 0));
  assert.equal(d.data.admins.length, 1);
  assert.equal(d.data.profile.city, 'Lahore');
  const missing = await api('GET', `/platform/tenants/${crypto.randomUUID()}`, tok(superAdmin));
  assert.equal(missing.status, 404);
});

test('a school user cannot open the Super Admin panel', async () => {
  assert.equal((await api('GET', '/platform/tenants/overview', tok(admin))).status, 403);
  assert.equal((await api('PATCH', `/platform/tenants/${school('gvschool').id}`, { ...tok(admin), body: { name: 'Hacked' } })).status, 403);
});

test('the Super Admin edits one school and the change is recorded with old and new values', async () => {
  const id = school('sunrise').id;
  const bad = await api('PATCH', `/platform/tenants/${id}`, { ...tok(superAdmin), body: { currency: 'rupees', profile: { email: 'not-an-email' } } });
  assert.equal(bad.status, 422);
  const r = await api('PATCH', `/platform/tenants/${id}`, { ...tok(superAdmin), body: { name: 'Sunrise Grammar School & College', profile: { phone: '+92 21 3480 1111' }, numbering: { grPrefix: 'SGS' } } });
  assert.equal(r.status, 200);
  const same = await api('PATCH', `/platform/tenants/${id}`, { ...tok(superAdmin), body: { profile: { phone: '+92 21 3480 1111' } } });
  assert.equal(same.data.unchanged, true, 'saving without changes records nothing');
  const d = await api('GET', `/platform/tenants/${id}`, tok(superAdmin));
  assert.equal(d.data.name, 'Sunrise Grammar School & College');
  assert.equal(d.data.profile.phone, '+92 21 3480 1111');
  assert.equal(d.data.profile.city, 'Karachi', 'other profile fields are kept');
  assert.equal(d.data.numbering.grPrefix, 'SGS');
  const h = d.data.history.filter(x => x.action === 'tenant.updated');
  assert.equal(h.length, 1);
  assert.deepEqual(h[0].newValue.changes['profile.phone'], { from: '+92 21 3480 0000', to: '+92 21 3480 1111' });
  assert.equal(h[0].by, 'Platform Operator');
});

test('suspending a school needs a reason, blocks sign-in, and reactivating restores it', async () => {
  const id = school('sunrise').id;
  const sunAdmin = await signIn('sunrise', 'admin@sunrise.example.pk');
  const noReason = await api('PATCH', `/platform/tenants/${id}`, { ...tok(superAdmin), body: { status: 'suspended' } });
  assert.equal(noReason.status, 422);
  const s = await api('PATCH', `/platform/tenants/${id}`, { ...tok(superAdmin), body: { status: 'suspended', statusReason: 'Unpaid platform invoice' } });
  assert.equal(s.status, 200);
  assert.ok(s.data.signedOut >= 1, 'everyone signed in is signed out');
  assert.equal((await api('GET', '/me', tok(sunAdmin))).status, 401);
  const blocked = await api('POST', '/auth/sign-in', { body: { tenantCode: 'sunrise', identifier: 'admin@sunrise.example.pk', password: 'Portal@2026' } });
  assert.notEqual(blocked.status, 200);
  const a = await api('PATCH', `/platform/tenants/${id}`, { ...tok(superAdmin), body: { status: 'active' } });
  assert.equal(a.status, 200);
  await signIn('sunrise', 'admin@sunrise.example.pk');
  const d = await api('GET', `/platform/tenants/${id}`, tok(superAdmin));
  assert.deepEqual(d.data.history.slice(0, 2).map(x => x.action), ['tenant.reactivated', 'tenant.suspended']);
  assert.equal(d.data.history[1].newValue.statusReason, 'Unpaid platform invoice');
});

test('the Super Admin adds a campus and a second School Admin, and manages admin accounts', async () => {
  const id = school('gvschool').id;
  const c = await api('POST', `/platform/tenants/${id}/campuses`, { ...tok(superAdmin), body: { name: 'Junior Campus', address: 'F-11/1' } });
  assert.equal(c.status, 201);
  const dup = await api('POST', `/platform/tenants/${id}/campuses`, { ...tok(superAdmin), body: { name: 'junior campus' } });
  assert.equal(dup.status, 422);

  const before = await api('GET', `/platform/tenants/${id}`, tok(superAdmin));
  const first = before.data.admins[0];
  const only = await api('POST', `/platform/tenants/${id}/admins/${first.id}/suspend`, tok(superAdmin));
  assert.equal(only.status, 409, 'the only School Admin cannot be suspended');

  const add = await api('POST', `/platform/tenants/${id}/admins`, { ...tok(superAdmin), body: { fullName: 'Zubair Ahmed', email: 'zubair@greenvalley.edu.pk', mobile: '03009990099' } });
  assert.equal(add.status, 201);
  assert.match(add.data.devInvitationUrl ?? '', /token=/);
  const again = await api('POST', `/platform/tenants/${id}/admins`, { ...tok(superAdmin), body: { fullName: 'Zubair Ahmed', email: 'zubair@greenvalley.edu.pk' } });
  assert.equal(again.status, 409);

  const reset = await api('POST', `/platform/tenants/${id}/admins/${add.data.id}/reset`, tok(superAdmin));
  assert.equal(reset.status, 200);
  assert.equal(reset.data.purpose, 'invite', 'an admin who never set a password gets a new invitation');
  const sus = await api('POST', `/platform/tenants/${id}/admins/${add.data.id}/suspend`, tok(superAdmin));
  assert.equal(sus.status, 200);
  const act = await api('POST', `/platform/tenants/${id}/admins/${add.data.id}/activate`, tok(superAdmin));
  assert.equal(act.data.status, 'invited');

  const d = await api('GET', `/platform/tenants/${id}`, tok(superAdmin));
  assert.equal(d.data.campuses.length, 2);
  assert.equal(d.data.admins.length, 2);
  for (const a of ['platform.campus_added', 'platform.admin_added', 'platform.admin_reset', 'platform.admin_suspend', 'platform.admin_activate']) {
    assert.ok(d.data.history.some(h => h.action === a), a);
  }
});
