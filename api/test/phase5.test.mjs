// Phase 5 (Stabilisation & Launch) acceptance tests: security controls, monitoring,
// retention, data export and production configuration. Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { api, signIn, BASE } from './helpers.mjs';

const require = createRequire(import.meta.url);
let admin, principal, teacher, superAdmin, hamza;
const tok = u => ({ token: u.accessToken });

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  teacher = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  superAdmin = await signIn('platform', 'superadmin@schoolportal.pk');
  hamza = (await api('GET', '/students?q=GR-00001', tok(admin))).data.data[0];
});

// ------------------------------------------------------------- security
test('security headers and error contract on every API response (NFR-SEC-01/04, Appendix D)', async () => {
  const r = await fetch(`${BASE}/health`);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.ok(r.headers.get('x-request-id'));
  assert.equal(r.headers.get('x-powered-by'), null);
  const nf = await fetch(`${BASE}/no-such-route`);
  assert.equal(nf.status, 404);
  assert.match(nf.headers.get('content-type'), /application\/problem\+json/);
  const body = await nf.json();
  assert.ok(body.requestId && body.code === 'NOT_FOUND');
  // Injection attempt in search is treated as data
  const inj = await api('GET', `/students?q=${encodeURIComponent("' OR 1=1; DROP TABLE student; --")}`, tok(admin));
  assert.equal(inj.status, 200);
  assert.equal(inj.data.data.length, 0);
  assert.equal((await api('GET', '/students?q=GR-00001', tok(admin))).data.data.length, 1, 'table still there');
});

test('sign-in page school check returns only the name of an active school', async () => {
  const ok = await fetch(`${BASE}/public/schools/BFSCHOOL`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { code: 'bfschool', name: 'Bright Future School' });
  assert.equal((await fetch(`${BASE}/public/schools/no-such-school`)).status, 404);
  assert.equal((await fetch(`${BASE}/public/schools/x`)).status, 422);
});

test('uploads are malware-scanned: the EICAR test file is refused and logged (NFR-SEC-06, SRS 13)', async () => {
  const eicar = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
  const pdf = Buffer.from(`%PDF-1.4\n${eicar}\n%%EOF`);
  const t = await api('POST', '/files', { ...tok(admin), body: { fileName: 'slip.pdf', mimeType: 'application/pdf', sizeBytes: pdf.length } });
  assert.equal(t.status, 201);
  const put = await fetch('http://localhost:3000' + t.data.uploadUrl, { method: 'PUT', body: pdf, headers: { 'Content-Type': 'application/pdf' } });
  assert.equal(put.status, 422);
  assert.equal((await put.json()).errors[0].code, 'MALWARE');
  const clean = Buffer.from('%PDF-1.4\nhello\n%%EOF');
  const t2 = await api('POST', '/files', { ...tok(admin), body: { fileName: 'ok.pdf', mimeType: 'application/pdf', sizeBytes: clean.length } });
  assert.equal((await fetch('http://localhost:3000' + t2.data.uploadUrl, { method: 'PUT', body: clean, headers: { 'Content-Type': 'application/pdf' } })).status, 200);
  const ev = (await api('GET', '/security-events?kind=malware', tok(admin))).data;
  assert.ok(ev.some(e => e.detail.signature === 'Eicar-Test-Signature' && e.severity === 'critical'));
});

test('failed sign-ins, lockouts and forbidden requests become security events (NFR-SEC-07/08, 12.3)', async () => {
  for (let i = 0; i < 5; i++) await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'admissions@brightfuture.edu.pk', password: 'wrong-password' } });
  const locked = await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'admissions@brightfuture.edu.pk', password: 'Portal@2026' } });
  assert.equal(locked.data.code, 'ACCOUNT_LOCKED', 'locked after 5 failures');
  // Unlock again so later test files can sign in as the receptionist.
  const recep = (await api('GET', '/users?q=admissions@brightfuture', tok(admin))).data.data[0];
  assert.equal((await api('POST', `/users/${recep.id}/unlock`, tok(admin))).status < 300, true, 'admin unlocks the account');
  await api('POST', '/auth/sign-in', { body: { tenantCode: 'bfschool', identifier: 'nobody@nowhere.pk', password: 'x' } });
  assert.equal((await api('GET', '/fees/reconciliation', tok(teacher))).status, 403);
  await new Promise(r => setTimeout(r, 300));     // security events are written asynchronously
  const ev = (await api('GET', '/security-events', tok(admin))).data;
  assert.ok(ev.some(e => e.kind === 'lockout'), 'lockout recorded');
  assert.ok(ev.some(e => e.kind === 'auth_failed' && e.detail.reason === 'unknown_account'), 'unknown account recorded without revealing it to the caller');
  assert.ok(ev.some(e => e.kind === 'forbidden' && e.detail.path.includes('/fees/reconciliation')), 'forbidden request recorded');
  assert.equal((await api('GET', '/security-events', tok(teacher))).status, 403);
  const other = await signIn('gvschool', 'admin@greenvalley.edu.pk');
  assert.ok(!(await api('GET', '/security-events', tok(other))).data.some(e => e.detail?.path?.includes('/fees/reconciliation')), 'events are per school');
});

