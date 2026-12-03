/**
 * Messaging, push and email provider adapters (SRS 7.2, 7.5, FR-WA-10, NFR-ARCH-06).
 * Business logic only sees send() and parseWebhook(); the provider is chosen per
 * school in integration_config, so a BSP or gateway can change without code changes.
 *
 * Providers
 *   whatsapp: dev | meta_cloud (WhatsApp Cloud API, directly or through a BSP that exposes it)
 *   sms:      dev | twilio | generic_http (most Pakistani SMS gateways: JSON POST + API key)
 *   email:    dev | smtp | postmark
 *   push:     dev | expo (Expo push service → FCM/APNs) | fcm (Firebase HTTP v1)
 */
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { config } from '../config';
import { Errors } from '../common/errors';

export type Channel = 'whatsapp' | 'sms' | 'email' | 'push';
export interface ProviderConfig { provider: string; publicConfig: Record<string, any>; secret: Record<string, string>; enabled: boolean }

export interface SendInput {
  tenantId: string;
  to: string;                                      // E.164 mobile, email address or push token
  text: string;
  subject?: string;                                // email subject / push title
  template?: { name: string; language: 'en' | 'ur'; params: string[] };   // WhatsApp template
  data?: Record<string, string>;                   // push payload (e.g. link)
  urgent?: boolean;
}
export interface SendResult {
  providerMessageId: string;
  status: 'submitted' | 'sent' | 'delivered' | 'failed';
  errorCode?: string;
  errorDetail?: string;
  invalidToken?: boolean;                          // push token no longer valid → disable device
  pricingCategory?: string;
}

export type WebhookEvent =
  | { kind: 'status'; providerMessageId: string; status: 'sent' | 'delivered' | 'read' | 'failed'; errorCode?: string; errorDetail?: string; pricingCategory?: string; costAmount?: number; costCurrency?: string }
  | { kind: 'inbound'; channel: 'whatsapp' | 'sms'; from: string; text: string; messageId: string }
  | { kind: 'template'; name: string; language: string; status: 'approved' | 'rejected' | 'paused' | 'disabled'; reason?: string };

const hmacHex = (key: string, s: string | Buffer, alg = 'sha256') => crypto.createHmac(alg, key).update(s).digest('hex');
const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
/** Key for signing dev-provider webhooks (tests and the dev outbox "simulate" buttons). */
export const devKey = (tenantId: string) => hmacHex(config.jwtSecret, `dev-messaging:${tenantId}`);
export const webhookUrl = (provider: string, tenantId: string) => `${config.publicWebUrl}/api/v1/webhooks/messaging/${provider}?t=${tenantId}`;

/** Fields each provider needs; validated when an admin saves the configuration. */
export const PROVIDER_FIELDS: Record<string, { kinds: (Channel | 'video')[]; public: string[]; secret: string[]; optionalPublic?: string[] }> = {
  dev: { kinds: ['whatsapp', 'sms', 'email', 'push', 'video'], public: [], secret: [] },
  bigbluebutton: { kinds: ['video'], public: ['url'], secret: ['sharedSecret'], optionalPublic: ['checksumAlgorithm'] },
  jaas: { kinds: ['video'], public: ['appId', 'kid'], secret: ['privateKey'] },
  meta_cloud: { kinds: ['whatsapp'], public: ['phoneNumberId', 'wabaId', 'verifyToken'], secret: ['accessToken', 'appSecret'], optionalPublic: ['apiVersion', 'displayName'] },
  twilio: { kinds: ['sms'], public: ['accountSid'], secret: ['authToken'], optionalPublic: ['from', 'messagingServiceSid'] },
  generic_http: { kinds: ['sms'], public: ['url', 'senderId'], secret: ['apiKey'], optionalPublic: ['authHeader', 'idField'] },
  smtp: { kinds: ['email'], public: ['host', 'port', 'from'], secret: ['password'], optionalPublic: ['user', 'secure'] },
  postmark: { kinds: ['email'], public: ['from'], secret: ['serverToken', 'webhookPassword'], optionalPublic: ['messageStream'] },
  expo: { kinds: ['push'], public: [], secret: [], optionalPublic: [] },
  fcm: { kinds: ['push'], public: ['projectId', 'clientEmail'], secret: ['privateKey'] },
};

