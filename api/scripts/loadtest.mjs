// Load-test harness for the capacity model scenarios (SRS 10.1). This Node version runs
// against any environment for a quick check; the formal staging runs use the k6 scripts in
// /loadtest (same scenarios, more virtual users). It WRITES data (attendance, payments) —
// never point it at production.
//   node scripts/loadtest.mjs [--users 50] [--seconds 60] [--only result,attendance,payments,pdf]
import pg from 'pg';
import crypto from 'node:crypto';
import { env } from './lib.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = env.LOADTEST_URL || 'http://localhost:3000/api/v1';
const USERS = Number(arg('users', 50)), SECONDS = Number(arg('seconds', 60));
const ONLY = arg('only', 'result,attendance,payments,pdf').split(',');
const PASSWORD = env.LOADTEST_PASSWORD || 'Portal@2026';
const TENANT = env.LOADTEST_SCHOOL || 'bfschool';

const db = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL });
await db.connect();

async function call(method, path, token, body, extra = {}) {
  const t0 = performance.now();
  try {
    const r = await fetch(BASE + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...extra }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, ms: performance.now() - t0, data: text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null };
  } catch (e) { return { status: 0, ms: performance.now() - t0, data: null }; }
}
async function signIn(identifier) {
  const r = await call('POST', '/auth/sign-in', null, { tenantCode: TENANT, identifier, password: PASSWORD });
  if (r.data?.challengeId) return (await call('POST', '/auth/mfa/verify', null, { tenantCode: TENANT, challengeId: r.data.challengeId, code: r.data.devCode })).data;
  return r.data;
}
const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const summary = (name, lat, errors, extra = {}) => {
  const out = { scenario: name, requests: lat.length, errors, errorRate: lat.length ? +((errors / lat.length) * 100).toFixed(2) : 0,
    p50ms: Math.round(pct(lat, 50)), p95ms: Math.round(pct(lat, 95)), p99ms: Math.round(pct(lat, 99)), ...extra };
  console.log(JSON.stringify(out));
  return out;
};
const results = [];

// LT-01 Result day: guardians open dashboards and results
if (ONLY.includes('result')) {
  const parents = (await db.query(`SELECT COALESCE(u.email, u.mobile) AS id FROM portal.app_user u JOIN portal.user_role ur ON ur.user_id = u.id JOIN portal.role r ON r.id = ur.role_id
                                    JOIN portal.tenant t ON t.id = u.tenant_id WHERE t.code = $1 AND r.code = 'parent' AND u.status = 'active' AND u.password_hash IS NOT NULL`, [TENANT])).rows.map(r => r.id);
  const exam = (await db.query(`SELECT e.id FROM portal.exam e JOIN portal.tenant t ON t.id = e.tenant_id WHERE t.code = $1 AND e.status = 'published' ORDER BY e.published_at DESC LIMIT 1`, [TENANT])).rows[0]?.id;
  console.log(`LT-01 result day: ${USERS} virtual guardians for ${SECONDS}s (${parents.length} accounts)…`);
  const sessions = [];
  for (let i = 0; i < USERS; i++) {
    const s = await signIn(parents[i % parents.length]);
    if (!s?.accessToken) continue;
    const me = await call('GET', '/me', s.accessToken);
    sessions.push({ token: s.accessToken, child: me.data?.linkedStudents?.[0]?.id });
  }
  const lat = []; let errors = 0;
  const end = Date.now() + SECONDS * 1000;
  await Promise.all(sessions.map(async s => {
    while (Date.now() < end) {
      for (const path of ['/dashboards/me', `/students/${s.child}/results`, ...(exam ? [`/students/${s.child}/results/${exam}`] : []), '/notifications?limit=15', '/guardians/me/invoices']) {
        const r = await call('GET', path, s.token);
        lat.push(r.ms); if (r.status >= 500 || r.status === 0) errors++;
      }
    }
  }));
  results.push(summary('LT-01 result day', lat, errors, { virtualUsers: sessions.length, seconds: SECONDS, rps: Math.round(lat.length / SECONDS) }));
}

// LT-04 Morning attendance: every section submitted at once
if (ONLY.includes('attendance')) {
  const admin = await signIn(env.LOADTEST_ADMIN || 'admin@brightfuture.edu.pk');
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const sections = (await call('GET', '/sections', admin.accessToken)).data ?? [];
  console.log(`LT-04 morning attendance: ${sections.length} sections submitting together…`);
  const sheets = await Promise.all(sections.map(s => call('GET', `/sections/${s.id}/attendance/${today}`, admin.accessToken)));
  const t0 = performance.now();
  const subs = await Promise.all(sections.map((s, i) => {
    const rows = (sheets[i].data?.rows ?? []).filter(r => !r.onLeave);
    if (!sheets[i].data?.workingDay || sheets[i].data?.holiday) return Promise.resolve({ status: 204, ms: 0 });
    return call('PUT', `/sections/${s.id}/attendance/${today}`, admin.accessToken, { mode: 'list', records: rows.map((r, j) => ({ enrolmentId: r.enrolmentId, status: j % 12 === 5 ? 'absent' : 'present' })) });
  }));
  const wall = performance.now() - t0;
  const lat = subs.filter(s => s.status !== 204).map(s => s.ms);
  results.push(summary('LT-04 morning attendance', lat, subs.filter(s => s.status >= 400 || s.status === 0).length, { sections: lat.length, wallMs: Math.round(wall),
    statuses: [...new Set(subs.map(s => s.status))] }));
}

