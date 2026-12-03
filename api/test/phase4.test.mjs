// Phase 4 (Mobile & Integrations) acceptance tests. Run after a fresh seed: npm run test:fresh
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { api, signIn, uuid, BASE } from './helpers.mjs';

let admin, principal, parent, ct3a, otherTeacher, hamzaStudent, class3a, hamza, tenantId;
const tok = u => ({ token: u.accessToken });
const env = Object.fromEntries(fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/).filter(l => /^\w+=/.test(l)).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const hmac = (k, s, alg = 'sha256') => crypto.createHmac(alg, k).update(s).digest('hex');
const firstName = n => n.split(' ')[0].toLowerCase();
/** Signed dev-provider messaging webhook (same derivation as the API). */
function devHook(events) {
  const body = JSON.stringify({ events });
  const ts = String(Math.floor(Date.now() / 1000));
  return { raw: body, headers: { 'Content-Type': 'application/json', 'x-dev-timestamp': ts, 'x-dev-signature': hmac(hmac(env.JWT_SECRET, `dev-messaging:${tenantId}`), `${ts}.${body}`) } };
}
const pkt = minutesFromNow => new Date(Date.now() + 5 * 3600_000 + minutesFromNow * 60_000).toISOString().slice(0, 16);
const pdfOk = async (path, user) => {
  const r = await fetch(BASE + path, { headers: { Authorization: `Bearer ${user.accessToken}` } });
  return r.status === 200 && Buffer.from(await r.arrayBuffer()).subarray(0, 4).toString() === '%PDF';
};
const runJob = job => api('POST', '/admin/jobs/run', { ...tok(admin), body: { job } });
const log = async event => (await api('GET', `/admin/notification-log?event=${event}`, tok(admin))).data;

before(async () => {
  admin = await signIn('bfschool', 'admin@brightfuture.edu.pk');
  principal = await signIn('bfschool', 'principal@brightfuture.edu.pk');
  parent = await signIn('bfschool', 'parent@example.pk');
  hamzaStudent = await signIn('bfschool', 'hamza@students.brightfuture.edu.pk');
  const secs = (await api('GET', '/sections', tok(admin))).data;
  class3a = secs.find(s => s.label === 'Class 3-A');
  ct3a = await signIn('bfschool', `${firstName(class3a.classTeacherName)}@brightfuture.edu.pk`);
  otherTeacher = await signIn('bfschool', `${firstName(secs.find(s => s.label === 'Class 6-A').classTeacherName)}@brightfuture.edu.pk`);
  hamza = (await api('GET', '/students?q=GR-00001', tok(admin))).data.data[0];
  tenantId = JSON.parse(Buffer.from(admin.accessToken.split('.')[1], 'base64url').toString()).tid;
});

