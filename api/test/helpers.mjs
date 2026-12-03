// Test helpers: talk to a running API (npm run dev) seeded with demo data (npm run db:reset).
import crypto from 'node:crypto';

export const BASE = process.env.API_URL || 'http://localhost:3000/api/v1';
export const PASSWORD = 'Portal@2026';

export async function api(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

/** Signs in with password; completes the SMS second factor automatically using the dev code. */
export async function signIn(tenantCode, identifier, password = PASSWORD) {
  const r = await api('POST', '/auth/sign-in', { body: { tenantCode, identifier, password } });
  if (r.status !== 200) throw new Error(`sign-in ${identifier} failed: ${r.status} ${JSON.stringify(r.data)}`);
  if (r.data.challengeId) {
    const m = await api('POST', '/auth/mfa/verify', { body: { tenantCode, challengeId: r.data.challengeId, code: r.data.devCode } });
    if (m.status !== 200) throw new Error(`mfa ${identifier} failed: ${m.status} ${JSON.stringify(m.data)}`);
    return m.data;
  }
  return r.data;
}

export const uuid = () => crypto.randomUUID();

// Smallest valid PNG (1×1)
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082', 'hex');
