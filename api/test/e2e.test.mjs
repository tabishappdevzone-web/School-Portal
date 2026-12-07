// End-to-end acceptance tests for Phase 1 (Foundation).
// Prerequisites: database running and freshly seeded (npm run db:reset), API running (npm run dev).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { api, signIn, uuid, PNG, PASSWORD } from './helpers.mjs';
import { env } from '../scripts/lib.mjs';

let admin, principal, teacher, parent, accountant, reception, gvAdmin;

before(async () => {
  const h = await api('GET', '/health');
  assert.equal(h.status, 200, 'API is not running on ' + process.env.API_URL);
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  teacher = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  accountant = await signIn('bfschool', 'accounts@brightfuture.edu.pk');
  reception = await signIn('bfschool', 'admissions@brightfuture.edu.pk');
  gvAdmin = await signIn('gvschool', 'admin@greenvalley.edu.pk');
});

const findStudent = async (token, q) => (await api('GET', `/students?q=${encodeURIComponent(q)}`, { token })).data.data[0];

// ------------------------------------------------------------------ auth
test('privileged roles must pass a second factor (FR-AUTH-05)', async () => {
  const r = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'principal@brightfuture.edu.pk', password: PASSWORD } });
  assert.equal(r.status, 200);
  assert.ok(r.data.challengeId, 'expected an MFA challenge');
  assert.equal(r.data.accessToken, undefined, 'no token before the second factor');
  const bad = await api('POST', '/auth/mfa/verify', { body: { tenantCode: 'bfschool', challengeId: r.data.challengeId, code: '000000' } });
  assert.equal(bad.status, 422);
});

test('non-privileged roles sign in with password only and get role workspace', async () => {
  const me = await api('GET', '/me', { token: teacher.accessToken });
  assert.equal(me.status, 200);
  assert.equal(me.data.activeRole, 'teacher');
});

test('errors use RFC 9457 problem+json with request id', async () => {
  const r = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool' }, headers: { 'X-Request-Id': 'test-req-123' } });
  assert.equal(r.status, 422);
  assert.equal(r.headers.get('content-type').split(';')[0], 'application/problem+json');
  assert.equal(r.data.code, 'VALIDATION_FAILED');
  assert.equal(r.data.requestId, 'test-req-123');
  assert.ok(r.data.errors.some(e => e.field === 'identifier'));
});

test('5 failed sign-ins lock the account for 15 minutes (FR-AUTH-04); admin can unlock', async () => {
  for (let i = 0; i < 4; i++) {
    const r = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'uzma@brightfuture.edu.pk', password: 'wrong-pass-1' } });
    assert.equal(r.status, 401);
    assert.equal(r.data.code, 'UNAUTHENTICATED');
  }
  const fifth = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'uzma@brightfuture.edu.pk', password: 'wrong-pass-1' } });
  assert.equal(fifth.data.code, 'ACCOUNT_LOCKED');
  const correct = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'uzma@brightfuture.edu.pk', password: PASSWORD } });
  assert.equal(correct.data.code, 'ACCOUNT_LOCKED', 'correct password is refused while locked');
  const users = await api('GET', '/users?q=uzma', { token: admin.accessToken });
  await api('POST', `/users/${users.data.data[0].id}/unlock`, { token: admin.accessToken });
  const after = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'uzma@brightfuture.edu.pk', password: PASSWORD } });
  assert.equal(after.status, 200);
});

test('refresh token rotates; the old one stops working', async () => {
  const t = await signIn('bfschool', 'rabia@brightfuture.edu.pk');
  const r1 = await api('POST', '/auth/refresh', { body: { refreshToken: t.refreshToken } });
  assert.equal(r1.status, 200);
  assert.notEqual(r1.data.refreshToken, t.refreshToken);
  const reuse = await api('POST', '/auth/refresh', { body: { refreshToken: t.refreshToken } });
  assert.equal(reuse.status, 401);
});

test('sign-out revokes the session immediately', async () => {
  const t = await signIn('bfschool', 'kamran@brightfuture.edu.pk');
  assert.equal((await api('POST', '/auth/sign-out', { token: t.accessToken })).status, 204);
  assert.equal((await api('GET', '/me', { token: t.accessToken })).status, 401);
});

