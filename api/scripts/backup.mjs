// Encrypted logical backup of the database and private file storage (NFR-AVL-02, NFR-SEC-10).
//   node scripts/backup.mjs                 → backups/<timestamp>/ (manifest + AES-256-GCM encrypted table and file data)
// Production: run nightly (cron / scheduled task) next to managed PostgreSQL point-in-time
// recovery; copy the backup folder to off-site object storage. Backups older than
// BACKUP_RETENTION_DAYS (default 30) are deleted.
import pg from 'pg';
import copyStreams from 'pg-copy-streams';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { apiDir, env } from './lib.mjs';
import { backupKey, encryptStream, lineChecksum } from './backup-lib.mjs';

const backupRoot = join(apiDir, env.BACKUP_DIR || 'backups');
const storageDir = join(apiDir, env.STORAGE_DIR || 'storage');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dir = join(backupRoot, stamp);
await mkdir(join(dir, 'tables'), { recursive: true });
await mkdir(join(dir, 'files'), { recursive: true });

const c = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL });
await c.connect();
const run = (await c.query(`INSERT INTO portal.backup_run (kind, location) VALUES ('backup', $1) RETURNING id`, [dir])).rows[0].id;
const started = Date.now();
try {
  const key = backupKey();
  const migrations = (await c.query('SELECT name FROM public.schema_migrations ORDER BY name')).rows.map(r => r.name);
  // Regular, logged tables in schema portal (partitions included, the partitioned parent and unlogged buckets excluded)
  const tables = (await c.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                  WHERE n.nspname = 'portal' AND c.relkind = 'r' AND c.relpersistence = 'p' ORDER BY 1`)).rows.map(r => r.relname);
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');      // one consistent snapshot for every table
  const manifest = { format: 'school-portal-backup/1', createdAt: new Date().toISOString(), database: c.database, migrations, tables: [], files: [] };
  for (const t of [...tables.map(x => `portal.${x}`), 'public.schema_migrations']) {
    const sum = lineChecksum();
    const iv = crypto.randomBytes(12);
    const file = join(dir, 'tables', `${t}.copy.gz.enc`);
    const enc = encryptStream(key, iv);
    await pipeline(c.query(copyStreams.to(`COPY ${t} TO STDOUT`)), sum.stream, zlib.createGzip(), enc.stream, createWriteStream(file));
    manifest.tables.push({ table: t, rows: sum.rows(), checksum: sum.value(), iv: iv.toString('base64'), tag: enc.tag().toString('base64') });
  }
  await c.query('COMMIT');
  // Private file storage
  const walk = async d => { const out = []; for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) { const p = join(d, e.name); if (e.isDirectory()) out.push(...await walk(p)); else if (!e.name.startsWith('.probe')) out.push(p); } return out; };
  for (const f of await walk(storageDir)) {
    const data = await readFile(f);
    const iv = crypto.randomBytes(12);
    const ci = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([ci.update(zlib.gzipSync(data)), ci.final()]);
    const name = crypto.createHash('sha1').update(relative(storageDir, f)).digest('hex');
    await writeFile(join(dir, 'files', name), enc);
    manifest.files.push({ path: relative(storageDir, f).replace(/\\/g, '/'), stored: name, sha256: crypto.createHash('sha256').update(data).digest('hex'), iv: iv.toString('base64'), tag: ci.getAuthTag().toString('base64') });
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  let size = 0;
  for (const f of await walk(dir)) size += (await stat(f)).size;
  const checksum = crypto.createHash('sha256').update(JSON.stringify(manifest.tables.map(t => [t.table, t.rows, t.checksum]))).digest('hex');
  await c.query(`UPDATE portal.backup_run SET status = 'ok', finished_at = now(), size_bytes = $2, checksum = $3, detail = $4 WHERE id = $1`,
    [run, size, checksum, JSON.stringify({ tables: manifest.tables.length, rows: manifest.tables.reduce((n, t) => n + t.rows, 0), files: manifest.files.length, seconds: Math.round((Date.now() - started) / 1000) })]);
  console.log(`Backup OK: ${dir}\n  ${manifest.tables.length} tables, ${manifest.tables.reduce((n, t) => n + t.rows, 0)} rows, ${manifest.files.length} files, ${(size / 1048576).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  // Retention of old backups (8.5: 30 days)
  const days = Number(env.BACKUP_RETENTION_DAYS || 30);
  for (const d of await readdir(backupRoot)) {
    const s = await stat(join(backupRoot, d));
    if (s.isDirectory() && d !== stamp && Date.now() - s.mtimeMs > days * 86400_000) { await rm(join(backupRoot, d), { recursive: true, force: true }); console.log(`  removed expired backup ${d}`); }
  }
} catch (e) {
  await c.query('ROLLBACK').catch(() => {});
  await c.query(`UPDATE portal.backup_run SET status = 'failed', finished_at = now(), detail = $2 WHERE id = $1`, [run, JSON.stringify({ error: e.message })]).catch(() => {});
  console.error('Backup FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await c.end();
}
