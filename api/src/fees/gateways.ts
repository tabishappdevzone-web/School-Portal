import crypto from 'node:crypto';
import { config } from '../config';
import { Errors } from '../common/errors';

/**
 * Payment adapter (SRS 7.3, NFR-ARCH-06): the fee domain talks to one
 * interface; each school has one active provider. The portal never sees card
 * data — every provider uses a hosted checkout page and a signed webhook.
 *
 *  - sandbox       : built-in test gateway for development and UAT (no keys)
 *  - stripe        : Stripe Checkout, for schools registered where Stripe operates
 *  - local_gateway : SBP-licensed Pakistani aggregator (PayFast, Safepay, …) using
 *                    signed redirect + signed webhook. Field names follow a
 *                    common pattern and must be confirmed against the chosen
 *                    provider's integration guide at onboarding (OD-01).
 */
export interface CheckoutInput {
  tenantId: string; transactionId: string; amount: string; currency: string; description: string;
  returnUrl: string; customerEmail?: string | null; customerMobile?: string | null;
}
export interface CheckoutResult { redirectUrl: string; providerRef: string }
/** Normalised event from a verified webhook. */
export interface ProviderEvent { eventId: string; tenantId: string; transactionId: string | null; providerRef: string; status: 'succeeded' | 'failed' | 'pending'; amount?: string; method?: string; raw: unknown }

export interface GatewayConfig { provider: 'sandbox' | 'stripe' | 'local_gateway'; providerName?: string | null; publicConfig: Record<string, any>; secret: Record<string, any> }

const hmacHex = (key: string, data: string) => crypto.createHmac('sha256', key).update(data).digest('hex');
const safeEq = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The sandbox signs its own events with a key derived from the server secret. */
export const sandboxKey = (tenantId: string) => hmacHex(config.jwtSecret, `sandbox-webhook:${tenantId}`);

