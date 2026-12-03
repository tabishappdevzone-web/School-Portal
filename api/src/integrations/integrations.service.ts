import { Injectable } from '@nestjs/common';
import { Db } from '../db/db.service';
import { AuthCtx } from '../auth/auth.context';
import { audit } from '../common/audit';
import { encrypt } from '../common/crypto';
import { Errors } from '../common/errors';
import { MessagingService } from '../messaging/messaging.service';
import { Channel, parseWebhook, PROVIDER_FIELDS, sendVia, verifySubscription, webhookUrl } from '../messaging/providers';
import { EVENTS, MUTABLE_EVENTS, policyOf } from '../notifications/events';
import { NotificationsService } from '../notifications/notifications.service';

const actor = (a: AuthCtx) => ({ tenantId: a.tenantId, userId: a.userId, ip: a.ip, requestId: a.requestId });
export const KINDS = ['whatsapp', 'sms', 'email', 'push', 'video'] as const;
export type Kind = (typeof KINDS)[number];

@Injectable()
export class IntegrationsService {
  constructor(private readonly db: Db, private readonly messaging: MessagingService, private readonly notifications: NotificationsService) {}

  // ------------------------------------------------------------ providers
  list(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const out = [];
      for (const kind of KINDS) {
        const c = await this.messaging.config(q, a.tenantId, kind);
        const { __tenantId, ...pub } = c.publicConfig;
        out.push({ kind, provider: c.provider, enabled: c.enabled, publicConfig: pub,
          secretsSet: Object.fromEntries((PROVIDER_FIELDS[c.provider]?.secret ?? []).map(k => [k, !!c.secret[k]])),
          webhookUrl: kind === 'video' || kind === 'push' ? null : webhookUrl(c.provider, a.tenantId),
          providers: Object.entries(PROVIDER_FIELDS).filter(([, f]) => f.kinds.includes(kind)).map(([p, f]) => ({ provider: p, public: f.public, optionalPublic: f.optionalPublic ?? [], secret: f.secret })) });
      }
      const budget = await this.notifications.budgetState(q, a.tenantId);
      return { integrations: out, budget };
    });
  }

  put(a: AuthCtx, kind: Kind, b: { provider: string; enabled: boolean; publicConfig: Record<string, string>; secret?: Record<string, string> }) {
    const f = PROVIDER_FIELDS[b.provider];
    if (!f || !f.kinds.includes(kind)) throw Errors.field('provider', `${b.provider} cannot be used for ${kind}`);
    return this.db.tx(a.tenantId, async q => {
      const old = await this.messaging.config(q, a.tenantId, kind);
      const secret = { ...(old.provider === b.provider ? old.secret : {}), ...Object.fromEntries(Object.entries(b.secret ?? {}).filter(([, v]) => v)) };
      const missingPub = f.public.filter(k => !b.publicConfig?.[k]);
      const missingSec = f.secret.filter(k => !secret[k]);
      if (missingPub.length || missingSec.length) throw Errors.field(missingPub.length ? 'publicConfig' : 'secret', `Missing: ${[...missingPub, ...missingSec].join(', ')}`);
      const pub = Object.fromEntries(Object.entries(b.publicConfig ?? {}).filter(([k]) => [...f.public, ...(f.optionalPublic ?? [])].includes(k)));
      await q.exec(
        `INSERT INTO integration_config (tenant_id, kind, provider, public_config, secret, enabled, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id, kind) DO UPDATE SET provider = EXCLUDED.provider, public_config = EXCLUDED.public_config, secret = EXCLUDED.secret,
           enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [a.tenantId, kind, b.provider, JSON.stringify(pub), Object.keys(secret).length ? encrypt(JSON.stringify(secret)) : null, b.enabled, a.userId]);
      await audit(q, actor(a), 'integration.changed', 'tenant', a.tenantId, { kind, provider: old.provider }, { kind, provider: b.provider, enabled: b.enabled, publicConfig: pub });
      return { kind, provider: b.provider, enabled: b.enabled };
    });
  }

  /** Sends a test message through the configured provider (go-live checklist 7.5.3). */
  test(a: AuthCtx, kind: Channel, to: string) {
    return this.db.tx(a.tenantId, async q => {
      const cfg = await this.messaging.config(q, a.tenantId, kind);
      const school = (await q.one(`SELECT name FROM tenant WHERE id = $1`, [a.tenantId])).name;
      const tpl = kind === 'whatsapp' && cfg.provider !== 'dev' ? await this.messaging.template(q, a.tenantId, 'GENERIC', 'en') : null;
      const r = await sendVia(kind, cfg, { tenantId: a.tenantId, to, subject: `${school}: test message`, text: `Test message from ${school} School Portal.`,
        template: tpl ? { name: tpl.provider_template_name!, language: 'en', params: ['Test message', 'https://example.com'] } : undefined, event: 'TEST' });
      await audit(q, actor(a), 'integration.tested', 'tenant', a.tenantId, undefined, { kind, provider: cfg.provider, status: r.status });
      return { provider: cfg.provider, ...r };
    });
  }

  async settings(a: AuthCtx, b: { monthlyBudget: number | null }) {
    return this.db.tx(a.tenantId, async q => {
      await q.exec(`UPDATE tenant SET settings = jsonb_set(COALESCE(settings,'{}'), '{messaging}', COALESCE(settings->'messaging','{}') || $2::jsonb) WHERE id = $1`,
        [a.tenantId, JSON.stringify({ monthlyBudget: b.monthlyBudget })]);
      await audit(q, actor(a), 'messaging.budget_changed', 'tenant', a.tenantId, undefined, b);
      return this.notifications.budgetState(q, a.tenantId);
    });
  }

  // -------------------------------------------------- templates and events
  templates(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT DISTINCT ON (event_code, channel, language) id, event_code AS "eventCode", channel, language, provider_template_name AS "providerTemplateName",
              category, body, variables, approval_status AS "approvalStatus", rejection_reason AS "rejectionReason", version, tenant_id IS NULL AS "platform", updated_at AS "updatedAt"
         FROM message_template WHERE tenant_id = $1 OR tenant_id IS NULL
        ORDER BY event_code, channel, language, tenant_id NULLS LAST, version DESC`, [a.tenantId]));
  }

  /** FR-AUTO-06: school edits template text; WhatsApp changes need Meta approval again (dev provider: approved at once). */
  saveTemplate(a: AuthCtx, b: { eventCode: string; channel: 'whatsapp' | 'sms' | 'email' | 'push'; language: 'en' | 'ur'; body: string; providerTemplateName?: string | null }) {
    return this.db.tx(a.tenantId, async q => {
      const base = await q.one(`SELECT provider_template_name, category, variables FROM message_template WHERE event_code = $1 AND channel = $2 AND language = $3
                                 AND (tenant_id = $4 OR tenant_id IS NULL) ORDER BY tenant_id NULLS LAST, version DESC LIMIT 1`, [b.eventCode, b.channel, b.language, a.tenantId]);
      const variables = [...new Set([...b.body.matchAll(/\{(\w+)\}/g)].map(m => m[1]))];
      if (base && base.variables.some((v: string) => !variables.includes(v))) throw Errors.field('body', `Keep every variable: ${base.variables.map((v: string) => `{${v}}`).join(', ')}`);
      const wa = await this.messaging.config(q, a.tenantId, 'whatsapp');
      const status = b.channel === 'whatsapp' && wa.provider !== 'dev' ? 'submitted' : 'approved';
      const row = await q.one(
        `INSERT INTO message_template (tenant_id, event_code, channel, language, provider_template_name, category, body, variables, approval_status, version, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, COALESCE((SELECT max(version) FROM message_template WHERE (tenant_id = $1 OR tenant_id IS NULL) AND event_code = $2 AND channel = $3 AND language = $4), 0) + 1, $10)
         RETURNING id, version, approval_status AS "approvalStatus"`,
        [a.tenantId, b.eventCode, b.channel, b.language, b.providerTemplateName ?? base?.provider_template_name ?? null, base?.category ?? 'utility', b.body, variables, status, a.userId]);
      await audit(q, actor(a), 'template.changed', 'message_template', row.id, undefined, b);
      return row;
    });
  }

  events(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const over = new Map((await q.many(`SELECT event_code, channels FROM event_channel_setting`)).map(r => [r.event_code, r.channels]));
      return Object.entries(EVENTS).map(([code, p]) => ({ code, label: p.label, group: p.group, mutable: !!p.mutable, critical: !!p.critical,
        defaultChannels: p.channels, channels: over.get(code) ?? p.channels, customised: over.has(code) }));
    });
  }

  setEventChannels(a: AuthCtx, code: string, channels: Channel[] | null) {
    if (!EVENTS[code]) throw Errors.notFound('Event');
    if (channels && policyOf(code).critical && !channels.some(c => c === 'whatsapp' || c === 'sms')) throw Errors.field('channels', 'Critical messages must go by WhatsApp or SMS');
    return this.db.tx(a.tenantId, async q => {
      if (!channels) await q.exec(`DELETE FROM event_channel_setting WHERE event_code = $1`, [code]);
      else await q.exec(`INSERT INTO event_channel_setting (tenant_id, event_code, channels, updated_by) VALUES ($1,$2,$3,$4)
                          ON CONFLICT (tenant_id, event_code) DO UPDATE SET channels = EXCLUDED.channels, updated_by = EXCLUDED.updated_by, updated_at = now()`, [a.tenantId, code, channels, a.userId]);
      await audit(q, actor(a), 'event.channels_changed', 'tenant', a.tenantId, undefined, { code, channels });
      return { code, channels: channels ?? policyOf(code).channels };
    });
  }

  // ------------------------------------------------------- report and alerts
  /** FR-WA-09: monthly cost and delivery per channel and event, from provider-reported data. */
  report(a: AuthCtx, month: string) {
    return this.db.tx(a.tenantId, async q => {
      const rows = await q.many(
        `SELECT channel, COALESCE(event_code, '—') AS event, count(*)::int AS sent,
                count(*) FILTER (WHERE status IN ('delivered','read'))::int AS delivered, count(*) FILTER (WHERE status = 'read')::int AS read,
                count(*) FILTER (WHERE status = 'failed')::int AS failed, COALESCE(sum(cost_amount), 0)::numeric(12,2) AS cost
           FROM notification_attempt WHERE to_char(submitted_at, 'YYYY-MM') = $1 GROUP BY 1, 2 ORDER BY 1, cost DESC, sent DESC`, [month]);
      const byChannel = await q.many(
        `SELECT channel, count(*)::int AS sent, count(*) FILTER (WHERE status = 'failed')::int AS failed, COALESCE(sum(cost_amount), 0)::numeric(12,2) AS cost
           FROM notification_attempt WHERE to_char(submitted_at, 'YYYY-MM') = $1 GROUP BY 1 ORDER BY 1`, [month]);
      return { month, byChannel, rows, budget: await this.notifications.budgetState(q, a.tenantId) };
    });
  }

  alerts(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT al.id, al.kind, al.message, al.created_at AS "createdAt", al.acknowledged_at AS "acknowledgedAt", u.full_name AS "acknowledgedBy"
         FROM messaging_alert al LEFT JOIN app_user u ON u.id = al.acknowledged_by ORDER BY al.acknowledged_at IS NULL DESC, al.created_at DESC LIMIT 100`));
  }

  ackAlert(a: AuthCtx, id: string) {
    return this.db.tx(a.tenantId, async q => {
      const n = await q.exec(`UPDATE messaging_alert SET acknowledged_at = now(), acknowledged_by = $2 WHERE id = $1 AND acknowledged_at IS NULL`, [id, a.userId]);
      if (!n) throw Errors.notFound('Alert');
      return { id };
    });
  }

  // --------------------------------------------- my preferences and devices
  preferences(a: AuthCtx) {
    return this.db.tx(a.tenantId, async q => {
      const muted = new Set((await q.many(`SELECT event_code FROM notification_mute WHERE user_id = $1`, [a.userId])).map(r => r.event_code));
      return { events: MUTABLE_EVENTS.map(code => ({ code, label: EVENTS[code].label, group: EVENTS[code].group, muted: muted.has(code) })),
        note: 'Attendance, fee, result and safety messages cannot be muted.' };
    });
  }

  setPreferences(a: AuthCtx, muted: string[]) {
    const bad = muted.filter(m => !MUTABLE_EVENTS.includes(m));
    if (bad.length) throw Errors.field('muted', `These messages cannot be muted: ${bad.join(', ')}`);
    return this.db.tx(a.tenantId, async q => {
      await q.exec(`DELETE FROM notification_mute WHERE user_id = $1`, [a.userId]);
      for (const m of muted) await q.exec(`INSERT INTO notification_mute (tenant_id, user_id, event_code) VALUES ($1,$2,$3)`, [a.tenantId, a.userId, m]);
      return this.preferences(a);
    });
  }

  registerDevice(a: AuthCtx, b: { token: string; platform: 'android' | 'ios' | 'web'; appVersion?: string; deviceLabel?: string }) {
    return this.db.tx(a.tenantId, async q => {
      const row = await q.one(
        `INSERT INTO push_device (tenant_id, user_id, session_id, token, platform, app_version, device_label) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (tenant_id, token) DO UPDATE SET user_id = EXCLUDED.user_id, session_id = EXCLUDED.session_id, platform = EXCLUDED.platform,
           app_version = EXCLUDED.app_version, device_label = EXCLUDED.device_label, last_seen_at = now(), disabled_at = NULL, disabled_reason = NULL
         RETURNING id`, [a.tenantId, a.userId, a.sessionId, b.token, b.platform, b.appVersion ?? null, b.deviceLabel ?? null]);
      return { id: row.id };
    });
  }

  unregisterDevice(a: AuthCtx, token: string) {
    return this.db.tx(a.tenantId, q => q.exec(`UPDATE push_device SET disabled_at = now(), disabled_reason = 'signed out' WHERE user_id = $1 AND token = $2`, [a.userId, token]));
  }

  myDevices(a: AuthCtx) {
    return this.db.tx(a.tenantId, q => q.many(
      `SELECT id, platform, app_version AS "appVersion", device_label AS "deviceLabel", last_seen_at AS "lastSeenAt", disabled_at AS "disabledAt", disabled_reason AS "disabledReason"
         FROM push_device WHERE user_id = $1 ORDER BY last_seen_at DESC`, [a.userId]));
  }

  // ------------------------------------------------------------ webhooks
  async verify(provider: string, tenantId: string, query: Record<string, string>) {
    const cfg = await this.db.tx(tenantId, q => this.messaging.config(q, tenantId, 'whatsapp'));
    if (cfg.provider !== provider) throw Errors.notFound('Messaging provider');
    return verifySubscription(cfg, query);
  }

  async webhook(provider: string, tenantId: string, raw: Buffer, headers: Record<string, any>, fullUrl: string) {
    const kind: Channel = provider === 'meta_cloud' ? 'whatsapp' : provider === 'twilio' || provider === 'generic_http' ? 'sms' : provider === 'postmark' ? 'email' : 'whatsapp';
    const cfg = await this.db.tx(tenantId, async q => {
      if (provider === 'dev') return this.messaging.config(q, tenantId, 'whatsapp').then(c => ({ ...c, provider: 'dev', publicConfig: { ...c.publicConfig, __tenantId: tenantId } }));
      return this.messaging.config(q, tenantId, kind);
    });
    if (provider !== 'dev' && cfg.provider !== provider) throw Errors.notFound('Messaging provider');
    const events = parseWebhook(provider, cfg, raw, headers, fullUrl);
    return this.notifications.processWebhook(tenantId, provider, events);
  }
}
