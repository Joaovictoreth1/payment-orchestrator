import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { apiScopes, authenticateKey, authenticateSession, createApiKey, digest, login, session, signup, type ApiScope, type Role } from './auth.ts';
import { normalizeKeyIp, parseKeyNetworks } from './api-key-networks.ts';
import { brandBadge, brandStyles, escapeHtml, readBranding, readableBrandText, saveBranding, validateBranding } from './branding.ts';
import { archiveCatalog, createPrice, createProduct, isCatalogCurrency, listCatalog, readCatalog } from './catalog.ts';
import { archiveCatalogLink, catalogLinkResponse, createCatalogLink, listCatalogLinks, publicCatalogLink,
  redeemCatalogLink, validCatalogLink } from './catalog-links.ts';
import { applyResult, createCharge, publicCharge, reviewCharge, type Charge, type Providers } from './charges.ts';
import { parseChargeSelection, refundChargeBatch, tagChargeBatch } from './charge-batches.ts';
import { cartTax, checkoutCart, checkoutInput, checkoutResponse, createCheckoutSession, listCheckoutSessions, readCheckoutSession } from './checkout-sessions.ts';
import { checkoutAction } from './checkout-challenge.ts';
import { recoveryConsent, scheduleCheckoutRecovery, unsubscribeCheckoutRecovery, validRecoveryUnsubscribe } from './checkout-recovery.ts';
import { couponCode, couponFields, saveCoupon } from './coupons.ts';
import { canManage, customRoles, grantFor, saveCustomRole, validTeamGrants } from './custom-team-roles.ts';
import { anonymizeCustomer, customerFields, exportCustomer } from './customer-privacy.ts';
import { parseCustomerTaxId, taxIdLabel } from './customer-tax-id.ts';
import { archivePromotion, createPromotion, promotions } from './promotions.ts';
import { createSchedule, disableSchedule, downloadExport, listExports, listSchedules } from './csv-exports.ts';
import { transaction } from './db.ts';
import { parseDunning, readDunning, saveDunning } from './dunning.ts';
import { parseBillingEmail } from './billing-email-render.ts';
import { readBillingEmails, saveBillingEmail } from './billing-email-templates.ts';
import { listDisputes, openDispute, updateDispute } from './disputes.ts';
import { isMailbox } from './email.ts';
import { findHostedInvoice, findInvoice, hostedInvoicePath, hostInvoice, invoiceCheckoutLines, invoicePdf, verifyInvoiceLink } from './invoices.ts';
import { balance, bankFixtures, createBankAccount, createPayout, listBankAccounts, payoutCadences,
  readPayoutSchedule, readSettlement, savePayoutSchedule, saveSettlement, statement } from './ledger.ts';
import { authorizedMetric, createMetrics } from './metrics.ts';
import { listNotifications, markNotificationRead, parseNotificationPreferences, preferences, savePreferences } from './notifications.ts';
import { matchPublicRoute, openApi, scopeFor } from './openapi.ts';
import { changeOnboarding, onboardingSteps, readOnboarding } from './onboarding.ts';
import { comparisonRange, overviewKpis } from './overview-kpis.ts';
import { applyPlanChange, previewPlanChange } from './plan-changes.ts';
import { activePortalLink, createPortalLink, portalLink, portalPage, savePortalBilling, verifyPortal } from './portal.ts';
import { sandboxCheckoutUrl, validMercadoSignature, validSandboxCheckout, type MercadoPago } from './providers.ts';
import { databaseLimiter, limiter } from './rate-limit.ts';
import { reportSettings, saveReportSettings } from './reports.ts';
import { parseRecordMetadata, parseTag, writeRecordMetadata } from './record-metadata.ts';
import { decideRefund, publicRefund, refundCharge, refundReasons } from './refunds.ts';
import { riskRules, saveRiskRules, validateRiskRules } from './risk.ts';
import { revenueAnalytics } from './revenue.ts';
import { recognitionCsv, revenueRecognition } from './revenue-recognition.ts';
import { createSavedView, listSavedViews, removeSavedView, savedViewInput } from './saved-views.ts';
import { languageLinks, selectLanguage, type Language } from './language.ts';
import { apiMessage } from './api-language.ts';
import { boletoDetails, pixCode, pixSvg } from './sandbox-payment.ts';
import { cardFixtures, chargeSavedCard, listSavedCards, replacePortalCard, revokeCard, saveCard } from './saved-cards.ts';
import { convertQuote, createQuoteBilling, listQuoteBilling } from './quote-billing.ts';
import { isTaxRate, taxAmounts } from './tax.ts';
import { createRecipient, listRecipients, validateSplits } from './splits.ts';
import { changeSubscriptionPause, createSubscription, planFields, scheduleCancellation, scheduleCancellationInTransaction, subscriptionFields } from './subscriptions.ts';
import { listUsage, recordUsage } from './subscription-usage.ts';
import { acceptInvite, audit, changeMember, createInvite, type Actor } from './teams.ts';
import { advanceClock, readClock } from './test-clock.ts';
import { confirmTotp, startTotp, verifyTotp } from './totp.ts';
import { clientIp, type parseTrustProxy } from './trusted-proxy.ts';
import { configureFailureLimit, enableEndpoint, endpointUrl, registerEndpoint, resendDelivery, rotateEndpointSecret, testEndpoint,
  updateEndpointFilters, validEventTypes, webhookEndpointFields, webhookFailureLimit } from './webhooks.ts';

type Options = {
  db: Pool; providers: Providers; baseUrl: string; encryptionKey: Buffer;
  dashboardDir?: string; mercado?: MercadoPago; mercadoSecret?: string;
  log?: (entry: Record<string, unknown>) => void;
  metrics?: ReturnType<typeof createMetrics>; metricsToken?: string;
  trustProxy?: ReturnType<typeof parseTrustProxy>;
  rateLimitStore?: 'memory' | 'postgres';
  sendWebhookSample?: Parameters<typeof testEndpoint>[8];
};

class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const healthTimeoutMs = 1_500;
const healthQuery = { text: 'SELECT 1', query_timeout: healthTimeoutMs };
const media = {
  json: 'application/json; charset=utf-8',
  html: 'text/html; charset=utf-8',
};
const staticFiles = new Map([
  ['/', ['landing.html', media.html]],
  ['/app', ['index.html', media.html]],
  ['/assets/landing.css', ['landing.css', 'text/css; charset=utf-8']],
  ['/assets/landing.js', ['landing.js', 'text/javascript; charset=utf-8']],
  ['/assets/dashboard.js', ['dashboard.js', 'text/javascript; charset=utf-8']],
  ['/assets/dashboard.css', ['dashboard.css', 'text/css; charset=utf-8']],
]);

function send(res: ServerResponse, status: number, value: unknown, type = media.json, referrerPolicy = 'no-referrer', branded = false) {
  res.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'Referrer-Policy': referrerPolicy,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'"
      + (branded ? "; img-src 'self' https:" : ''),
  });
  res.end(status === 204 ? undefined : type === media.json ? JSON.stringify(value) : value as string | Buffer);
}

function sendInvoice(res: ServerResponse, invoice: Parameters<typeof invoicePdf>[0]) {
  res.setHeader('Content-Disposition', `attachment; filename="fatura-sandbox-${invoice.number ?? invoice.charge_id}.pdf"`);
  return send(res, 200, invoicePdf(invoice), 'application/pdf');
}

async function read(req: IncomingMessage, type: string) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== type) {
    throw new ApiError(415, 'Unsupported content type');
  }
  const limit = 16_384;
  if (Number(req.headers['content-length']) > limit) throw new ApiError(413, 'Body too large');
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Do not destroy the socket before returning a structured error.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new ApiError(413, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

async function json(req: IncomingMessage, fields: string[]) {
  const text = await read(req, 'application/json');
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  } catch {
    throw new ApiError(400, 'Invalid JSON object');
  }
  if (Object.keys(value).some((key) => !fields.includes(key))) throw new ApiError(400, 'Unexpected field');
  return value;
}

function string(value: unknown, label: string, max: number, min = 1) {
  if (typeof value !== 'string' || value.length < min || value.length > max || value.includes('\0')) {
    throw new ApiError(400, `Invalid ${label}`);
  }
  return value;
}

function email(value: unknown) {
  const normalized = string(value, 'email', 254).trim().toLowerCase();
  if (!isMailbox(normalized)) throw new ApiError(400, 'Invalid email');
  return normalized;
}

function optionalExpiry(value: unknown, requireFuture = true) {
  if (value == null) return null;
  const expiry = new Date(string(value, 'expires_at', 32));
  if (!Number.isFinite(expiry.getTime()) || (requireFuture && expiry.getTime() <= Date.now())) throw new ApiError(400, 'Invalid expires_at');
  return expiry;
}

function role(value: unknown): Role {
  if (value === 'owner' || value === 'admin' || value === 'viewer') return value;
  throw new ApiError(400, 'Invalid role');
}

async function requireIntegrationWriter(client: PoolClient, merchant: string, user: string) {
  const allowed = await client.query(`SELECT 1 FROM merchant_members
    WHERE merchant_id = $1 AND user_id = $2 AND role IN ('owner', 'admin') FOR SHARE`, [merchant, user]);
  if (!allowed.rowCount) throw new ApiError(403, 'Admin or owner role required');
}

function page(search: URLSearchParams) {
  const limit = Number(search.get('limit') ?? 25);
  const offset = Number(search.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
    throw new ApiError(400, 'Invalid pagination');
  }
  return { limit, offset };
}

function paginated<T>(rows: T[], { limit, offset }: ReturnType<typeof page>) {
  return { items: rows.slice(0, limit), next_offset: rows.length > limit ? offset + limit : null };
}

function authCookie(req: IncomingMessage) {
  return req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('payment_session='))?.slice(16);
}

function checkout(res: ServerResponse, charge: Charge, brand: Awaited<ReturnType<typeof readBranding>>, language: Language,
  order?: Awaited<ReturnType<typeof checkoutCart>>, consent?: Awaited<ReturnType<typeof recoveryConsent>>, recoveryUnavailable = false) {
  const en = language === 'en';
  const amount = (charge.amount_cents / 100).toLocaleString(language, { style: 'currency', currency: 'BRL' });
  const messages = en ? { pending: 'Awaiting payment', processing: 'Preparing payment', approved: 'Payment approved', declined: 'Payment declined',
    unknown: 'Unknown status', requires_review: 'Payment under review', expired: charge.method === 'BOLETO' ? 'Boleto expired' : 'Payment expired',
    partially_refunded: 'Payment partly refunded', refunded: 'Payment refunded' }
    : { pending: 'Aguardando pagamento', processing: 'Preparando cobrança', approved: 'Pagamento aprovado', declined: 'Pagamento recusado', unknown: 'Status desconhecido',
      requires_review: 'Pagamento em análise', expired: charge.method === 'BOLETO' ? 'Boleto vencido' : 'Pagamento expirado',
      partially_refunded: 'Pagamento parcialmente reembolsado', refunded: 'Pagamento reembolsado' };
  const title = en ? 'Sandbox checkout' : 'Checkout de teste';
  const pay = en ? { PIX: 'Simulate Pix payment', BOLETO: 'Simulate Boleto payment', CARD: 'Simulate approval' }
    : { PIX: 'Simular Pix pago', BOLETO: 'Simular boleto pago', CARD: 'Simular aprovação' };
  const buttons = charge.status !== 'pending' ? '' : charge.checkout_challenge === 'pending' ? `<form method="post" aria-labelledby="challenge-title">
    <h2 id="challenge-title">${en ? 'Sandbox 3-D Secure challenge' : 'Desafio 3-D Secure sandbox'}</h2>
    <p>${en ? 'Simulate the issuer response. Do not enter real card details or security codes.'
      : 'Simule a resposta do emissor. Não informe dados reais de cartão ou códigos de segurança.'}</p>
    <button name="outcome" value="pass_3ds">${en ? 'Pass challenge' : 'Concluir desafio'}</button>
    <button name="outcome" value="fail_3ds">${en ? 'Fail challenge' : 'Reprovar desafio'}</button>
    <button name="outcome" value="abandon_3ds">${en ? 'Abandon challenge' : 'Abandonar desafio'}</button></form>` : `<form method="post">
    <button name="outcome" value="approved">${pay[charge.method]}</button>
    <button name="outcome" value="declined">${en ? 'Simulate decline' : 'Simular recusa'}</button>
    ${charge.method === 'CARD' ? `<button name="outcome" value="start_3ds">${en ? 'Use 3-D Secure test card' : 'Usar cartão de teste com 3-D Secure'}</button>` : ''}
    </form>`;
  const pix = charge.status === 'pending' && charge.method === 'PIX' ? pixCode(charge.id, charge.amount_cents) : null;
  const boleto = charge.status === 'pending' && charge.boleto_expires_at ? boletoDetails(charge.id, charge.amount_cents, charge.boleto_expires_at) : null;
  const details = pix ? `<div class="stack checkout-payment">${pixSvg(pix)}<label>${en ? 'Pix copy and paste' : 'Pix copia e cola'}<textarea readonly rows="4">${pix}</textarea></label></div>`
    : boleto ? `<div class="stack checkout-payment"><p>${en ? 'Due date' : 'Vencimento'}: <time datetime="${boleto.due_date}">${boleto.due_date}</time> (UTC)</p>
      <label>${en ? 'Payment line' : 'Linha digitável'}<input readonly value="${boleto.digitable_line}"></label>
      <label>${en ? 'Barcode' : 'Código de barras'}<input readonly value="${boleto.barcode}"></label></div>` : '';
  const taxes = order && order.line_items.some((line) => line.tax_rate) ? cartTax(order.line_items) : null;
  const cart = order ? `<h2>${en ? 'Order items' : 'Itens do pedido'}</h2><ul>${order.line_items.map((line) =>
    `<li>${line.quantity} × ${escapeHtml(line.name)} · ${(line.unit_amount_cents / 100).toLocaleString(language,
      { style: 'currency', currency: order.currency })}</li>`).join('')}</ul>${taxes ? `<p>${en ? 'Tax' : 'Imposto'}: ${(taxes.tax_cents / 100).toLocaleString(language,
        { style: 'currency', currency: order.currency })}</p>` : ''}
      ${order.promotion_code ? `<p>${en ? 'Promotion discount' : 'Desconto promocional'}: ${(order.discount_cents / 100).toLocaleString(language,
        { style: 'currency', currency: order.currency })}</p>` : ''}` : '';
  const recovery = charge.status !== 'pending' || !consent ? '' : consent.opted_in
    ? `<p>${en ? 'Sandbox checkout reminder requested.' : 'Lembrete do checkout sandbox solicitado.'}</p>`
    : recoveryUnavailable ? `<p>${en ? 'A reminder is unavailable for this checkout.' : 'Um lembrete não está disponível para este checkout.'}</p>`
    : consent.available ? `<form method="post">
      <p>${en ? 'Send one email to the customer on this order if the checkout is still unpaid in an hour.'
        : 'Envie um e-mail ao cliente deste pedido se o checkout continuar pendente após uma hora.'}</p>
      <button name="outcome" value="recovery_opt_in">${en ? 'Email me a reminder' : 'Enviar um lembrete por e-mail'}</button>
    </form>` : '';
  send(res, 200, `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/assets/dashboard.css">${brandStyles(brand)}<main class="saas-shell"><section class="panel stack">${languageLinks(language)}${brandBadge(brand)}<h1>${title}</h1><p>${en ? 'No real money will move.' : 'Nenhum dinheiro será movimentado.'}</p>${cart}<p>${amount} · ${{ PIX: 'Pix', CARD: en ? 'Card' : 'Cartão', BOLETO: 'Boleto' }[charge.method]}</p><p role="status">${messages[charge.status]}</p>${details}${buttons}${recovery}</section></main></html>`, media.html, 'no-referrer', true);
}

