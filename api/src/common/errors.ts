// Error codes from SRS Appendix D.3. Thrown anywhere; rendered as RFC 9457
// problem+json by ProblemFilter.
export type FieldError = { field: string; code: string; message: string };

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly title: string,
    public readonly detail?: string,
    public readonly errors?: FieldError[],
    public readonly headers?: Record<string, string>,
  ) {
    super(detail || title);
  }
}

export const Errors = {
  badRequest: (detail?: string) => new ApiError(400, 'BAD_REQUEST', 'Malformed request', detail),
  validation: (errors: FieldError[], detail?: string) =>
    new ApiError(422, 'VALIDATION_FAILED', 'Validation failed', detail, errors),
  field: (field: string, message: string, code = 'INVALID_VALUE') =>
    new ApiError(422, 'VALIDATION_FAILED', 'Validation failed', message, [{ field, code, message }]),
  unauthenticated: (detail = 'Token missing or expired') =>
    new ApiError(401, 'UNAUTHENTICATED', 'Token missing or expired', detail),
  invalidCredentials: () =>
    new ApiError(401, 'UNAUTHENTICATED', 'Sign-in failed', 'The identifier or password is incorrect.'),
  locked: (minutes: number) =>
    new ApiError(401, 'ACCOUNT_LOCKED', 'Account temporarily locked',
      `Too many failed attempts. Try again in ${minutes} minute(s) or reset your password.`),
  mfaRequired: () => new ApiError(401, 'MFA_REQUIRED', 'Second factor needed'),
  forbidden: (detail = 'Your role or record scope does not allow this.') =>
    new ApiError(403, 'FORBIDDEN', 'Role or record scope does not allow this', detail),
  notFound: (what = 'Record') =>
    new ApiError(404, 'NOT_FOUND', 'Record not found or not visible to this user', `${what} not found.`),
  conflict: (detail: string) => new ApiError(409, 'CONFLICT', 'Conflict', detail),
  duplicateRequest: () =>
    new ApiError(409, 'DUPLICATE_REQUEST', 'Same Idempotency-Key with different body', 'Use a new Idempotency-Key.'),
  rateLimited: (retryAfterSec: number) =>
    new ApiError(429, 'RATE_LIMITED', 'Too many requests', `Try again in ${retryAfterSec} seconds.`, undefined,
      { 'Retry-After': String(retryAfterSec) }),
};
