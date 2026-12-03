import type { Q } from '../db/db.service';
import { config } from '../config';
import { addDays } from '../common/academic-scope';
import { todayIn } from '../common/util';
import type { NotificationsService } from '../notifications/notifications.service';

export interface HoldPolicy { enabled: boolean; graceDays: number; minAmount: number }

/** SRS 1.8 defaults: hold on, 7 days grace after due date, any amount above zero. */
export async function holdPolicy(q: Q, tenantId: string): Promise<HoldPolicy> {
  const t = await q.one(`SELECT settings->'resultHold' AS h FROM tenant WHERE id = $1`, [tenantId]);
  const h = t?.h ?? {};
  return { enabled: h.enabled !== false, graceDays: Number(h.graceDays ?? 7), minAmount: Number(h.minAmount ?? 0) };
}

/**
 * FR-HOLD-01/02: the student's overdue dues that count for the hold — invoices
 * unpaid beyond due date + grace, on fee heads marked counts_for_hold, above the
 * minimum amount. Returns null when nothing is overdue.
 */
export async function overdueDues(q: Q, tenantId: string, studentId: string, tz: string) {
  const p = await holdPolicy(q, tenantId);
  if (!p.enabled) return null;
  const cutoff = addDays(todayIn(tz), -p.graceDays);
  const rows = await q.many(
    `SELECT i.id, i.voucher_no, i.due_date, i.fine_amount,
            (b.billed - b.paid - b.adjusted)::numeric(12,2) AS balance,
            (SELECT COALESCE(sum(ii.amount - ii.discount), 0) FROM invoice_item ii JOIN fee_head fh ON fh.id = ii.fee_head_id
              WHERE ii.invoice_id = i.id AND fh.counts_for_hold) AS hold_billed
       FROM invoice i JOIN invoice_balance b ON b.invoice_id = i.id JOIN enrolment e ON e.id = i.enrolment_id
      WHERE e.student_id = $1 AND i.status NOT IN ('paid','cancelled','refunded') AND i.due_date < $2
      ORDER BY i.due_date`, [studentId, cutoff]);
  const counted = rows.filter(r => Number(r.balance) > 0 && Number(r.hold_billed) > 0);
  const total = counted.reduce((n, r) => n + Number(r.balance), 0);
  if (!counted.length || total <= p.minAmount) return null;
  return { invoices: counted, amountDue: total.toFixed(2), oldest: counted[0] };
}

/** Places a hold on a result if the student has overdue dues. Returns the hold id or null. */
export async function applyHoldIfDue(q: Q, tenantId: string, tz: string, resultId: string, studentId: string) {
  const active = await q.one(`SELECT id FROM result_hold WHERE result_id = $1 AND released_at IS NULL`, [resultId]);
  if (active) return active.id as string;
  const d = await overdueDues(q, tenantId, studentId, tz);
  if (!d) return null;
  const h = await q.one(`INSERT INTO result_hold (tenant_id, result_id, reason_invoice_id, amount_due) VALUES ($1,$2,$3,$4) RETURNING id`,
    [tenantId, resultId, d.oldest.id, d.amountDue]);
  return h.id as string;
}

/**
 * FR-HOLD-05: after a verified payment (or confirmed dispute), lift the holds of
 * these students that no longer have overdue dues, and send the normal result notice.
 */
export async function releaseHoldsIfCleared(q: Q, notifications: NotificationsService, tenantId: string, tz: string, studentIds: string[],
  releaseType: 'payment' | 'dispute_confirmed', actorId: string | null) {
  let released = 0;
  for (const sid of [...new Set(studentIds)]) {
    const holds = await q.many(
      `SELECT h.id, r.id AS result_id, r.exam_id, ex.name AS exam_name FROM result_hold h JOIN result r ON r.id = h.result_id
         JOIN enrolment e ON e.id = r.enrolment_id JOIN exam ex ON ex.id = r.exam_id
        WHERE e.student_id = $1 AND h.released_at IS NULL AND r.status = 'published'`, [sid]);
    if (!holds.length) continue;
    if (await overdueDues(q, tenantId, sid, tz)) continue;
    for (const h of holds) {
      await q.exec(`UPDATE result_hold SET released_at = now(), release_type = $2, released_by = $3 WHERE id = $1`, [h.id, releaseType, actorId]);
      await notifyResultAvailable(q, notifications, tenantId, sid, h.exam_id, h.exam_name, 'released');
      released++;
    }
  }
  return released;
}

export async function notifyResultAvailable(q: Q, notifications: NotificationsService, tenantId: string, studentId: string, examId: string, examName: string, why: 'published' | 'released' | 'corrected') {
  const st = await q.one(`SELECT full_name, user_id FROM student WHERE id = $1`, [studentId]);
  const gs = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [studentId])).map(g => g.guardian_id);
  const link = `${config.publicWebUrl}/results?student=${studentId}&exam=${examId}`;
  await notifications.notify(q, tenantId, {
    event: why === 'corrected' ? 'RESULT_CORRECTED' : 'RESULT_PUBLISHED', dedupeKey: `result:${examId}:${studentId}:${why}`,
    toGuardians: gs, toUsers: st.user_id ? [st.user_id] : [],
    title: why === 'corrected' ? `Corrected result: ${examName}` : `Result: ${examName}`,
    body: `${st.full_name}'s ${examName} result is ${why === 'corrected' ? 'corrected and ' : ''}available.`, link: `/results?student=${studentId}&exam=${examId}`,
    text: { en: `${st.full_name}'s ${examName} result is ${why === 'corrected' ? 'corrected and ' : ''}now available: ${link}`,
      ur: `${st.full_name} کا ${examName} کا نتیجہ ${why === 'corrected' ? 'درست کر کے ' : ''}جاری کر دیا گیا ہے: ${link}` },
  });
}

/** FR-HOLD-04: guardians of held students get the fee notice and pay link instead of the result link. */
export async function notifyResultHeld(q: Q, notifications: NotificationsService, tenantId: string, studentId: string, examId: string, examName: string, amountDue: string, voucherNo: string) {
  const st = await q.one(`SELECT full_name, user_id FROM student WHERE id = $1`, [studentId]);
  const gs = (await q.many<{ guardian_id: string }>(`SELECT guardian_id FROM student_guardian WHERE student_id = $1 AND access_status = 'active'`, [studentId])).map(g => g.guardian_id);
  const link = `${config.publicWebUrl}/fees?student=${studentId}`;
  await notifications.notify(q, tenantId, {
    event: 'RESULT_ON_HOLD', dedupeKey: `result:${examId}:${studentId}:held`, toGuardians: gs, toUsers: st.user_id ? [st.user_id] : [],
    title: `Result on hold: ${examName}`, body: `${st.full_name}'s ${examName} result is withheld due to pending fee of Rs ${amountDue} (voucher ${voucherNo}). Pay now to see the result.`,
    link: `/fees?student=${studentId}`,
    text: { en: `${st.full_name}'s ${examName} result is withheld due to pending fee of Rs ${amountDue} (voucher ${voucherNo}). Pay now and the result opens automatically: ${link}`,
      ur: `${st.full_name} کا ${examName} کا نتیجہ ${amountDue} روپے فیس واجب الادا ہونے کی وجہ سے روکا گیا ہے (واؤچر ${voucherNo})۔ ادائیگی کے بعد نتیجہ خود کھل جائے گا: ${link}` },
  });
}