// ------------------------------------------------------------- monitoring
test('health, readiness and metrics for monitoring (NFR-OBS-01, 12.3)', async () => {
  assert.equal((await fetch(`${BASE}/health`)).status, 200);
  await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'dispatch' } });
  const ready = await (await fetch(`${BASE}/health/ready`)).json();
  assert.equal(ready.checks.database.ok, true);
  assert.equal(ready.checks.migrations.ok, true, ready.checks.migrations.detail);
  assert.equal(ready.checks.storage.ok, true);
  assert.equal((await fetch(`${BASE}/metrics`)).status, 403, 'metrics are not public');
  assert.equal((await fetch(`${BASE}/metrics`, { headers: { Authorization: `Bearer ${admin.accessToken}` } })).status, 403, 'school admins cannot scrape platform metrics');
  const m = await fetch(`${BASE}/metrics`, { headers: { Authorization: `Bearer ${superAdmin.accessToken}` } });
  assert.equal(m.status, 200);
  const text = await m.text();
  for (const name of ['http_requests_total', 'http_request_duration_seconds_bucket', 'notification_backlog', 'payments_pending_30m', 'db_pool_total', 'scheduler_heartbeat_age_seconds', 'security_events_total'])
    assert.ok(text.includes(name), `metric ${name}`);
  const ov = await api('GET', '/platform/ops', tok(superAdmin));
  assert.equal(ov.status, 200);
  const bf = ov.data.tenants.find(t => t.code === 'bfschool');
  assert.ok(bf.students > 100 && bf.users > 10 && bf.authFailed15m >= 0);
  assert.ok(ov.data.http.requests > 0);
  assert.equal((await api('GET', '/platform/ops', tok(admin))).status, 403);
  const pe = await api('GET', '/platform/security-events?kind=lockout', tok(superAdmin));
  assert.ok(pe.data.some(e => e.tenantCode === 'bfschool'));
});

// ------------------------------------------------------------- retention and export
test('retention schedule: preview, legal hold, run, and audit (SRS 8.5, NFR-PRV-03)', async () => {
  assert.equal((await api('GET', '/retention', tok(teacher))).status, 403);
  const ov = (await api('GET', '/retention', tok(admin))).data;
  assert.ok(ov.rules.find(r => r.code === 'academic_record').mode === 'keep');
  assert.ok(ov.rules.find(r => r.code === 'finance_records').mode === 'manual');
  const dry = await api('POST', '/retention/run', { ...tok(admin), body: { dryRun: true } });
  assert.equal(dry.status, 200);
  assert.ok(dry.data.results.every(r => !r.error), JSON.stringify(dry.data.results.filter(r => r.error)));
  assert.ok(dry.data.results.every(r => r.processed === 0), 'a preview changes nothing');
  const hold = await api('POST', '/legal-holds', { ...tok(admin), body: { category: 'chat_messages', reason: 'Safeguarding review 2026-14' } });
  assert.equal(hold.status, 201);
  const held = (await api('POST', '/retention/run', { ...tok(admin), body: { dryRun: true } })).data.results.find(r => r.code === 'chat_messages');
  assert.equal(held.held, true);
  assert.equal((await api('POST', '/legal-holds', { ...tok(admin), body: { category: 'no_such_category', reason: 'Testing bad input' } })).status, 422);
  const studentHold = await api('POST', '/legal-holds', { ...tok(admin), body: { category: 'all', entity: 'student', entityId: hamza.id, reason: 'Court order for this record' } });
  assert.equal(studentHold.status, 201);
  const real = await api('POST', '/retention/run', { ...tok(admin), body: { dryRun: false } });
  assert.ok(real.data.results.every(r => !r.error), JSON.stringify(real.data.results.filter(r => r.error)));
  assert.equal((await api('POST', `/legal-holds/${hold.data.id}/release`, tok(admin))).status, 200);
  const after = (await api('GET', '/retention', tok(admin))).data;
  assert.ok(after.runs.length >= 3);
  assert.ok(after.holds.find(h => h.id === hold.data.id).releasedAt);
  assert.equal((await api('POST', '/admin/jobs/run', { ...tok(admin), body: { job: 'retention' } })).status, 200, 'monthly job can be forced');
});

