// Shared helpers for backup.mjs / restore.mjs.
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { env } from './lib.mjs';

/** Backup encryption key: BACKUP_KEY (base64, 32 bytes). Development falls back to a key derived from ENCRYPTION_KEY. */
export function backupKey() {
  if (env.BACKUP_KEY) {
    const k = Buffer.from(env.BACKUP_KEY, 'base64');
    if (k.length !== 32) throw new Error('BACKUP_KEY must be 32 bytes, base64-encoded');
    return k;
  }
  if (env.NODE_ENV === 'production') throw new Error('Set BACKUP_KEY in production (keep it outside the backup location).');
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(env.ENCRYPTION_KEY, 'base64'), Buffer.from('school-portal'), Buffer.from('backup-v1'), 32));
}

export function encryptStream(key, iv) {
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  return { stream: c, tag: () => c.getAuthTag() };
}
export function decryptStream(key, iv, tag) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return d;
}

/**
 * Order-independent checksum of COPY text rows (sum of per-row SHA-256 prefixes mod 2^64),
 * so a restored table can be verified even if its physical row order differs.
 */
export function lineChecksum() {
  let rows = 0, acc = 0n, rest = '';
  const MOD = 1n << 64n;
  const add = line => { rows++; acc = (acc + BigInt('0x' + crypto.createHash('sha256').update(line).digest('hex').slice(0, 16))) % MOD; };
  const stream = new Transform({
    transform(chunk, _e, cb) {
      const text = rest + chunk.toString('utf8');
      const lines = text.split('\n');
      rest = lines.pop();
      for (const l of lines) add(l);
      cb(null, chunk);
    },
    flush(cb) { if (rest) add(rest); cb(); },
  });
  return { stream, rows: () => rows, value: () => acc.toString(16).padStart(16, '0') };
}
