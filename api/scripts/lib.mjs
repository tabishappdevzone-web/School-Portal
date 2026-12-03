// Shared helpers for the database scripts (dev-db, migrate, seed).
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

export const apiDir = join(dirname(fileURLToPath(import.meta.url)), '..');

const envFile = existsSync(join(apiDir, '.env')) ? join(apiDir, '.env') : join(apiDir, '.env.example');
dotenv.config({ path: envFile });

export const env = process.env;

export function readSql(name) {
  return readFileSync(join(apiDir, 'db', 'migrations', name), 'utf8');
}

// Must match src/common/crypto.ts: 0xEE | keyVersion | iv(12) | tag(16) | ciphertext
const encKey = () => Buffer.from(env.ENCRYPTION_KEY, 'base64');
export const keyVersion = () => Number(env.ENCRYPTION_KEY_VERSION || 1);
export function encrypt(text) {
  if (text == null || text === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const enc = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([0xee, keyVersion()]), iv, cipher.getAuthTag(), enc]);
}
/** All keys that can still decrypt data: { version: Buffer } */
export function allKeys() {
  const keys = { [keyVersion()]: encKey() };
  for (const part of (env.ENCRYPTION_KEYS_OLD || '').split(',').map(x => x.trim()).filter(Boolean)) {
    keys[Number(part.split(':')[0])] = Buffer.from(part.slice(part.indexOf(':') + 1), 'base64');
  }
  return keys;
}
function openWith(buf, key, offset) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(offset, offset + 12));
  d.setAuthTag(buf.subarray(offset + 12, offset + 28));
  return Buffer.concat([d.update(buf.subarray(offset + 28)), d.final()]).toString('utf8');
}
/** Returns { text, version } or null when the value is not readable with the configured keys. */
export function decryptAny(buf) {
  const keys = allKeys();
  if (buf[0] === 0xee && buf.length >= 30 && keys[buf[1]]) { try { return { text: openWith(buf, keys[buf[1]], 2), version: buf[1] }; } catch { /* legacy */ } }
  if (keys[1]) { try { return { text: openWith(buf, keys[1], 0), version: 1 }; } catch { /* not ours */ } }
  return null;
}
export function searchHash(text) {
  if (text == null || text === '') return null;
  return crypto.createHmac('sha256', env.HASH_KEY).update(String(text).replace(/\D/g, '')).digest('hex');
}