export function createSaasServer({ db, providers, baseUrl, encryptionKey, dashboardDir, mercado, mercadoSecret, log,
  metrics = createMetrics(), metricsToken, trustProxy, rateLimitStore = 'memory', sendWebhookSample }: Options) {
  const secure = new URL(baseUrl).protocol === 'https:' ? '; Secure' : '';
  const cookie = (value: string, maxAge: number) => `payment_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  const limit = (scope: string, quota: number) => rateLimitStore === 'postgres' ? databaseLimiter(db, scope, quota) : limiter(quota);
  const authLimit = limit('auth', 15);
  const factorLimit = limit('totp-account', 10);
  const publicLimit = limit('public', 240);
  const apiLimit = limit('api', 120);
  const portalLimit = limit('portal', 30);
  let activeAuth = 0;
  let healthCheck: Promise<boolean> | undefined;

  function databaseReady() {
    if (!healthCheck) {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const timer = setTimeout(resolve, healthTimeoutMs, false);
      healthCheck = promise;
      // Keep one probe in the pool even if the HTTP deadline expires first.
      void db.query(healthQuery)
        .then(() => resolve(true), () => resolve(false))
        .finally(() => {
          clearTimeout(timer);
          healthCheck = undefined;
        });
    }
    return healthCheck;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, trackApi: (merchant: string, resource: string, key: string) => void) {
    if (!req.url?.startsWith('/')) throw new ApiError(404, 'Not found');
    const { pathname: path, searchParams } = new URL(req.url, baseUrl);
    const method = req.method;
    if (method === 'GET' && path === '/live') {
      return send(res, 200, { status: 'ok' });
    }
    if (method === 'GET' && path === '/health') {
      return await databaseReady() ? send(res, 200, { status: 'ok' }) : send(res, 503, { status: 'not_ready' });
    }
    const requestedLanguage = searchParams.get('lang');
    const language = selectLanguage(requestedLanguage, req.headers.cookie, req.headers['accept-language']);
    if (path === '/app' || path.startsWith('/checkout/') || path.startsWith('/portal/') || path.startsWith('/hosted-invoice/')
      || path.startsWith('/catalog-pay/') || path.startsWith('/checkout-unsubscribe/')) {
      res.setHeader('Content-Language', language);
      res.setHeader('Vary', 'Accept-Language, Cookie');
      if (method === 'GET' && (requestedLanguage === 'en' || requestedLanguage === 'pt-BR')) {
        res.setHeader('Set-Cookie', `payment_language=${language}; Path=/; SameSite=Lax; Max-Age=31536000${secure}`);
      }
    }
    const ip = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], trustProxy);
    const authEntry = ['/dashboard/v1/signup', '/dashboard/v1/login', '/dashboard/v1/accept-invite'].includes(path);
    const factorWrite = /^\/dashboard\/v1\/2fa\/(start|confirm|disable)$/.test(path);
    const authWrite = method === 'POST' && (authEntry || factorWrite);
    const limited = () => new ApiError(429, 'Too many requests');
    if (authWrite ? !await authLimit(ip, res) : path.startsWith('/portal/') ? !await portalLimit(ip, res)
      : path !== '/health' && !path.startsWith('/api/v1/') && !path.startsWith('/dashboard/v1/') && !await publicLimit(ip, res)) {
      throw limited();
    }
    if (path.startsWith('/portal/') && (method === 'GET' || method === 'POST')) {
      const context = verifyPortal(encryptionKey, path.slice('/portal/'.length));
      if (!context) throw new ApiError(404, 'Portal link invalid or expired');
      if (method === 'POST') {
        if (req.headers.origin !== baseUrl) throw new ApiError(403, 'Invalid origin');
        const form = new URLSearchParams(await read(req, 'application/x-www-form-urlencoded'));
        const matches = (...keys: string[]) => form.size === keys.length && keys.every((key) => form.has(key));
        const actor = { kind: 'system', id: context.id, ip } as const;
        await transaction(db, async (client) => {
          const person = await client.query(`SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2
            AND anonymized_at IS NULL FOR SHARE`, [context.merchant, context.customer]);
          if (!person.rowCount) throw new ApiError(404, 'Portal link invalid or expired');
          if (!await activePortalLink(client, context)) throw new ApiError(404, 'Portal link invalid or expired');
          if (matches('card_id', 'fixture')) {
            const id = form.get('card_id')!;
            const fixture = cardFixtures.find((value) => value === form.get('fixture'));
            if (!uuid.test(id) || !fixture) throw new ApiError(400, 'Invalid portal form');
            if (!await replacePortalCard(client, context.merchant, context.customer, id, fixture, actor)) throw new ApiError(404, 'Not found');
          } else if (matches('billing_name', 'billing_address')) {
            const name = form.get('billing_name')!.trim();
            const address = form.get('billing_address')!.trim();
            if (!name || name.length > 120 || !address || address.length > 500 || name.includes('\0') || address.includes('\0')) {
              throw new ApiError(400, 'Invalid portal form');
            }
            await savePortalBilling(client, context.merchant, context.customer, name, address, actor);
          } else {
            const id = form.get('subscription_id');
            if (!matches('subscription_id') || !id || !uuid.test(id)) throw new ApiError(400, 'Invalid subscription_id');
            if (!await scheduleCancellationInTransaction(client, context.merchant, id, context.customer)) throw new ApiError(404, 'Subscription not found');
          }
        });
        const redirect = new URLSearchParams();
        for (const name of ['lang', 'charges_page', 'subscriptions_page', 'invoices_page', 'cards_page']) {
          const value = searchParams.get(name);
          if (value !== null && /^(?:en|pt-BR|\d{1,4})$/.test(value)) redirect.set(name, value);
        }
        res.setHeader('Location', path + (redirect.size ? '?' + redirect : ''));
        return send(res, 303, null);
      }
      const invoiceId = searchParams.get('invoice_pdf');
      if (invoiceId !== null) {
        const invoice = uuid.test(invoiceId) && await transaction(db, async (client) => {
          if (await activePortalLink(client, context)) return findInvoice(client, invoiceId, context.merchant, context.customer);
        });
        if (!invoice) throw new ApiError(404, 'Not found');
        return sendInvoice(res, invoice);
      }
      const portalPageNumber = (param: string) => {
        const value = searchParams.get(param) ?? '0';
        if (!/^\d{1,4}$/.test(value)) throw new ApiError(400, 'Invalid pagination');
        return Number(value);
      };
      const html = await transaction(db, async (client) => {
        if (await activePortalLink(client, context)) return await portalPage(client, context.merchant, context.customer, language,
          portalPageNumber('charges_page'), portalPageNumber('subscriptions_page'), portalPageNumber('invoices_page'), portalPageNumber('cards_page'));
      });
      if (!html) throw new ApiError(404, 'Portal link invalid or expired');
      return send(res, 200, html, media.html, 'strict-origin', true);
    }
    if (method === 'GET' && path === '/metrics') {
      if (!metricsToken) throw new ApiError(404, 'Not found');
      if (!authorizedMetric(metricsToken, req.headers.authorization)) throw new ApiError(401, 'Authentication required');
      return send(res, 200, await metrics.format(db), 'text/plain; version=0.0.4; charset=utf-8');
    }
    if (method === 'GET' && path === '/' && searchParams.has('screen')) {
      res.setHeader('Location', `/app?${searchParams}`);
      return send(res, 302, null);
    }
    const asset = method === 'GET' && dashboardDir ? staticFiles.get(path) : undefined;
    if (asset && dashboardDir) {
      const file = await readFile(join(dashboardDir, asset[0]));
      return send(res, 200, path === '/app' ? file.toString().replace('lang="pt-BR"', `lang="${language}"`) : file, asset[1]);
    }
    const [, brandHex] = /^\/assets\/checkout-brand\/([a-f0-9]{6})\.css$/.exec(path) ?? [];
    if (method === 'GET' && brandHex) {
      const color = '#' + brandHex;
      return send(res, 200, `.checkout-brand{background:${color};color:${readableBrandText(color)}}`, 'text/css; charset=utf-8');
    }

    if (method === 'POST' && path === '/webhooks/mercado-pago') {
      if (!mercado || !mercadoSecret) throw new ApiError(404, 'Not found');
      const id = searchParams.get('data.id') ?? '';
      const signature = req.headers['x-signature'];
      const requestId = req.headers['x-request-id'];
      if (!validMercadoSignature(mercadoSecret, typeof signature === 'string' ? signature : undefined,
        typeof requestId === 'string' ? requestId : undefined, id)) throw new ApiError(401, 'Invalid signature');
      const payment = await mercado.getPayment(id);
      if (uuid.test(payment.external_reference)) {
        const { rows } = await db.query<Charge>(
          "SELECT * FROM charges WHERE id = $1 AND provider = 'mercado_pago'", [payment.external_reference],
        );
        if (rows[0]) await applyResult(db, rows[0], mercado.webhookResult(rows[0], payment), encryptionKey, baseUrl);
      }
      return send(res, 204, null);
    }

    const hosted = /^\/hosted-invoice\/([^/]+)(\/pdf)?$/.exec(path);
    if (hosted && method === 'GET') {
      const charge = verifyInvoiceLink(encryptionKey, hosted[1], Date.now(), hostedInvoicePath);
      const invoice = charge && await findHostedInvoice(db, charge);
      if (!invoice) throw new ApiError(404, 'Invoice link invalid or expired');
      if (hosted[2]) return sendInvoice(res, invoice);
      const en = language === 'en';
      const title = en ? 'Sandbox invoice' : 'Fatura de teste';
      const date = invoice.due_at.toLocaleDateString(language, { timeZone: 'UTC' });
      const amount = (invoice.amount_cents / 100).toLocaleString(language, { style: 'currency', currency: 'BRL' });
      const status = invoice.can_pay ? (en ? 'Awaiting payment' : 'Aguardando pagamento')
        : invoice.status === 'approved' ? (en ? 'Payment approved' : 'Pagamento aprovado')
          : invoice.status === 'partially_refunded' ? (en ? 'Partly refunded' : 'Parcialmente reembolsada')
            : invoice.status === 'refunded' ? (en ? 'Refunded' : 'Reembolsada')
              : (en ? 'Payment unavailable' : 'Pagamento indisponível');
      const pay = invoice.can_pay ? `<a class="primary" href="${escapeHtml(sandboxCheckoutUrl(baseUrl, invoice.charge_id, encryptionKey))}?lang=${language}">${en ? 'Pay in sandbox' : 'Pagar no sandbox'}</a>` : '';
      const taxes = invoice.tax_currency ? `<p>${en ? 'Subtotal before taxes and credits' : 'Subtotal antes de impostos e créditos'}:
        ${((invoice.net_cents ?? 0) / 100).toLocaleString(language, { style: 'currency', currency: invoice.tax_currency })}</p>
        <p>${en ? 'Tax' : 'Imposto'}: ${((invoice.tax_cents ?? 0) / 100).toLocaleString(language,
        { style: 'currency', currency: invoice.tax_currency })}</p>` : '';
      const conversion = invoiceCheckoutLines(invoice, language).map((line) => `<p>${escapeHtml(line)}</p>`).join('');
      const taxId = invoice.tax_id ? `<p>${taxIdLabel(invoice.tax_id)}: ${escapeHtml(invoice.tax_id)}</p>` : '';
      const usage = invoice.period_start && invoice.period_end
        ? `<p>${en ? 'Usage' : 'Consumo'}: ${invoice.quantity} × ${((invoice.unit_amount_cents ?? 0) / 100).toLocaleString(language,
          { style: 'currency', currency: 'BRL' })}</p><p>${en ? 'Billing period (UTC)' : 'Período de faturamento (UTC)'}:
          ${invoice.period_start.toISOString()} — ${invoice.period_end.toISOString()}</p>` : '';
      return send(res, 200, `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><link rel="stylesheet" href="/assets/dashboard.css"><main class="saas-shell"><section class="panel stack">${languageLinks(language)}<h1>${title}</h1><p>${en ? 'No real money will move.' : 'Nenhum dinheiro será movimentado.'}</p><p>${amount}</p>${taxId}${taxes}${conversion}${usage}<p>${en ? 'Due date (UTC)' : 'Vencimento (UTC)'}: ${date}</p><p role="status">${status}</p><div class="actions">${pay}<a class="secondary" href="${path}/pdf">${en ? 'Download invoice PDF' : 'Baixar fatura PDF'}</a></div></section></main></html>`, media.html);
    }
    if (path.startsWith('/invoice/') && method === 'GET') {
      const charge = verifyInvoiceLink(encryptionKey, path.slice('/invoice/'.length));
      const invoice = charge && await findInvoice(db, charge);
      if (!invoice) throw new ApiError(404, 'Invoice link invalid or expired');
      return sendInvoice(res, invoice);
    }
    const [, linkId, mac] = /^\/catalog-pay\/([^./]+)\.([^/]+)$/.exec(path) ?? [];
    if (linkId && uuid.test(linkId) && validCatalogLink(linkId, mac, encryptionKey) && (method === 'GET' || method === 'POST')) {
      if (method === 'POST') {
        if (req.headers.origin && req.headers.origin !== baseUrl) throw new ApiError(403, 'Invalid origin');
        const attempt = new URLSearchParams(await read(req, 'application/x-www-form-urlencoded')).get('attempt');
        if (!attempt || !uuid.test(attempt)) throw new ApiError(400, 'Invalid checkout attempt');
        const result = await redeemCatalogLink(db, linkId, attempt, baseUrl, encryptionKey);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'soldOut') throw new ApiError(409, 'Catalog payment link is sold out');
        if (result.error === 'unavailable') throw new ApiError(409, 'Catalog payment link is unavailable');
        res.setHeader('Location', `${sandboxCheckoutUrl(baseUrl, result.charge, encryptionKey)}?lang=${language}`);
        return send(res, 303, null);
      }
      const link = await publicCatalogLink(db, linkId);
      if (!link) throw new ApiError(404, 'Not found');
      const en = language === 'en';
      const name = escapeHtml(link.name);
      const form = link.remaining ? `<form method="post"><input type="hidden" name="attempt" value="${randomUUID()}">
        <button class="primary">${en ? 'Continue to sandbox checkout' : 'Continuar para o checkout de teste'}</button></form>`
        : `<p role="status">${en ? 'Sold out' : 'Esgotado'}</p>`;
      return send(res, 200, `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${name}</title><link rel="stylesheet" href="/assets/dashboard.css"><main class="saas-shell"><section class="panel stack">
        ${languageLinks(language)}<h1>${name}</h1><p>${en ? 'No real money will move.' : 'Nenhum dinheiro será movimentado.'}</p>
        ${form}</section></main></html>`, media.html, 'strict-origin');
    }
    const [, unsubscribeId, unsubscribeToken] = /^\/checkout-unsubscribe\/([^./]+)\.([^/]+)$/.exec(path) ?? [];
    if (unsubscribeId && uuid.test(unsubscribeId) && validRecoveryUnsubscribe(encryptionKey, unsubscribeId, unsubscribeToken)
      && (method === 'GET' || method === 'POST')) {
      if (method === 'POST' && !await unsubscribeCheckoutRecovery(db, unsubscribeId)) throw new ApiError(404, 'Not found');
      const en = language === 'en';
      const heading = en ? 'Sandbox checkout reminders' : 'Lembretes do checkout sandbox';
      return send(res, 200, `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${heading}</title><link rel="stylesheet" href="/assets/dashboard.css"><main class="saas-shell"><section class="panel stack">
        ${languageLinks(language)}<h1>${heading}</h1>${method === 'POST'
          ? `<p role="status">${en ? 'Unsubscribed from this store’s checkout reminders.' : 'Lembretes de checkout desta loja cancelados.'}</p>`
          : `<form method="post"><button>${en ? 'Unsubscribe' : 'Cancelar lembretes'}</button></form>`}</section></main></html>`, media.html);
    }
    const [, checkoutId, signature] = /^\/checkout\/([^./]+)\.([^/]+)$/.exec(path) ?? [];
    if (checkoutId && uuid.test(checkoutId) && validSandboxCheckout(checkoutId, signature, encryptionKey)
      && (method === 'GET' || method === 'POST')) {
      const { rows } = await db.query<Charge & { checkout_expired: boolean }>(`SELECT c.*,
        COALESCE(c.boleto_expires_at <= clock_timestamp(), false) OR EXISTS (
          SELECT 1 FROM catalog_link_reservations r WHERE r.merchant_id = c.merchant_id AND r.charge_id = c.id
            AND r.released_at IS NULL AND r.expires_at <= clock_timestamp()
        ) AS checkout_expired FROM charges c WHERE c.id = $1 AND c.provider = 'sandbox'`, [checkoutId]);
      const charge = rows[0];
      if (!charge) throw new ApiError(404, 'Not found');
      if (method === 'GET') {
        const [brand, order] = await Promise.all([readBranding(db, charge.merchant_id), checkoutCart(db, charge.merchant_id, charge.id)]);
        const display = charge.checkout_expired && ['pending', 'processing', 'unknown', 'requires_review'].includes(charge.status)
          ? { ...charge, status: 'expired' as const } : charge;
        const consent = order && display.status === 'pending' ? await recoveryConsent(db, charge.merchant_id, charge.id) : undefined;
        return checkout(res, display, brand, language, order, consent, searchParams.get('reminder') === 'unavailable');
      }
      const result = new URLSearchParams(await read(req, 'application/x-www-form-urlencoded')).get('outcome');
      const location = new URLSearchParams({ lang: language });
      if (result === 'recovery_opt_in') {
        await scheduleCheckoutRecovery(db, charge.merchant_id, charge.id, baseUrl, encryptionKey, language);
        if (!(await recoveryConsent(db, charge.merchant_id, charge.id))?.opted_in) location.set('reminder', 'unavailable');
      } else {
        if (!checkoutAction(result)) throw new ApiError(400, 'Invalid outcome');
        if (!await applyResult(db, charge, { checkout: result }, encryptionKey, baseUrl)) throw new ApiError(404, 'Not found');
      }
      res.setHeader('Location', `${path}?${location}`);
      return send(res, 303, null);
    }

    const dashboard = path.startsWith('/dashboard/v1/');
    if (dashboard && method !== 'GET' && req.headers.origin && req.headers.origin !== baseUrl) {
      throw new ApiError(403, 'Invalid origin');
    }
    const factorError = () => new ApiError(401, 'A new authentication code is required or the code is invalid.', 'totp_required');
    if (authWrite) {
      const checkFactorLimit = async (user: string) => {
        if (!await factorLimit(user, res)) throw limited();
      };
      if (activeAuth >= 4) {
        res.setHeader('Retry-After', 1);
        throw limited();
      }
      activeAuth++;
      try {
        if (factorWrite) {
          const credential = authCookie(req);
          const account = await authenticateSession(db, credential);
          if (!account) throw new ApiError(401, 'Authentication required');
          const action = path.split('/').at(-1);
          const input = await json(req, action === 'start' ? ['password'] : action === 'disable' ? ['password', 'code'] : ['code']);
          const code = action === 'start' ? '' : string(input.code, 'code', 24);
          if (action !== 'confirm' && !await login(db, account.email, string(input.password, 'password', 128))) {
            throw new ApiError(401, 'Invalid credentials');
          }
          if (action === 'start') {
            const enrollment = await transaction(db, (client) => startTotp(client, account.user_id, account.email, encryptionKey));
            if (!enrollment) throw new ApiError(409, '2FA already enabled');
            return send(res, 200, enrollment);
          }
          await checkFactorLimit(account.user_id);
          if (action === 'disable') {
            if (!await transaction(db, (client) => verifyTotp(client, account.user_id, code, encryptionKey, true))) throw factorError();
            return send(res, 204, null);
          }
          const codes = await transaction(db, (client) => confirmTotp(client, account.user_id, code, encryptionKey, digest(credential!)));
          if (!codes) throw factorError();
          return send(res, 200, { recovery_codes: codes });
        }
        if (path.endsWith('/accept-invite')) {
          const input = await json(req, ['token', 'password', 'code']);
          const secret = string(input.token, 'token', 43);
          if (!/^[\w-]{43}$/.test(secret)) throw new ApiError(400, 'Invalid invitation token');
          const account = await authenticateSession(db, authCookie(req));
          const password = input.password === undefined ? undefined : string(input.password, 'password', 128);
          const code = input.code === undefined ? undefined : string(input.code, 'code', 24);
          const result = await acceptInvite(db, secret, password, account?.user_id, req.socket.remoteAddress ?? null, async (client, user) => {
            if (!password && account?.user_id === user) {
              await client.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE', [user]);
              const active = await client.query('SELECT 1 FROM sessions WHERE token_hash = $1 AND expires_at > now()',
                [digest(authCookie(req)!)]);
              if (!active.rowCount) return false;
            }
            if (code !== undefined) await checkFactorLimit(user);
            return verifyTotp(client, user, code, encryptionKey);
          });
          if (result.error === 'totp') throw factorError();
          if (!result.session) throw new ApiError(result.error === 'invalid' ? 404 : 401,
            result.error === 'invalid' ? 'Invitation expired or already used' : 'Use the invited account or provide its password');
          res.setHeader('Set-Cookie', cookie(result.session, 43_200));
          return send(res, 200, { id: result.merchant });
        }
        const creating = path.endsWith('/signup');
        const input = await json(req, ['email', 'password', 'code']);
        const address = creating ? email(input.email) : string(input.email, 'email', 254).trim().toLowerCase();
        const password = string(input.password, 'password', 128, creating ? 12 : 1);
        const code = input.code === undefined ? undefined : string(input.code, 'code', 24);
        const issue = async (client: PoolClient, user: string) => {
          if (code !== undefined) await checkFactorLimit(user);
          if (!await verifyTotp(client, user, code, encryptionKey)) throw factorError();
          return { id: user, credential: await session(client, user) };
        };
        const result = creating
          ? await signup(db, address, password, issue)
          : await transaction(db, async (client) => {
            const user = await login(client, address, password);
            if (!user) return;
            return issue(client, user);
          });
        if (!result) throw new ApiError(creating ? 409 : 401, creating ? 'Email already registered' : 'Invalid credentials');
        res.setHeader('Set-Cookie', cookie(result.credential, 43_200));
        return send(res, creating ? 201 : 200, { id: result.id });
      } finally {
        activeAuth--;
      }
    }

    if (!dashboard && !path.startsWith('/api/v1/')) throw new ApiError(404, 'Not found');
    const credential = dashboard ? authCookie(req) : req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1];
    const resource = path.slice(dashboard ? '/dashboard/v1/'.length : '/api/v1/'.length);
    const route = dashboard ? undefined : matchPublicRoute(method, resource);
    if (!dashboard) {
      if (!await publicLimit(ip, res)) throw limited();
      if (!route) throw new ApiError(404, 'Not found');
      if (route.anonymous) return send(res, 200, openApi());
    }
    const keyAuth = dashboard ? undefined : await authenticateKey(db, credential, normalizeKeyIp(ip));
    if (route && keyAuth) trackApi(keyAuth.merchant_id, route.resource, keyAuth.id);
    if (keyAuth && !await apiLimit(keyAuth.id, res)) throw limited();
    if (keyAuth && !keyAuth.network_allowed) throw new ApiError(403, 'API key network not allowed', 'ip_not_allowed');
    if (route && keyAuth?.scopes && !keyAuth.scopes.includes(scopeFor(route))) throw new ApiError(403, 'Insufficient API key scope', 'insufficient_scope');
    const auth = dashboard ? await authenticateSession(db, credential) : undefined;
    if (!auth && !keyAuth) throw new ApiError(401, 'Authentication required');
    const actor: Actor = { kind: auth ? 'user' : 'api_key', id: auth?.user_id ?? keyAuth!.id, ip: req.socket.remoteAddress ?? null };

    if (auth && resource === 'logout' && method === 'POST') {
      await db.query('DELETE FROM sessions WHERE token_hash = $1', [digest(credential!)]);
      res.setHeader('Set-Cookie', cookie('', 0));
      return send(res, 204, null);
    }
    if (auth && resource === 'me' && method === 'GET') {
      const { rows } = await db.query(`SELECT m.id, m.email AS name, mm.role FROM merchant_members mm
        JOIN merchants m ON m.id = mm.merchant_id WHERE mm.user_id = $1 ORDER BY m.email, m.id`, [auth.user_id]);
      const factor = await db.query('SELECT 1 FROM user_totp WHERE user_id = $1 AND confirmed', [auth.user_id]);
      return send(res, 200, { id: auth.merchant_id, email: auth.email, role: auth.role, merchants: rows, user_id: auth.user_id,
        custom_role_id: auth.custom_role_id, permissions: auth.permissions, totp_enabled: Boolean(factor.rowCount) });
    }
    if (auth && resource === 'switch-merchant' && method === 'POST') {
      const { merchant_id: target } = await json(req, ['merchant_id']);
      if (typeof target !== 'string' || !uuid.test(target)) throw new ApiError(400, 'Invalid merchant_id');
      const { rowCount } = await db.query(`UPDATE sessions s SET merchant_id = m.merchant_id FROM merchant_members m
        WHERE s.token_hash = $1 AND s.user_id = m.user_id AND m.user_id = $2 AND m.merchant_id = $3`,
      [digest(credential!), auth.user_id, target]);
      if (!rowCount) throw new ApiError(404, 'Not found');
      return send(res, 204, null);
    }
    const merchant = auth?.merchant_id ?? keyAuth?.merchant_id;
    if (!merchant) throw new ApiError(403, 'Select an accessible merchant');
    const viewer = auth?.role === 'viewer';
    const chargeResponse = (row: Charge) => {
      const charge = publicCharge(row);
      if (viewer || (keyAuth?.scopes && !keyAuth.scopes.includes('charges:write'))) charge.checkout_url = null;
      else if (charge.provider === 'sandbox' && charge.checkout_url) charge.checkout_url = sandboxCheckoutUrl(baseUrl, charge.id, encryptionKey);
      return { ...charge, ...(row.kind === 'charge' ? { tags: row.tags, metadata: row.metadata } : {}) };
    };
    if (auth && method !== 'GET' && req.headers['x-merchant-id'] !== merchant) {
      throw new ApiError(409, 'Merchant context changed; reload the dashboard', 'merchant_context_changed');
    }
    const personalWrite = (method === 'PUT' && (resource === 'notification-preferences' || /^notifications\/[^/]+\/read$/.test(resource)))
      || (method === 'POST' && resource === 'saved-views') || (method === 'DELETE' && /^saved-views\/[^/]+$/.test(resource));
    const grant = grantFor(method, resource);
    if (viewer && method !== 'GET' && !personalWrite && (!grant || !auth.permissions.includes(grant))) {
      throw new ApiError(403, 'Read-only role');
    }
    const authorizeGranted = async (client: PoolClient) => {
      if (auth && !await canManage(client, merchant, auth.user_id, grant)) throw new ApiError(403, 'Insufficient team permissions');
    };
    if (dashboard && resource === 'overview-kpis' && method === 'GET') {
      const range = comparisonRange(searchParams);
      if (!range) throw new ApiError(400, 'Invalid overview date range');
      return send(res, 200, await overviewKpis(db, merchant, range));
    }
    if (dashboard && resource === 'metrics' && method === 'GET') {
      const { rows } = await db.query(`
        SELECT status, count(*)::int AS count, sum(amount_cents)::text AS amount_cents
        FROM charges WHERE merchant_id = $1 GROUP BY status ORDER BY status`, [merchant]);
      return send(res, 200, rows);
    }

    const [collection, id, ...rest] = resource.split('/');
    if (auth && resource === 'search' && method === 'GET') {
      const query = (searchParams.get('q') ?? '').trim();
      if (query.length < 2) return send(res, 200, { items: [] });
      if (query.length > 128) throw new ApiError(400, 'Invalid search query');
      if (query.toLowerCase().startsWith('tag:')) {
        const tag = parseTag(query.slice(4));
        if (!tag) return send(res, 200, { items: [] });
        const [payments, customers] = await Promise.all([
          db.query(`SELECT id, 'charges' AS screen, amount_cents, status FROM charges
            WHERE merchant_id = $1 AND kind = 'charge' AND tags @> ARRAY[$2::text]
            ORDER BY created_at DESC, id DESC LIMIT 5`, [merchant, tag]),
          db.query(`SELECT id, 'customers' AS screen, name, email FROM customers
            WHERE merchant_id = $1 AND tags @> ARRAY[$2::text] ORDER BY created_at DESC, id DESC LIMIT 8`, [merchant, tag]),
        ]);
        return send(res, 200, { items: [...payments.rows, ...customers.rows] });
      }
      const [payments, customers] = await Promise.all([
        db.query(`SELECT id, CASE WHEN kind = 'charge' THEN 'charges' ELSE 'payment-links' END AS screen, amount_cents, status
          FROM charges WHERE merchant_id = $1 AND (id = $2::uuid OR id = (
            SELECT charge_id FROM idempotency_keys WHERE merchant_id = $1 AND key = $3))
          ORDER BY created_at DESC, id DESC LIMIT 5`, [merchant, uuid.test(query) ? query : null, query]),
        db.query(`SELECT id, 'customers' AS screen, name, email FROM customers WHERE merchant_id = $1
          AND (id = $2::uuid OR strpos(lower(name), lower($3)) > 0 OR strpos(lower(email), lower($3)) > 0)
          ORDER BY created_at DESC, id DESC LIMIT 8`, [merchant, uuid.test(query) ? query : null, query]),
      ]);
      return send(res, 200, { items: [...payments.rows, ...customers.rows] });
    }
    if (auth && resource === 'report-settings' && (method === 'GET' || method === 'PUT')) {
      if (method === 'PUT') {
        const { cadence } = await json(req, ['cadence']);
        if (cadence !== null && cadence !== 'weekly' && cadence !== 'monthly') throw new ApiError(400, 'Invalid report cadence');
        if (!await saveReportSettings(db, merchant, actor, cadence)) throw new ApiError(403, 'Admin or owner role required');
      }
      return send(res, 200, await reportSettings(db, merchant));
    }
    if (id !== undefined && !uuid.test(id)) throw new ApiError(404, 'Not found');
    if (!id && method === 'POST' && (collection === 'charge-batch-refunds' || collection === 'charge-batch-tags')) {
      const refund = collection === 'charge-batch-refunds';
      const input = await json(req, refund ? ['charge_ids', 'confirm', 'reason'] : ['charge_ids', 'tag']);
      const ids = parseChargeSelection(input.charge_ids);
      if (!ids) throw new ApiError(400, 'Select between 1 and 20 distinct charges');
      const authorize = async (client: PoolClient) => { if (auth) await requireIntegrationWriter(client, merchant, auth.user_id); };
      if (!refund) {
        const tag = parseTag(input.tag);
        if (!tag) throw new ApiError(400, 'Invalid charge tag');
        const result = await tagChargeBatch(db, merchant, ids, tag, actor, authorize);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'limit') throw new ApiError(409, 'Selected charge has reached the tag limit');
        return send(res, 200, result);
      }
      if (input.confirm !== true) throw new ApiError(400, 'Confirm the bulk refund');
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
      const reason = refundReasons.find((value) => value === input.reason);
      if (!reason && input.reason !== undefined) throw new ApiError(400, 'Invalid refund reason');
      const result = await refundChargeBatch(db, providers, merchant, ids, reason ?? null, key, actor, authorize);
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
      return send(res, 200, result);
    }
    if (auth && collection === 'saved-views' && !rest.length) {
      if (!id && method === 'GET') return send(res, 200, { items: await listSavedViews(db, merchant, auth.user_id) });
      if (!id && method === 'POST') {
        const input = savedViewInput(await json(req, ['screen', 'name', 'filters']));
        if (!input) throw new ApiError(400, 'Invalid saved view');
        const result = await createSavedView(db, merchant, actor, input);
        if (result.error === 'forbidden') throw new ApiError(403, 'Read-only role');
        if (result.error === 'limit') throw new ApiError(409, 'Saved view limit reached');
        if (result.error === 'duplicate') throw new ApiError(409, 'A saved view already has this name');
        return send(res, result.created ? 201 : 200, result.item);
      }
      if (id && method === 'DELETE') {
        await removeSavedView(db, merchant, actor, id);
        return send(res, 204, null);
      }
    }
    if (auth && !rest.length && (collection === 'csv-schedules' || collection === 'csv-exports')) {
      if (viewer) throw new ApiError(403, 'Admin or owner role required');
      if (collection === 'csv-schedules') {
        if (method === 'GET' && !id) return send(res, 200, (await listSchedules(db, merchant)).rows);
        if (method === 'POST' && !id) {
          const key = req.headers['idempotency-key'];
          if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
          const body = await json(req, ['name', 'method', 'cadence']);
          const name = string(body.name, 'name', 120).trim();
          if (!name) throw new ApiError(400, 'Invalid name');
          const filter = body.method ?? null;
          const { cadence } = body;
          if (filter !== null && filter !== 'PIX' && filter !== 'CARD' && filter !== 'BOLETO') throw new ApiError(400, 'Invalid payment method');
          if (cadence !== 'daily' && cadence !== 'weekly') throw new ApiError(400, 'Invalid export cadence');
          const result = await transaction(db, async (client) => {
            await requireIntegrationWriter(client, merchant, auth.user_id);
            return createSchedule(client, merchant, key, name, filter, cadence, actor);
          });
          if (result.error) throw new ApiError(409, 'Idempotency key already used with another request');
          if (!result.schedule) throw new ApiError(409, 'CSV schedule limit reached');
          return send(res, result.created ? 201 : 200, result.schedule);
        }
        if (method === 'DELETE' && id) {
          const found = await transaction(db, async (client) => {
            await requireIntegrationWriter(client, merchant, auth.user_id);
            return disableSchedule(client, merchant, id, actor);
          });
          if (!found) throw new ApiError(404, 'Not found');
          return send(res, 204, null);
        }
      } else if (method === 'GET') {
        if (id) {
          const file = await downloadExport(db, merchant, id);
          if (!file) throw new ApiError(404, 'Not found');
          res.setHeader('Content-Disposition', `attachment; filename="sandbox-${id}.csv"`);
          return send(res, 200, file.content, 'text/csv; charset=utf-8');
        }
        const paging = page(searchParams);
        const { rows } = await listExports(db, merchant, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(rows, paging));
      }
    }
    if (auth && resource === 'notification-preferences') {
      if (method === 'GET') return send(res, 200, await preferences(db, merchant, auth.user_id));
      if (method === 'PUT') {
        const settings = parseNotificationPreferences(await json(req, ['payments', 'billing', 'catalog']));
        if (!settings) throw new ApiError(400, 'Invalid notification preferences');
        const saved = await savePreferences(db, merchant, auth.user_id, settings);
        if (!saved) throw new ApiError(404, 'Not found');
        return send(res, 200, saved);
      }
    }
    if (auth && collection === 'notifications') {
      if (method === 'GET' && !id) {
        const paging = page(searchParams);
        const { rows } = await listNotifications(db, merchant, auth.user_id, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(rows, paging));
      }
      if (method === 'PUT' && id && rest.length === 1 && rest[0] === 'read') {
        if (!await markNotificationRead(db, merchant, auth.user_id, id)) throw new ApiError(404, 'Not found');
        return send(res, 204, null);
      }
    }
    if (dashboard && resource === 'api-request-logs' && method === 'GET') {
      if (viewer) throw new ApiError(403, 'Admin or owner role required');
      const paging = page(searchParams);
      const { rows } = await db.query(`
        SELECT id, method, route, status, duration_ms, created_at FROM api_request_logs
        WHERE merchant_id = $1 AND created_at >= now() - interval '30 days'
        ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3
      `, [merchant, paging.limit + 1, paging.offset]);
      return send(res, 200, paginated(rows, paging));
    }
    if (auth && collection === 'api-keys' && id && rest.join('/') === 'usage' && method === 'GET') {
      if (viewer) throw new ApiError(403, 'Admin or owner role required');
      if (!uuid.test(id)) throw new ApiError(404, 'Not found');
      const { rows } = await db.query(`
        WITH today AS (SELECT (now() AT TIME ZONE 'UTC')::date AS day),
        days AS (SELECT day - n AS day FROM today CROSS JOIN generate_series(0, 29) n),
        counts AS (
          SELECT (created_at AT TIME ZONE 'UTC')::date AS day, count(*)::int AS requests,
            count(*) FILTER (WHERE status >= 400)::int AS errors
          FROM api_request_logs CROSS JOIN today
          WHERE merchant_id = $1 AND api_key_id = $2 AND created_at >= ((today.day - 29)::timestamp AT TIME ZONE 'UTC')
          GROUP BY 1
        )
        SELECT days.day::text AS day, COALESCE(counts.requests, 0) AS requests, COALESCE(counts.errors, 0) AS errors
        FROM api_keys CROSS JOIN days LEFT JOIN counts USING (day)
        WHERE api_keys.merchant_id = $1 AND api_keys.id = $2 ORDER BY days.day`, [merchant, id]);
      if (!rows.length) throw new ApiError(404, 'Not found');
      return send(res, 200, { days: rows });
    }
    if (auth && resource === 'team-activity' && method === 'GET') {
      if (viewer) throw new ApiError(403, 'Admin or owner role required');
      const paging = page(searchParams);
      const { rows } = await db.query(`
        SELECT a.id, a.action, a.actor_id, a.target_id, a.created_at, u.email AS actor_email
        FROM audit_log a LEFT JOIN merchant_members m ON m.merchant_id = a.merchant_id AND m.user_id = a.actor_id
        LEFT JOIN users u ON u.id = m.user_id
        WHERE a.merchant_id = $1 AND a.actor_kind = 'user' AND a.action LIKE 'member.%'
        ORDER BY a.id DESC LIMIT $2 OFFSET $3`, [merchant, paging.limit + 1, paging.offset]);
      return send(res, 200, paginated(rows, paging));
    }
    if (collection === 'quotes' || collection === 'credit-notes') {
      const authorize = async (client: PoolClient) => {
        if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
      };
      if (!id && method === 'GET') {
        const paging = page(searchParams);
        return send(res, 200, paginated(await listQuoteBilling(db, merchant, collection, paging.limit + 1, paging.offset), paging));
      }
      if (method === 'POST' && collection === 'quotes' && id && rest.length === 1 && rest[0] === 'convert') {
        const result = await convertQuote(db, merchant, id, actor, authorize, baseUrl, encryptionKey);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        return send(res, result.created ? 201 : 200, result.item);
      }
      if (method === 'POST' && !id) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const { customer_id: customer, amount_cents: amount, description, tax_rate: taxRate } = await json(req,
          ['customer_id', 'amount_cents', 'description', ...(collection === 'quotes' ? ['tax_rate'] : [])]);
        if (typeof customer !== 'string' || !uuid.test(customer)) throw new ApiError(400, 'Invalid customer_id');
        if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000) {
          throw new ApiError(400, 'Invalid amount_cents');
        }
        if (taxRate !== undefined && !isTaxRate(taxRate)) throw new ApiError(400, 'Invalid tax rate');
        if (taxAmounts(amount, taxRate).total_cents > 100_000_000) throw new ApiError(400, 'Invalid amount_cents');
        const input = { customer_id: customer.toLowerCase(), amount_cents: amount, description: string(description, 'description', 500).trim(), tax_rate: taxRate };
        if (!input.description) throw new ApiError(400, 'Invalid description');
        const result = await createQuoteBilling(db, merchant, collection, input, key, actor, authorize);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        return send(res, result.created ? 201 : 200, result.item);
      }
    }
    if (collection === 'saved-cards') {
      const authorize = async (client: PoolClient) => {
        if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
      };
      if (!id && method === 'GET') {
        const customer = searchParams.get('customer_id');
        if (!customer || !uuid.test(customer)) throw new ApiError(400, 'Invalid customer_id');
        const paging = page(searchParams);
        const cards = await listSavedCards(db, merchant, customer, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(cards, paging));
      }
      if (id && !rest.length && method === 'DELETE') {
        if (!await revokeCard(db, merchant, id, actor, authorize)) throw new ApiError(404, 'Not found');
        return send(res, 204, null);
      }
      if (method === 'POST' && (!id || (rest.length === 1 && rest[0] === 'charges'))) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        if (!id) {
          const { customer_id: customer, fixture } = await json(req, ['customer_id', 'fixture']);
          if (typeof customer !== 'string' || !uuid.test(customer)) throw new ApiError(400, 'Invalid customer_id');
          const supported = cardFixtures.find((item) => item === fixture);
          if (!supported) throw new ApiError(400, 'Invalid test card fixture');
          const result = await saveCard(db, merchant, customer.toLowerCase(), supported, key, actor, authorize);
          if (result.error === 'missing') throw new ApiError(404, 'Not found');
          if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
          return send(res, result.created ? 201 : 200, result.card);
        }
        const { amount_cents: amount } = await json(req, ['amount_cents']);
        if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000) {
          throw new ApiError(400, 'Invalid amount_cents');
        }
        const result = await chargeSavedCard(db, merchant, id.toLowerCase(), amount, key, actor, authorize, baseUrl, encryptionKey);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        if (result.error === 'revoked') throw new ApiError(409, 'Saved card revoked');
        return send(res, result.created ? 201 : 200, chargeResponse(result.charge));
      }
    }
    if (collection === 'checkout-sessions' && !rest.length) {
      const showUrl = !viewer && (!keyAuth?.scopes || keyAuth.scopes.includes('charges:write'));
      if (method === 'GET') {
        if (id) {
          const item = await readCheckoutSession(db, merchant, id);
          if (!item) throw new ApiError(404, 'Not found');
          return send(res, 200, checkoutResponse(item, baseUrl, encryptionKey, showUrl));
        }
        const paging = page(searchParams);
        const { rows } = await listCheckoutSessions(db, merchant, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(rows.map((item) => checkoutResponse(item, baseUrl, encryptionKey, showUrl)), paging));
      }
      if (method === 'POST' && !id) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const input = checkoutInput(await json(req, ['method', 'line_items', 'customer_id', 'promotion_code']));
        if (!input) throw new ApiError(400, 'Invalid cart');
        const result = await createCheckoutSession(db, merchant, key, input, baseUrl, encryptionKey, actor, async (client) => {
          if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
        });
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        if (result.error === 'price') throw new ApiError(404, 'Active price not found');
        if (result.error === 'customer') throw new ApiError(404, 'Customer not found');
        if (result.error === 'promotion') throw new ApiError(409, 'Promotion code unavailable');
        if (result.error === 'currency') throw new ApiError(400, 'Cart prices must use one currency');
        if (result.error === 'pixCurrency') throw new ApiError(400, 'Pix requires BRL prices');
        if (result.error === 'amount') throw new ApiError(400, 'Invalid amount_cents');
        return send(res, result.created ? 201 : 200, checkoutResponse(result.session, baseUrl, encryptionKey, showUrl));
      }
    }
    if (collection === 'catalog-payment-links' && !rest.length) {
      const share = !viewer && (!keyAuth?.scopes || keyAuth.scopes.includes('charges:write'));
      if (method === 'GET' && !id) {
        const paging = page(searchParams);
        const { rows } = await listCatalogLinks(db, merchant, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(rows.map((row) => catalogLinkResponse(row, baseUrl, encryptionKey, share)), paging));
      }
      const authorize = async (client: PoolClient) => {
        if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
      };
      if (method === 'POST' && !id) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const { name: raw, inventory_limit: inventory, method: paymentMethod, line_items } =
          await json(req, ['name', 'inventory_limit', 'method', 'line_items']);
        const name = typeof raw === 'string' ? raw.trim() : '';
        const input = checkoutInput({ method: paymentMethod, line_items });
        if (!input || !name || name.length > 120 || typeof inventory !== 'number' || !Number.isInteger(inventory)
          || inventory < 1 || inventory > 100000) throw new ApiError(400, 'Invalid catalog payment link');
        const result = await createCatalogLink(db, merchant, key, { ...input, name, inventory_limit: inventory }, actor, authorize);
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        if (result.error === 'price') throw new ApiError(404, 'Active price not found');
        if (result.error === 'currency') throw new ApiError(400, 'Invalid cart currency for payment method');
        return send(res, result.created ? 201 : 200, catalogLinkResponse(result.item, baseUrl, encryptionKey, share));
      }
      if (method === 'DELETE' && id) {
        if (!uuid.test(id) || !await archiveCatalogLink(db, merchant, id, actor, authorize)) throw new ApiError(404, 'Not found');
        return send(res, 204, null);
      }
    }
    if (collection === 'promotion-codes' && !rest.length) {
      if (method === 'GET' && !id) {
        const paging = page(searchParams);
        const { rows } = await promotions(db, merchant, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(rows, paging));
      }
      const authorize = async (client: PoolClient) => {
        if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
      };
      if (method === 'POST' && !id) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const { coupon_id: coupon, per_customer_limit: limit, code: value } = await json(req, ['coupon_id', 'per_customer_limit', 'code']);
        const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
        if (!couponCode.test(code) || typeof coupon !== 'string' || !uuid.test(coupon)
          || typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 10000) throw new ApiError(400, 'Invalid promotion code');
        const result = await createPromotion(db, merchant, { code, coupon_id: coupon.toLowerCase(), per_customer_limit: limit }, key, actor, authorize);
        if (result.error === 'missing') throw new ApiError(404, 'Coupon not found');
        if (result.error === 'conflict') throw new ApiError(409, 'Promotion code or idempotency key already used');
        return send(res, result.created ? 201 : 200, result.item);
      }
      if (method === 'DELETE' && id) {
        if (!await archivePromotion(db, merchant, id, actor, authorize)) throw new ApiError(404, 'Not found');
        return send(res, 204, null);
      }
    }
    if ((collection === 'catalog-products' || collection === 'catalog-prices') && !rest.length) {
      if (method === 'GET') {
        if (id) {
          const item = await readCatalog(db, merchant, collection, id);
          if (!item) throw new ApiError(404, 'Not found');
          return send(res, 200, item);
        }
        const paging = page(searchParams);
        const { rows } = await listCatalog(db, merchant, collection, paging.limit + 1, paging.offset);
        return send(res, 200, paginated(rows, paging));
      }
      if (method === 'POST' && !id) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const result = await (async () => {
          if (collection === 'catalog-products') {
            const body = await json(req, ['name', 'description']);
            const name = string(body.name, 'name', 120).trim();
            if (!name) throw new ApiError(400, 'Invalid name');
            const description = body.description === undefined ? '' : string(body.description, 'description', 1000, 0).trim();
            return createProduct(db, merchant, key, { name, description }, actor, authorizeGranted);
          }
          const body = await json(req, ['product_id', 'amount_cents', 'currency', 'tax_rate']);
          const product = body.product_id;
          if (typeof product !== 'string' || !uuid.test(product)) throw new ApiError(400, 'Invalid product_id');
          const amount = body.amount_cents;
          if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000) {
            throw new ApiError(400, 'Invalid amount_cents');
          }
          if (!isCatalogCurrency(body.currency)) throw new ApiError(400, 'Invalid currency');
          const taxRate = body.tax_rate;
          if (taxRate !== undefined && !isTaxRate(taxRate)) throw new ApiError(400, 'Invalid tax rate');
          return createPrice(db, merchant, key, { product_id: product.toLowerCase(), amount_cents: amount, currency: body.currency,
            ...(taxRate ? { tax_rate: { mode: taxRate.mode, basis_points: taxRate.basis_points } } : {}) }, actor, authorizeGranted);
        })();
        if (result.error === 'missing') throw new ApiError(404, 'Active product not found');
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        return send(res, result.created ? 201 : 200, result.item);
      }
      if (method === 'DELETE' && id) {
        if (!await archiveCatalog(db, merchant, collection, id, actor, authorizeGranted)) throw new ApiError(404, 'Not found');
        return send(res, 204, null);
      }
    }
    if (resource === 'revenue' && method === 'GET') return send(res, 200, await revenueAnalytics(db, merchant));
    if (method === 'GET' && (resource === 'revenue-recognition' || resource === 'revenue-recognition.csv')) {
      const report = await revenueRecognition(db, merchant);
      if (resource.endsWith('.csv')) {
        res.setHeader('Content-Disposition', 'attachment; filename="sandbox-revenue-recognition.csv"');
        return send(res, 200, recognitionCsv(report), 'text/csv; charset=utf-8');
      }
      return send(res, 200, report);
    }
    if (resource === 'recipients' && method === 'GET') {
      const paging = page(searchParams);
      const { rows } = await listRecipients(db, merchant, paging.limit + 1, paging.offset);
      return send(res, 200, paginated(rows, paging));
    }
    if (resource === 'recipients' && method === 'POST') {
      const input = await json(req, ['name']);
      return send(res, 201, await createRecipient(db, merchant, string(input.name, 'name', 120), actor));
    }
    if (auth && resource === 'risk-rules') {
      if (auth.role === 'viewer') throw new ApiError(403, 'Admin or owner role required');
      if (method === 'GET') return send(res, 200, { rules: await riskRules(db, merchant) });
      if (method === 'PUT') {
        const rules = validateRiskRules((await json(req, ['rules'])).rules);
        if (!rules) throw new ApiError(400, 'Invalid risk rules');
        if (!await saveRiskRules(db, merchant, actor, rules)) throw new ApiError(403, 'Admin or owner role required');
        return send(res, 200, { rules });
      }
    }
    if (auth && (collection === 'charges' || collection === 'payment-links') && id && rest.join('/') === 'review' && method === 'POST') {
      const { outcome } = await json(req, ['outcome']);
      if (outcome !== 'approve' && outcome !== 'decline') throw new ApiError(400, 'Invalid review outcome');
      const result = await reviewCharge(db, providers, merchant, id, actor, outcome, encryptionKey, baseUrl);
      if (result.error === 'forbidden') throw new ApiError(403, 'Admin or owner role required');
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'state') throw new ApiError(409, 'Operation is not awaiting risk review');
      if (!result.charge) throw new ApiError(503, 'Provider disabled or unavailable');
      return send(res, 200, chargeResponse(result.charge));
    }
    if (collection === 'invoices' && id && rest.join('/') === 'hosted' && method === 'POST') {
      if (!uuid.test(id)) throw new ApiError(404, 'Not found');
      const result = await hostInvoice(db, merchant, id, actor, async (client) => {
        if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
      }, baseUrl, encryptionKey);
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'state') throw new ApiError(409, 'Payment cannot be hosted in its current state');
      return send(res, result.created ? 201 : 200, result.item);
    }
    if (collection === 'invoices' && id && !rest.length && method === 'GET') {
      const invoice = await findInvoice(db, id, merchant);
      if (!invoice) throw new ApiError(404, 'Not found');
      return sendInvoice(res, invoice);
    }
    if (resource === 'balance' && method === 'GET') return send(res, 200, await balance(db, merchant));
    if (resource === 'sandbox-onboarding' && method === 'GET') return send(res, 200, await readOnboarding(db, merchant));
    if (auth && ((resource === 'sandbox-onboarding' && method === 'PUT')
      || (resource === 'sandbox-onboarding' && method === 'POST'))) {
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      let steps: typeof onboardingSteps[number][] | null = null;
      if (method === 'PUT') {
        const { completed_steps: raw } = await json(req, ['completed_steps']);
        if (!Array.isArray(raw) || new Set(raw).size !== raw.length || raw.some((step) => !onboardingSteps.some((known) => known === step))) {
          throw new ApiError(400, 'Invalid sandbox verification checklist');
        }
        steps = onboardingSteps.filter((step) => raw.includes(step));
      }
      const result = await changeOnboarding(db, merchant, actor, steps);
      if (result.error === 'forbidden') throw new ApiError(403, 'Owner role required');
      if (result.error === 'incomplete') throw new ApiError(409, 'Complete the sandbox checklist before verification');
      if (result.error === 'verified') throw new ApiError(409, 'Sandbox verification is complete');
      return send(res, 200, result.item);
    }
    if (resource === 'billing-email-templates') {
      if (method === 'GET') return send(res, 200, await readBillingEmails(db, merchant));
      if (method === 'PUT') {
        if (auth && auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
        const template = parseBillingEmail(await json(req, ['kind', 'subject', 'intro', 'footer']));
        if (!template) throw new ApiError(400, 'Invalid billing email template');
        const saved = await saveBillingEmail(db, merchant, actor, template);
        if (!saved) throw new ApiError(403, 'Owner role required');
        return send(res, 200, saved);
      }
    }
    if (resource === 'dunning-settings') {
      if (method === 'GET') return send(res, 200, await readDunning(db, merchant));
      if (method === 'PUT') {
        if (auth && auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
        const settings = parseDunning(await json(req, ['retry_hours', 'grace_hours']));
        if (!settings) throw new ApiError(400, 'Invalid dunning schedule');
        const saved = await saveDunning(db, merchant, actor, settings);
        if (!saved) throw new ApiError(403, 'Owner role required');
        return send(res, 200, saved);
      }
    }
    if (resource === 'sandbox-test-clock') {
      if (method === 'GET') return send(res, 200, await readClock(db, merchant));
      if (method === 'PUT') {
        const { frozen_at: raw } = await json(req, ['frozen_at']);
        if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw)) {
          throw new ApiError(400, 'Invalid sandbox clock timestamp');
        }
        const target = new Date(raw);
        if (!Number.isFinite(target.getTime()) || target.toISOString() !== raw) throw new ApiError(400, 'Invalid sandbox clock timestamp');
        const result = await advanceClock(db, merchant, target, actor);
        if (result.error === 'forbidden') throw new ApiError(403, 'Owner role required');
        if (result.error === 'range') throw new ApiError(409, 'Advance the sandbox clock by at most 366 days without going backward');
        return send(res, 200, result.item);
      }
    }
    if (auth && resource === 'settlement-settings') {
      if (method === 'GET') return send(res, 200, await readSettlement(db, merchant));
      if (method === 'PUT') {
        if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
        const { currency } = await json(req, ['currency']);
        if (!isCatalogCurrency(currency)) throw new ApiError(400, 'Invalid currency');
        const saved = await saveSettlement(db, merchant, currency, actor);
        if (!saved) throw new ApiError(403, 'Owner role required');
        if ('error' in saved) throw new ApiError(409, 'Settlement currency is locked');
        return send(res, 200, saved);
      }
    }
    if (auth && resource === 'branding') {
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      if (method === 'GET') return send(res, 200, await readBranding(db, merchant));
      if (method === 'PUT') {
        const brand = validateBranding(await json(req, ['display_name', 'logo_url', 'color']));
        if (!brand) throw new ApiError(400, 'Invalid checkout branding');
        const saved = await saveBranding(db, merchant, actor, brand);
        if (!saved) throw new ApiError(403, 'Owner role required');
        return send(res, 200, saved);
      }
    }
    if (resource === 'balance-entries' && method === 'GET') {
      const paging = page(searchParams);
      const { rows } = await statement(db, merchant, paging.limit + 1, paging.offset);
      return send(res, 200, paginated(rows, paging));
    }
    if (auth && resource === 'sandbox-bank-accounts' && (method === 'GET' || method === 'POST')) {
      if (method === 'GET') return send(res, 200, await listBankAccounts(db, merchant));
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      const { fixture } = await json(req, ['fixture']);
      const selected = bankFixtures.find((value) => value === fixture);
      if (!selected) throw new ApiError(400, 'Invalid sandbox bank account fixture');
      const result = await createBankAccount(db, merchant, selected, actor);
      if (!result) throw new ApiError(403, 'Owner role required');
      return send(res, result.created ? 201 : 200, result.item);
    }
    if (auth && resource === 'sandbox-payout-schedule' && (method === 'GET' || method === 'PUT')) {
      if (method === 'GET') return send(res, 200, await readPayoutSchedule(db, merchant));
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      const { cadence, minimum_balance_cents: minimum, bank_account_id: account } =
        await json(req, ['cadence', 'minimum_balance_cents', 'bank_account_id']);
      const selected = payoutCadences.find((value) => value === cadence);
      if (!selected || typeof minimum !== 'number' || !Number.isInteger(minimum) || minimum < 0 || minimum > 100_000_000
        || !(account === null ? selected === 'manual' : typeof account === 'string' && uuid.test(account))) {
        throw new ApiError(400, 'Invalid sandbox payout schedule');
      }
      const result = await savePayoutSchedule(db, merchant, { cadence: selected, minimum_balance_cents: minimum,
        bank_account_id: typeof account === 'string' ? account.toLowerCase() : null }, actor);
      if (!result) throw new ApiError(403, 'Owner role required');
      if (result.error === 'missing') throw new ApiError(404, 'Sandbox bank account not found');
      return send(res, 200, result.item);
    }
    if (resource === 'payouts' && method === 'POST') {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
      const { amount_cents: amount } = await json(req, ['amount_cents']);
      if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000) {
        throw new ApiError(400, 'Invalid amount_cents');
      }
      const result = await createPayout(db, merchant, key, amount, actor);
      if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
      if (result.error === 'balance') throw new ApiError(409, 'Insufficient available balance');
      if (result.error === 'limit') throw new ApiError(409, 'Sandbox payout limit exceeded', 'sandbox_payout_limit');
      return send(res, result.created ? 201 : 200, result.payout);
    }
    if (resource === 'disputes' && method === 'GET') {
      const paging = page(searchParams);
      const { rows } = await listDisputes(db, merchant, paging.limit + 1, paging.offset);
      return send(res, 200, paginated(rows, paging));
    }
    if (collection === 'charges' && id && rest.join('/') === 'disputes' && method === 'POST') {
      const result = await openDispute(db, merchant, id, actor);
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'ineligible') throw new ApiError(409, 'Charge is not eligible for a sandbox dispute');
      return send(res, result.created ? 201 : 200, result.dispute);
    }
    if (collection === 'disputes' && id && rest.length === 1 && method === 'POST' && ['evidence', 'resolve'].includes(rest[0])) {
      const input = await json(req, [rest[0] === 'evidence' ? 'evidence' : 'outcome']);
      let action: Parameters<typeof updateDispute>[4];
      if (rest[0] === 'evidence') {
        const evidence = string(input.evidence, 'evidence', 2000).trim();
        if (!evidence) throw new ApiError(400, 'Invalid evidence');
        action = { evidence };
      } else {
        if (input.outcome !== 'won' && input.outcome !== 'lost') throw new ApiError(400, 'Invalid outcome');
        action = { outcome: input.outcome };
      }
      const result = await updateDispute(db, merchant, id, actor, action);
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'deadline') throw new ApiError(409, 'Evidence deadline expired');
      if (result.error === 'anonymized') throw new ApiError(409, 'Customer data has been anonymized');
      if (result.error === 'closed') throw new ApiError(409, 'Dispute already resolved');
      return send(res, 200, result.dispute);
    }
    if (auth && resource === 'refund-settings' && (method === 'GET' || method === 'PUT')) {
      if (method === 'PUT') {
        const { threshold_cents: threshold } = await json(req, ['threshold_cents']);
        if (threshold !== null && (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 1 || threshold > 100_000_000)) {
          throw new ApiError(400, 'Invalid refund approval threshold');
        }
        await transaction(db, async (client) => {
          const owner = await client.query(`SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2
            AND role = 'owner' FOR SHARE`, [merchant, auth.user_id]);
          if (!owner.rowCount) throw new ApiError(403, 'Owner role required');
          const changed = await client.query(`UPDATE merchants SET refund_approval_threshold_cents = $2
            WHERE id = $1 AND refund_approval_threshold_cents IS DISTINCT FROM $2`, [merchant, threshold]);
          if (changed.rowCount) await audit(client, merchant, actor, 'refund.policy_updated', merchant);
        });
        return send(res, 200, { threshold_cents: threshold });
      }
      const { rows: [settings] } = await db.query('SELECT refund_approval_threshold_cents AS threshold_cents FROM merchants WHERE id = $1', [merchant]);
      return send(res, 200, settings);
    }
    if (auth && collection === 'charges' && id && rest.length === 3 && rest[0] === 'refunds' && rest[2] === 'decision' && method === 'POST') {
      if (!uuid.test(rest[1])) throw new ApiError(404, 'Not found');
      const { decision } = await json(req, ['decision']);
      if (decision !== 'approve' && decision !== 'reject') throw new ApiError(400, 'Invalid refund decision');
      const result = await decideRefund(db, providers, merchant, id, rest[1], decision, actor,
        (client) => requireIntegrationWriter(client, merchant, auth.user_id));
      if (result.error === 'self') throw new ApiError(403, 'Another team member must decide this refund');
      if (result.error === 'conflict') throw new ApiError(409, 'Refund decision already recorded or not required');
      if (result.error === 'unavailable') throw new ApiError(409, 'Refund cannot be approved');
      if (!result.refund) throw new ApiError(404, 'Not found');
      return send(res, result.refund.status === 'pending' ? 202 : 200, publicRefund(result.refund));
    }
    if (collection === 'charges' && id && rest.length === 1 && rest[0] === 'refunds' && method === 'POST') {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
      const { amount_cents: amount, reason: rawReason } = await json(req, ['amount_cents', 'reason']);
      const reason = refundReasons.find((value) => value === rawReason);
      if (!reason && rawReason !== undefined) throw new ApiError(400, 'Invalid refund reason');
      if (amount !== undefined && (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000)) {
        throw new ApiError(400, 'Invalid amount_cents');
      }
      const result = await refundCharge(db, providers, merchant, id.toLowerCase(), key, typeof amount === 'number' ? amount : null, actor,
        reason ?? null, async (client) => { if (auth) await requireIntegrationWriter(client, merchant, auth.user_id); });
      if (result.error === 'balance') throw new ApiError(409, 'Charge is not refundable or amount exceeds the available balance');
      if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
      if (result.error === 'unavailable') throw new ApiError(503, 'Refund provider unavailable');
      if (!result.refund) throw new ApiError(404, 'Not found');
      return send(res, ['pending', 'awaiting_approval'].includes(result.refund.status) ? 202 : result.created ? 201 : 200, publicRefund(result.refund));
    }
    if (dashboard && collection === 'webhook-deliveries' && id && rest.length === 1 && rest[0] === 'resend' && method === 'POST') {
      const result = await resendDelivery(db, merchant, id, actor);
      if (result.error === 'rate') {
        res.setHeader('Retry-After', '60');
        res.setHeader('RateLimit', '"resend";r=0;t=60');
        res.setHeader('RateLimit-Policy', '"resend";q=10;w=60');
        throw new ApiError(429, 'Too many manual resends');
      }
      if (result.error === 'disabled') throw new ApiError(409, 'Webhook endpoint disabled');
      if (!result.job) throw new ApiError(404, 'Not found');
      return send(res, result.created ? 201 : 200, result.job);
    }
    if (collection === 'subscriptions' && id && method === 'POST' && rest.length === 1
      && (rest[0] === 'plan-change-preview' || rest[0] === 'plan-changes')) {
      const preview = rest[0] === 'plan-change-preview';
      const { plan_id: plan, preview_token: token } = await json(req, preview ? ['plan_id'] : ['plan_id', 'preview_token']);
      if (typeof plan !== 'string' || !uuid.test(plan)) throw new ApiError(400, 'Invalid plan_id');
      if (preview) {
        const result = await previewPlanChange(db, merchant, id, plan.toLowerCase(), encryptionKey, authorizeGranted);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'state') throw new ApiError(409, 'Subscription is not eligible for a prorated plan change');
        return send(res, 200, result.item);
      }
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
      if (typeof token !== 'string' || !/^\d{13,15}\.\d{13}\.[\w-]{43}$/.test(token)) throw new ApiError(400, 'Invalid plan change preview');
      const result = await applyPlanChange(db, merchant, id, plan.toLowerCase(), token, key, actor, baseUrl, encryptionKey, authorizeGranted);
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
      if (result.error === 'state') throw new ApiError(409, 'Subscription is not eligible for a prorated plan change');
      if (result.error === 'preview') throw new ApiError(409, 'Plan change preview is stale or invalid');
      if (result.error === 'payment') throw new ApiError(409, 'Proration payment was blocked by sandbox risk rules');
      return send(res, result.created ? 201 : 200, result.item);
    }
    if (collection === 'subscriptions' && id && rest.length === 1 && rest[0] === 'usage-records') {
      if (method === 'GET') {
        const paging = page(searchParams);
        const result = await listUsage(db, merchant, id, paging.limit + 1, paging.offset);
        if (!result) throw new ApiError(404, 'Not found');
        return send(res, 200, paginated(result.rows, paging));
      }
      if (method === 'POST') {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const { quantity } = await json(req, ['quantity']);
        if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 100_000_000) {
          throw new ApiError(400, 'Invalid usage quantity');
        }
        const result = await recordUsage(db, merchant, id, key, quantity, actor, authorizeGranted);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        if (result.error === 'fixed') throw new ApiError(409, 'Subscription does not use metered billing');
        if (result.error === 'closed') throw new ApiError(409, 'No open usage period');
        if (result.error === 'limit') throw new ApiError(409, 'Usage amount exceeds the billing limit');
        return send(res, result.created ? 201 : 200, result.item);
      }
    }
    if (collection === 'subscriptions' && id && rest.length === 1 && method === 'POST' && (rest[0] === 'pause' || rest[0] === 'resume')) {
      const action = rest[0];
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
      const date = action === 'pause' ? (await json(req, ['resume_at'])).resume_at : null;
      let at = null;
      if (date != null) {
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date))
          throw new ApiError(400, 'Invalid subscription resume date');
        at = new Date(date);
        if (!Number.isFinite(at.getTime()) || at.toISOString() !== date) throw new ApiError(400, 'Invalid subscription resume date');
      }
      const result = await changeSubscriptionPause(db, merchant, id, action, at, key, actor, authorizeGranted);
      if (result.error === 'missing') throw new ApiError(404, 'Not found');
      if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
      if (result.error === 'date') throw new ApiError(400, 'Invalid subscription resume date');
      if (result.error === 'state') throw new ApiError(409, 'Subscription cannot be paused or resumed in its current state');
      return send(res, 200, result.item);
    }
    if (collection === 'subscriptions' && id && rest.length === 1 && rest[0] === 'cancel' && method === 'POST') {
      const subscription = await scheduleCancellation(db, merchant, id, undefined, authorizeGranted);
      if (!subscription) throw new ApiError(404, 'Not found');
      return send(res, 200, subscription);
    }
    if (collection === 'coupons' && rest.length === 0) {
      if (method === 'GET') {
        const paging = page(searchParams);
        const { rows } = await db.query(`SELECT ${couponFields} FROM coupons WHERE merchant_id = $1 AND archived_at IS NULL
          AND ($2::uuid IS NULL OR id = $2) ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
        [merchant, id ?? null, id ? 1 : paging.limit + 1, id ? 0 : paging.offset]);
        if (id && !rows[0]) throw new ApiError(404, 'Coupon not found');
        return send(res, 200, id ? rows[0] : paginated(rows, paging));
      }
      if ((method === 'POST' && !id) || (method === 'PUT' && id)) {
        const input = await json(req, ['code', 'kind', 'value', 'periods', 'max_redemptions', 'expires_at']);
        const code = string(input.code, 'code', 40).toUpperCase();
        const { kind, value, periods = null, max_redemptions = null } = input;
        const validInt = (item: unknown, cap: number): item is number =>
          typeof item === 'number' && Number.isInteger(item) && item >= 1 && item <= cap;
        if (!couponCode.test(code) || (kind !== 'percent' && kind !== 'fixed') || !validInt(value, kind === 'percent' ? 100 : 100_000_000)
          || (periods !== null && !validInt(periods, 1200)) || (max_redemptions !== null && !validInt(max_redemptions, 1_000_000_000))) {
          throw new ApiError(400, 'Invalid coupon');
        }
        const coupon = await saveCoupon(db, merchant, { code, kind, value, periods, max_redemptions,
          expires_at: optionalExpiry(input.expires_at, method === 'POST') }, id).catch((error: unknown) => {
          if (error && typeof error === 'object' && 'code' in error && error.code === '23505') throw new ApiError(409, 'Coupon code already exists');
          throw error;
        });
        if (!coupon) throw new ApiError(id ? 404 : 409, id ? 'Coupon not found' : 'Coupon code already exists');
        return send(res, id ? 200 : 201, coupon);
      }
      if (method === 'DELETE' && id) {
        const { rowCount } = await db.query('UPDATE coupons SET archived_at = now() WHERE merchant_id = $1 AND id = $2 AND archived_at IS NULL', [merchant, id]);
        if (!rowCount) throw new ApiError(404, 'Coupon not found');
        return send(res, 204, null);
      }
    }
    if (auth && collection === 'customers' && id && rest.length === 1
      && ((method === 'GET' && rest[0] === 'data-export') || (method === 'PUT' && rest[0] === 'anonymize'))) {
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      if (method === 'GET' && req.headers['x-merchant-id'] !== merchant) {
        throw new ApiError(409, 'Merchant context changed; reload the dashboard', 'merchant_context_changed');
      }
      const result = await (method === 'GET' ? exportCustomer : anonymizeCustomer)(db, merchant, id.toLowerCase(), actor);
      if (result.error === 'forbidden') throw new ApiError(403, 'Owner role required');
      if (result.error === 'missing') throw new ApiError(404, 'Customer not found');
      if (method === 'GET') res.setHeader('Content-Disposition', `attachment; filename="customer-${id}.json"`);
      return send(res, 200, result.item);
    }
    if (dashboard && collection === 'customers' && id && rest[0] === 'portal'
      && (rest.length === 1 && (method === 'GET' || method === 'POST')
        || rest.length === 2 && method === 'DELETE' && uuid.test(rest[1]))) {
      const result = await transaction(db, async (client) => {
        const allowed = await client.query(`SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2
          AND role IN ('owner','admin') FOR SHARE`, [merchant, actor.id]);
        if (!allowed.rowCount) throw new ApiError(403, 'Admin or owner role required');
        if (!(await client.query(`SELECT 1 FROM customers WHERE merchant_id = $1 AND id = $2
          AND anonymized_at IS NULL FOR SHARE`, [merchant, id])).rowCount) {
          throw new ApiError(404, 'Customer not found');
        }
        if (method === 'GET') {
          const paging = page(searchParams);
          const { rows } = await client.query<{ id: string; expires_at: Date }>(`SELECT id, expires_at FROM portal_links
            WHERE merchant_id = $1 AND customer_id = $2 AND revoked_at IS NULL AND expires_at > now()
            ORDER BY expires_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, id, paging.limit + 1, paging.offset]);
          return paginated(rows.map((link) => portalLink(baseUrl, encryptionKey, merchant, id.toLowerCase(), link.id, link.expires_at)), paging);
        }
        if (method === 'DELETE') {
          const revoked = await client.query(`UPDATE portal_links SET revoked_at = clock_timestamp()
            WHERE merchant_id = $1 AND customer_id = $2 AND id = $3 AND revoked_at IS NULL AND expires_at > now()`, [merchant, id, rest[1]]);
          if (!revoked.rowCount) throw new ApiError(404, 'Portal link invalid or expired');
          await audit(client, merchant, actor, 'customer.portal_revoked', rest[1]);
          return null;
        }
        const link = createPortalLink(baseUrl, encryptionKey, merchant, id.toLowerCase());
        await client.query('INSERT INTO portal_links (id, merchant_id, customer_id, expires_at) VALUES ($1, $2, $3, $4)',
          [link.id, merchant, id, link.expires_at]);
        await audit(client, merchant, actor, 'customer.portal_created', id);
        return link;
      });
      return send(res, method === 'GET' ? 200 : method === 'POST' ? 201 : 204, result);
    }
    if ((collection === 'charges' || collection === 'customers') && id && rest.length === 1 && rest[0] === 'metadata' && method === 'PUT') {
      const input = parseRecordMetadata(await json(req, ['tags', 'metadata']));
      if (!input) throw new ApiError(400, 'Invalid tags or metadata');
      const item = await writeRecordMetadata(db, merchant, collection, id, input, actor, async (client) => {
        if (auth) await requireIntegrationWriter(client, merchant, auth.user_id);
      });
      if (!item) throw new ApiError(404, 'Not found');
      return send(res, 200, item);
    }
    if (collection === 'customers' && id && rest.length === 1 && rest[0] === 'tax-id' && method === 'PUT') {
      const input = await json(req, ['tax_id']);
      const taxId = input.tax_id === null ? null : parseCustomerTaxId(input.tax_id);
      if (taxId === undefined) throw new ApiError(400, 'Invalid CPF or CNPJ');
      const customer = await transaction(db, async (client) => {
        await authorizeGranted(client);
        const { rows: [current] } = await client.query(`SELECT ${customerFields} FROM customers
          WHERE merchant_id = $1 AND id = $2 AND anonymized_at IS NULL FOR UPDATE`, [merchant, id]);
        if (!current || current.tax_id === taxId) return current;
        const { rows: [updated] } = await client.query(`UPDATE customers SET tax_id = $3
          WHERE merchant_id = $1 AND id = $2 RETURNING ${customerFields}`, [merchant, id, taxId]);
        await audit(client, merchant, actor, 'customer.tax_id_updated', id);
        return updated;
      });
      if (!customer) throw new ApiError(404, 'Not found');
      return send(res, 200, customer);
    }
    const integrationAction = dashboard && id && rest.length === 1 && (
      (collection === 'api-keys' && method === 'PUT' && rest[0] === 'ip-allowlist')
      || (collection === 'webhook-endpoints' && ((method === 'PUT' && ['filters', 'failure-limit'].includes(rest[0]))
        || (method === 'POST' && ['rotate-secret', 'test', 're-enable'].includes(rest[0])))));
    if (rest.length && !integrationAction) {
      throw new ApiError(404, 'Not found');
    }
    if (collection === 'plans' || collection === 'subscriptions') {
      const fields = collection === 'plans' ? planFields : subscriptionFields;
      if (method === 'GET' && id) {
        const { rows: [entry] } = await db.query(`SELECT ${fields} FROM ${collection} WHERE merchant_id = $1 AND id = $2`, [merchant, id]);
        if (!entry) throw new ApiError(404, 'Not found');
        return send(res, 200, entry);
      }
      if (method === 'GET') {
        const paging = page(searchParams);
        const { rows } = await db.query(`SELECT ${fields} FROM ${collection} WHERE merchant_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
          [merchant, paging.limit + 1, paging.offset]);
        return send(res, 200, paginated(rows, paging));
      }
      if (method === 'POST' && !id && collection === 'plans') {
        const input = await json(req, ['name', 'amount_cents', 'interval', 'trial_days', 'trial_reminder_days', 'billing_mode']);
        const name = string(string(input.name, 'name', 120).trim(), 'name', 120);
        const { amount_cents: amount, interval, trial_days: days = 0, billing_mode: billing = 'fixed' } = input;
        if (billing !== 'fixed' && billing !== 'metered') throw new ApiError(400, 'Invalid billing mode');
        if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000) throw new ApiError(400, 'Invalid amount_cents');
        if (interval !== 'month' && interval !== 'year') throw new ApiError(400, 'Invalid interval');
        if (typeof days !== 'number' || !Number.isInteger(days) || days < 0 || days > 365) throw new ApiError(400, 'Invalid trial_days');
        const reminder = input.trial_reminder_days === undefined ? (days ? Math.min(days, 3) : null) : input.trial_reminder_days;
        if (reminder !== null && (typeof reminder !== 'number' || !Number.isInteger(reminder) || reminder < 1 || reminder > days))
          throw new ApiError(400, 'Reminder must be within the free trial');
        const { rows: [plan] } = await transaction(db, async (client) => {
          await authorizeGranted(client);
          return client.query(`
          INSERT INTO plans (id, merchant_id, name, amount_cents, interval, trial_days, billing_mode, trial_reminder_days)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${planFields}`, [randomUUID(), merchant, name, amount, interval, days, billing, reminder]);
        });
        return send(res, 201, plan);
      }
      if (method === 'POST' && !id && collection === 'subscriptions') {
        const { plan_id: plan, customer_id: customer, coupon_code: suppliedCode, apply_credit: credit } = await json(req,
          ['plan_id', 'customer_id', 'coupon_code', 'apply_credit']);
        if (typeof plan !== 'string' || typeof customer !== 'string' || !uuid.test(plan) || !uuid.test(customer)) {
          throw new ApiError(400, 'Invalid plan_id or customer_id');
        }
        const code = suppliedCode == null ? null : string(suppliedCode, 'coupon_code', 40).toUpperCase();
        if (code !== null && !couponCode.test(code)) throw new ApiError(400, 'Invalid coupon_code');
        if (credit !== undefined && typeof credit !== 'boolean') throw new ApiError(400, 'Invalid apply_credit');
        const { subscription, couponUnavailable } = await createSubscription(db, merchant, plan, customer, code, credit, authorizeGranted);
        if (couponUnavailable) throw new ApiError(409, 'Coupon unavailable', 'coupon_unavailable');
        if (!subscription) throw new ApiError(404, 'Plan or customer not found');
        return send(res, 201, subscription);
      }
    }
    if (auth && collection === 'custom-roles') {
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      if (method === 'GET' && !id) return send(res, 200, await customRoles(db, merchant));
      if ((method === 'POST' && !id) || (method === 'PUT' && id)) {
        const input = await json(req, ['name', 'permissions']);
        const name = string(string(input.name, 'name', 80).trim(), 'name', 80);
        if (!validTeamGrants(input.permissions)) throw new ApiError(400, 'Invalid team permissions');
        const result = await saveCustomRole(db, merchant, actor, name, input.permissions, id);
        if (result.error === 'forbidden') throw new ApiError(403, 'Owner role required');
        if (result.error === 'duplicate') throw new ApiError(409, 'Team role name already exists');
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        return send(res, id ? 200 : 201, result.item);
      }
    }
    if (auth && (collection === 'members' || collection === 'invites')) {
      if (auth.role !== 'owner') throw new ApiError(403, 'Owner role required');
      if (collection === 'members' && !id && method === 'GET') {
        const { rows } = await db.query(`SELECT u.id, u.email, m.role, m.custom_role_id, r.name AS custom_role_name FROM merchant_members m
          JOIN users u ON u.id = m.user_id LEFT JOIN custom_team_roles r ON r.merchant_id = m.merchant_id AND r.id = m.custom_role_id
          WHERE m.merchant_id = $1 ORDER BY u.email`, [merchant]);
        return send(res, 200, rows);
      }
      if (collection === 'invites' && !id && method === 'POST') {
        const input = await json(req, ['email', 'role']);
        const invite = await createInvite(db, merchant, actor, email(input.email), role(input.role), baseUrl, encryptionKey);
        if (!invite) throw new ApiError(403, 'Owner role required');
        if ('retryAfter' in invite) {
          res.setHeader('Retry-After', invite.retryAfter!);
          throw limited();
        }
        return send(res, 201, invite);
      }
      if (collection === 'members' && id && (method === 'PATCH' || method === 'DELETE')) {
        const input = method === 'PATCH' ? await json(req, ['role', 'custom_role_id']) : null;
        const next = input ? role(input.role) : null;
        const custom = input?.custom_role_id ?? null;
        if (custom !== null && (next !== 'viewer' || typeof custom !== 'string' || !uuid.test(custom))) {
          throw new ApiError(400, 'Invalid custom role assignment');
        }
        const result = await changeMember(db, merchant, actor, id, next, custom);
        if (result === 'last-owner') throw new ApiError(409, 'Keep at least one owner');
        if (result === 'missing' || result === 'missing-role') throw new ApiError(404, 'Not found');
        if (result === 'forbidden') throw new ApiError(403, 'Owner role required');
        return send(res, 204, null);
      }
    }
    if (auth && collection === 'audit-log' && !id && method === 'GET') {
      if (auth.role === 'viewer') throw new ApiError(403, 'Admin or owner role required');
      const paging = page(searchParams);
      const action = searchParams.get('action');
      const actorId = searchParams.get('actor_id');
      if (action !== null && !/^[a-z_.]{1,64}$/.test(action)) throw new ApiError(400, 'Invalid action');
      if (actorId !== null && !uuid.test(actorId)) throw new ApiError(400, 'Invalid actor_id');
      const { rows } = await db.query(`SELECT id, actor_kind, actor_id, host(ip) AS ip, action, target_id, created_at
        FROM audit_log WHERE merchant_id = $1 AND ($2::text IS NULL OR action = $2)
        AND ($3::uuid IS NULL OR actor_id = $3) ORDER BY id DESC LIMIT $4 OFFSET $5`,
      [merchant, action, actorId, paging.limit + 1, paging.offset]);
      return send(res, 200, paginated(rows, paging));
    }
    if (collection === 'customers') {
      const fields = customerFields;
      if (method === 'POST' && !id) {
        const input = await json(req, ['name', 'email', 'document', 'tax_id']);
        const name = string(string(input.name, 'name', 120).trim(), 'name', 120);
        const document = input.document == null ? null : string(string(input.document, 'document', 40).trim(), 'document', 40);
        const taxId = input.tax_id == null ? null : parseCustomerTaxId(input.tax_id);
        if (taxId === undefined) throw new ApiError(400, 'Invalid CPF or CNPJ');
        const { rows } = await transaction(db, async (client) => {
          await authorizeGranted(client);
          const row = await client.query(`INSERT INTO customers (id, merchant_id, name, email, document, tax_id)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${fields}`, [randomUUID(), merchant, name, email(input.email), document, taxId]);
          if (taxId) await audit(client, merchant, actor, 'customer.tax_id_updated', row.rows[0].id);
          return row;
        });
        return send(res, 201, rows[0]);
      }
      if (method === 'GET' && !id) {
        const paging = page(searchParams);
        const tag = searchParams.has('tag') ? parseTag(searchParams.get('tag')) : null;
        if (tag === undefined) throw new ApiError(400, 'Invalid tag filter');
        const { rows } = await db.query(`SELECT ${fields} FROM customers WHERE merchant_id = $1
          AND ($4::text IS NULL OR tags @> ARRAY[$4::text])
          ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [merchant, paging.limit + 1, paging.offset, tag]);
        return send(res, 200, paginated(rows, paging));
      }
      if (method === 'GET' && id) {
        const { rows: [customer] } = await db.query(`SELECT ${fields} FROM customers WHERE merchant_id = $1 AND id = $2`, [merchant, id]);
        if (!customer) throw new ApiError(404, 'Not found');
        const paging = page(searchParams);
        const [{ rows: [totals] }, { rows }] = await Promise.all([
          db.query(`SELECT count(*)::int AS count,
            COALESCE(sum(amount_cents) FILTER (WHERE status IN ('approved','partially_refunded','refunded')), 0)::bigint AS paid_cents,
            COALESCE(sum(refunded_cents), 0)::bigint AS refunded_cents
            FROM charges WHERE merchant_id = $1 AND customer_id = $2`, [merchant, id]),
          db.query<Charge>(`SELECT * FROM charges WHERE merchant_id = $1 AND customer_id = $2
            ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, id, paging.limit + 1, paging.offset]),
        ]);
        return send(res, 200, { ...customer, totals, charges: paginated(rows.map(chargeResponse), paging) });
      }
    }
    if (collection === 'charges' || collection === 'payment-links') {
      const kind = collection === 'charges' ? 'charge' : 'payment_link';
      if (method === 'GET' && id) {
        const { rows } = await db.query<Charge & { idempotency_key: string | null; dispute_status?: string | null }>(`
          SELECT c.*, i.key AS idempotency_key${dashboard ? ', d.status AS dispute_status' : ''} FROM charges c
          LEFT JOIN idempotency_keys i ON i.merchant_id = c.merchant_id AND i.charge_id = c.id
          ${dashboard ? 'LEFT JOIN disputes d ON d.merchant_id = c.merchant_id AND d.charge_id = c.id' : ''}
          WHERE c.merchant_id = $1 AND c.kind = $2 AND c.id = $3`, [merchant, kind, id]);
        if (!rows[0]) throw new ApiError(404, 'Not found');
        const events = dashboard ? (await db.query(`
          SELECT id, type, data, created_at FROM (
            SELECT id, type, data, created_at FROM charge_events
            WHERE merchant_id = $1 AND charge_id = $2 ORDER BY id DESC LIMIT 100
          ) recent ORDER BY id`, [merchant, id])).rows : undefined;
        const pending = dashboard && kind === 'charge' ? (await db.query<{ cents: number }>(`
          SELECT COALESCE(sum(amount_cents), 0)::int AS cents FROM refunds
          WHERE merchant_id = $1 AND charge_id = $2 AND status IN ('pending','awaiting_approval')`, [merchant, id])).rows[0].cents : 0;
        const approvals = dashboard && !viewer && kind === 'charge' ? (await db.query(`
          SELECT id, amount_cents, reason, requested_by FROM refunds WHERE merchant_id = $1 AND charge_id = $2
            AND status = 'awaiting_approval' ORDER BY created_at, id LIMIT 100`, [merchant, id])).rows : [];
        return send(res, 200, { ...chargeResponse(rows[0]), ...(dashboard ? {
          idempotency_key: rows[0].idempotency_key, events, pending_refund_cents: pending, refund_approvals: approvals, dispute_status: rows[0].dispute_status,
        } : {}) });
      }
      if (method === 'GET') {
        const paging = page(searchParams);
        const tag = kind === 'charge' && searchParams.has('tag') ? parseTag(searchParams.get('tag')) : null;
        if (tag === undefined) throw new ApiError(400, 'Invalid tag filter');
        const { rows } = await db.query<Charge>(`
          SELECT * FROM charges WHERE merchant_id = $1 AND kind = $2
          AND ($5::text IS NULL OR tags @> ARRAY[$5::text])
          ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, kind, paging.limit + 1, paging.offset, tag]);
        return send(res, 200, paginated(rows.map(chargeResponse), paging));
      }
      if (method === 'POST' && !id) {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const input = await json(req, ['amount_cents', 'method', 'provider', 'payer_email', 'customer_id', 'splits', 'boleto_due_days',
          ...(kind === 'charge' ? ['apply_credit'] : [])]);
        const amount = input.amount_cents;
        const paymentMethod = input.method;
        const provider = input.provider ?? 'sandbox';
        if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100_000_000) throw new ApiError(400, 'Invalid amount_cents');
        if (paymentMethod !== 'PIX' && paymentMethod !== 'CARD' && paymentMethod !== 'BOLETO') throw new ApiError(400, 'Invalid payment method');
        if (provider !== 'sandbox' && provider !== 'mercado_pago') throw new ApiError(400, 'Invalid provider');
        if (paymentMethod === 'BOLETO' && provider !== 'sandbox') throw new ApiError(400, 'Boleto is sandbox only');
        const dueDays = input.boleto_due_days;
        if (dueDays !== undefined && (paymentMethod !== 'BOLETO' || typeof dueDays !== 'number'
          || !Number.isInteger(dueDays) || dueDays < 1 || dueDays > 30)) throw new ApiError(400, 'Invalid boleto_due_days');
        const payer = provider === 'mercado_pago' && paymentMethod === 'PIX' ? email(input.payer_email) : null;
        if (payer === null && input.payer_email !== undefined) throw new ApiError(400, 'payer_email is only used for Mercado Pago Pix');
        const customer = input.customer_id === undefined ? undefined : string(input.customer_id, 'customer_id', 36).toLowerCase();
        if (customer !== undefined && !uuid.test(customer)) throw new ApiError(400, 'Invalid customer_id');
        const splits = input.splits === undefined ? undefined : validateSplits(input.splits);
        if (input.splits !== undefined && (!splits || kind !== 'charge' || provider !== 'sandbox')) throw new ApiError(400, 'Invalid splits');
        const credit = input.apply_credit;
        if ((credit !== undefined && typeof credit !== 'boolean') || (credit === true
          && (!customer || provider !== 'sandbox' || paymentMethod === 'BOLETO' || splits?.length))) {
          throw new ApiError(400, 'Invalid apply_credit');
        }
        const { charge, created, conflict, customerMissing, splitsInvalid } = await createCharge(db, providers, merchant, key, {
          kind, amount_cents: amount, method: paymentMethod, provider, payer_email: payer,
          customer_id: customer, splits: splits?.length ? splits : undefined, boleto_due_days: dueDays,
          ...(credit === true ? { apply_credit: true } : {}),
        }, encryptionKey, baseUrl, actor, ip ?? null);
        if (conflict) throw new ApiError(409, 'Idempotency key already used with another request');
        if (customerMissing) throw new ApiError(404, 'Customer not found');
        if (splitsInvalid) throw new ApiError(400, 'Split recipients must belong to the merchant and allocations must fit the net amount');
        if (!charge) throw new ApiError(503, 'Provider disabled or unavailable');
        return send(res, created ? 201 : 200, chargeResponse(charge));
      }
    }

    if (dashboard && collection === 'api-keys' && rest.length === 1 && rest[0] === 'ip-allowlist' && id && method === 'PUT') {
      const networks = parseKeyNetworks((await json(req, ['ip_allowlist'])).ip_allowlist);
      if (!networks) throw new ApiError(400, 'Invalid API key network allowlist');
      return send(res, 200, await transaction(db, async (client) => {
        await requireIntegrationWriter(client, merchant, actor.id);
        const { rows: [row] } = await client.query(`SELECT id, ip_allowlist::text[], ip_allowlist = $3::cidr[] AS unchanged
          FROM api_keys WHERE merchant_id = $1 AND id = $2 AND revoked_at IS NULL FOR UPDATE`, [merchant, id, networks]);
        if (!row) throw new ApiError(404, 'Not found');
        if (row.unchanged) return { id, ip_allowlist: row.ip_allowlist };
        const { rows: [updated] } = await client.query(`UPDATE api_keys SET ip_allowlist = $3
          WHERE merchant_id = $1 AND id = $2 RETURNING id, ip_allowlist::text[]`, [merchant, id, networks]);
        await audit(client, merchant, actor, 'key.ip_allowlist_updated', id);
        return updated;
      }));
    }
    if (dashboard && collection === 'api-keys' && !rest.length) {
      if (method === 'POST' && !id) {
        const input = await json(req, ['name', 'scopes', 'expires_at', 'ip_allowlist']);
        const scopes = input.scopes ?? null;
        if (scopes !== null && (!Array.isArray(scopes) || !scopes.length || scopes.length > apiScopes.length
          || scopes.some((item) => !apiScopes.includes(item)))) throw new ApiError(400, 'Invalid scopes');
        const expiry = optionalExpiry(input.expires_at);
        const networks = parseKeyNetworks(input.ip_allowlist === undefined ? [] : input.ip_allowlist);
        if (!networks) throw new ApiError(400, 'Invalid API key network allowlist');
        return send(res, 201, await transaction(db, async (client) => {
          await requireIntegrationWriter(client, merchant, actor.id);
          const key = await createApiKey(client, merchant, string(input.name, 'name', 80),
            scopes === null ? null : [...new Set(scopes as ApiScope[])], expiry, networks);
          await audit(client, merchant, actor, 'key.created', key.id);
          if (networks.length) await audit(client, merchant, actor, 'key.ip_allowlist_updated', key.id);
          return key;
        }));
      }
      if (method === 'GET' && !id) {
        const { rows } = await db.query(`SELECT id, name, prefix, created_at, revoked_at, scopes, expires_at, ip_allowlist::text[]
          FROM api_keys WHERE merchant_id = $1 ORDER BY created_at DESC`, [merchant]);
        return send(res, 200, rows);
      }
      if (method === 'DELETE' && id) {
        const found = await transaction(db, async (client) => {
          const { rowCount } = await client.query('UPDATE api_keys SET revoked_at = now() WHERE merchant_id = $1 AND id = $2 AND revoked_at IS NULL', [merchant, id]);
          if (rowCount) await audit(client, merchant, actor, 'key.revoked', id);
          return rowCount || (await client.query('SELECT 1 FROM api_keys WHERE merchant_id = $1 AND id = $2', [merchant, id])).rowCount;
        });
        if (found) return send(res, 204, null);
      }
    }

    if (collection === 'webhook-endpoints') {
      if (dashboard && id && method === 'POST' && rest[0] === 'test') {
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !/^[\w.:-]{1,128}$/.test(key)) throw new ApiError(400, 'Valid Idempotency-Key required');
        const { event_type: event } = await json(req, ['event_type']);
        const types = [event];
        if (!validEventTypes(types)) throw new ApiError(400, 'Invalid webhook event types');
        const result = await testEndpoint(db, merchant, id, types[0], key, actor, encryptionKey,
          (client) => requireIntegrationWriter(client, merchant, actor.id), sendWebhookSample);
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'conflict') throw new ApiError(409, 'Idempotency key already used with another request');
        if (result.error === 'rate') throw limited();
        return send(res, 200, result.item);
      }
      if (method === 'GET' && !id) {
        const { rows } = await db.query(`SELECT ${webhookEndpointFields}
          FROM webhook_endpoints WHERE merchant_id = $1 ORDER BY created_at DESC`, [merchant]);
        return send(res, 200, rows);
      }
      if (dashboard && method === 'POST' && !id) {
        const input = await json(req, ['url', 'event_types']);
        const types = input.event_types === undefined ? [] : input.event_types;
        if (!validEventTypes(types)) throw new ApiError(400, 'Invalid webhook event types');
        let url: URL;
        try {
          url = endpointUrl(string(input.url, 'url', 2048));
        } catch {
          throw new ApiError(400, 'Use an HTTPS public hostname without credentials, port, or fragment');
        }
        return send(res, 201, await transaction(db, async (client) => {
          await requireIntegrationWriter(client, merchant, actor.id);
          const endpoint = await registerEndpoint(client, merchant, url, encryptionKey, types);
          await audit(client, merchant, actor, 'webhook.created', endpoint.id);
          return endpoint;
        }));
      }
      if (dashboard && id && uuid.test(id) && method === 'PUT' && rest.join('/') === 'filters') {
        const { event_types: types } = await json(req, ['event_types']);
        if (!validEventTypes(types)) throw new ApiError(400, 'Invalid webhook event types');
        const endpoint = await transaction(db, async (client) => {
          await requireIntegrationWriter(client, merchant, actor.id);
          return updateEndpointFilters(client, merchant, id, types, actor);
        });
        if (!endpoint) throw new ApiError(404, 'Not found');
        return send(res, 200, endpoint);
      }
      if (dashboard && id && uuid.test(id) && ((method === 'PUT' && rest[0] === 'failure-limit') ||
        (method === 'POST' && rest[0] === 're-enable'))) {
        const limit = method === 'PUT' ? (await json(req, ['failure_limit'])).failure_limit : null;
        if (method === 'PUT' && (typeof limit !== 'number' || !Number.isInteger(limit) ||
          limit < webhookFailureLimit.minimum || limit > webhookFailureLimit.maximum))
          throw new ApiError(400, 'Invalid webhook failure limit');
        const endpoint = await transaction(db, async (client) => {
          await requireIntegrationWriter(client, merchant, actor.id);
          return typeof limit === 'number' ? configureFailureLimit(client, merchant, id, limit, actor)
            : enableEndpoint(client, merchant, id, actor);
        });
        if (!endpoint) throw new ApiError(404, 'Not found');
        return send(res, 200, endpoint);
      }
      if (dashboard && id && uuid.test(id) && method === 'POST' && rest.join('/') === 'rotate-secret') {
        const { overlap_seconds: seconds } = await json(req, ['overlap_seconds']);
        if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 60 || seconds > 86400) {
          throw new ApiError(400, 'Invalid webhook secret overlap');
        }
        const result = await transaction(db, async (client) => {
          await requireIntegrationWriter(client, merchant, actor.id);
          return rotateEndpointSecret(client, merchant, id, seconds, encryptionKey, actor);
        });
        if (result.error === 'missing') throw new ApiError(404, 'Not found');
        if (result.error === 'overlap') throw new ApiError(409, 'Webhook secret overlap is still active');
        return send(res, 200, result.item);
      }
      if (dashboard && method === 'DELETE' && id) {
        const found = await transaction(db, async (client) => {
          await requireIntegrationWriter(client, merchant, actor.id);
          const { rowCount } = await client.query(`UPDATE webhook_endpoints SET disabled_at = COALESCE(disabled_at, now()), auto_disabled = false
            WHERE merchant_id = $1 AND id = $2 AND (disabled_at IS NULL OR auto_disabled)`, [merchant, id]);
          if (rowCount) await audit(client, merchant, actor, 'webhook.disabled', id);
          return rowCount || (await client.query('SELECT 1 FROM webhook_endpoints WHERE merchant_id = $1 AND id = $2', [merchant, id])).rowCount;
        });
        if (found) return send(res, 204, null);
      }
    }

    if (dashboard && collection === 'webhook-deliveries' && method === 'GET' && !id) {
      const paging = page(searchParams);
      const { rows } = await db.query(`
        SELECT d.id, e.id AS endpoint_id,
        CASE WHEN $4 THEN d.payload::jsonb #- '{data,checkout_url}' #- '{data,charge,checkout_url}'
          ELSE d.payload::jsonb END AS event, d.attempts, d.next_attempt_at,
        d.delivered_at, d.last_error, d.last_status, d.created_at, d.replay_of, e.disabled_at
        FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id
        WHERE e.merchant_id = $1 ORDER BY d.created_at DESC, d.id DESC LIMIT $2 OFFSET $3`, [merchant, paging.limit + 1, paging.offset, viewer]);
      return send(res, 200, paginated(rows, paging));
    }
    throw new ApiError(404, 'Not found');
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    const requestId = randomUUID();
    const start = performance.now();
    res.setHeader('X-Request-Id', requestId);
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const method = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(req.method ?? '') ? req.method : 'OTHER';
    let api: { merchant: string; resource: string; key: string } | undefined;
    res.once('finish', () => {
      const duration = performance.now() - start;
      metrics.observe(res.statusCode, duration / 1000);
      log?.({ event: 'request', request_id: requestId, method, status: res.statusCode, duration_ms: Math.round(duration) });
      if (api) void db.query(`
        INSERT INTO api_request_logs (id, merchant_id, method, route, status, duration_ms, api_key_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [requestId, api.merchant, method, '/api/v1/' + api.resource, res.statusCode, Math.round(duration), api.key])
        .catch(() => log?.({ event: 'api_request_log_failed', request_id: requestId }));
    });
    void handle(req, res, (merchant, resource, key) => { api = { merchant, resource, key }; }).catch((error: unknown) => {
      req.resume();
      const dashboard = req.url?.startsWith('/dashboard/v1/');
      const localized = dashboard || req.url?.startsWith('/portal/') || req.url?.startsWith('/checkout/') || req.url?.startsWith('/hosted-invoice/');
      const language = localized
        ? selectLanguage(null, req.headers.cookie, req.headers['accept-language'])
        : req.headers['accept-language'] ? selectLanguage(null, undefined, req.headers['accept-language']) : 'en';
      res.setHeader('Content-Language', res.getHeader('Content-Language') ?? language);
      res.setHeader('Vary', localized ? 'Accept-Language, Cookie' : 'Accept-Language');
      const responseLanguage = res.getHeader('Content-Language') === 'en' ? 'en' : 'pt-BR';
      if (error instanceof ApiError) {
        if (error.status === 429 && !res.hasHeader('Retry-After')) res.setHeader('Retry-After', 60);
        return send(res, error.status, { error: apiMessage(error.message, responseLanguage), code: error.code });
      }
      log?.({ event: 'request_error', request_id: requestId });
      return send(res, 500, { error: apiMessage('Internal error', responseLanguage) });
    });
  });
}