// ------------------------------------------------------- tenant isolation
test('a school cannot read another school\'s records through the API (FR-ACL-01)', async () => {
  const bfStudent = await findStudent(admin.accessToken, 'GR-00001');
  assert.ok(bfStudent);
  const r = await api('GET', `/students/${bfStudent.id}`, { token: gvAdmin.accessToken });
  assert.equal(r.status, 404);
  const list = await api('GET', '/students?status=all&limit=200', { token: gvAdmin.accessToken });
  assert.equal(list.data.data.length, 3);
  assert.ok(list.data.data.every(s => s.grNo.startsWith('GV-')));
});

test('row-level security blocks cross-tenant rows inside the database itself', async () => {
  const c = new pg.Client({ connectionString: env.DATABASE_URL });
  await c.connect();
  try {
    const gv = (await c.query(`SELECT id FROM tenant WHERE code = 'gvschool'`)).rows[0].id;
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [gv]);
    const n = (await c.query(`SELECT count(*)::int AS n FROM student`)).rows[0].n;
    assert.equal(n, 3, 'only Green Valley students are visible');
    const bf = (await c.query(`SELECT id FROM tenant WHERE code = 'bfschool'`)).rows[0].id;
    await assert.rejects(c.query(`INSERT INTO subject (tenant_id, code, name) VALUES ($1, 'HACK', 'Hack')`, [bf]), /row-level security/);
    await c.query('ROLLBACK');
  } finally {
    await c.end();
  }
});

// ----------------------------------------------------- record-level scope
test('a parent sees only linked children; another child id returns 404 (FR-ACL-04)', async () => {
  const list = await api('GET', '/students', { token: parent.accessToken });
  assert.deepEqual(list.data.data.map(s => s.fullName).sort(), ['Hamza Sheikh', 'Zoya Sheikh']);
  const other = await findStudent(admin.accessToken, 'Rayan Malik');
  const r = await api('GET', `/students/${other.id}`, { token: parent.accessToken });
  assert.equal(r.status, 404);
});

test('a teacher sees only students of assigned sections (FR-ACL-03)', async () => {
  const mine = await api('GET', '/students?limit=200', { token: teacher.accessToken });
  assert.equal(mine.status, 200);
  const all = await api('GET', '/students?limit=200', { token: admin.accessToken });
  assert.ok(mine.data.data.length > 0 && mine.data.data.length < all.data.data.length);
  const mineIds = new Set(mine.data.data.map(s => s.id));
  const outside = all.data.data.find(s => !mineIds.has(s.id));
  assert.equal((await api('GET', `/students/${outside.id}`, { token: teacher.accessToken })).status, 404);
});

test('list screens page by number with a total; scope and the cursor mode are unchanged', async () => {
  const all = (await api('GET', '/students?limit=200', { token: admin.accessToken })).data.data;
  const p1 = await api('GET', '/students?page=1&limit=20', { token: admin.accessToken });
  assert.equal(p1.status, 200);
  assert.deepEqual({ ...p1.data.page, nextCursor: undefined }, { nextCursor: undefined, limit: 20, number: 1, total: all.length, totalPages: Math.ceil(all.length / 20) });
  assert.ok(!('_total' in p1.data.data[0]), 'the count column is not returned');
  // Pages follow the same order as the full list, without gaps or repeats.
  const last = p1.data.page.totalPages;
  const pN = await api('GET', `/students?page=${last}&limit=20`, { token: admin.accessToken });
  assert.equal(pN.data.data.length, all.length - (last - 1) * 20);
  assert.deepEqual(pN.data.data.map(s => s.id), all.slice((last - 1) * 20).map(s => s.id));
  assert.deepEqual(p1.data.data.map(s => s.id), all.slice(0, 20).map(s => s.id));
  // Past the end: empty page, total still right.
  const past = await api('GET', `/students?page=${last + 1}&limit=20`, { token: admin.accessToken });
  assert.equal(past.data.data.length, 0);
  // A teacher's total counts only their own sections.
  const mine = (await api('GET', '/students?limit=200', { token: teacher.accessToken })).data.data.length;
  assert.equal((await api('GET', '/students?page=1&limit=5', { token: teacher.accessToken })).data.page.total, mine);
  // Bad page numbers are refused; the other lists page the same way.
  assert.equal((await api('GET', '/students?page=0', { token: admin.accessToken })).status, 422);
  assert.equal((await api('GET', '/students?page=abc', { token: admin.accessToken })).status, 422);
  for (const path of ['/staff', '/users', '/admissions/applications', '/audit']) {
    const r = await api('GET', `${path}?page=1&limit=5`, { token: admin.accessToken });
    assert.equal(r.status, 200, path);
    assert.ok(r.data.page.total >= r.data.data.length && r.data.page.number === 1, path);
  }
  // Without ?page the cursor still works (mobile app, API clients).
  const c1 = await api('GET', '/students?limit=20', { token: admin.accessToken });
  const c2 = await api('GET', `/students?limit=20&cursor=${c1.data.page.nextCursor}`, { token: admin.accessToken });
  assert.deepEqual(c2.data.data.map(s => s.id), all.slice(20, 40).map(s => s.id));
});

