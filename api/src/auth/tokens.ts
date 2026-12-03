import jwt from 'jsonwebtoken';
import { config } from '../config';
import { Errors } from '../common/errors';

export interface AccessClaims {
  sub: string;      // user id
  tid: string;      // tenant id
  role: string;     // active role code
  sid: string;      // device session id
  cmp?: string | null;
}

export function signAccess(c: AccessClaims): string {
  return jwt.sign({ ...c, typ: 'access' }, config.jwtSecret, { algorithm: 'HS256', expiresIn: config.accessTokenSeconds });
}

export function verifyAccess(token: string): AccessClaims {
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as any;
    if (p.typ !== 'access') throw new Error('wrong token type');
    return p;
  } catch {
    throw Errors.unauthenticated();
  }
}

/** Short-lived signed tokens for flows without a session (admission OTP, upload tickets, downloads). */
export function signPurpose(payload: Record<string, unknown>, purpose: string, seconds: number): string {
  return jwt.sign({ ...payload, typ: purpose }, config.jwtSecret, { algorithm: 'HS256', expiresIn: seconds });
}
export function verifyPurpose<T = any>(token: unknown, purpose: string): T {
  if (typeof token !== 'string' || !token) throw Errors.unauthenticated('A valid verification token is required.');
  try {
    const p = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as any;
    if (p.typ !== purpose) throw new Error('wrong token type');
    return p as T;
  } catch {
    throw Errors.unauthenticated('The verification token is invalid or has expired.');
  }
}
