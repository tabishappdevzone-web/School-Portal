// Re-encrypts every encrypted value with the current key (NFR-SEC-10: rotate at least yearly).
//   1. Generate a key:   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
//   2. Set ENCRYPTION_KEY=<new>, ENCRYPTION_KEY_VERSION=<old version + 1>, ENCRYPTION_KEYS_OLD=<old version>:<old key>
//   3. Restart the API (it reads both), then run:  node scripts/rotate-keys.mjs [--dry-run]
//   4. When it reports 0 values left on old keys, remove the old key from ENCRYPTION_KEYS_OLD.
import pg from 'pg';
import { env, encrypt, decryptAny, keyVersion } from './lib.mjs';

const dry = process.argv.includes('--dry-run');
const c = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL });
await c.connect();
const cols = (await c.query(`SELECT table_name, column_name FROM information_schema.columns
                              WHERE table_schema = 'portal' AND data_type = 'bytea' ORDER BY 1, 2`)).rows;
let rotated = 0, current = 0, unreadable = 0;
for (const { table_name: t, column_name: col } of cols) {
  const rows = (await c.query(`SELECT ctid::text AS ctid, "${col}" AS v FROM portal."${t}" WHERE "${col}" IS NOT NULL`)).rows;
  for (const r of rows) {
    const d = decryptAny(r.v);
    if (!d) { unreadable++; continue; }
    if (d.version === keyVersion() && r.v[0] === 0xee) { current++; continue; }
    if (!dry) await c.query(`UPDATE portal."${t}" SET "${col}" = $1 WHERE ctid = $2::tid`, [encrypt(d.text), r.ctid]);
    rotated++;
  }
}
await c.end();
console.log(`${dry ? '[dry run] ' : ''}${rotated} value(s) ${dry ? 'would be' : ''} re-encrypted with key v${keyVersion()}; ${current} already current; ${unreadable} not readable with the configured keys.`);
if (unreadable) process.exitCode = 2;
