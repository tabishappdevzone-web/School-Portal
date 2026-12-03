import type { Q } from '../db/db.service';

export interface AuditActor {
  tenantId: string;
  userId?: string | null;
  ip?: string | null;
  requestId?: string | null;
}

// Fields that must never be written to the audit log in clear text.
const REDACT = new Set(['password', 'passwordHash', 'password_hash', 'cnicNo', 'cnic_no', 'bformNo', 'bform_no',
  'medicalNotes', 'medical_notes', 'mfaSecret', 'mfa_secret', 'code', 'token', 'otpToken']);

function redact(v: unknown): unknown {
  if (v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(redact);
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (Buffer.isBuffer(val)) continue;
    out[k] = REDACT.has(k) ? (val == null ? null : '[redacted]') : redact(val);
  }
  return out;
}

/** Append-only audit record (SRS 12.2). Runs inside the caller's transaction. */
export async function audit(
  q: Q, actor: AuditActor, action: string, entity: string, entityId: string | null,
  oldValue?: unknown, newValue?: unknown,
) {
  await q.exec(
    `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, old_value, new_value, ip_address, request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [actor.tenantId, actor.userId ?? null, action, entity, entityId,
      oldValue === undefined ? null : JSON.stringify(redact(oldValue)),
      newValue === undefined ? null : JSON.stringify(redact(newValue)),
      actor.ip ?? null, actor.requestId ?? null],
  );
}
