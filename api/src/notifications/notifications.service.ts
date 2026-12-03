import { Injectable, Logger } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { config } from '../config';
import { MessagingService } from '../messaging/messaging.service';
import { Channel, ProviderConfig, sendVia, SendResult, WebhookEvent } from '../messaging/providers';
import { policyOf, QUIET_EXEMPT } from './events';

export interface NotifyInput {
  event: string;                 // SRS 6.7 event code, e.g. ATTENDANCE_ABSENT
  dedupeKey: string;             // one job per recipient per key (FR-AUTO-02: never duplicate)
  title: string;
  body: string;
  link?: string;
  toUsers?: string[];            // in-app + push recipients
  toGuardians?: string[];        // WhatsApp/SMS/email recipients (their portal user also gets in-app + push)
  priority?: 'urgent' | 'normal' | 'low';
  /** Message text per language for guardian channels; falls back to body. */
  text?: { en: string; ur?: string };
  /** WhatsApp template variables (SRS 7.5.2); missing → the generic "school_update" template. */
  vars?: Record<string, string>;
  scheduledAt?: Date;
}

const QUIET_START = 21, QUIET_END = 7;
const FALLBACK_MINUTES = 15;
const STATUS_RANK: Record<string, number> = { submitted: 0, sent: 1, delivered: 2, read: 3, failed: -1 };

