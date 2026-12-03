// Applies db/migrations/*.sql in order, once each, as the admin user.
// Then makes sure the non-superuser login role used by the API exists.
//   node scripts/migrate.mjs           apply pending migrations
//   node scripts/migrate.mjs --reset   drop everything and re-apply (dev only)
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { apiDir, env, readSql } from './lib.mjs';

const reset = process.argv.includes('--reset');
if (reset && env.NODE_ENV === 'production') {
  console.error('Refusing to reset a production database.');
  process.exit(1);
}

const client = new pg.Client({ connectionString: env.DATABASE_ADMIN_URL });
await client.connect();
const enc = (await client.query('SHOW server_encoding')).rows[0].server_encoding;
if (enc !== 'UTF8') {
  console.error(`The database encoding is ${enc}; the portal needs UTF8 (Urdu text). Create the database with ENCODING 'UTF8' TEMPLATE template0.`);
  process.exit(1);
}

try {
  if (reset) {
    console.log('Resetting database (dropping schema portal) …');
    await client.query('DROP SCHEMA IF EXISTS portal CASCADE; DROP TABLE IF EXISTS public.schema_migrations;');
  }

  await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await client.query('SELECT name FROM public.schema_migrations')).rows.map(r => r.name));

  const files = readdirSync(join(apiDir, 'db', 'migrations')).filter(f => f.endsWith('.sql')).sort();
  for (const file of files) {
    if (done.has(file)) continue;
    process.stdout.write(`Applying ${file} … `);
    await client.query('BEGIN');
    try {
      await client.query(readSql(file));
      await client.query('INSERT INTO public.schema_migrations(name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log('ok');
    } catch (e) {
      await client.query('ROLLBACK');
      console.log('FAILED');
      throw e;
    }
  }

  // Login role for the API: member of portal_app, NOT a superuser, so RLS applies.
  const pw = env.PORTAL_API_PASSWORD || 'portal_api_dev';
  const exists = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'portal_api'")).rowCount > 0;
  if (!exists) {
    await client.query(`CREATE ROLE portal_api LOGIN PASSWORD '${pw.replace(/'/g, "''")}' NOSUPERUSER NOBYPASSRLS`);
  }
  await client.query('GRANT portal_app TO portal_api');
  // Readiness checks compare applied migrations with the files shipped with the API
  await client.query('GRANT SELECT ON public.schema_migrations TO portal_app');
  await client.query('ALTER ROLE portal_api SET search_path = portal, public');
  console.log('Migrations complete.');
} finally {
  await client.end();
}