test('student data export is complete, permission-gated and audited (NFR-PRV-03)', async () => {
  assert.equal((await api('GET', `/students/${hamza.id}/export`, tok(teacher))).status, 403);
  const r = await api('GET', `/students/${hamza.id}/export`, tok(admin));
  assert.equal(r.status, 200);
  assert.equal(r.data.profile.grNo, 'GR-00001');
  assert.ok(r.data.guardians.length >= 1);
  assert.ok(r.data.results.length >= 1 && r.data.invoices.length >= 2 && r.data.progressReports.length >= 1);
  assert.ok(r.data.attendanceBySession.length >= 1);
  await new Promise(res => setTimeout(res, 300));
  assert.ok((await api('GET', '/security-events?kind=export', tok(admin))).data.some(e => e.detail.studentId === hamza.id));
});

// ------------------------------------------------------------- production configuration and keys
test('production start-up checks refuse development settings (NFR-ARCH-04, NFR-SEC-09)', () => {
  const { productionProblems } = require('../dist/config.js');
  const bad = productionProblems({ NODE_ENV: 'production', JWT_SECRET: 'change-me-dev-only-jwt-secret-please-replace-0123456789', HASH_KEY: 'short', ENCRYPTION_KEY: 'ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM=',
    DEV_EXPOSE_CODES: 'true', RATE_LIMIT_SCALE: '10', PUBLIC_WEB_URL: 'http://portal.example.pk', DATABASE_URL: 'postgres://postgres:pw@db/school_portal', MALWARE_SCANNER: 'off' });
  assert.ok(bad.length >= 9, bad.join('; '));
  const good = productionProblems({ NODE_ENV: 'production', JWT_SECRET: 'a'.repeat(48), HASH_KEY: 'b'.repeat(40), ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    DEV_EXPOSE_CODES: 'false', RATE_LIMIT_SCALE: '1', RATE_LIMIT_STORE: 'db', PUBLIC_WEB_URL: 'https://portal.example.pk', DATABASE_URL: 'postgres://portal_api:pw@db/school_portal', MALWARE_SCANNER: 'clamav' });
  assert.deepEqual(good, []);
  assert.deepEqual(productionProblems({ NODE_ENV: 'development' }), []);
});

test('field encryption is key-versioned and reads values written before versioning (NFR-SEC-10)', () => {
  const { encrypt, decrypt, keyVersionOf } = require('../dist/common/crypto.js');
  const v = encrypt('35202-1234567-1');
  assert.equal(v[0], 0xee);
  assert.equal(keyVersionOf(v), 1);
  assert.equal(decrypt(v), '35202-1234567-1');
  // Legacy layout iv | tag | ciphertext with the same key
  const crypto = require('node:crypto');
  const key = Buffer.from(require('../dist/config.js').config.encryptionKey);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update('legacy value', 'utf8'), c.final()]);
  assert.equal(decrypt(Buffer.concat([iv, c.getAuthTag(), enc])), 'legacy value');
});

test('data migration: fee arrears import previews, validates and creates payable vouchers (Phase 5 migration)', async () => {
  const csv = 'gr_no,amount,description,due_date\nGR-00001,12500,Arrears Apr–Jun (old system),2026-12-31\nGR-99999,500,,2026-12-31\nGR-00002,abc,,2026-12-31\n';
  const pre = await api('POST', '/imports/opening_balances', { ...tok(admin), body: { csv } });
  assert.equal(pre.status, 200, JSON.stringify(pre.data));
  assert.equal(pre.data.committed, false);
  assert.deepEqual([...new Set(pre.data.errors.map(e => `${e.row}:${e.field}`))].sort(), ['3:gr_no', '4:amount']);
  const bad = await api('POST', '/imports/opening_balances', { ...tok(admin), body: { csv, commit: true } });
  assert.equal(bad.data.committed, false, 'nothing saved while errors remain');
  const ok = await api('POST', '/imports/opening_balances', { ...tok(admin), body: { csv: 'gr_no,amount,description,due_date\nGR-00001,12500,Arrears Apr–Jun (old system),2026-12-31\n', commit: true } });
  assert.equal(ok.data.committed, true, JSON.stringify(ok.data));
  assert.equal(ok.data.created, 1);
  const inv = (await api('GET', '/invoices?q=V-OPEN', tok(admin))).data.find(i => i.voucherNo.startsWith('V-OPEN-'));
  assert.ok(inv && Number(inv.balance) === 12500 && inv.periodLabel === 'opening');
  const again = await api('POST', '/imports/opening_balances', { ...tok(admin), body: { csv: 'gr_no,amount,description,due_date\nGR-00001,100,,2026-12-31\n', commit: true } });
  assert.equal(again.data.created, 0, 'one opening balance per student');
  assert.equal((await api('POST', '/imports/opening_balances', { ...tok(teacher), body: { csv } })).status, 403);
});