export function localParts(tz: string, d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  }).formatToParts(d).map(x => [x.type, x.value]));
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1;
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}`, hour: Number(p.hour), dow };
}

/** Next 07:00 in the school's timezone, as a UTC Date (for quiet-hour holds). */
function nextMorning(tz: string): Date {
  const now = new Date();
  for (let h = 1; h <= 24; h++) {
    const t = new Date(now.getTime() + h * 3600_000);
    const lp = localParts(tz, t);
    if (lp.hour === QUIET_END) return new Date(t.getTime() - Number(lp.hm.slice(3)) * 60_000);
  }
  return new Date(now.getTime() + 10 * 3600_000);
}

const absLink = (link?: string | null) => (link ? (link.startsWith('http') ? link : `${config.publicWebUrl}${link}`) : config.publicWebUrl);
const KEYWORDS_OUT = ['stop', 'unsubscribe', 'بند'];
const KEYWORDS_IN = ['start', 'subscribe', 'شروع'];

@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');
  constructor(private readonly db: Db, private readonly messaging: MessagingService) {}

  /** Channels for an event at this school (FR-AUTO-06 override, else SRS 6.7 default). */
  async channelsFor(q: Q, tenantId: string, event: string): Promise<Channel[]> {
    const o = await q.one<{ channels: Channel[] }>(`SELECT channels FROM event_channel_setting WHERE tenant_id = $1 AND event_code = $2`, [tenantId, event]);
    return o?.channels ?? policyOf(event).channels;
  }

  /**
   * Creates notification jobs inside the caller's transaction (SRS 6.6, FR-AUTO-01).
   * In-app jobs are delivered at once (push follows from the dispatcher); WhatsApp,
   * SMS and email jobs for guardians are queued for the dispatcher.
   */
  async notify(q: Q, tenantId: string, n: NotifyInput) {
    const t = await q.one<{ timezone: string }>('SELECT timezone FROM tenant WHERE id = $1', [tenantId]);
    const tz = t?.timezone || 'Asia/Karachi';
    const payload = JSON.stringify({ link: n.link ?? null, vars: n.vars ?? null });
    const userIds = new Set(n.toUsers ?? []);
    const policy = policyOf(n.event);
    const channels = await this.channelsFor(q, tenantId, n.event);
    const external = channels.filter(c => c !== 'push');

    if (n.toGuardians?.length) {
      const gs = await q.many<{ id: string; user_id: string | null; preferred_language: 'en' | 'ur'; muted: boolean }>(
        `SELECT g.id, g.user_id, g.preferred_language,
                EXISTS (SELECT 1 FROM notification_mute m WHERE m.user_id = g.user_id AND m.event_code = $2) AS muted
           FROM guardian g WHERE g.id = ANY($1)`, [n.toGuardians, n.event]);
      const hour = localParts(tz).hour;
      const quiet = (n.priority ?? 'normal') !== 'urgent' && !QUIET_EXEMPT.has(n.event) && (hour >= QUIET_START || hour < QUIET_END);
      const at = n.scheduledAt ?? (quiet ? nextMorning(tz) : new Date());
      for (const g of gs) {
        if (g.user_id) userIds.add(g.user_id);
        if (!external.length || (policy.mutable && g.muted)) continue;   // push-only event, or muted category (FR-AUTO-05)
        const text = (g.preferred_language === 'ur' && n.text?.ur) || n.text?.en || n.body;
        await q.exec(
          `INSERT INTO notification_job (tenant_id, event_code, dedupe_key, recipient_guardian_id, language, channels, payload, priority, scheduled_at, status, title, body, link)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
           ON CONFLICT (tenant_id, event_code, dedupe_key, recipient_guardian_id) DO NOTHING`,
          [tenantId, n.event, n.dedupeKey, g.id, g.preferred_language, external, payload, n.priority ?? 'normal', at,
            quiet && !n.scheduledAt ? 'held_quiet_hours' : 'queued', n.title, text, n.link ?? null]);
      }
    }
    for (const uid of userIds) {
      await q.exec(
        `INSERT INTO notification_job (tenant_id, event_code, dedupe_key, recipient_user_id, language, channels, payload, priority, status, title, body, link, push_sent_at)
         SELECT $1,$2,$3,$4, preferred_language, '{push}', $5, $6, 'delivered', $7, $8, $9, CASE WHEN $10 THEN NULL ELSE now() END FROM app_user WHERE id = $4
         ON CONFLICT (tenant_id, event_code, dedupe_key, recipient_user_id) WHERE recipient_user_id IS NOT NULL AND recipient_guardian_id IS NULL DO NOTHING`,
        [tenantId, n.event, n.dedupeKey, uid, payload, n.priority ?? 'normal', n.title, n.body, n.link ?? null, channels.includes('push')]);
    }
  }

  // ================================================================ dispatcher
  /**
   * Dispatcher (SRS 6.6, FR-AUTO-02/03, FR-WA-03/06/07): sends queued guardian
   * jobs (WhatsApp with an approved template when opted in, otherwise SMS;
   * email where the event uses it), SMS fallback for critical events not
   * delivered in 15 minutes, push for in-app jobs, budget and failure alerts.
   * SKIP LOCKED lets several API instances run it safely.
   */
  async dispatch(tenantId: string): Promise<number> {
    const n = await this.db.tx(tenantId, async q => {
      const cfg = {
        whatsapp: await this.messaging.config(q, tenantId, 'whatsapp'),
        sms: await this.messaging.config(q, tenantId, 'sms'),
        email: await this.messaging.config(q, tenantId, 'email'),
        push: await this.messaging.config(q, tenantId, 'push'),
      };
      const budget = await this.budgetState(q, tenantId);
      let count = 0;

      // 1. Queued guardian jobs
      const jobs = await q.many(
        `SELECT j.id, j.event_code, j.title, j.body, j.link, j.channels, j.language, j.payload, j.recipient_guardian_id, g.mobile, g.whatsapp_no, g.email,
                (SELECT status FROM guardian_current_consent c WHERE c.guardian_id = g.id AND c.channel = 'whatsapp') AS wa,
                (SELECT status FROM guardian_current_consent c WHERE c.guardian_id = g.id AND c.channel = 'sms') AS sms,
                (SELECT status FROM guardian_current_consent c WHERE c.guardian_id = g.id AND c.channel = 'email') AS em
           FROM notification_job j JOIN guardian g ON g.id = j.recipient_guardian_id
          WHERE j.status IN ('queued','held_quiet_hours') AND j.scheduled_at <= now()
          ORDER BY j.priority = 'urgent' DESC, j.scheduled_at LIMIT 200 FOR UPDATE OF j SKIP LOCKED`);
      for (const j of jobs) {
        count++;
        const policy = policyOf(j.event_code);
        const want: string[] = j.channels;
        if (budget.exhausted && !policy.critical) {
          await q.exec(`UPDATE notification_job SET status = 'suppressed_budget' WHERE id = $1`, [j.id]);
          continue;
        }
        const results: { channel: Channel; r: SendResult }[] = [];
        let waSent = false;
        if (want.includes('whatsapp')) {
          const tpl = j.wa === 'opted_in' && cfg.whatsapp.enabled ? await this.whatsappTemplate(q, tenantId, j, cfg.whatsapp) : null;
          if (tpl !== null) {
            const r = await this.attempt(q, tenantId, j, 'whatsapp', cfg.whatsapp, j.whatsapp_no || j.mobile, { template: tpl ?? undefined });
            results.push({ channel: 'whatsapp', r });
            waSent = r.status !== 'failed';
          }
        }
        // FR-AUTO-02 / FR-WA-06: SMS when WhatsApp is not possible (no opt-in, opted out, template paused) or failed at once
        if ((want.includes('whatsapp') && !waSent) || (want.includes('sms') && !want.includes('whatsapp'))) {
          if (j.sms !== 'opted_out' && cfg.sms.enabled) results.push({ channel: 'sms', r: await this.attempt(q, tenantId, j, 'sms', cfg.sms, j.mobile, {}) });
        }
        if (want.includes('email') && j.email && j.em !== 'opted_out' && cfg.email.enabled) {
          results.push({ channel: 'email', r: await this.attempt(q, tenantId, j, 'email', cfg.email, j.email, {}) });
        }
        const ok = results.some(x => x.r.status !== 'failed');
        const status = results.length === 0 ? 'suppressed_opt_out' : ok ? 'sent' : 'failed';
        await q.exec(`UPDATE notification_job SET status = $2, fallback_at = $3 WHERE id = $1`,
          [j.id, status, waSent && policy.critical && !results.some(x => x.channel === 'sms') ? new Date(Date.now() + FALLBACK_MINUTES * 60_000) : null]);
      }

      // 2. SMS fallback for critical WhatsApp messages not delivered in time (or failed later via webhook)
      const late = await q.many(
        `SELECT j.id, j.event_code, j.title, j.body, j.link, j.language, j.payload, g.mobile,
                (SELECT status FROM guardian_current_consent c WHERE c.guardian_id = g.id AND c.channel = 'sms') AS sms,
                (SELECT a.status FROM notification_attempt a WHERE a.job_id = j.id AND a.channel = 'whatsapp' ORDER BY a.submitted_at DESC LIMIT 1) AS wa_status
           FROM notification_job j JOIN guardian g ON g.id = j.recipient_guardian_id
          WHERE j.fallback_at <= now() AND NOT j.fallback_done LIMIT 200 FOR UPDATE OF j SKIP LOCKED`);
      for (const j of late) {
        if (!['delivered', 'read'].includes(j.wa_status) && j.sms !== 'opted_out' && cfg.sms.enabled) {
          await this.attempt(q, tenantId, j, 'sms', cfg.sms, j.mobile, { attemptNo: 2 });
          count++;
        }
        await q.exec(`UPDATE notification_job SET fallback_done = true WHERE id = $1`, [j.id]);
      }

      // 3. Push for in-app jobs (FR-WA-07: free push for Mutable events), skipping muted categories
      const pushes = await q.many(
        `SELECT j.id, j.event_code, j.title, j.body, j.link, j.priority, j.recipient_user_id,
                EXISTS (SELECT 1 FROM notification_mute m WHERE m.user_id = j.recipient_user_id AND m.event_code = j.event_code) AS muted
           FROM notification_job j
          WHERE j.recipient_user_id IS NOT NULL AND j.push_sent_at IS NULL AND j.created_at > now() - interval '1 day'
          ORDER BY j.created_at LIMIT 300 FOR UPDATE OF j SKIP LOCKED`);
      for (const j of pushes) {
        await q.exec(`UPDATE notification_job SET push_sent_at = now() WHERE id = $1`, [j.id]);
        if ((policyOf(j.event_code).mutable && j.muted) || !cfg.push.enabled) continue;
        // Only devices whose sign-in session is still valid (signed-out or revoked devices get nothing)
        const devices = await q.many(
          `SELECT pd.id, pd.token FROM push_device pd LEFT JOIN device_session ds ON ds.id = pd.session_id
            WHERE pd.user_id = $1 AND pd.disabled_at IS NULL AND (ds.id IS NULL OR (ds.revoked_at IS NULL AND ds.expires_at > now()))`, [j.recipient_user_id]);
        for (const d of devices) {
          const r = await sendVia('push', cfg.push, { tenantId, to: d.token, subject: j.title, text: j.body, data: { link: j.link ?? '/', event: j.event_code, jobId: j.id }, urgent: j.priority === 'urgent', event: j.event_code });
          await q.exec(
            `INSERT INTO notification_attempt (tenant_id, job_id, channel, to_address, provider, provider_message_id, status, error_code, error_detail, status_updated_at, event_code)
             VALUES ($1,$2,'push',$3,$4,$5,$6,$7,$8,now(),$9) ON CONFLICT (provider, provider_message_id) DO NOTHING`,
            [tenantId, j.id, `device:${d.id}`, cfg.push.provider, r.providerMessageId, r.status === 'submitted' ? 'sent' : r.status, r.errorCode ?? null, r.errorDetail ?? null, j.event_code]);
          if (r.invalidToken) await q.exec(`UPDATE push_device SET disabled_at = now(), disabled_reason = $2 WHERE id = $1`, [d.id, r.errorCode ?? 'invalid token']);
          count++;
        }
      }

      await this.checkAlerts(q, tenantId, budget);
      return count;
    });
    return n;
  }

  /** Template for a WhatsApp job: event template with its variables, else the generic one; null = no usable template (→ SMS). */
  private async whatsappTemplate(q: Q, tenantId: string, j: any, cfg: ProviderConfig): Promise<{ name: string; language: 'en' | 'ur'; params: string[] } | undefined | null> {
    if (cfg.provider === 'dev') return undefined;           // dev provider sends plain text
    const lang = j.language as 'en' | 'ur';
    const vars = { ...(j.payload?.vars ?? {}), title: j.title, link: absLink(j.link) } as Record<string, string>;
    const t = await this.messaging.template(q, tenantId, j.event_code, lang);
    if (t && t.variables.every(v => vars[v] != null)) return { name: t.provider_template_name!, language: lang, params: t.variables.map(v => String(vars[v])) };
    const g = await this.messaging.template(q, tenantId, 'GENERIC', lang);
    if (g) return { name: g.provider_template_name!, language: lang, params: g.variables.map(v => String(vars[v] ?? '')) };
    return null;
  }

  private async attempt(q: Q, tenantId: string, j: any, channel: Channel, cfg: ProviderConfig, to: string,
    o: { template?: { name: string; language: 'en' | 'ur'; params: string[] }; attemptNo?: number }): Promise<SendResult> {
    const text = channel === 'email' ? `${j.body}\n\n${absLink(j.link)}` : j.link && !j.body.includes('http') ? `${j.body} ${absLink(j.link)}` : j.body;
    const r = await sendVia(channel, cfg, { tenantId, to, text, subject: j.title, template: o.template, event: j.event_code, urgent: true });
    await q.exec(
      `INSERT INTO notification_attempt (tenant_id, job_id, channel, to_address, provider, provider_message_id, attempt_no, status, error_code, error_detail, status_updated_at, event_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now(),$11) ON CONFLICT (provider, provider_message_id) DO NOTHING`,
      [tenantId, j.id, channel, to, cfg.provider, r.providerMessageId, o.attemptNo ?? 1, r.status, r.errorCode ?? null, r.errorDetail ?? null, j.event_code]);
    return r;
  }

  // ===================================================== delivery webhooks
  /** Applies provider callbacks: delivery status, inbound keywords, template status (FR-WA-04/05/08). */
  async processWebhook(tenantId: string, provider: string, events: WebhookEvent[]) {
    return this.db.tx(tenantId, async q => {
      const out = { statuses: 0, inbound: 0, templates: 0 };
      for (const e of events) {
        if (e.kind === 'status') {
          const a = await q.one(`SELECT id, job_id, channel, status FROM notification_attempt WHERE provider = $1 AND provider_message_id = $2 FOR UPDATE`, [provider, e.providerMessageId]);
          if (!a) continue;
          const forward = e.status === 'failed' ? !['delivered', 'read'].includes(a.status) : STATUS_RANK[e.status] > STATUS_RANK[a.status];
          if (!forward) continue;
          await q.exec(`UPDATE notification_attempt SET status = $2, error_code = COALESCE($3, error_code), error_detail = COALESCE($4, error_detail),
                          pricing_category = COALESCE($5, pricing_category), cost_amount = COALESCE($6, cost_amount), cost_currency = COALESCE($7, cost_currency), status_updated_at = now()
                        WHERE id = $1`, [a.id, e.status, e.errorCode ?? null, e.errorDetail ?? null, e.pricingCategory ?? null, e.costAmount ?? null, e.costCurrency ?? null]);
          if (e.status !== 'failed') await q.exec(`UPDATE notification_job SET status = $2 WHERE id = $1 AND status IN ('sent','delivered')`, [a.job_id, e.status]);
          // A failed WhatsApp message falls back to SMS straight away (FR-AUTO-02)
          if (e.status === 'failed' && a.channel === 'whatsapp') await q.exec(`UPDATE notification_job SET fallback_at = now(), fallback_done = false WHERE id = $1`, [a.job_id]);
          out.statuses++;
        } else if (e.kind === 'inbound') {
          const word = e.text.trim().toLowerCase();
          const optOut = KEYWORDS_OUT.includes(word), optIn = KEYWORDS_IN.includes(word);
          if (!optOut && !optIn) continue;
          const g = await q.one(`SELECT id, preferred_language FROM guardian WHERE whatsapp_no = $1 OR mobile = $1 ORDER BY whatsapp_no = $1 DESC LIMIT 1`, [e.from]);
          if (!g) continue;
          await q.exec(`INSERT INTO messaging_consent (tenant_id, guardian_id, channel, status, source, consent_text_version, evidence) VALUES ($1,$2,$3,$4,'whatsapp_keyword',$5,$6)`,
            [tenantId, g.id, e.channel, optOut ? 'opted_out' : 'opted_in', config.consentTextVersion, JSON.stringify({ messageId: e.messageId, keyword: e.text, provider })]);
          const ur = g.preferred_language === 'ur';
          const msg = optOut
            ? (ur ? 'آپ کو اب اسکول کے پیغامات اس چینل پر نہیں ملیں گے۔ دوبارہ شروع کرنے کے لیے "شروع" بھیجیں۔' : 'You will no longer receive school messages on this channel. Reply START to subscribe again.')
            : (ur ? 'آپ کو دوبارہ اسکول کے پیغامات ملیں گے۔ بند کرنے کے لیے "بند" بھیجیں۔' : 'You will receive school messages again. Reply STOP to unsubscribe.');
          const cfg = await this.messaging.config(q, tenantId, e.channel);
          await sendVia(e.channel, cfg, { tenantId, to: e.from, text: msg, event: 'CONSENT_CONFIRMATION' });   // reply inside the 24-hour window
          out.inbound++;
        } else if (e.kind === 'template') {
          const lang = e.language?.startsWith('ur') ? 'ur' : 'en';
          const pt = await q.one(`SELECT event_code, body, variables, category FROM message_template WHERE channel = 'whatsapp' AND provider_template_name = $1 AND language = $2
                                   AND (tenant_id = $3 OR tenant_id IS NULL) ORDER BY tenant_id NULLS LAST, version DESC LIMIT 1`, [e.name, lang, tenantId]);
          if (!pt) continue;
          await q.exec(
            `INSERT INTO message_template (tenant_id, event_code, channel, language, provider_template_name, category, body, variables, approval_status, rejection_reason, version)
             SELECT $1,$2,'whatsapp',$3,$4,$5,$6,$7,$8,$9, COALESCE((SELECT max(version) FROM message_template WHERE (tenant_id = $1 OR tenant_id IS NULL) AND event_code = $2 AND channel = 'whatsapp' AND language = $3), 0) + 1`,
            [tenantId, pt.event_code, lang, e.name, pt.category, pt.body, pt.variables, e.status, e.reason ?? null]);
          if (e.status !== 'approved') await this.alert(q, tenantId, `template:${e.name}:${lang}:${e.status}:${new Date().toISOString().slice(0, 10)}`, 'template',
            `WhatsApp template "${e.name}" (${lang}) was ${e.status}${e.reason ? `: ${e.reason}` : ''}. Messages for this event go by SMS until it is approved again.`);
          out.templates++;
        }
      }
      return out;
    });
  }

  // ================================================== budget and alerts
  async budgetState(q: Q, tenantId: string) {
    const s = await q.one(`SELECT (settings->'messaging'->>'monthlyBudget')::numeric AS budget FROM tenant WHERE id = $1`, [tenantId]);
    const spent = await q.one(`SELECT COALESCE(sum(cost_amount), 0)::numeric AS s FROM notification_attempt WHERE submitted_at >= date_trunc('month', now())`);
    const budget = s?.budget ? Number(s.budget) : null;
    const used = Number(spent.s);
    return { budget, spent: used, ratio: budget ? used / budget : 0, exhausted: !!budget && used >= budget };
  }

  /** FR-WA-08: failure rate over 5% in the last hour, budget at 80%. */
  private async checkAlerts(q: Q, tenantId: string, budget: { budget: number | null; ratio: number }) {
    const r = await q.one(`SELECT count(*)::int AS n, count(*) FILTER (WHERE status = 'failed')::int AS f FROM notification_attempt
                            WHERE submitted_at > now() - interval '1 hour' AND channel IN ('whatsapp','sms')`);
    if (r.n >= 20 && r.f / r.n > 0.05) {
      await this.alert(q, tenantId, `failures:${new Date().toISOString().slice(0, 13)}`, 'failure_rate',
        `${r.f} of ${r.n} WhatsApp/SMS messages failed in the last hour (${Math.round((r.f / r.n) * 100)}%). Check the provider and templates.`);
    }
    if (budget.budget && budget.ratio >= 0.8) {
      await this.alert(q, tenantId, `budget:${new Date().toISOString().slice(0, 7)}:${budget.ratio >= 1 ? 100 : 80}`, 'budget',
        budget.ratio >= 1 ? 'The monthly messaging budget is used up. Only critical messages (absence, receipts, result hold, OTP) are being sent.'
          : `The monthly messaging budget is ${Math.round(budget.ratio * 100)}% used.`);
    }
  }

  async alert(q: Q, tenantId: string, key: string, kind: 'template' | 'failure_rate' | 'budget' | 'provider', message: string) {
    const ins = await q.one(`INSERT INTO messaging_alert (tenant_id, alert_key, kind, message) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id, alert_key) DO NOTHING RETURNING id`,
      [tenantId, key, kind, message]);
    if (!ins) return;
    const admins = (await q.many<{ user_id: string }>(
      `SELECT DISTINCT ur.user_id FROM user_role ur JOIN role r ON r.id = ur.role_id WHERE r.code = 'school_admin' AND (ur.valid_to IS NULL OR ur.valid_to >= current_date)`)).map(x => x.user_id);
    await this.notify(q, tenantId, { event: 'MESSAGING_ALERT', dedupeKey: `alert:${ins.id}`, toUsers: admins, title: 'Messaging alert', body: message, link: '/integrations?tab=alerts', priority: 'urgent' });
  }

  // ------------------------------------------------------------- inbox
  inbox(tenantId: string, userId: string, limit = 50) {
    return this.db.tx(tenantId, async q => ({
      data: await q.many(
        `SELECT id, event_code AS "event", title, body, link, priority, created_at AS "createdAt", read_at AS "readAt"
           FROM notification_job WHERE recipient_user_id = $1 ORDER BY created_at DESC LIMIT $2`, [userId, limit]),
      unread: (await q.one(`SELECT count(*)::int AS n FROM notification_job WHERE recipient_user_id = $1 AND read_at IS NULL`, [userId])).n,
    }));
  }

  markRead(tenantId: string, userId: string, id?: string) {
    return this.db.tx(tenantId, q => q.exec(
      `UPDATE notification_job SET read_at = now() WHERE recipient_user_id = $1 AND read_at IS NULL AND ($2::uuid IS NULL OR id = $2)`, [userId, id ?? null]));
  }
}
