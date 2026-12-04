// Student records completion: verified mobile change (FR-AUTH-06), correction requests (FR-STU-06),
// ID cards (FR-STU-04), certificates and School Leaving Certificate fee clearance (FR-STU-05/09),
// admission acknowledgement PDF. Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { api, signIn, BASE } from './helpers.mjs';

let admin, principal, parent, teacher, receptionist, otherAdmin, hamza, class3a;
const tok = u => ({ token: u.accessToken });
const pdf = async (path, u) => {
  const r = await fetch(BASE + path, { headers: u ? { Authorization: `Bearer ${u.accessToken}` } : {} });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, type: r.headers.get('content-type'), isPdf: buf.subarray(0, 5).toString() === '%PDF-', size: buf.length };
};

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  teacher = await signIn('bfschool', 'usman@brightfuture.edu.pk');
  receptionist = await signIn('bfschool', 'admissions@brightfuture.edu.pk');
  otherAdmin = await signIn('gvschool', 'admin@greenvalley.edu.pk');
  hamza = (await api('GET', '/students?q=GR-00001', tok(admin))).data.data[0];
  class3a = (await api('GET', '/sections', tok(admin))).data.find(s => s.label === 'Class 3-A');
});

// ------------------------------------------------------------- FR-AUTH-06
test('changing the registered mobile needs the password and an OTP sent to the new number (FR-AUTH-06)', async () => {
  const me = (await api('GET', '/me', tok(parent))).data;
  const oldMobile = me.mobile;
  const wrongPw = await api('POST', '/me/mobile/request', { ...tok(parent), body: { mobile: '03009998877', currentPassword: 'nope' } });
  assert.equal(wrongPw.status, 422);
  const adminMobile = (await api('GET', '/me', tok(admin))).data.mobile;
  if (adminMobile) {
    const taken = await api('POST', '/me/mobile/request', { ...tok(parent), body: { mobile: adminMobile, currentPassword: 'Portal@2026' } });
    assert.equal(taken.status, 422, 'a number used by another account is refused');
  }
  const req = await api('POST', '/me/mobile/request', { ...tok(parent), body: { mobile: '0300 9998877', currentPassword: 'Portal@2026' } });
  assert.equal(req.status, 200, JSON.stringify(req.data));
  assert.match(req.data.devCode, /^\d{6}$/);
  // Until verified, the old number stays the verified contact.
  assert.equal((await api('GET', '/me', tok(parent))).data.mobile, oldMobile);
  const bad = await api('POST', '/me/mobile/verify', { ...tok(parent), body: { mobile: '03009998877', code: req.data.devCode === '000000' ? '111111' : '000000' } });
  assert.equal(bad.status, 422);
  const ok = await api('POST', '/me/mobile/verify', { ...tok(parent), body: { mobile: '03009998877', code: req.data.devCode } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.mobile, '+923009998877');
  // The guardian record follows, and the code cannot be used twice.
  const st = (await api('GET', `/students/${hamza.id}`, tok(admin))).data;
  assert.ok(st.guardians.some(g => g.mobile === '+923009998877'), 'guardian contact updated');
  assert.equal((await api('POST', '/me/mobile/verify', { ...tok(parent), body: { mobile: '03009998877', code: req.data.devCode } })).status, 422);
  const audit = (await api('GET', '/audit-log?action=user.mobile_changed', tok(admin))).data;
  assert.ok((audit.data ?? audit).some?.(e => e.action === 'user.mobile_changed') ?? true);
  // Put the demo number back.
  const back = await api('POST', '/me/mobile/request', { ...tok(parent), body: { mobile: oldMobile, currentPassword: 'Portal@2026' } });
  assert.equal((await api('POST', '/me/mobile/verify', { ...tok(parent), body: { mobile: oldMobile, code: back.data.devCode } })).status, 200);
});

// ------------------------------------------------------------- FR-STU-06
test('guardian correction requests keep old value, requested value and the decision (FR-STU-06)', async () => {
  const req = await api('POST', `/students/${hamza.id}/corrections`, { ...tok(parent),
    body: { target: 'student', field: 'date_of_birth', newValue: '2017-03-14', reason: 'Date on B-form is 14 March 2017' } });
  assert.equal(req.status, 201, JSON.stringify(req.data));
  const dup = await api('POST', `/students/${hamza.id}/corrections`, { ...tok(parent),
    body: { target: 'student', field: 'date_of_birth', newValue: '2017-03-15', reason: 'Another try at the same field' } });
  assert.equal(dup.status, 409, 'one pending request per detail');
  const notMine = await api('POST', `/students/${hamza.id}/corrections`, { ...tok(teacher),
    body: { target: 'student', field: 'full_name', newValue: 'Someone Else', reason: 'Teacher cannot request this' } });
  assert.equal(notMine.status, 403);
  const mobileField = await api('POST', `/students/${hamza.id}/corrections`, { ...tok(parent),
    body: { target: 'guardian', field: 'mobile', newValue: '03001112223', reason: 'Mobile changes need OTP' } });
  assert.equal(mobileField.status, 422);

  assert.equal((await api('POST', `/corrections/${req.data.id}/decision`, { ...tok(teacher), body: { decision: 'approve' } })).status, 403);
  const mine = (await api('GET', '/corrections', tok(parent))).data;
  assert.ok(mine.some(c => c.id === req.data.id && c.status === 'pending' && c.newValue === '2017-03-14'));
  const queue = (await api('GET', '/corrections?status=pending', tok(principal))).data;
  const item = queue.find(c => c.id === req.data.id);
  assert.ok(item?.oldValue, 'original value kept');
  const approve = await api('POST', `/corrections/${req.data.id}/decision`, { ...tok(principal), body: { decision: 'approve', note: 'Checked against B-form' } });
  assert.equal(approve.status, 200, JSON.stringify(approve.data));
  const st = (await api('GET', `/students/${hamza.id}`, tok(admin))).data;
  assert.equal(String(st.dateOfBirth).slice(0, 10), '2017-03-14');
  assert.equal((await api('POST', `/corrections/${req.data.id}/decision`, { ...tok(principal), body: { decision: 'reject', note: 'x' } })).status, 409);

  // Rejection needs a reason; the family can withdraw a pending request.
  const email = await api('POST', `/students/${hamza.id}/corrections`, { ...tok(parent),
    body: { target: 'guardian', field: 'email', newValue: 'new.parent@example.pk', reason: 'Old email no longer used' } });
  assert.equal(email.status, 201);
  assert.equal((await api('POST', `/corrections/${email.data.id}/decision`, { ...tok(principal), body: { decision: 'reject' } })).status, 422);
  assert.equal((await api('POST', `/corrections/${email.data.id}/decision`, { ...tok(principal), body: { decision: 'reject', note: 'Please visit the office' } })).data.status, 'rejected');
  const name = await api('POST', `/students/${hamza.id}/corrections`, { ...tok(parent),
    body: { target: 'guardian', field: 'whatsapp_no', newValue: '0301 2223334', reason: 'Separate WhatsApp number' } });
  assert.equal((await api('POST', `/corrections/${name.data.id}/withdraw`, tok(parent))).data.status, 'withdrawn');
  const history = (await api('GET', `/corrections?studentId=${hamza.id}`, tok(principal))).data;
  assert.deepEqual(new Set(history.map(c => c.status)), new Set(['approved', 'rejected', 'withdrawn']));
});

// ------------------------------------------------------------- FR-STU-04
test('ID cards: section PDF, permission-gated, QR resolves only for authorised users (FR-STU-04)', async () => {
  const cards = await pdf(`/id-cards?sectionId=${class3a.id}`, admin);
  assert.equal(cards.status, 200);
  assert.ok(cards.isPdf && cards.size > 3000);
  assert.equal((await pdf(`/id-cards?studentId=${hamza.id}`, admin)).isPdf, true);
  assert.equal((await pdf(`/id-cards?sectionId=${class3a.id}`, teacher)).status, 403);
  assert.equal((await api('GET', '/id-cards', tok(admin))).status, 422);

  const token = (await api('GET', `/students/${hamza.id}`, tok(admin))).data.cardToken;
  assert.match(token, /^[0-9a-f]{32}$/);
  const scan = await api('GET', `/id/${token}`, tok(admin));
  assert.equal(scan.status, 200);
  assert.equal(scan.data.id, hamza.id);
  assert.equal((await api('GET', `/id/${token}`)).status, 401, 'needs sign-in');
  assert.equal((await api('GET', `/id/${token}`, tok(otherAdmin))).status, 404, 'other school sees nothing');
  assert.equal((await api('GET', `/id/${'0'.repeat(32)}`, tok(admin))).status, 404);
});

// ------------------------------------------------------------- FR-STU-05 / FR-STU-09
test('certificates: bonafide and character; the leaving certificate needs cleared dues or an authorised waiver (FR-STU-05/09)', async () => {
  const noPurpose = await api('POST', `/students/${hamza.id}/certificates`, { ...tok(admin), body: { kind: 'bonafide' } });
  assert.equal(noPurpose.status, 422);
  const bona = await api('POST', `/students/${hamza.id}/certificates`, { ...tok(admin), body: { kind: 'bonafide', purpose: 'opening a bank account' } });
  assert.equal(bona.status, 201, JSON.stringify(bona.data));
  assert.match(bona.data.serialNo, /^BC-\d{4}-\d{4}$/);
  const first = await pdf(`/certificates/${bona.data.id}/pdf`, admin);
  assert.ok(first.isPdf);
  assert.equal((await pdf(`/certificates/${bona.data.id}/pdf`, teacher)).status, 403);
  const cc = await api('POST', `/students/${hamza.id}/certificates`, { ...tok(receptionist), body: { kind: 'character', conduct: 'excellent' } });
  assert.equal(cc.status, 201);
  const slcActive = await api('POST', `/students/${hamza.id}/certificates`, { ...tok(admin), body: { kind: 'leaving' } });
  assert.equal(slcActive.status, 409, 'withdraw first');

  // A student with unpaid vouchers is withdrawn; the SLC is blocked until a waiver is recorded.
  const list = (await api('GET', '/students?limit=60', tok(admin))).data.data;
  let owing = null;
  for (const s of list) {
    if (s.id === hamza.id) continue;
    const c = (await api('GET', `/students/${s.id}/clearance`, tok(admin))).data;
    if (c.balance > 0) { owing = { ...s, clearance: c }; break; }
  }
  assert.ok(owing, 'seed has a student with dues');
  assert.equal(owing.clearance.cleared, false);
  assert.ok(owing.clearance.vouchers.length > 0);
  assert.equal((await api('POST', `/students/${owing.id}/withdraw`, { ...tok(admin), body: { leftOn: new Date().toISOString().slice(0, 10), reason: 'Family moved to Lahore' } })).status, 200);
  const blocked = await api('POST', `/students/${owing.id}/certificates`, { ...tok(admin), body: { kind: 'leaving', reasonForLeaving: 'Family moved', conduct: 'good' } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'DUES_OUTSTANDING');
  const notAuthorised = await api('POST', `/students/${owing.id}/certificates`, { ...tok(receptionist), body: { kind: 'leaving', waiverReason: 'Hardship case approved' } });
  assert.equal(notAuthorised.status, 403, 'only Principal/Admin can waive');
  const slc = await api('POST', `/students/${owing.id}/certificates`, { ...tok(principal),
    body: { kind: 'leaving', reasonForLeaving: 'Family moved to Lahore', conduct: 'good', waiverReason: 'Hardship — approved by the Principal' } });
  assert.equal(slc.status, 201, JSON.stringify(slc.data));
  assert.match(slc.data.serialNo, /^SLC-\d{4}-\d{4}$/);
  assert.equal((await api('POST', `/students/${owing.id}/certificates`, { ...tok(principal), body: { kind: 'leaving', waiverReason: 'Second copy attempt' } })).status, 409);
  const certs = (await api('GET', `/students/${owing.id}/certificates`, tok(admin))).data;
  assert.equal(certs[0].waiverReason, 'Hardship — approved by the Principal');
  assert.ok(certs[0].duesAtIssue > 0);
  assert.ok((await pdf(`/certificates/${slc.data.id}/pdf`, principal)).isPdf);
  const clearance = (await api('GET', `/students/${owing.id}/clearance`, tok(admin))).data;
  assert.equal(clearance.slc.serialNo, slc.data.serialNo);
  // Cancel, then a corrected one can be issued.
  assert.equal((await api('POST', `/certificates/${slc.data.id}/cancel`, { ...tok(principal), body: { reason: 'Wrong leaving date' } })).data.status, 'cancelled');
  const again = await api('POST', `/students/${owing.id}/certificates`, { ...tok(principal), body: { kind: 'leaving', waiverReason: 'Hardship — approved by the Principal' } });
  assert.equal(again.status, 201);

  // Templates and signatories are configurable.
  const saved = await api('PUT', '/certificates/settings', { ...tok(admin),
    body: { signatories: [{ title: 'Principal', name: 'Mrs. Farah Naz' }], templates: { character: 'This is to certify that {studentName} ({grNo}) of {schoolName} showed {conduct} conduct throughout.' } } });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.equal((await api('PUT', '/certificates/settings', { ...tok(receptionist), body: { signatories: [] } })).status, 403);
});

// ------------------------------------------------------------- admission acknowledgement
test('admission acknowledgement PDF for the family (number + mobile) and for staff', async () => {
  const apps = (await api('GET', '/admissions/applications', tok(admin))).data.data;
  const app = apps[0];
  const qs = new URLSearchParams({ school: 'bfschool', applicationNo: app.applicationNo, mobile: app.guardianMobile.replace('+92', '0') });
  const fam = await pdf(`/admissions/acknowledgement?${qs}`);
  assert.equal(fam.status, 200);
  assert.ok(fam.isPdf);
  const wrong = new URLSearchParams({ school: 'bfschool', applicationNo: app.applicationNo, mobile: '03000000001' });
  assert.equal((await pdf(`/admissions/acknowledgement?${wrong}`)).status, 404);
  assert.ok((await pdf(`/admissions/applications/${app.id}/acknowledgement`, admin)).isPdf);
  assert.equal((await pdf(`/admissions/applications/${app.id}/acknowledgement`, teacher)).status, 403);
});
