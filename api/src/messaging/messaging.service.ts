import { Injectable, Logger } from '@nestjs/common';
import { Db, Q } from '../db/db.service';
import { decrypt } from '../common/crypto';
import { Channel, devOutbox, ProviderConfig, SendResult, sendVia } from './providers';

export interface OutboundMessage {
  tenantId: string;
  to: string;                    // E.164 mobile or email
  channel: 'sms' | 'whatsapp' | 'email';
  event: string;                 // e.g. OTP, ADMISSION_RECEIVED, INVITATION
  text: string;
  subject?: string;
  language?: 'en' | 'ur';
  /** Template variables for WhatsApp (SRS 7.5.2). */
  vars?: Record<string, string>;
}

export interface TemplateRow { id: string; provider_template_name: string | null; body: string; variables: string[]; approval_status: string }

/**
 * Messaging adapter (NFR-ARCH-06, FR-WA-10). The provider for each channel comes
 * from the school's integration_config; with none configured the development
 * provider is used, which keeps messages in the dev outbox.
 */
@Injectable()
export class MessagingService {
  private readonly log = new Logger('Messaging');
  constructor(private readonly db: Db) {}

  async config(q: Q, tenantId: string, kind: Channel | 'video'): Promise<ProviderConfig> {
    const r = await q.one(`SELECT provider, public_config, secret, enabled FROM integration_config WHERE tenant_id = $1 AND kind = $2`, [tenantId, kind]);
    if (!r) return { provider: 'dev', publicConfig: { __tenantId: tenantId }, secret: {}, enabled: true };
    return { provider: r.provider, publicConfig: { ...r.public_config, __tenantId: tenantId }, secret: r.secret ? JSON.parse(decrypt(r.secret)!) : {}, enabled: r.enabled };
  }

  /** Latest approved WhatsApp template for an event and language (school copy first, then platform). */
  async template(q: Q, tenantId: string, event: string, language: 'en' | 'ur'): Promise<TemplateRow | null> {
    const t = await q.one<TemplateRow>(
      `SELECT id, provider_template_name, body, variables, approval_status FROM message_template
        WHERE channel = 'whatsapp' AND event_code = $1 AND language = $2 AND (tenant_id = $3 OR tenant_id IS NULL)
        ORDER BY tenant_id NULLS LAST, version DESC LIMIT 1`, [event, language, tenantId]);
    return t && t.approval_status === 'approved' ? t : null;
  }

  /** Direct send (OTP, admission acknowledgement, invitations): not tied to a notification job. */
  async send(m: OutboundMessage): Promise<SendResult & { provider: string }> {
    return this.db.tx(m.tenantId, async q => {
      let channel: Channel = m.channel;
      let cfg = await this.config(q, m.tenantId, channel);
      let template: { name: string; language: 'en' | 'ur'; params: string[] } | undefined;
      if (channel === 'whatsapp' && cfg.provider !== 'dev') {
        const lang = m.language ?? 'en';
        const t = await this.template(q, m.tenantId, m.event, lang);
        const vars: Record<string, string> = { ...(m.vars ?? {}), ...(m.event === 'OTP' && !m.vars?.code ? { code: m.text.match(/\b\d{4,8}\b/)?.[0] ?? '' } : {}) };
        if (t && t.variables.every(v => vars[v] != null)) template = { name: t.provider_template_name!, language: lang, params: t.variables.map(v => vars[v]) };
        if (!template || !cfg.enabled) { channel = 'sms'; cfg = await this.config(q, m.tenantId, 'sms'); }   // no usable template → SMS
      }
      if (!cfg.enabled) cfg = { provider: 'dev', publicConfig: { __tenantId: m.tenantId }, secret: {}, enabled: true };
      const r = await sendVia(channel, cfg, { tenantId: m.tenantId, to: m.to, text: m.text, subject: m.subject, template, event: m.event, urgent: true });
      if (cfg.provider === 'dev') this.log.log(`[dev ${channel}] → ${m.to} (${m.event}): ${m.text}`);
      else if (r.status === 'failed') this.log.warn(`${channel} via ${cfg.provider} failed for ${m.event}: ${r.errorCode} ${r.errorDetail ?? ''}`);
      return { ...r, provider: cfg.provider };
    });
  }

  recent(tenantId: string) {
    return devOutbox(tenantId).map(m => ({ tenantId: m.tenantId, to: m.to, channel: m.channel, event: m.event ?? '', text: m.text, at: m.at, template: m.template, subject: m.subject }));
  }
}
