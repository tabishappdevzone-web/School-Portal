import { z, ZodTypeAny } from 'zod';
import { Errors } from './errors';

// Parses input with a zod schema; failures become 422 VALIDATION_FAILED
// with one {field, code, message} per issue (Appendix D.1).
export function parse<S extends ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  // A missing value stays undefined for optional scalars (query params); a missing body becomes {} for object schemas.
  let r = schema.safeParse(input);
  if (!r.success && (input === undefined || input === null)) r = schema.safeParse({});
  if (r.success) return r.data;
  // A value missing at the issue's path is reported as REQUIRED (zod 4 no longer carries `received`)
  const at = (path: PropertyKey[]) => path.reduce<any>((o, k) => (o == null ? undefined : o[k as any]), input);
  throw Errors.validation(
    r.error.issues.map(i => {
      const missing = i.code === 'invalid_type' && at(i.path) === undefined;
      return {
        field: i.path.reduce<string>((acc, p) => (typeof p === 'number' ? `${acc}[${p}]` : acc ? `${acc}.${String(p)}` : String(p)), ''),
        code: missing ? 'REQUIRED' : 'INVALID_VALUE',
        message: missing ? 'This field is required' : i.message,
      };
    }),
  );
}

// Shared field rules (SRS Appendix E)
export const zUuid = z.string().uuid();
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use the format YYYY-MM-DD');
export const zMobile = z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, e.g. +923001234567');
export const zPkMobile = z.string().regex(/^\+923\d{9}$/, 'Pakistani mobile in the format +92 3XX XXXXXXX');
export const zPersonName = z.string().trim().min(3, 'At least 3 characters').max(80, 'At most 80 characters')
  .regex(/^[\p{L}\p{M} .']+$/u, "Letters, spaces, . and ' only");
export const zCnic = z.string().regex(/^\d{5}-\d{7}-\d$/, 'Format 00000-0000000-0');
export const zEmail = z.string().trim().email('Enter a valid email').max(254);
export const zPassword = z.string().min(8, 'At least 8 characters').max(128)
  .regex(/[A-Za-z]/, 'Include at least one letter').regex(/\d/, 'Include at least one number');

// Normalises Pakistani numbers typed as 03xx… or 92… to E.164.
export function normaliseMobile(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  let s = v.replace(/[\s-]/g, '');
  if (/^03\d{9}$/.test(s)) s = '+92' + s.slice(1);
  else if (/^923\d{9}$/.test(s)) s = '+' + s;
  return s;
}
export const zMobileIn = z.preprocess(normaliseMobile, zMobile);
export const zPkMobileIn = z.preprocess(normaliseMobile, zPkMobile);
export const emptyToUndef = (v: unknown) => (v === '' || v === null ? undefined : v);