test('restricted fields need their own permission and access is audited (FR-ACL-05, FR-STU-08)', async () => {
  const hamza = await findStudent(admin.accessToken, 'GR-00001');
  const p = await api('GET', `/students/${hamza.id}`, { token: principal.accessToken });
  assert.equal(p.data.medicalNotes, 'Mild asthma — inhaler in school bag.');
  assert.equal(p.data.bformNo, '35202-1112223-5');
  const par = await api('GET', `/students/${hamza.id}`, { token: parent.accessToken });
  assert.equal(par.data.medicalNotes, undefined);
  assert.equal(par.data.bformNo, undefined);
  assert.equal(par.data.bformNoMasked, '*****-*******-5');
  const acc = await api('GET', `/students/${hamza.id}`, { token: accountant.accessToken });
  assert.equal(acc.data.view, 'basic');
  assert.deepEqual(acc.data.guardians, []);
  const log = await api('GET', `/audit?action=student.restricted_viewed&entityId=${hamza.id}`, { token: admin.accessToken });
  assert.ok(log.data.data.length >= 1);
});

test('menus are not access control: a teacher calling admin endpoints gets 403', async () => {
  assert.equal((await api('GET', '/users', { token: teacher.accessToken })).status, 403);
  assert.equal((await api('POST', '/campuses', { token: teacher.accessToken, body: { name: 'X' } })).status, 403);
  assert.equal((await api('GET', '/admissions/applications', { token: teacher.accessToken })).status, 403);
});

test('multi-role user switches role without a second login (FR-IDENT-04)', async () => {
  const sana = await signIn('bfschool', 'sana@brightfuture.edu.pk');
  assert.deepEqual([...sana.roles].sort(), ['parent', 'teacher']);
  const sw = await api('PUT', '/me/active-role', { token: sana.accessToken, body: { role: 'parent' } });
  assert.equal(sw.status, 200);
  const kids = await api('GET', '/students', { token: sw.data.accessToken });
  assert.deepEqual(kids.data.data.map(s => s.fullName), ['Rayan Malik']);
  const notMine = await api('PUT', '/me/active-role', { token: sana.accessToken, body: { role: 'school_admin' } });
  assert.equal(notMine.status, 403);
});

// --------------------------------------------- roles and account lifecycle
test('custom roles cannot exceed the creator\'s permissions (FR-ACL-06)', async () => {
  const esc = await api('POST', '/roles', { token: admin.accessToken, body: { code: 'sneaky', name: 'Sneaky', permissions: [{ code: 'platform.tenants.manage', scope: 'school' }] } });
  assert.equal(esc.status, 403);
  const noRight = await api('POST', '/roles', { token: principal.accessToken, body: { code: 'vp', name: 'Vice Principal', permissions: [{ code: 'students.view', scope: 'school' }] } });
  assert.equal(noRight.status, 403);
  const ok = await api('POST', '/roles', { token: admin.accessToken, body: { code: 'coordinator', name: 'Coordinator', permissions: [{ code: 'students.view', scope: 'school' }, { code: 'staff.view', scope: 'school' }] } });
  assert.equal(ok.status, 201);
});