// ----------------------------------------------------------------- dev outbox
export interface OutboxItem { tenantId: string; channel: Channel; to: string; event?: string; text: string; subject?: string; template?: string; at: string; id: string }
const outbox: OutboxItem[] = [];
export const devOutbox = (tenantId: string) => outbox.filter(m => m.tenantId === tenantId).slice(0, 100);

// --------------------------------------------------------------------- send
export async function sendVia(channel: Channel, cfg: ProviderConfig, m: SendInput & { event?: string }): Promise<SendResult> {
  try {
    switch (cfg.provider) {
      case 'dev': return dev(channel, m);
      case 'meta_cloud': return await metaCloud(cfg, m);
      case 'twilio': return await twilio(cfg, m);
      case 'generic_http': return await genericHttp(cfg, m);
      case 'smtp': return await smtp(cfg, m);
      case 'postmark': return await postmark(cfg, m);
      case 'expo': return await expoPush(cfg, m);
      case 'fcm': return await fcmPush(cfg, m);
      default: return { providerMessageId: `none_${crypto.randomUUID()}`, status: 'failed', errorCode: 'NO_PROVIDER', errorDetail: `Unknown provider ${cfg.provider}` };
    }
  } catch (e: any) {
    return { providerMessageId: `err_${crypto.randomUUID()}`, status: 'failed', errorCode: e?.code ?? 'PROVIDER_ERROR', errorDetail: String(e?.message ?? e).slice(0, 300) };
  }
}

function dev(channel: Channel, m: SendInput & { event?: string }): SendResult {
  const id = `dev_${crypto.randomUUID()}`;
  outbox.unshift({ tenantId: m.tenantId, channel, to: m.to, event: m.event, text: m.text, subject: m.subject, template: m.template?.name, at: new Date().toISOString(), id });
  if (outbox.length > 500) outbox.pop();
  // Simulated invalid push token for tests: tokens containing "invalid"
  if (channel === 'push' && /invalid/i.test(m.to)) return { providerMessageId: id, status: 'failed', errorCode: 'DeviceNotRegistered', invalidToken: true };
  return { providerMessageId: id, status: 'sent' };
}

