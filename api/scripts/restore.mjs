// Restores a backup made by backup.mjs and verifies it (NFR-AVL-03, NFR-DR-01, AC-16).
//   node scripts/restore.mjs --test [backupDir]        restore into a scratch database, verify, record the result (twice a year minimum)
//   node scripts/restore.mjs --target <db> --force [backupDir]
//                                                      real restore into <db> (stop the API and worker first)
// Without backupDir the newest backup in BACKUP_DIR is used. Verification compares every
// table's row count and order-independent checksum, and every file's SHA-256, with the manifest.
import pg from 'pg';
import copyStreams from 'pg-copy-streams';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import { apiDir, env, readSql } from './lib.mjs';
import { backupKey, decryptStream, lineChecksum } from './backup-lib.mjs';

const args = process.argv.slice(2);
const test = args.includes('--test');
const targetArg = args[args.indexOf('--target') + 1];
const backupRoot = join(apiDir, env.BACKUP_DIR || 'backups');
const explicit = args.find(a => !a.startsWith('--') && a !== targetArg);
const dir = explicit ?? join(backupRoot, (await readdir(backupRoot)).filter(d => /^\d{4}-/.test(d)).sort().pop() ?? '');
if (!test && !(targetArg && args.includes('--force'))) { console.error('Use --test, or --target <database> --force for a real restore.'); process.exit(1); }
const target = test ? `${new URL(env.DATABASE_ADMIN_URL).pathname.slice(1)}_restore_test` : targetArg;
const storageTarget = test ? join(backupRoot, '_restore_test_storage') : join(apiDir, env.STORAGE_DIR || 'storage');

const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
const key = backupKey();
const started = Date.now();
const adminUrl = new URL(env.DATABASE_ADMIN_URL);
const withDb = db => { const u = new URL(adminUrl); u.pathname = '/' + db; return u.toString(); };
const source = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL });
await source.connect();
const runId = test ? (await source.query(`INSERT INTO portal.backup_run (kind, location) VALUES ('restore_test', $1) RETURNING id`, [dir])).rows[0].id : null;

const problems = [];
let db = null;
try {
  // 1. Fresh database with the same schema version
  const maint = new pg.Client({ connectionString: withDb('postgres') });
  await maint.connect();
  await maint.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [target]);
  await maint.query(`DROP DATABASE IF EXISTS "${target}"`);
  await maint.query(`CREATE DATABASE "${target}" ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
  await maint.end();
  db = new pg.Client({ connectionString: withDb(target) });
  await db.connect();
  for (const m of manifest.migrations) await db.query(readSql(m));
  await db.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  // 2. Load data exactly as backed up (constraints and triggers deferred by replication role)
  await db.query('BEGIN');
  await db.query(`SET LOCAL session_replication_role = replica`);
  const tables = manifest.tables.map(t => t.table);
  await db.query(`TRUNCATE ${tables.join(', ')} CASCADE`);
  for (const t of manifest.tables) {
    await pipeline(createReadStream(join(dir, 'tables', `${t.table}.copy.gz.enc`)), decryptStream(key, Buffer.from(t.iv, 'base64'), Buffer.from(t.tag, 'base64')),
      zlib.createGunzip(), db.query(copyStreams.from(`COPY ${t.table} FROM STDIN`)));
  }
  // Identity / serial sequences continue after the restored rows
  const seqs = (await db.query(`SELECT s.relname AS seq, t.relname AS tbl, a.attname AS col, n.nspname AS sch FROM pg_class s
      JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a','i') JOIN pg_class t ON t.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid JOIN pg_namespace n ON n.oid = s.relnamespace WHERE s.relkind = 'S'`)).rows;
  for (const s of seqs) await db.query(`SELECT setval('"${s.sch}"."${s.seq}"', COALESCE((SELECT max("${s.col}") FROM "${s.sch}"."${s.tbl}"), 0) + 1, false)`);
  await db.query('COMMIT');
  // 3. Verify every table against the manifest
  for (const t of manifest.tables) {
    const sum = lineChecksum();
    await pipeline(db.query(copyStreams.to(`COPY ${t.table} TO STDOUT`)), sum.stream, new Writable({ write(_c, _e, cb) { cb(); } }));
    if (sum.rows() !== t.rows || sum.value() !== t.checksum) problems.push(`${t.table}: rows ${sum.rows()}/${t.rows}, checksum ${sum.value() === t.checksum ? 'ok' : 'MISMATCH'}`);
  }
  await db.end(); db = null;
  // 4. Files
  if (test) await rm(storageTarget, { recursive: true, force: true });
  for (const f of manifest.files) {
    const enc = await readFile(join(dir, 'files', f.stored));
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'base64'));
    d.setAuthTag(Buffer.from(f.tag, 'base64'));
    const data = zlib.gunzipSync(Buffer.concat([d.update(enc), d.final()]));
    if (crypto.createHash('sha256').update(data).digest('hex') !== f.sha256) problems.push(`file ${f.path}: checksum mismatch`);
    await mkdir(dirname(join(storageTarget, f.path)), { recursive: true });
    await writeFile(join(storageTarget, f.path), data);
  }
} catch (e) {
  problems.push(`restore failed: ${e.message}`);
  if (db) { await db.query('ROLLBACK').catch(() => {}); await db.end().catch(() => {}); }
}
const seconds = Math.round((Date.now() - started) / 1000);
const backupAgeMin = Math.round((Date.now() - new Date(manifest.createdAt).getTime()) / 60000);
const ok = problems.length === 0;
if (runId) await source.query(`UPDATE portal.backup_run SET status = $2, finished_at = now(), detail = $3 WHERE id = $1`,
  [runId, ok ? 'ok' : 'failed', JSON.stringify({ target, seconds, tables: manifest.tables.length, rows: manifest.tables.reduce((n, t) => n + t.rows, 0), files: manifest.files.length, backupCreatedAt: manifest.createdAt, problems })]);
await source.end();
console.log(`${ok ? 'Restore verified' : 'Restore FAILED'}: ${dir} → ${target}`);
console.log(`  ${manifest.tables.length} tables, ${manifest.tables.reduce((n, t) => n + t.rows, 0)} rows, ${manifest.files.length} files in ${seconds} s (RTO target 4 h); backup age ${backupAgeMin} min (RPO target 60 min)`);
for (const p of problems) console.log('  - ' + p);
process.exitCode = ok ? 0 : 1;