// LT-03 Fee due date: concurrent online payments with duplicate provider callbacks
if (ONLY.includes('payments')) {
  const open = (await db.query(`SELECT i.id AS invoice, COALESCE(u.email, u.mobile) AS who FROM portal.invoice i JOIN portal.invoice_balance b ON b.invoice_id = i.id
      JOIN portal.enrolment e ON e.id = i.enrolment_id JOIN portal.student_guardian sg ON sg.student_id = e.student_id AND sg.access_status = 'active'
      JOIN portal.guardian g ON g.id = sg.guardian_id JOIN portal.app_user u ON u.id = g.user_id AND u.status = 'active' AND u.password_hash IS NOT NULL
      JOIN portal.tenant t ON t.id = i.tenant_id WHERE t.code = $1 AND b.billed - b.paid - b.adjusted > 0 AND i.status IN ('issued','overdue','partially_paid')
        AND NOT EXISTS (SELECT 1 FROM portal.payment_transaction p WHERE p.status = 'pending' AND p.intent @> jsonb_build_array(jsonb_build_object('invoiceId', i.id)))
      LIMIT $2`, [TENANT, Math.min(USERS, 40)])).rows;
  console.log(`LT-03 payments: ${open.length} concurrent checkouts, each confirmed twice…`);
  const lat = []; let errors = 0;
  const txs = await Promise.all(open.map(async o => {
    const s = await signIn(o.who);
    const co = await call('POST', '/payments/checkout', s.accessToken, { invoiceIds: [o.invoice], returnUrl: `${env.PUBLIC_WEB_URL || 'http://localhost:5173'}/fees/payment` }, { 'Idempotency-Key': crypto.randomUUID() });
    lat.push(co.ms); if (co.status !== 201) { errors++; if (errors <= 2) console.log("  checkout", co.status, JSON.stringify(co.data).slice(0, 200)); return null; }
    const u = new URL(co.data.checkoutUrl);
    const body = { t: u.searchParams.get('t'), s: u.searchParams.get('s'), outcome: 'succeeded', method: 'card' };
    const [a, b] = await Promise.all([call('POST', `/payments/sandbox/${co.data.transactionId}/complete`, null, body), call('POST', `/payments/sandbox/${co.data.transactionId}/complete`, null, body)]);
    lat.push(a.ms, b.ms); if (a.status >= 500 || b.status >= 500) errors++;
    return co.data.transactionId;
  }));
  const ids = txs.filter(Boolean);
  const dup = ids.length ? (await db.query(`SELECT count(*)::int AS n FROM (SELECT transaction_id, enrolment_id FROM portal.receipt WHERE transaction_id = ANY($1) GROUP BY 1, 2 HAVING count(*) > 1) x`, [ids])).rows[0].n : 0;
  const paid = ids.length ? (await db.query(`SELECT count(*)::int AS n FROM portal.payment_transaction WHERE id = ANY($1) AND status = 'succeeded'`, [ids])).rows[0].n : 0;
  results.push(summary('LT-03 fee payments', lat, errors, { payments: ids.length, succeeded: paid, duplicateReceipts: dup }));
}

// LT-05 Report cards: section PDFs for the latest published exam
if (ONLY.includes('pdf')) {
  const admin = await signIn(env.LOADTEST_ADMIN || 'admin@brightfuture.edu.pk');
  const ex = (await db.query(`SELECT e.id, (SELECT count(*) FROM portal.result r WHERE r.exam_id = e.id AND r.status = 'published')::int AS n FROM portal.exam e JOIN portal.tenant t ON t.id = e.tenant_id
                               WHERE t.code = $1 AND e.status = 'published' ORDER BY e.published_at DESC LIMIT 1`, [TENANT])).rows[0];
  const sections = (await db.query(`SELECT DISTINCT es.section_id AS id FROM portal.exam_subject es WHERE es.exam_id = $1`, [ex.id])).rows;
  console.log(`LT-05 report cards: ${ex.n} students in ${sections.length} section PDFs…`);
  const t0 = performance.now();
  const r = await Promise.all(sections.map(s => call('GET', `/exams/${ex.id}/report-cards.pdf?sectionId=${s.id}`, admin.accessToken)));
  const wall = performance.now() - t0;
  const perStudent = wall / Math.max(1, ex.n);
  results.push(summary('LT-05 report cards', r.map(x => x.ms), r.filter(x => x.status !== 200).length, { students: ex.n, wallMs: Math.round(wall),
    msPerStudent: +perStudent.toFixed(1), projected2000Minutes: +((perStudent * 2000) / 60000).toFixed(1) }));
}

await db.end();
console.log('\nSUMMARY ' + JSON.stringify(results));