// =========================================================== integrations
test('providers: admin-only, required fields checked, secrets encrypted and never returned (SRS 7.2)', async () => {
  assert.equal((await api('GET', '/integrations', tok(ct3a))).status, 403);
  const list = await api('GET', '/integrations', tok(admin));
  assert.equal(list.status, 200);
  assert.deepEqual(list.data.integrations.map(i => i.kind), ['whatsapp', 'sms', 'email', 'push', 'video']);
  assert.ok(list.data.integrations.every(i => i.provider === 'dev'));
  const missing = await api('PUT', '/integrations/whatsapp', { ...tok(admin), body: { provider: 'meta_cloud', publicConfig: { phoneNumberId: '123' } } });
  assert.equal(missing.status, 422);
  assert.equal((await api('PUT', '/integrations/sms', { ...tok(admin), body: { provider: 'meta_cloud', publicConfig: {} } })).status, 422, 'provider must fit the channel');
  const ok = await api('PUT', '/integrations/whatsapp', { ...tok(admin), body: { provider: 'meta_cloud', enabled: true,
    publicConfig: { phoneNumberId: '1098765', wabaId: '55501', verifyToken: 'verify-me' }, secret: { accessToken: 'EAAG-secret-token', appSecret: 'app-secret-123' } } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const after = (await api('GET', '/integrations', tok(admin))).data.integrations.find(i => i.kind === 'whatsapp');
  assert.equal(after.provider, 'meta_cloud');
  assert.deepEqual(after.secretsSet, { accessToken: true, appSecret: true });
  assert.equal(JSON.stringify(after).includes('EAAG-secret-token'), false);
  assert.match(after.webhookUrl, /\/webhooks\/messaging\/meta_cloud\?t=/);

  // Meta subscription check and a signed template-status callback (FR-WA-08)
  const verify = await fetch(`${BASE}/webhooks/messaging/meta_cloud?t=${tenantId}&hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=4242`);
  assert.equal(await verify.text(), '4242');
  assert.equal((await fetch(`${BASE}/webhooks/messaging/meta_cloud?t=${tenantId}&hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1`)).status, 403);
  const body = JSON.stringify({ entry: [{ id: '55501', changes: [{ field: 'message_template_status_update', value: { event: 'PAUSED', message_template_name: 'fee_reminder', message_template_language: 'en', reason: 'Low quality' } }] }] });
  const bad = await api('POST', `/webhooks/messaging/meta_cloud?t=${tenantId}`, { raw: body, headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=00' } });
  assert.equal(bad.status, 401);
  const good = await api('POST', `/webhooks/messaging/meta_cloud?t=${tenantId}`, { raw: body, headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': `sha256=${hmac('app-secret-123', body)}` } });
  assert.equal(good.status, 200, JSON.stringify(good.data));
  assert.equal(good.data.templates, 1);
  const tpl = (await api('GET', '/message-templates', tok(admin))).data.find(t => t.eventCode === 'FEE_REMINDER' && t.language === 'en' && t.channel === 'whatsapp');
  assert.equal(tpl.approvalStatus, 'paused');
  const alerts = (await api('GET', '/admin/messaging/alerts', tok(admin))).data;
  const al = alerts.find(x => x.kind === 'template' && /fee_reminder/.test(x.message));
  assert.ok(al, 'admin alerted');
  assert.equal((await api('POST', `/admin/messaging/alerts/${al.id}/ack`, tok(admin))).status, 200);
  // back to the development provider for the rest of the suite
  assert.equal((await api('PUT', '/integrations/whatsapp', { ...tok(admin), body: { provider: 'dev', publicConfig: {} } })).status, 200);
});

test('templates and event channels are editable with guard rails (FR-AUTO-06, FR-WA-02)', async () => {
  const all = (await api('GET', '/message-templates', tok(admin))).data;
  assert.ok(all.some(t => t.eventCode === 'ATTENDANCE_ABSENT' && t.language === 'ur'), 'Urdu template present');
  const drop = await api('PUT', '/message-templates', { ...tok(admin), body: { eventCode: 'ATTENDANCE_ABSENT', channel: 'whatsapp', language: 'en', body: 'Your child {student_name} was absent.' } });
  assert.equal(drop.status, 422, 'variables cannot be removed');
  const ok = await api('PUT', '/message-templates', { ...tok(admin), body: { eventCode: 'ATTENDANCE_ABSENT', channel: 'whatsapp', language: 'en',
    body: 'Assalam-o-Alaikum. {student_name} ({class_section}) is absent today, {date}. Diary: {diary_link}' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.version, 2);
  assert.equal(ok.data.approvalStatus, 'approved', 'dev provider needs no Meta approval');
  const ev = (await api('GET', '/notification-events', tok(admin))).data;
  assert.ok(ev.find(e => e.code === 'HOMEWORK_POSTED').mutable);
  assert.equal((await api('PUT', '/notification-events/ATTENDANCE_ABSENT', { ...tok(admin), body: { channels: ['push'] } })).status, 422, 'critical events keep WhatsApp/SMS');
  const set = await api('PUT', '/notification-events/HOMEWORK_POSTED', { ...tok(admin), body: { channels: ['push', 'whatsapp'] } });
  assert.deepEqual(set.data.channels, ['push', 'whatsapp']);
  const reset = await api('PUT', '/notification-events/HOMEWORK_POSTED', { ...tok(admin), body: { channels: null } });
  assert.deepEqual(reset.data.channels, ['push']);
  assert.equal((await api('PUT', '/notification-events/HOMEWORK_POSTED', { ...tok(ct3a), body: { channels: null } })).status, 403);
});

// ======================================================= push and preferences
test('push devices: registered, notified, invalid tokens disabled; mutable categories can be muted (FR-AUTO-05, 7.2)', async () => {
  const good = `ExponentPushToken[test-${uuid().slice(0, 8)}]`;
  assert.equal((await api('POST', '/devices/push-token', { ...tok(parent), body: { token: good, platform: 'android', appVersion: '1.0.0' } })).status, 200);
  assert.equal((await api('POST', '/devices/push-token', { ...tok(parent), body: { token: 'ExponentPushToken[invalid-device]', platform: 'ios' } })).status, 200);
  // Teacher writes to the parent → NEW_MESSAGE push
  const contacts = (await api('GET', '/conversations/contacts', tok(parent))).data;
  const t = contacts.find(c => c.role === 'Class teacher' && c.studentId === hamza.id);
  const conv = await api('POST', '/conversations', { ...tok(parent), body: { kind: 'guardian_teacher', studentId: hamza.id, otherUserId: t.userId, subject: 'Lecture link', body: 'Where is the link for today?' } });
  assert.equal(conv.status, 201);
  assert.equal((await api('POST', `/conversations/${conv.data.id}/messages`, { ...tok(ct3a), body: { body: 'It is in the Lectures page.' } })).status, 201);
  await runJob('dispatch');
  const out = (await api('GET', '/dev/outbox', tok(admin))).data;
  assert.ok(out.some(m => m.channel === 'push' && m.to === good), 'push sent to the registered device');
  const devices = (await api('GET', '/devices/push', tok(parent))).data;
  assert.ok(devices.find(d => d.disabledReason === 'DeviceNotRegistered'), 'invalid token disabled');

  // Preferences: only Mutable categories
  const prefs = (await api('GET', '/me/notification-preferences', tok(parent))).data;
  assert.ok(prefs.events.some(e => e.code === 'NEW_MESSAGE'));
  assert.ok(!prefs.events.some(e => e.code === 'ATTENDANCE_ABSENT'));
  assert.equal((await api('PUT', '/me/notification-preferences', { ...tok(parent), body: { muted: ['ATTENDANCE_ABSENT'] } })).status, 422);
  assert.equal((await api('PUT', '/me/notification-preferences', { ...tok(parent), body: { muted: ['NEW_MESSAGE'] } })).status, 200);
  const before = (await api('GET', '/dev/outbox', tok(admin))).data.filter(m => m.to === good).length;
  await api('POST', `/conversations/${conv.data.id}/messages`, { ...tok(ct3a), body: { body: 'Muted message test.' } });
  await runJob('dispatch');
  const afterN = (await api('GET', '/dev/outbox', tok(admin))).data.filter(m => m.to === good).length;
  assert.equal(afterN, before, 'muted category not pushed');
  const inbox = (await api('GET', '/notifications', tok(parent))).data;
  assert.ok(inbox.data.some(n => n.event === 'NEW_MESSAGE'), 'still in the in-app history');
  await api('PUT', '/me/notification-preferences', { ...tok(parent), body: { muted: [] } });
  assert.equal((await api('DELETE', '/devices/push-token', { ...tok(parent), body: { token: good } })).status, 204);
});

// ================================================ WhatsApp, SMS, webhooks
test('WhatsApp STOP/START keywords, SMS fallback, delivery status and failure fallback (FR-WA-03..06, FR-AUTO-02)', async () => {
  const leaveDecision = async (date, remark) => {
    const l = await api('POST', '/leave-applications', { ...tok(parent), body: { applicantType: 'student', studentId: hamza.id, fromDate: date, toDate: date, leaveType: 'family', reason: 'Family event' } });
    assert.equal(l.status, 201, JSON.stringify(l.data));
    assert.equal((await api('POST', `/leave-applications/${l.data.id}/decision`, { ...tok(ct3a), body: { decision: 'approved', remark } })).status, 200);
    await runJob('dispatch');
    return (await log('LEAVE_DECISION')).find(j => j.guardianName === 'Imran Sheikh' && j.status !== 'queued' && j.attempts?.length);
  };
  const stop = devHook([{ kind: 'inbound', channel: 'whatsapp', from: '+923331234567', text: 'STOP', messageId: `wamid.${uuid()}` }]);
  const r1 = await api('POST', `/webhooks/messaging/dev?t=${tenantId}`, { raw: stop.raw, headers: stop.headers });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.inbound, 1);
  const out = (await api('GET', '/dev/outbox', tok(admin))).data;
  assert.ok(out.some(m => m.event === 'CONSENT_CONFIRMATION' && m.to === '+923331234567'), 'opt-out confirmed to the guardian');

  const viaSms = await leaveDecision('2027-01-12', 'Approved — opted out of WhatsApp');
  assert.ok(viaSms, 'job dispatched');
  assert.deepEqual(viaSms.attempts.map(a => a.channel), ['sms'], 'opted-out guardian gets SMS only');

  const start = devHook([{ kind: 'inbound', channel: 'whatsapp', from: '+923331234567', text: 'شروع', messageId: `wamid.${uuid()}` }]);
  assert.equal((await api('POST', `/webhooks/messaging/dev?t=${tenantId}`, { raw: start.raw, headers: start.headers })).data.inbound, 1);
  const viaWa = (await (async () => { await leaveDecision('2027-01-13', 'Approved — back on WhatsApp'); return (await log('LEAVE_DECISION')).find(j => j.guardianName === 'Imran Sheikh'); })());
  assert.equal(viaWa.attempts[0].channel, 'whatsapp', 'opted-in guardian gets WhatsApp');
  assert.equal(viaWa.attempts.length, 1, 'never both channels for one event');

  // Delivery status only moves forward; a failure triggers SMS at once
  const wamid = viaWa.attempts[0].providerMessageId;
  const del = devHook([{ kind: 'status', providerMessageId: wamid, status: 'delivered', pricingCategory: 'utility', costAmount: 3.25, costCurrency: 'PKR' }]);
  assert.equal((await api('POST', `/webhooks/messaging/dev?t=${tenantId}`, { raw: del.raw, headers: del.headers })).data.statuses, 1);
  const back = devHook([{ kind: 'status', providerMessageId: wamid, status: 'sent' }]);
  assert.equal((await api('POST', `/webhooks/messaging/dev?t=${tenantId}`, { raw: back.raw, headers: back.headers })).data.statuses, 0, 'no going back from delivered');
  const job = (await log('LEAVE_DECISION')).find(j => j.attempts?.some(a => a.providerMessageId === wamid));
  assert.equal(job.attempts[0].status, 'delivered');
  assert.equal(job.attempts[0].pricing, 'utility');

  const third = await (async () => { await leaveDecision('2027-01-14', 'Third'); return (await log('LEAVE_DECISION')).find(j => j.guardianName === 'Imran Sheikh'); })();
  const fail = devHook([{ kind: 'status', providerMessageId: third.attempts[0].providerMessageId, status: 'failed', errorCode: '131026', errorDetail: 'Message undeliverable' }]);
  await api('POST', `/webhooks/messaging/dev?t=${tenantId}`, { raw: fail.raw, headers: fail.headers });
  await runJob('dispatch');
  const fell = (await log('LEAVE_DECISION')).find(j => j.id === third.id);
  assert.deepEqual(fell.attempts.map(a => [a.channel, a.status]), [['whatsapp', 'failed'], ['sms', 'sent']], 'SMS sent once after WhatsApp failed');

  // Forged webhook rejected (FR-API-07)
  const forged = devHook([{ kind: 'inbound', channel: 'whatsapp', from: '+923331234567', text: 'STOP', messageId: 'x' }]);
  assert.equal((await api('POST', `/webhooks/messaging/dev?t=${tenantId}`, { raw: forged.raw, headers: { ...forged.headers, 'x-dev-signature': '0'.repeat(64) } })).status, 401);
});

test('messaging cost report, budget and test send (FR-WA-09, FR-TEN-05, 7.5.3)', async () => {
  const month = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 7);
  const rep = await api('GET', `/admin/messaging/report?month=${month}`, tok(principal));
  assert.equal(rep.status, 200);
  const wa = rep.data.byChannel.find(c => c.channel === 'whatsapp');
  assert.ok(wa && Number(wa.cost) >= 3.25, 'provider-reported cost counted');
  assert.ok(rep.data.rows.some(r => r.event === 'LEAVE_DECISION'));
  assert.equal(rep.data.budget.budget, 15000);
  const b = await api('PUT', '/integrations-settings/messaging', { ...tok(admin), body: { monthlyBudget: 20000 } });
  assert.equal(b.data.budget, 20000);
  const t = await api('POST', '/integrations/sms/test', { ...tok(admin), body: { to: '+923001110001' } });
  assert.equal(t.status, 200);
  assert.equal(t.data.status, 'sent');
  assert.equal((await api('GET', '/admin/messaging/report', tok(ct3a))).status, 403);
});

// =========================================================== online lectures
test('lectures: scheduling scope, timetable clash warning, host double-booking refused (FR-OLL-01)', async () => {
  const subs = (await api('GET', '/subjects', tok(admin))).data;
  const comp = subs.find(s => s.name === 'Computer');
  assert.equal((await api('POST', '/lectures', { ...tok(otherTeacher), body: { sectionId: class3a.id, subjectId: comp.id, title: 'Not my class', startsAt: pkt(120), durationMin: 30 } })).status, 403);
  // A real Class 3-A period, on the same weekday at least two days ahead
  const week = (await api('GET', `/timetable?view=week&sectionId=${class3a.id}`, tok(admin))).data;
  const slot = week.days.flatMap(x => x.slots)[0];
  let d = new Date(Date.now() + 5 * 3600_000 + 86400_000 * 2);
  while (((d.getUTCDay() + 6) % 7) + 1 !== slot.dow) d = new Date(d.getTime() + 86400_000);
  const [hh, mm] = slot.startsAt.split(':').map(Number);
  const mins = hh * 60 + mm + 5;
  const at0810 = `${d.toISOString().slice(0, 10)}T${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  const warn = await api('POST', '/lectures', { ...tok(ct3a), body: { sectionId: class3a.id, subjectId: comp.id, title: 'During school hours', startsAt: at0810, durationMin: 30 } });
  assert.equal(warn.status, 201);
  assert.equal(warn.data.needsConfirmation, true);
  assert.ok(warn.data.warnings.some(w => /overlaps period/.test(w)));
  const forced = await api('POST', '/lectures', { ...tok(ct3a), body: { sectionId: class3a.id, subjectId: comp.id, title: 'During school hours', startsAt: at0810, durationMin: 30, force: true } });
  assert.equal(forced.data.created, 1);
  const clash = await api('POST', '/lectures', { ...tok(ct3a), body: { sectionId: class3a.id, subjectId: comp.id, title: 'Double booked', startsAt: at0810, durationMin: 30, force: true } });
  assert.equal(clash.status, 409);
  assert.equal(clash.data.code, 'LECTURE_CLASH');
  const series = await api('POST', '/lectures', { ...tok(ct3a), body: { sectionId: class3a.id, subjectId: comp.id, title: 'Evening revision', startsAt: pkt(60 * 30), durationMin: 30, repeatWeeks: 2, force: true } });
  assert.equal(series.data.created, 3, 'weekly repeat');
  const cancelNoReason = await api('PATCH', `/lectures/${series.data.ids[0]}`, { ...tok(ct3a), body: { cancel: true } });
  assert.equal(cancelNoReason.status, 422);
  const cancel = await api('PATCH', `/lectures/${series.data.ids[0]}`, { ...tok(ct3a), body: { cancel: true, reason: 'Exam week', scope: 'series' } });
  assert.equal(cancel.data.updated, 3);
  // Guardians see the child's schedule (FR-OLL-09)
  const mine = (await api('GET', `/lectures?studentId=${hamza.id}`, tok(parent))).data;
  assert.ok(mine.some(l => l.title === 'During school hours'));
  assert.ok(mine.every(l => l.sectionLabel === 'Class 3-A'));
});

test('lectures: one-tap single-use join, window, roles, attendance from join/leave, recording, reports (FR-OLL-02..09)', async () => {
  const comp = (await api('GET', '/subjects', tok(admin))).data.find(s => s.name === 'Computer');
  const later = await api('POST', '/lectures', { ...tok(ct3a), body: { sectionId: class3a.id, subjectId: comp.id, title: 'Too early test', startsAt: pkt(90), durationMin: 30, force: true } });
  const early = await api('POST', `/lectures/${later.data.ids[0]}/join`, { ...tok(hamzaStudent), body: {} });
  assert.equal(early.status, 409);
  assert.equal(early.data.code, 'NOT_OPEN_YET');

  // The seeded lecture starting a few minutes after the seed is already open for joining; otherwise schedule one now
  const open = (await api('GET', '/lectures', tok(ct3a))).data.find(l => l.joinable && l.status === 'scheduled' && l.sectionLabel === 'Class 3-A');
  const id = open?.id ?? (await api('POST', '/lectures', { ...tok(ct3a), body: { sectionId: class3a.id, subjectId: comp.id, title: 'Live now', startsAt: pkt(2), durationMin: 20, record: true, force: true } })).data.ids[0];
  assert.ok(id, 'a joinable lecture');
  assert.equal((await api('POST', `/lectures/${id}/join`, { ...tok(parent), body: {} })).status, 403, 'guardians do not join');
  const host = await api('POST', `/lectures/${id}/join`, { ...tok(ct3a), body: {} });
  assert.equal(host.data.role, 'host');
  const j = await api('POST', `/lectures/${id}/join`, { ...tok(hamzaStudent), body: { audioOnly: true } });
  assert.equal(j.status, 200, JSON.stringify(j.data));
  assert.equal(j.data.role, 'student');
  const go1 = await fetch(j.data.joinUrl.replace('http://localhost:5173/api/v1', BASE), { redirect: 'manual' });
  assert.equal(go1.status, 302);
  const room = new URL(go1.headers.get('location'));
  assert.match(room.pathname, new RegExp(`/live/${id}$`));
  assert.equal(room.searchParams.get('audio'), '1', 'audio-only mode passed to the room');
  const go2 = await fetch(j.data.joinUrl.replace('http://localhost:5173/api/v1', BASE), { redirect: 'manual' });
  assert.match(go2.headers.get('location'), /error=/, 'link is single-use');
  const k = { t: room.searchParams.get('t'), u: room.searchParams.get('u'), k: room.searchParams.get('k') };
  const info = await api('GET', `/lecture-room/${id}?t=${k.t}&u=${k.u}&k=${k.k}`);
  assert.equal(info.data.role, 'student');
  assert.equal(info.data.status, 'live', 'host joining starts the lecture');
  assert.equal((await api('POST', `/lecture-room/${id}/presence`, { body: { ...k, event: 'heartbeat' } })).status, 200);
  assert.equal((await api('POST', `/lecture-room/${id}/end`, { body: k })).status, 403, 'only the host ends it');
  const obs = await api('POST', `/lectures/${id}/join`, { ...tok(principal), body: {} });
  assert.equal(obs.data.role, 'observer');
  const ended = await api('POST', `/lectures/${id}/end`, tok(ct3a));
  assert.equal(ended.status, 200, JSON.stringify(ended.data));
  assert.equal(ended.data.status, 'completed');
  const att = (await api('GET', `/lectures/${id}/attendance`, tok(ct3a))).data;
  const me = att.rows.find(r => r.studentName === 'Hamza Sheikh');
  assert.ok(['present', 'partial'].includes(me.attendance), `joined → present/partial, got ${me.attendance}`);
  assert.ok(att.rows.filter(r => r.attendance === 'absent').length >= 5);
  assert.ok(att.observers.some(o => o.role === 'observer'), 'observer visible');
  const other = att.rows.find(r => r.studentName !== 'Hamza Sheikh');
  assert.equal((await api('PATCH', `/lectures/${id}/attendance`, { ...tok(otherTeacher), body: { items: [{ userId: other.userId, attendance: 'present', reason: 'Joined by phone' }] } })).status, 404);
  const adj = await api('PATCH', `/lectures/${id}/attendance`, { ...tok(ct3a), body: { items: [{ userId: other.userId, attendance: 'partial', reason: 'Joined by phone call' }] } });
  assert.equal(adj.data.adjusted, 1);
  assert.equal((await api('GET', `/lectures/${id}/attendance`, tok(ct3a))).data.rows.find(r => r.userId === other.userId).adjustedBy !== null, true);
  const recs = await api('GET', `/lectures/${id}/recordings`, tok(hamzaStudent));
  assert.equal(recs.status, 200);
  const withRec = (await api('GET', `/lectures?status=completed`, tok(hamzaStudent))).data.find(l => l.recordings > 0);
  assert.ok(withRec, 'recordings of completed lectures are available to the section');
  const forParent = (await api('GET', `/lectures?studentId=${hamza.id}`, tok(parent))).data.find(l => l.id === id);
  assert.equal(forParent.myAttendance, me.attendance, 'guardian sees lecture attendance');
  const report = await api('GET', '/lecture-reports', tok(principal));
  assert.equal(report.status, 200);
  assert.ok(report.data.some(r => r.section === 'Class 3-A' && r.held >= 2));
  assert.equal((await api('GET', '/lecture-reports', tok(ct3a))).status, 403);
  assert.equal((await runJob('lectures')).status, 200);
});

// ========================================================== progress reports
test('progress reports: class teacher bulk entry, submit, return, approve; nothing visible before approval (FR-PRG-01..04)', async () => {
  const periods = (await api('GET', '/progress-periods?type=student', tok(ct3a))).data;
  const term = periods.find(p => p.label === '2026-27 Term 1');
  assert.equal((await api('GET', `/progress-periods/${term.id}/sheet?sectionId=${class3a.id}`, tok(otherTeacher))).status, 403);
  const sheet = (await api('GET', `/progress-periods/${term.id}/sheet?sectionId=${class3a.id}`, tok(ct3a))).data;
  assert.ok(sheet.template.skills.length >= 3);
  assert.ok(sheet.students.every(s => s.auto.attendance.days >= 0), 'attendance auto-filled');
  const blank = sheet.students.filter(s => !s.reportId).slice(0, 2);
  assert.equal(blank.length, 2);
  const content = { skills: { reading: 'Good', writing: 'Excellent', numeracy: 'Not a scale value' }, behaviour: { discipline: 'Good' }, comment: 'Steady progress.', strengths: 'Reading aloud' };
  const save = await api('PUT', `/progress-periods/${term.id}/sheet`, { ...tok(ct3a), body: { sectionId: class3a.id, reports: blank.map(s => ({ enrolmentId: s.enrolmentId, content })) } });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  const sheet2 = (await api('GET', `/progress-periods/${term.id}/sheet?sectionId=${class3a.id}`, tok(ct3a))).data;
  const r1 = sheet2.students.find(s => s.enrolmentId === blank[0].enrolmentId);
  assert.equal(r1.content.skills.numeracy, null, 'only scale values are stored');
  // Parent's view excludes anything not approved
  const fam = (await api('GET', `/students/${hamza.id}/progress-reports`, tok(parent))).data;
  assert.ok(fam.reports.every(r => r.status === 'approved'));
  assert.equal((await api('GET', `/progress-reports/${r1.reportId}`, tok(parent))).status, 404);
  const sub = await api('POST', '/progress-reports/submit', { ...tok(ct3a), body: { ids: [r1.reportId, sheet2.students.find(s => s.enrolmentId === blank[1].enrolmentId).reportId] } });
  assert.equal(sub.data.submitted, 2);
  assert.equal((await api('PUT', `/progress-periods/${term.id}/sheet`, { ...tok(ct3a), body: { sectionId: class3a.id, reports: [{ enrolmentId: blank[0].enrolmentId, content }] } })).status, 409, 'submitted is read-only');
  // Reviewer returns one, approves the rest
  assert.equal((await api('POST', '/progress-reports/review', { ...tok(principal), body: { ids: [r1.reportId], action: 'return' } })).status, 422, 'comment required');
  assert.equal((await api('POST', '/progress-reports/review', { ...tok(principal), body: { ids: [r1.reportId], action: 'return', comment: 'Please add subject remarks.' } })).data.reviewed, 1);
  const returned = (await api('GET', `/progress-reports/${r1.reportId}`, tok(ct3a))).data;
  assert.equal(returned.status, 'returned');
  assert.equal(returned.reviewComment, 'Please add subject remarks.');
  await api('PUT', `/progress-periods/${term.id}/sheet`, { ...tok(ct3a), body: { sectionId: class3a.id, reports: [{ enrolmentId: blank[0].enrolmentId, content: { ...content, subjects: [{ subjectId: uuid(), subject: 'English', remark: 'Good reader' }] } }] } });
  await api('POST', '/progress-reports/submit', { ...tok(ct3a), body: { ids: [r1.reportId] } });
  const pending = (await api('GET', `/progress-reports?periodId=${term.id}&status=submitted`, tok(principal))).data;
  assert.ok(pending.length >= 3);
  const ap = await api('POST', '/progress-reports/review', { ...tok(principal), body: { ids: pending.map(p => p.id), action: 'approve' } });
  assert.equal(ap.data.reviewed, pending.length);
  assert.equal((await api('POST', '/progress-reports/review', { ...tok(ct3a), body: { ids: [r1.reportId], action: 'approve' } })).status, 403);
  const tr = (await api('GET', `/progress-periods/${term.id}/tracker`, tok(principal))).data;
  const row = tr.rows.find(r => r.label === 'Class 3-A');
  assert.ok(row.approved >= pending.length + 1);
});

test('progress reports: locked after approval, correction as new version, history/trend, PDF (FR-PRG-05/06)', async () => {
  const fam = (await api('GET', `/students/${hamza.id}/progress-reports`, tok(parent))).data;
  assert.ok(fam.reports.length >= 2);
  assert.equal(fam.trend.length, fam.reports.length);
  assert.ok(fam.trend.every(t => t.average === null || (t.average >= 1 && t.average <= 4)));
  const term = fam.reports.find(r => r.periodLabel === '2026-27 Term 1');
  assert.equal(term.reviewComment, undefined);
  const periods = (await api('GET', '/progress-periods?type=student', tok(ct3a))).data;
  const tp = periods.find(p => p.label === '2026-27 Term 1');
  assert.equal((await api('PUT', `/progress-periods/${tp.id}/sheet`, { ...tok(ct3a), body: { sectionId: class3a.id, reports: [{ enrolmentId: term.enrolmentId, content: {} }] } })).status, 409, 'approved is locked');
  assert.equal((await api('POST', `/progress-reports/${term.id}/correct`, { ...tok(principal), body: { content: term.content, reason: 'x' } })).status, 422);
  const cor = await api('POST', `/progress-reports/${term.id}/correct`, { ...tok(principal), body: { content: { ...term.content, comment: 'Corrected: excellent improvement in reading.' }, reason: 'Comment updated after parent meeting' } });
  assert.equal(cor.status, 200, JSON.stringify(cor.data));
  assert.equal(cor.data.version, 2);
  const v2 = (await api('GET', `/progress-reports/${term.id}`, tok(parent))).data;
  assert.equal(v2.version, 2);
  assert.equal(v2.content.comment, 'Corrected: excellent improvement in reading.');
  assert.equal(v2.correctionReason, 'Comment updated after parent meeting');
  assert.ok(v2.history.length >= 2, 'previous versions kept');
  assert.ok((await log('PROGRESS_REPORT_PUBLISHED')).some(j => j.guardianName === 'Imran Sheikh'), 'guardian re-notified');
  assert.ok(await pdfOk(`/progress-reports/${term.id}/pdf`, parent));
  const own = (await api('GET', `/students/${hamza.id}/progress-reports`, tok(hamzaStudent))).data;
  assert.ok(own.reports.some(r => r.id === term.id), 'student sees own approved report');
});

test('teacher work reports: auto-filled from planners/timetable, visible to Admin/Principal only (FR-PRG-01b/04)', async () => {
  const p = (await api('GET', '/progress-periods?type=teacher_work', tok(otherTeacher))).data.find(x => x.label === 'November 2026');
  const mine = (await api('GET', `/progress-periods/${p.id}/work-report`, tok(otherTeacher))).data;
  assert.equal(mine.report, null);
  assert.ok(mine.auto.classes.scheduled > 0, 'classes scheduled from the timetable');
  const s = await api('PUT', `/progress-periods/${p.id}/work-report`, { ...tok(otherTeacher), body: { fields: { syllabus: 'Units 1–3 covered', issues: 'None' } } });
  assert.equal(s.status, 200);
  assert.equal((await api('POST', '/progress-reports/submit', { ...tok(otherTeacher), body: { ids: [s.data.id] } })).data.submitted, 1);
  const list = (await api('GET', `/progress-reports?periodId=${p.id}&type=teacher_work`, tok(principal))).data;
  assert.ok(list.length >= 2);
  const ap = await api('POST', '/progress-reports/review', { ...tok(principal), body: { ids: [s.data.id], action: 'approve' } });
  assert.equal(ap.data.reviewed, 1);
  assert.equal((await api('PUT', `/progress-periods/${p.id}/work-report`, { ...tok(otherTeacher), body: { fields: { syllabus: 'Changed' } } })).status, 409);
  assert.equal((await api('GET', `/progress-reports/${s.data.id}`, tok(parent))).status, 404, 'not visible to families');
  assert.equal((await api('GET', `/progress-reports/${s.data.id}`, tok(ct3a))).status, 404, 'not visible to other teachers');
  assert.ok(await pdfOk(`/progress-reports/${s.data.id}/pdf`, principal));
  const bad = await api('PUT', '/progress-templates/STUDENT_TERM', { ...tok(admin), body: { name: 'Broken', reportType: 'student', config: { skills: [] } } });
  assert.equal(bad.status, 422);
  assert.equal((await runJob('progress_reminders')).status, 200);
});

// ======================================================= payments + offline sync
test('payment hardening job and offline attendance sync with conflict flag (Phase 4, FR-ATT-12)', async () => {
  const v = await runJob('payments_verify');
  assert.equal(v.status, 200);
  assert.ok(v.data.payments, 'pending payments checked');
  // Offline sync: a second device submits after the sheet was already submitted → conflict, not overwrite
  const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
  const sheet = await api('GET', `/sections/${class3a.id}/attendance/${today}`, tok(ct3a));
  if (!sheet.data.workingDay || sheet.data.holiday) return;   // weekend/holiday: nothing to mark
  const first = await api('PUT', `/sections/${class3a.id}/attendance/${today}`, { ...tok(ct3a), body: { mode: 'all_present_except', records: [], source: 'app' } });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const stale = await api('PUT', `/sections/${class3a.id}/attendance/${today}`, { ...tok(ct3a), body: {
    mode: 'all_present_except', records: [{ enrolmentId: sheet.data.rows[0].enrolmentId, status: 'absent' }], source: 'offline_sync', clientMarkedAt: new Date(Date.now() - 600_000).toISOString(), baseSubmitted: false } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'SYNC_CONFLICT');
});