test('deactivating a user ends their sessions at once (FR-IDENT-05)', async () => {
  const t = await signIn('bfschool', 'zahid@brightfuture.edu.pk');
  assert.equal((await api('GET', '/me', { token: t.accessToken })).status, 200);
  const u = await api('GET', '/users?q=zahid@brightfuture', { token: admin.accessToken });
  assert.equal(u.data.data.length, 1);
  const r = await api('POST', `/users/${u.data.data[0].id}/status`, { token: admin.accessToken, body: { status: 'deactivated', reason: 'test' } });
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/me', { token: t.accessToken })).status, 401);
  assert.equal((await api('POST', '/auth/refresh', { body: { refreshToken: t.refreshToken } })).status, 401);
});

test('invited staff set a password through a single-use link', async () => {
  const r = await api('POST', '/staff', { token: admin.accessToken, body: {
    campusId: (await api('GET', '/campuses', { token: admin.accessToken })).data[0].id,
    fullName: 'Test Teacher', designation: 'Subject Teacher', email: 'test.teacher@brightfuture.edu.pk', createLogin: true, roles: ['teacher'],
  } });
  assert.equal(r.status, 201);
  assert.match(r.data.employeeNo, /^EMP-\d{4}$/);
  const token = new URL(r.data.devInvitationUrl).searchParams.get('token');
  assert.equal((await api('GET', `/auth/tokens/${encodeURIComponent(token)}`)).data.purpose, 'invite');
  assert.equal((await api('POST', '/auth/tokens/accept', { body: { token, password: 'NewPass123' } })).status, 204);
  assert.equal((await api('POST', '/auth/tokens/accept', { body: { token, password: 'NewPass123' } })).status, 404, 'link is single use');
  const s = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'test.teacher@brightfuture.edu.pk', password: 'NewPass123' } });
  assert.equal(s.status, 200);
  assert.equal(s.data.activeRole, 'teacher');
});

