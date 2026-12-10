import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConsoleLogger, Logger, LoggerService } from '@nestjs/common';
import express from 'express';
import crypto from 'node:crypto';
import { AppModule } from './app.module';
import { config, productionProblems } from './config';
import { ProblemFilter } from './common/problem.filter';
import { metrics } from './common/ops';
import { Db } from './db/db.service';

/** One JSON object per line for central log collection (NFR-OBS-01). LOG_FORMAT=json */
class JsonLogger implements LoggerService {
  private w(level: string, message: any, context?: string, extra?: object) {
    process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level, context, msg: typeof message === 'string' ? message : JSON.stringify(message), ...extra }) + '\n');
  }
  log(m: any, c?: string) { this.w('info', m, c); }
  warn(m: any, c?: string) { this.w('warn', m, c); }
  error(m: any, trace?: string, c?: string) { this.w('error', m, c, trace ? { trace } : undefined); }
  debug(m: any, c?: string) { this.w('debug', m, c); }
  verbose(m: any, c?: string) { this.w('verbose', m, c); }
}
const logger: LoggerService = config.logFormat === 'json' ? new JsonLogger() : new ConsoleLogger('API', { logLevels: ['log', 'warn', 'error'] });

async function checkDatabaseRole(app: { get: (t: any) => any }) {
  const db = app.get(Db) as Db;
  const r = await db.pool.query(`SELECT rolsuper OR rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`);
  if (r.rows[0]?.bypass) {
    const msg = 'The API is connected as a role that bypasses row-level security. Use the portal_api role.';
    if (config.isProd) throw new Error(msg);
    logger.warn(msg, 'Bootstrap');
  }
}

async function bootstrap() {
  const problems = productionProblems();
  if (problems.length) {
    logger.error(`Refusing to start in production:\n - ${problems.join('\n - ')}`, undefined, 'Bootstrap');
    process.exit(1);
  }

  // Background worker: scheduler, notification dispatch, retention — no HTTP (NFR-SCL-01)
  if (config.appRole === 'worker') {
    const ctx = await NestFactory.createApplicationContext(AppModule, { logger });
    await checkDatabaseRole(ctx);
    ctx.enableShutdownHooks();
    logger.log('School Portal worker started (scheduler and queues; no HTTP).', 'Bootstrap');
    return;
  }

  const app = await NestFactory.create(AppModule, { bodyParser: false, logger });
  await checkDatabaseRole(app);
  const http = app.getHttpAdapter().getInstance() as express.Express;
  http.set('trust proxy', 1);
  http.disable('x-powered-by');

  // X-Request-Id, security headers, metrics and access log (Appendix D.1, NFR-SEC-01/04, NFR-OBS-01)
  http.use((req: any, res, next) => {
    const incoming = String(req.headers['x-request-id'] || '');
    req.requestId = /^[\w.-]{6,64}$/.test(incoming) ? incoming : 'req_' + crypto.randomBytes(9).toString('base64url');
    res.setHeader('X-Request-Id', req.requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
    if (config.isProd) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const secs = Number(process.hrtime.bigint() - start) / 1e9;
      const route = req.route?.path ? `${req.baseUrl ?? ''}${req.route.path}`.replace(/^\/api\/v1/, '') : 'unmatched';
      metrics.inc('http_requests_total', { method: req.method, route, status: `${Math.floor(res.statusCode / 100)}xx` });
      metrics.observe('http_request_duration_seconds', { method: req.method, route }, secs);
      if (config.logFormat === 'json') {
        process.stdout.write(JSON.stringify({ t: new Date().toISOString(), level: 'info', context: 'access', requestId: req.requestId, method: req.method, route,
          status: res.statusCode, ms: Math.round(secs * 1000), tenant: req.auth?.tenantId, user: req.auth?.userId }) + '\n');
      }
    });
    next();
  });

  // File content uploads arrive as raw bytes; everything else is JSON.
  http.use('/api/v1/files/:id/content', express.raw({ type: () => true, limit: Math.max(config.uploadMaxBytes, config.resourceMaxBytes) + 1024 }));
  // Payment and messaging webhooks are verified against the exact raw bytes the provider signed.
  http.use('/api/v1/webhooks', express.raw({ type: () => true, limit: '1mb' }));
  http.use(express.json({ limit: '2mb' }));

  app.setGlobalPrefix('api/v1');
  app.useGlobalFilters(new ProblemFilter());
  // Web portal origin plus extra origins (e.g. the mobile app's web preview in development); native apps send no Origin.
  app.enableCors({ origin: [config.publicWebUrl, ...config.extraCorsOrigins], credentials: false, exposedHeaders: ['X-Request-Id', 'Retry-After'] });
  app.enableShutdownHooks();

  await app.listen(config.port);
  new Logger('Bootstrap').log(`School Portal API listening on http://localhost:${config.port}/api/v1 (role: ${config.appRole})`);
  if (config.devExposeCodes) new Logger('Bootstrap').warn('DEV_EXPOSE_CODES is on: OTPs and invitation links are returned in responses. Never enable this in production.');
}
bootstrap();
