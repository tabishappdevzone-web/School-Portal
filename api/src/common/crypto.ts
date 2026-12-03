import crypto from 'node:crypto';
import { config } from '../config';

// Restricted fields (CNIC, B-form, medical notes) and provider secrets: AES-256-GCM.
// Stored as bytea = 0xEE | keyVersion(1) | iv(12) | tag(16) | ciphertext. Values written
// before key versioning (iv | tag | ciphertext) are read with key version 1.
// Rotation (NFR-SEC-10): set a new ENCRYPTION_KEY + ENCRYPTION_KEY_VERSION, keep the old
// key in ENCRYPTION_KEYS_OLD, then run `node scripts/rotate-keys.mjs`.
const MAGIC = 0xee;
function keyFor(version: number): Buffer | null {
  if (version === config.encryptionKeyVersion) return config.encryptionKey;
  return config.oldEncryptionKeys[version] ?? (version === 1 && config.encryptionKeyVersion === 1 ? config.encryptionKey : null);
}

export function encrypt(text: string | null | undefined): Buffer | null {
  if (text == null || text === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', config.encryptionKey, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([MAGIC, config.encryptionKeyVersion]), iv, cipher.getAuthTag(), enc]);
}

function open(buf: Buffer, key: Buffer, offset: number): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(offset, offset + 12));
  decipher.setAuthTag(buf.subarray(offset + 12, offset + 28));
  return Buffer.concat([decipher.update(buf.subarray(offset + 28)), decipher.final()]).toString('utf8');
}

export function decrypt(buf: Buffer | null | undefined): string | null {
  if (!buf) return null;
  if (buf[0] === MAGIC && buf.length >= 30) {
    const key = keyFor(buf[1]);
    if (key) { try { return open(buf, key, 2); } catch { /* legacy value that happens to start with 0xEE */ } }
  }
  const legacy = keyFor(1);
  if (!legacy) throw new Error('No key available for legacy encrypted value');
  return open(buf, legacy, 0);
}

/** Key version of a stored value (for the rotation script). */
export const keyVersionOf = (buf: Buffer) => (buf[0] === MAGIC && buf.length >= 30 ? buf[1] : 1);

// Searchable hash for Restricted identifiers (digits only, keyed HMAC).
export function searchHash(text: string | null | undefined): string | null {
  if (!text) return null;
  return crypto.createHmac('sha256', config.hashKey).update(text.replace(/\D/g, '')).digest('hex');
}

export const sha256 = (s: string | Buffer) => crypto.createHash('sha256').update(s).digest('hex');
export const hmac = (s: string) => crypto.createHmac('sha256', config.hashKey).update(s).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const randomDigits = (n = 6) => String(crypto.randomInt(0, 10 ** n)).padStart(n, '0');

// "*****-*******-3" style masking for Restricted identifiers
export function maskId(v: string | null): string | null {
  if (!v) return null;
  return v.replace(/\d(?=.*\d)/g, '*');
}

// ---- TOTP (RFC 6238; SHA-1, 30 s, 6 digits) for authenticator-app MFA ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) continue;
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(code % 1_000_000).padStart(6, '0');
}
export function totpVerify(secret: Buffer, code: string, window = 1): boolean {
  const step = Math.floor(Date.now() / 30000);
  for (let w = -window; w <= window; w++) {
    const expected = hotp(secret, step + w);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(code.padStart(6, '0').slice(0, 6)))) return true;
  }
  return false;
}
export const totpNow = (secret: Buffer) => hotp(secret, Math.floor(Date.now() / 30000));