// ---------------------------------------------------------- admissions
test('admission: public form → OTP → upload → submit → track → review → approve → parent signs in', async () => {
  const form = await api('GET', '/public/schools/bfschool/admission-form');
  assert.equal(form.status, 200);
  assert.equal(form.data.session.name, '2027-28');
  const cls = form.data.classes.find(c => c.name === 'Class 2');
  const mobile = '+923129876543';

  const otp = await api('POST', '/auth/otp/request', { body: { tenantCode: 'bfschool', mobile, purpose: 'admission' } });
  assert.match(otp.data.devCode, /^\d{6}$/);
  const v = await api('POST', '/auth/otp/verify', { body: { tenantCode: 'bfschool', mobile, code: otp.data.devCode, purpose: 'admission' } });
  const otpToken = v.data.otpToken;
  assert.ok(otpToken);

  const up = await api('POST', '/files', { headers: { 'X-Otp-Token': otpToken }, body: { fileName: 'photo.png', mimeType: 'image/png', sizeBytes: PNG.length } });
  assert.equal(up.status, 201);
  const put = await fetch('http://localhost:3000' + up.data.uploadUrl, { method: 'PUT', body: PNG, headers: { 'Content-Type': 'image/png' } });
  assert.equal(put.status, 200);
  const fake = await api('POST', '/files', { headers: { 'X-Otp-Token': otpToken }, body: { fileName: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 10 } });
  const badPut = await fetch('http://localhost:3000' + fake.data.uploadUrl, { method: 'PUT', body: Buffer.from('MZ-not-a-pdf'), headers: { 'Content-Type': 'application/pdf' } });
  assert.equal(badPut.status, 422, 'content must match the declared type');

  const body = {
    classId: cls.id,
    student: { fullName: 'Inaya Qureshi', dateOfBirth: '2019-08-15', gender: 'female' },
    guardian: { fullName: 'Adnan Qureshi', relationship: 'father', mobile, messagingConsent: true },
    documents: [{ fileId: up.data.fileId, docType: 'photo' }],
  };
  const key = uuid();
  const sub = await api('POST', '/admissions/applications', { headers: { 'X-Otp-Token': otpToken, 'Idempotency-Key': key }, body });
  assert.equal(sub.status, 201, JSON.stringify(sub.data));
  assert.match(sub.data.applicationNo, /^BFS-2028-\d{4}$/);

  const replay = await api('POST', '/admissions/applications', { headers: { 'X-Otp-Token': otpToken, 'Idempotency-Key': key }, body });
  assert.equal(replay.data.applicationNo, sub.data.applicationNo, 'same key + same body → same result');
  const changed = await api('POST', '/admissions/applications', { headers: { 'X-Otp-Token': otpToken, 'Idempotency-Key': key }, body: { ...body, student: { ...body.student, fullName: 'Someone Else' } } });
  assert.equal(changed.data.code, 'DUPLICATE_REQUEST');

  const wrongMobile = await api('POST', '/admissions/applications', { headers: { 'X-Otp-Token': otpToken, 'Idempotency-Key': uuid() }, body: { ...body, guardian: { ...body.guardian, mobile: '+923000000099' } } });
  assert.equal(wrongMobile.status, 422, 'mobile must match the verified number');

  const trackBad = await api('GET', `/admissions/track?school=bfschool&applicationNo=${sub.data.applicationNo}&mobile=%2B923000000000`);
  assert.equal(trackBad.status, 404, 'application number alone is not enough (FR-ADM-07)');
  const track = await api('GET', `/admissions/track?school=bfschool&applicationNo=${sub.data.applicationNo}&mobile=${encodeURIComponent(mobile)}`);
  assert.equal(track.data.status, 'submitted');

  const id = sub.data.id;
  const recApprove = await api('POST', `/admissions/applications/${id}/decision`, { token: reception.accessToken, headers: { 'Idempotency-Key': uuid() }, body: { decision: 'approve', sectionId: uuid() } });
  assert.equal(recApprove.status, 403, 'admissions officer cannot give final approval');
  const sched = await api('POST', `/admissions/applications/${id}/decision`, { token: reception.accessToken, headers: { 'Idempotency-Key': uuid() },
    body: { decision: 'schedule_test', testAt: new Date(Date.now() + 2 * 86400_000).toISOString() } });
  assert.equal(sched.data.status, 'test_scheduled');

  const sections = await api('GET', `/sections?classId=${cls.id}&sessionId=${form.data.session.id}`, { token: principal.accessToken });
  const approve = await api('POST', `/admissions/applications/${id}/decision`, { token: principal.accessToken, headers: { 'Idempotency-Key': uuid() },
    body: { decision: 'approve', sectionId: sections.data[0].id } });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  assert.match(approve.data.grNo, /^GR-\d{5}$/);
  const again = await api('POST', `/admissions/applications/${id}/decision`, { token: principal.accessToken, headers: { 'Idempotency-Key': uuid() }, body: { decision: 'reject', reason: 'x' } });
  assert.equal(again.status, 409, 'approved is a final state');

  const detail = await api('GET', `/admissions/applications/${id}`, { token: admin.accessToken });
  assert.deepEqual(detail.data.history.map(h => h.toStatus), ['submitted', 'test_scheduled', 'approved']);

  // Guardian signs in with OTP (account activated by possession of the mobile)
  const o2 = await api('POST', '/auth/otp/request', { body: { tenantCode: 'bfschool', mobile } });
  const pt = await api('POST', '/auth/otp/verify', { body: { tenantCode: 'bfschool', mobile, code: o2.data.devCode } });
  assert.equal(pt.status, 200, JSON.stringify(pt.data));
  assert.equal(pt.data.activeRole, 'parent');
  const kids = await api('GET', '/students?status=all', { token: pt.data.accessToken });
  assert.deepEqual(kids.data.data.map(s => s.fullName), ['Inaya Qureshi']);
  const photo = await api('GET', `/files/${up.data.fileId}`, { token: pt.data.accessToken });
  assert.equal(photo.status, 200, 'parent can open their child\'s photo');
  const otherParent = await api('GET', `/files/${up.data.fileId}`, { token: parent.accessToken });
  assert.equal(otherParent.status, 404, 'another parent cannot');
});