async function metaCloud(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const v = cfg.publicConfig.apiVersion || 'v21.0';
  const to = m.to.replace(/^\+/, '');
  const body = m.template
    ? { messaging_product: 'whatsapp', to, type: 'template',
        template: { name: m.template.name, language: { code: m.template.language },
          components: m.template.params.length ? [{ type: 'body', parameters: m.template.params.map(p => ({ type: 'text', text: p.slice(0, 1000) })) }] : [] } }
    : { messaging_product: 'whatsapp', to, type: 'text', text: { body: m.text.slice(0, 4096) } };
  const r = await fetch(`https://graph.facebook.com/${v}/${cfg.publicConfig.phoneNumberId}/messages`, {
    method: 'POST', headers: { Authorization: `Bearer ${cfg.secret.accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: String(j?.error?.code ?? r.status), errorDetail: j?.error?.message };
  return { providerMessageId: j.messages?.[0]?.id, status: 'submitted' };
}

async function twilio(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const p = new URLSearchParams({ To: m.to, Body: m.text.slice(0, 1600), StatusCallback: webhookUrl('twilio', m.tenantId) });
  if (cfg.publicConfig.messagingServiceSid) p.set('MessagingServiceSid', cfg.publicConfig.messagingServiceSid); else p.set('From', cfg.publicConfig.from);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${cfg.publicConfig.accountSid}/Messages.json`, {
    method: 'POST', body: p,
    headers: { Authorization: 'Basic ' + Buffer.from(`${cfg.publicConfig.accountSid}:${cfg.secret.authToken}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: String(j?.code ?? r.status), errorDetail: j?.message };
  return { providerMessageId: j.sid, status: 'submitted' };
}

async function genericHttp(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const header = cfg.publicConfig.authHeader || 'Authorization';
  const r = await fetch(cfg.publicConfig.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [header]: header === 'Authorization' ? `Bearer ${cfg.secret.apiKey}` : cfg.secret.apiKey },
    body: JSON.stringify({ to: m.to, message: m.text, sender: cfg.publicConfig.senderId, callback_url: webhookUrl('generic_http', m.tenantId) }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: String(r.status), errorDetail: JSON.stringify(j).slice(0, 300) };
  return { providerMessageId: String(j?.[cfg.publicConfig.idField || 'id'] ?? `gh_${crypto.randomUUID()}`), status: 'submitted' };
}

async function smtp(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const t = nodemailer.createTransport({ host: cfg.publicConfig.host, port: Number(cfg.publicConfig.port || 587), secure: String(cfg.publicConfig.secure) === 'true',
    auth: { user: cfg.publicConfig.user || cfg.publicConfig.from, pass: cfg.secret.password } });
  const info = await t.sendMail({ from: cfg.publicConfig.from, to: m.to, subject: m.subject || 'School Portal', text: m.text });
  return { providerMessageId: info.messageId, status: 'sent' };
}

async function postmark(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const r = await fetch('https://api.postmarkapp.com/email', {
    method: 'POST', headers: { 'X-Postmark-Server-Token': cfg.secret.serverToken, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ From: cfg.publicConfig.from, To: m.to, Subject: m.subject || 'School Portal', TextBody: m.text, MessageStream: cfg.publicConfig.messageStream || 'outbound' }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || j.ErrorCode) return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: String(j.ErrorCode ?? r.status), errorDetail: j.Message };
  return { providerMessageId: j.MessageID, status: 'submitted' };
}

async function expoPush(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const r = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(cfg.secret.accessToken ? { Authorization: `Bearer ${cfg.secret.accessToken}` } : {}) },
    body: JSON.stringify([{ to: m.to, title: m.subject, body: m.text.slice(0, 500), data: m.data ?? {}, sound: 'default', priority: m.urgent ? 'high' : 'default', channelId: m.urgent ? 'urgent' : 'default' }]),
  });
  const j: any = await r.json().catch(() => ({}));
  const t = j?.data?.[0];
  if (!r.ok || !t) return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: String(r.status), errorDetail: JSON.stringify(j).slice(0, 300) };
  if (t.status === 'error') return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: t.details?.error ?? 'error', errorDetail: t.message, invalidToken: t.details?.error === 'DeviceNotRegistered' };
  return { providerMessageId: t.id, status: 'sent' };
}

let fcmToken: { key: string; token: string; exp: number } | null = null;
async function fcmAccessToken(cfg: ProviderConfig) {
  const key = cfg.publicConfig.clientEmail;
  if (fcmToken && fcmToken.key === key && fcmToken.exp > Date.now() + 60_000) return fcmToken.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: key, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(cfg.secret.privateKey.replace(/\\n/g, '\n')).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  const j: any = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error_description ?? 'FCM auth failed'), { code: 'FCM_AUTH' });
  fcmToken = { key, token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return fcmToken.token;
}

async function fcmPush(cfg: ProviderConfig, m: SendInput): Promise<SendResult> {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${cfg.publicConfig.projectId}/messages:send`, {
    method: 'POST', headers: { Authorization: `Bearer ${await fcmAccessToken(cfg)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token: m.to, notification: { title: m.subject, body: m.text.slice(0, 500) }, data: m.data ?? {},
      android: { priority: m.urgent ? 'HIGH' : 'NORMAL' }, apns: { headers: { 'apns-priority': m.urgent ? '10' : '5' } } } }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) {
    const code = j?.error?.details?.find?.((d: any) => d.errorCode)?.errorCode ?? j?.error?.status ?? String(r.status);
    return { providerMessageId: `fail_${crypto.randomUUID()}`, status: 'failed', errorCode: code, errorDetail: j?.error?.message, invalidToken: code === 'UNREGISTERED' || r.status === 404 };
  }
  return { providerMessageId: j.name, status: 'sent' };
}

// ------------------------------------------------------------------ webhooks
/** Meta's subscription check: GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=… */
export function verifySubscription(cfg: ProviderConfig, q: Record<string, string>) {
  if (q['hub.mode'] === 'subscribe' && cfg.publicConfig.verifyToken && q['hub.verify_token'] === cfg.publicConfig.verifyToken) return q['hub.challenge'] ?? '';
  throw Errors.forbidden('Verify token does not match');
}

/** Verifies the signature and normalises a provider callback (FR-API-07, FR-WA-04/05). */
export function parseWebhook(provider: string, cfg: ProviderConfig, raw: Buffer, headers: Record<string, any>, fullUrl: string): WebhookEvent[] {
  const h = (n: string) => headers[n] ?? headers[n.toLowerCase()];
  const text = raw.toString('utf8');
  if (provider === 'dev') {
    const ts = Number(h('x-dev-timestamp'));
    if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) throw Errors.unauthenticated('Webhook timestamp outside the replay window');
    if (!safeEq(String(h('x-dev-signature') ?? ''), hmacHex(devKey(cfg.publicConfig.__tenantId), `${ts}.${text}`))) throw Errors.unauthenticated('Bad webhook signature');
    return (JSON.parse(text).events ?? []) as WebhookEvent[];
  }
  if (provider === 'meta_cloud') {
    const sig = String(h('x-hub-signature-256') ?? '');
    if (!cfg.secret.appSecret || !safeEq(sig, `sha256=${hmacHex(cfg.secret.appSecret, raw)}`)) throw Errors.unauthenticated('Bad webhook signature');
    const body = JSON.parse(text);
    const out: WebhookEvent[] = [];
    for (const e of body.entry ?? []) for (const c of e.changes ?? []) {
      const v = c.value ?? {};
      if (c.field === 'message_template_status_update') {
        out.push({ kind: 'template', name: v.message_template_name, language: v.message_template_language, status: String(v.event).toLowerCase() as any, reason: v.reason });
        continue;
      }
      for (const s of v.statuses ?? []) {
        out.push({ kind: 'status', providerMessageId: s.id, status: s.status, errorCode: s.errors?.[0]?.code ? String(s.errors[0].code) : undefined,
          errorDetail: s.errors?.[0]?.title, pricingCategory: s.pricing?.category });
      }
      for (const msg of v.messages ?? []) {
        out.push({ kind: 'inbound', channel: 'whatsapp', from: `+${msg.from}`, messageId: msg.id, text: msg.text?.body ?? msg.button?.text ?? msg.interactive?.button_reply?.title ?? '' });
      }
    }
    return out;
  }
  if (provider === 'twilio') {
    const params = Object.fromEntries(new URLSearchParams(text));
    const base = fullUrl + Object.keys(params).sort().map(k => k + params[k]).join('');
    const expected = crypto.createHmac('sha1', cfg.secret.authToken ?? '').update(base).digest('base64');
    if (!safeEq(String(h('x-twilio-signature') ?? ''), expected)) throw Errors.unauthenticated('Bad webhook signature');
    if (params.MessageStatus) {
      const map: Record<string, any> = { sent: 'sent', delivered: 'delivered', undelivered: 'failed', failed: 'failed', read: 'read' };
      return map[params.MessageStatus] ? [{ kind: 'status', providerMessageId: params.MessageSid, status: map[params.MessageStatus], errorCode: params.ErrorCode || undefined }] : [];
    }
    return params.Body != null ? [{ kind: 'inbound', channel: 'sms', from: params.From, text: params.Body, messageId: params.MessageSid }] : [];
  }
  if (provider === 'postmark') {
    const auth = String(h('authorization') ?? '');
    const expected = 'Basic ' + Buffer.from(`postmark:${cfg.secret.webhookPassword ?? ''}`).toString('base64');
    if (!cfg.secret.webhookPassword || !safeEq(auth, expected)) throw Errors.unauthenticated('Bad webhook credentials');
    const b = JSON.parse(text);
    if (b.RecordType === 'Delivery') return [{ kind: 'status', providerMessageId: b.MessageID, status: 'delivered' }];
    if (b.RecordType === 'Bounce' || b.RecordType === 'SpamComplaint') return [{ kind: 'status', providerMessageId: b.MessageID, status: 'failed', errorCode: b.Type ?? b.RecordType, errorDetail: b.Description }];
    if (b.RecordType === 'Open') return [{ kind: 'status', providerMessageId: b.MessageID, status: 'read' }];
    return [];
  }
  if (provider === 'generic_http') {
    if (!cfg.secret.webhookSecret || !safeEq(String(h('x-webhook-secret') ?? ''), cfg.secret.webhookSecret)) throw Errors.unauthenticated('Bad webhook secret');
    const b = JSON.parse(text);
    const st = String(b.status).toLowerCase();
    const status = st.includes('deliver') ? 'delivered' : st.includes('fail') || st.includes('reject') ? 'failed' : 'sent';
    return [{ kind: 'status', providerMessageId: String(b.id ?? b.message_id), status, errorCode: b.error_code }];
  }
  throw Errors.notFound('Messaging provider');
}

/** Builds a signed dev-provider webhook (used by tests and the dev outbox). */
export function devWebhook(tenantId: string, events: WebhookEvent[]) {
  const body = JSON.stringify({ events });
  const ts = Math.floor(Date.now() / 1000);
  return { body, headers: { 'x-dev-timestamp': String(ts), 'x-dev-signature': hmacHex(devKey(tenantId), `${ts}.${body}`) } };
}
