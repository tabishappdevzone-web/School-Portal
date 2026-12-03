// Starts a local PostgreSQL (embedded binaries) for development.
// Data is kept in api/.pgdata between runs. Press Ctrl+C to stop.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { apiDir, env } from './lib.mjs';

const dataDir = join(apiDir, '.pgdata');
const port = Number(env.EMBEDDED_PG_PORT || 54329);
const firstRun = !existsSync(join(dataDir, 'PG_VERSION'));

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: 'postgres',
  port,
  persistent: true,
  // UTF-8 so Urdu text (messages, templates, names) can be stored; C locale for stable sorting
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {},
});

if (firstRun) {
  console.log('Initialising a new PostgreSQL data directory in api/.pgdata …');
  await pg.initialise();
}
await pg.start();
if (firstRun) {
  await pg.createDatabase('school_portal');
}
// Older data directories were created with the Windows code page (WIN1252), which
// cannot hold Urdu. Recreate the dev database as UTF-8 (run db:reset afterwards).
{
  const c = pg.getPgClient();
  await c.connect();
  const r = await c.query(`SELECT pg_encoding_to_char(encoding) AS enc FROM pg_database WHERE datname = 'school_portal'`);
  if (!r.rows.length || r.rows[0].enc !== 'UTF8') {
    console.log(`Database school_portal is ${r.rows[0]?.enc ?? 'missing'}; recreating it as UTF-8. Run "npm run db:reset" next.`);
    await c.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'school_portal' AND pid <> pg_backend_pid()`);
    await c.query('DROP DATABASE IF EXISTS school_portal');
    await c.query(`CREATE DATABASE school_portal ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE 'C' LC_CTYPE 'C'`);
  }
  await c.end();
}
console.log(`PostgreSQL is running on localhost:${port} (database: school_portal). Press Ctrl+C to stop.`);

const stop = async () => {
  console.log('\nStopping PostgreSQL …');
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
