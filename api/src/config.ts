import { existsSync } from 'node:fs';
import { join } from 'node:path';
import dotenv from 'dotenv';

const root = join(__dirname, '..');
dotenv.config({ path: existsSync(join(root, '.env')) ? join(root, '.env') : join(root, '.env.example') });

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT || 3000),
  isProd: process.env.NODE_ENV === 'production',
  publicWebUrl: process.env.PUBLIC_WEB_URL || 'http://localhost:5173',
  extraCorsOrigins: (process.env.CORS_EXTRA_ORIGINS ?? (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:8081')).split(',').map(s => s.trim()).filter(Boolean),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  encryptionKey: Buffer.from(required('ENCRYPTION_KEY'), 'base64'),
  hashKey: required('HASH_KEY'),
  devExposeCodes: process.env.DEV_EXPOSE_CODES === 'true' && process.env.NODE_ENV !== 'production',
  storageDir: join(root, process.env.STORAGE_DIR || './storage'),
  /** Key version written into new ciphertexts; older versions stay readable (NFR-SEC-10 yearly rotation). */
  encryptionKeyVersion: Number(process.env.ENCRYPTION_KEY_VERSION || 1),
  /** Retired keys still needed to read old data: "1:base64key,2:base64key". */
  oldEncryptionKeys: Object.fromEntries((process.env.ENCRYPTION_KEYS_OLD || '').split(',').map(x => x.trim()).filter(Boolean)
    .map(x => [Number(x.split(':')[0]), Buffer.from(x.slice(x.indexOf(':') + 1), 'base64')])) as Record<number, Buffer>,
  /** api = HTTP only, worker = scheduler/queues only, all = both (single-server installs). */
  appRole: (process.env.APP_ROLE || 'all') as 'all' | 'api' | 'worker',
  logFormat: (process.env.LOG_FORMAT || 'text') as 'text' | 'json',
  /** Bearer token for GET /metrics (Prometheus scraper). Empty = only platform operators. */
  metricsToken: process.env.METRICS_TOKEN || '',
  /** dev = detects the EICAR test file only; clamav = ClamAV daemon (clamd); off = not scanned (never in production). */
  malwareScanner: (process.env.MALWARE_SCANNER || (process.env.NODE_ENV === 'production' ? 'clamav' : 'dev')) as 'dev' | 'clamav' | 'off',
  clamav: { host: process.env.CLAMAV_HOST || '127.0.0.1', port: Number(process.env.CLAMAV_PORT || 3310) },
  backupDir: join(root, process.env.BACKUP_DIR || './backups'),

  // SRS 1.8 default values (launch defaults = tested values)
  accessTokenSeconds: 15 * 60,
  refreshTokenDays: 30,
  otpValiditySeconds: 5 * 60,
  /** 3 per mobile per 15 min (SRS 1.8); RATE_LIMIT_SCALE raises it for repeated local test runs. */
  get otpMaxRequestsPer15Min() { return 3 * Math.max(1, Math.floor(Number(process.env.RATE_LIMIT_SCALE) || 1)); },
  otpMaxAttempts: 5,
  passwordResetMinutes: 15,
  invitationDays: 7,
  lockoutFailures: 5,
  lockoutMinutes: 15,
  uploadMaxBytes: 10 * 1024 * 1024,
  resourceMaxBytes: 25 * 1024 * 1024,   // Books & notes (scanned books are often over 10 MB)
  consentTextVersion: 'consent-v1-2026-12',
};

if (config.encryptionKey.length !== 32) {
  throw new Error('ENCRYPTION_KEY must be 32 bytes, base64-encoded');
}
for (const [v, k] of Object.entries(config.oldEncryptionKeys)) if (k.length !== 32) throw new Error(`ENCRYPTION_KEYS_OLD version ${v} must be 32 bytes, base64-encoded`);

/**
 * Production safety checks (NFR-ARCH-04, NFR-SEC-09): the API refuses to start
 * with development settings or the sample secrets from .env.example.
 */
export function productionProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== 'production') return [];
  const p: string[] = [];
  const weak = (v?: string) => !v || /change-me|dev-only|example|please-replace/i.test(v) || v.length < 32;
  if (weak(env.JWT_SECRET)) p.push('JWT_SECRET is missing, too short or the sample value');
  if (weak(env.HASH_KEY)) p.push('HASH_KEY is missing, too short or the sample value');
  if (!env.ENCRYPTION_KEY || env.ENCRYPTION_KEY === 'ZGV2LW9ubHktZW5jcnlwdGlvbi1rZXktMzItYnl0ZXM=') p.push('ENCRYPTION_KEY is the development sample');
  if (env.DEV_EXPOSE_CODES === 'true') p.push('DEV_EXPOSE_CODES must be false');
  if (Number(env.RATE_LIMIT_SCALE || 1) !== 1) p.push('RATE_LIMIT_SCALE must be 1');
  if (env.RATE_LIMIT_STORE !== 'db') p.push('RATE_LIMIT_STORE must be "db" so limits hold across instances');
  if (!/^https:\/\//.test(env.PUBLIC_WEB_URL || '')) p.push('PUBLIC_WEB_URL must be an https:// address');
  if ((env.MALWARE_SCANNER || 'clamav') === 'off') p.push('MALWARE_SCANNER cannot be off');
  if (/postgres(ql)?:\/\/postgres[:@]/.test(env.DATABASE_URL || '')) p.push('DATABASE_URL must use the portal_api role, not a superuser');
  return p;
}