export async function createCheckout(g: GatewayConfig, c: CheckoutInput): Promise<CheckoutResult> {
  if (g.provider === 'sandbox') {
    const sig = hmacHex(sandboxKey(c.tenantId), `${c.transactionId}.${c.amount}`);
    return { providerRef: `sbx_${c.transactionId}`, redirectUrl: `${config.publicWebUrl}/pay/sandbox/${c.transactionId}?t=${c.tenantId}&s=${sig}&r=${encodeURIComponent(c.returnUrl)}` };
  }
  if (g.provider === 'stripe') {
    if (!g.secret.secretKey) throw Errors.conflict('Stripe is not configured for this school.');
    // Stripe amounts are in the smallest currency unit
    const minor = Math.round(Number(c.amount) * 100);
    const body = new URLSearchParams({
      mode: 'payment',
      success_url: `${c.returnUrl}${c.returnUrl.includes('?') ? '&' : '?'}tx=${c.transactionId}`,
      cancel_url: `${c.returnUrl}${c.returnUrl.includes('?') ? '&' : '?'}tx=${c.transactionId}&cancelled=1`,
      client_reference_id: c.transactionId,
      'metadata[transaction_id]': c.transactionId,
      'metadata[tenant_id]': c.tenantId,
      'payment_intent_data[metadata][transaction_id]': c.transactionId,
      'line_items[0][quantity]': '1',
      'line_items[0][price_data][currency]': c.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': String(minor),
      'line_items[0][price_data][product_data][name]': c.description.slice(0, 120),
      ...(c.customerEmail ? { customer_email: c.customerEmail } : {}),
    });
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST', body,
      headers: { Authorization: `Bearer ${g.secret.secretKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': c.transactionId },
    });
    const j: any = await r.json();
    if (!r.ok) throw Errors.conflict(`Payment provider error: ${j?.error?.message ?? r.status}`);
    return { providerRef: j.id, redirectUrl: j.url };
  }
  // local_gateway: signed redirect to the provider's hosted page
  const p = g.publicConfig;
  if (!p.checkoutUrl || !p.merchantId || !g.secret.secretKey) throw Errors.conflict('The local payment gateway is not configured for this school.');
  const fields: Record<string, string> = {
    merchant_id: p.merchantId, order_id: c.transactionId, amount: c.amount, currency: c.currency,
    description: c.description.slice(0, 120), return_url: c.returnUrl, notify_url: `${p.notifyBaseUrl ?? config.publicWebUrl}/api/v1/webhooks/payments/local_gateway`,
    custom: c.tenantId, ...(c.customerMobile ? { mobile: c.customerMobile } : {}),
  };
  const payload = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('&');
  const qs = new URLSearchParams({ ...fields, signature: hmacHex(g.secret.secretKey, payload) });
  return { providerRef: c.transactionId, redirectUrl: `${p.checkoutUrl}?${qs}` };
}

/**
 * Verifies a webhook and normalises it. `tenantSecret` resolves the school's
 * secret once the tenant is known from the payload. Replay window 5 minutes (D.1).
 */
export async function verifyWebhook(provider: string, raw: Buffer, headers: Record<string, string | string[] | undefined>,
  tenantSecret: (tenantId: string) => Promise<GatewayConfig | null>): Promise<ProviderEvent> {
  const text = raw.toString('utf8');
  let body: any;
  try { body = JSON.parse(text); } catch { throw Errors.badRequest('Webhook body is not JSON'); }
  const header = (n: string) => { const v = headers[n.toLowerCase()]; return Array.isArray(v) ? v[0] : v ?? ''; };

  if (provider === 'sandbox') {
    const ts = Number(header('x-sandbox-timestamp'));
    if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) throw Errors.unauthenticated('Webhook timestamp outside the replay window');
    if (!safeEq(header('x-sandbox-signature'), hmacHex(sandboxKey(body.tenantId), `${ts}.${text}`))) throw Errors.unauthenticated('Bad webhook signature');
    return { eventId: body.eventId, tenantId: body.tenantId, transactionId: body.transactionId, providerRef: `sbx_${body.transactionId}`, status: body.status, amount: body.amount, method: body.method ?? 'card', raw: body };
  }
  if (provider === 'stripe') {
    const tenantId = body?.data?.object?.metadata?.tenant_id;
    const g = tenantId ? await tenantSecret(tenantId) : null;
    if (!g?.secret.webhookSecret) throw Errors.unauthenticated('Unknown school for this webhook');
    const parts = Object.fromEntries(header('stripe-signature').split(',').map(x => x.split('=') as [string, string]));
    const ts = Number(parts.t);
    if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) throw Errors.unauthenticated('Webhook timestamp outside the replay window');
    if (!parts.v1 || !safeEq(parts.v1, hmacHex(g.secret.webhookSecret, `${ts}.${text}`))) throw Errors.unauthenticated('Bad webhook signature');
    const o = body.data.object;
    const status = body.type === 'checkout.session.completed' || body.type === 'checkout.session.async_payment_succeeded'
      ? (o.payment_status === 'paid' ? 'succeeded' : 'pending')
      : body.type === 'checkout.session.expired' || body.type === 'checkout.session.async_payment_failed' ? 'failed' : 'pending';
    return { eventId: body.id, tenantId, transactionId: o.metadata?.transaction_id ?? o.client_reference_id ?? null, providerRef: o.id, status,
      amount: o.amount_total != null ? (o.amount_total / 100).toFixed(2) : undefined, method: 'card', raw: body };
  }
  if (provider === 'local_gateway') {
    const tenantId = body.custom;
    const g = tenantId ? await tenantSecret(tenantId) : null;
    if (!g?.secret.secretKey) throw Errors.unauthenticated('Unknown school for this webhook');
    const ts = Number(body.timestamp ?? header('x-timestamp'));
    if (!ts || Math.abs(Date.now() / 1000 - ts) > 300) throw Errors.unauthenticated('Webhook timestamp outside the replay window');
    const fields = { ...body }; delete fields.signature;
    const payload = Object.keys(fields).sort().map(k => `${k}=${fields[k]}`).join('&');
    if (!body.signature || !safeEq(String(body.signature), hmacHex(g.secret.secretKey, payload))) throw Errors.unauthenticated('Bad webhook signature');
    const st = String(body.status).toLowerCase();
    return { eventId: String(body.event_id ?? body.transaction_ref), tenantId, transactionId: body.order_id, providerRef: body.order_id,
      status: ['success', 'paid', 'completed', 'succeeded'].includes(st) ? 'succeeded' : ['failed', 'cancelled', 'declined'].includes(st) ? 'failed' : 'pending',
      amount: body.amount, method: body.method, raw: body };
  }
  throw Errors.notFound('Payment provider');
}

/** Builds a signed sandbox webhook (used by the sandbox checkout page). */
export function sandboxEvent(tenantId: string, transactionId: string, amount: string, status: 'succeeded' | 'failed', method = 'card') {
  const body = JSON.stringify({ eventId: `evt_${crypto.randomUUID()}`, tenantId, transactionId, amount, status, method });
  const ts = Math.floor(Date.now() / 1000);
  return { body: Buffer.from(body), headers: { 'x-sandbox-timestamp': String(ts), 'x-sandbox-signature': hmacHex(sandboxKey(tenantId), `${ts}.${body}`) } };
}

export function verifySandboxLink(tenantId: string, transactionId: string, amount: string, sig: string) {
  return safeEq(sig, hmacHex(sandboxKey(tenantId), `${transactionId}.${amount}`));
}
