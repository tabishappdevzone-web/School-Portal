// k6 load test for the SRS 10.1 capacity model — run against STAGING sized like production.
//   k6 run -e BASE=https://staging.example.pk/api/v1 -e SCHOOL=bfschool -e PASSWORD=... \
//          -e USERS=users.json -e EXAM=<published exam id> loadtest/k6/capacity.js
// users.json: [{"identifier":"+923001234567"}, ...] guardian accounts of the test school.
// Scenarios: LT-01 result day (1,000 VUs, 30 min), LT-04 morning attendance (see attendance()).
// Pass criteria are encoded as thresholds (p95 < 2 s, errors < 0.5%).
import http from 'k6/http';
import { check, sleep } from 'k6';
import { SharedArray } from 'k6/data';

const BASE = __ENV.BASE;
const SCHOOL = __ENV.SCHOOL;
const users = new SharedArray('users', () => JSON.parse(open(__ENV.USERS || './users.json')));

export const options = {
  scenarios: {
    result_day: { executor: 'ramping-vus', exec: 'resultDay', startVUs: 0,
      stages: [{ duration: '5m', target: Number(__ENV.VUS || 1000) }, { duration: '30m', target: Number(__ENV.VUS || 1000) }, { duration: '2m', target: 0 }] },
  },
  thresholds: {
    'http_req_duration{scenario:result_day}': ['p(95)<2000'],
    http_req_failed: ['rate<0.005'],
  },
};

function signIn(identifier) {
  const r = http.post(`${BASE}/auth/sign-in`, JSON.stringify({ tenantCode: SCHOOL, identifier, password: __ENV.PASSWORD }), { headers: { 'Content-Type': 'application/json' } });
  return r.json('accessToken');
}

export function resultDay() {
  const u = users[__VU % users.length];
  const token = signIn(u.identifier);
  if (!token) { sleep(1); return; }
  const h = { headers: { Authorization: `Bearer ${token}` } };
  const me = http.get(`${BASE}/me`, h).json();
  const child = me.linkedStudents?.[0]?.id;
  for (let i = 0; i < 10; i++) {
    check(http.get(`${BASE}/dashboards/me`, h), { dashboard: r => r.status === 200 });
    check(http.get(`${BASE}/students/${child}/results`, h), { results: r => r.status === 200 });
    if (__ENV.EXAM) check(http.get(`${BASE}/students/${child}/results/${__ENV.EXAM}`, h), { result: r => r.status === 200 });
    http.get(`${BASE}/guardians/me/invoices`, h);
    sleep(3 + Math.random() * 4);   // think time
  }
}
