import { securityEvent } from './ops';
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiError } from './errors';

const TYPE_BASE = 'https://errors.schoolportal.pk/';

// Maps PostgreSQL constraint errors to API errors so database constraints
// (the schema's last line of defence) surface as clean 409/422 responses.
function fromPg(e: any): ApiError | null {
  if (!e || typeof e.code !== 'string' || e.code.length !== 5) return null;
  const c = e.constraint ? ` (${e.constraint})` : '';
  switch (e.code) {
    case '23505': return new ApiError(409, 'CONFLICT', 'Duplicate value', `A record with this value already exists${c}.`);
    case '23P01': return new ApiError(409, 'CONFLICT', 'Overlapping record', `This overlaps an existing record${c}.`);
    case '23503': return new ApiError(422, 'VALIDATION_FAILED', 'Validation failed', `A referenced record does not exist${c}.`);
    case '23514': return new ApiError(422, 'VALIDATION_FAILED', 'Validation failed', `A value is not allowed${c}.`);
    case '23502': return new ApiError(422, 'VALIDATION_FAILED', 'Validation failed', `A required value is missing (${e.column}).`);
    case '22P02': return new ApiError(400, 'BAD_REQUEST', 'Malformed request', 'An identifier or value has the wrong format.');
    case '22007': case '22008': return new ApiError(422, 'VALIDATION_FAILED', 'Validation failed', 'Invalid date or time.');
    case '42501': return new ApiError(403, 'FORBIDDEN', 'Role or record scope does not allow this');
    default: return null;
  }
}

@Catch()
export class ProblemFilter implements ExceptionFilter {
  private readonly log = new Logger('API');

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { requestId?: string }>();
    const res = ctx.getResponse<Response>();
    const requestId = req.requestId || 'req_unknown';

    let err: ApiError;
    if (exception instanceof ApiError) {
      err = exception;
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = status === 404 ? 'NOT_FOUND' : status === 413 ? 'PAYLOAD_TOO_LARGE' : status === 400 ? 'BAD_REQUEST' : 'ERROR';
      err = new ApiError(status, code, exception.message);
    } else if ((exception as any)?.type === 'entity.parse.failed') {
      err = new ApiError(400, 'BAD_REQUEST', 'Malformed request', 'Request body is not valid JSON.');
    } else if ((exception as any)?.type === 'entity.too.large') {
      err = new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Request too large');
    } else {
      err = fromPg(exception) ?? new ApiError(500, 'INTERNAL', 'Unexpected error', 'Something went wrong. Quote the request ID to support.');
      if (err.status >= 500) this.log.error(`${requestId} ${req.method} ${req.url}`, (exception as Error)?.stack);
    }

    // SRS 13: unauthorised requests are denied with a non-revealing response and logged as security events
    if (err.status === 403) {
      const auth = (req as any).auth;
      securityEvent({ kind: 'forbidden', tenantId: auth?.tenantId, userId: auth?.userId, ip: (req as any).ip, requestId, detail: { method: req.method, path: (req.originalUrl || req.url).split('?')[0].slice(0, 200), role: auth?.role } });
    }
    if (err.headers) for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
    res.status(err.status).type('application/problem+json').json({
      type: TYPE_BASE + err.code.toLowerCase(),
      title: err.title,
      status: err.status,
      code: err.code,
      ...(err.detail ? { detail: err.detail } : {}),
      requestId,
      ...(err.errors ? { errors: err.errors } : {}),
    });
  }
}