test('admission validation follows the screen spec (Appendix E.1)', async () => {
  const form = await api('GET', '/public/schools/bfschool/admission-form');
  const mobile = '+923129876500';
  const otp = await api('POST', '/auth/otp/request', { body: { tenantCode: 'bfschool', mobile, purpose: 'admission' } });
  const v = await api('POST', '/auth/otp/verify', { body: { tenantCode: 'bfschool', mobile, code: otp.data.devCode, purpose: 'admission' } });
  const r = await api('POST', '/admissions/applications', { headers: { 'X-Otp-Token': v.data.otpToken, 'Idempotency-Key': uuid() }, body: {
    classId: form.data.classes.find(c => c.name === 'Playgroup').id,
    student: { fullName: 'A1', dateOfBirth: '2010-01-01', gender: 'male', bformNo: '123' },
    guardian: { fullName: 'Guardian Name', relationship: 'father', mobile, messagingConsent: true },
  } });
  assert.equal(r.status, 422);
  const fields = r.data.errors.map(e => e.field);
  assert.ok(fields.includes('student.fullName'));
  assert.ok(fields.includes('student.bformNo'));
  const age = await api('POST', '/admissions/applications', { headers: { 'X-Otp-Token': v.data.otpToken, 'Idempotency-Key': uuid() }, body: {
    classId: form.data.classes.find(c => c.name === 'Playgroup').id,
    student: { fullName: 'Too Old', dateOfBirth: '2010-01-01', gender: 'male' },
    guardian: { fullName: 'Guardian Name', relationship: 'father', mobile, messagingConsent: true },
  } });
  assert.equal(age.status, 422);
  assert.equal(age.data.errors[0].field, 'student.dateOfBirth');
});

// --------------------------------------------------------- setup & import
test('only one academic session can be active, and overlapping dates are refused (FR-SET-02)', async () => {
  const s = await api('GET', '/sessions', { token: admin.accessToken });
  assert.equal(s.data.filter(x => x.isActive).length, 1);
  const overlap = await api('POST', '/sessions', { token: admin.accessToken, body: { name: '2026-X', startsOn: '2026-06-01', endsOn: '2027-05-31' } });
  assert.equal(overlap.status, 409);
});

test('import previews errors without saving, then commits a clean file (FR-SET-05)', async () => {
  const bad = 'full_name,gender,date_of_birth,class,section,guardian_name,guardian_relationship,guardian_mobile\n' +
    'Good Kid,male,2018-02-02,Class 3,A,Parent One,father,03005550001\n' +
    'B,unknown,2018-13-01,Class 99,Z,Parent Two,uncle,123\n';
  const before = (await api('GET', '/students?limit=1&q=Good%20Kid', { token: admin.accessToken })).data.data.length;
  const p = await api('POST', '/imports/students', { token: admin.accessToken, body: { csv: bad, commit: true } });
  assert.equal(p.status, 200);
  assert.equal(p.data.committed, false);
  assert.ok(p.data.errors.length >= 3);
  assert.equal((await api('GET', '/students?limit=1&q=Good%20Kid', { token: admin.accessToken })).data.data.length, before, 'nothing saved');
  const good = 'full_name,gender,date_of_birth,class,section,guardian_name,guardian_relationship,guardian_mobile\n' +
    'Good Kid,male,2018-02-02,Class 3,A,Parent One,father,03005550001\n';
  const c = await api('POST', '/imports/students', { token: admin.accessToken, body: { csv: good, commit: true } });
  assert.equal(c.data.committed, true);
  assert.equal(c.data.created, 1);
});

test('promotion preview lists students and skips none on a clean section (FR-SET-08)', async () => {
  const cur = await api('GET', '/sections', { token: admin.accessToken });
  const sessions = await api('GET', '/sessions', { token: admin.accessToken });
  const next = sessions.data.find(s => s.name === '2027-28');
  const from = cur.data.find(s => s.label === 'Class 4-A');
  const to = (await api('GET', `/sections?sessionId=${next.id}`, { token: admin.accessToken })).data.find(s => s.label === 'Class 5-A');
  const p = await api('POST', '/promotions/preview', { token: admin.accessToken, body: { fromSectionId: from.id, toSectionId: to.id } });
  assert.equal(p.status, 200);
  assert.equal(p.data.students.length, from.studentCount);
  assert.ok(p.data.students.every(s => s.action === 'promote'));
});
