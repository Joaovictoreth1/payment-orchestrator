import { apiScopes, type ApiScope } from './auth.ts';
import { billingEmailKinds, billingEmailLimits, billingEmailVariables } from './billing-email-render.ts';
import { catalogCurrencies } from './catalog.ts';
import { challengeStates } from './checkout-challenge.ts';
import { teamGrants } from './custom-team-roles.ts';
import { maxDunningHours, maxDunningRetries } from './dunning.ts';
import { onboardingSteps } from './onboarding.ts';
import { refundReasons } from './refunds.ts';
import { batchChargeLimit } from './charge-batches.ts';
import { metadataValueLimit, tagLimit, tagPattern } from './record-metadata.ts';
import { cardFixtures } from './saved-cards.ts';
import { savedChargeMethods, savedChargeSorts, savedChargeStatuses, savedCustomerSorts, savedCustomerStatuses, savedViewScreens } from './saved-views.ts';
import { eventTypePattern, webhookFailureLimit } from './webhooks.ts';

const amount = { type: 'integer', minimum: 1, maximum: 100_000_000 };
const dunningHours = { type: 'integer', minimum: 1, maximum: maxDunningHours };
const failureLimit = { type: 'integer', ...webhookFailureLimit };
const emailTemplateFields = {
  subject: { type: 'string', minLength: 1, maxLength: billingEmailLimits.subject },
  intro: { type: 'string', maxLength: billingEmailLimits.intro },
  footer: { type: 'string', maxLength: billingEmailLimits.footer },
};
const emailTemplateKeys = Object.keys(emailTemplateFields);
const id = { type: 'string', format: 'uuid' };
const chargeIds = { type: 'array', items: id, minItems: 1, maxItems: batchChargeLimit, uniqueItems: true };
const tag = { type: 'string', pattern: tagPattern };
const tags = { type: 'array', items: tag, maxItems: tagLimit, uniqueItems: true };
const metadata = { type: 'object', maxProperties: tagLimit, propertyNames: tag, additionalProperties: { type: 'string', maxLength: metadataValueLimit } };
const text = { type: 'string' };
const timestamp = { type: 'string', format: 'date-time' };
const utcDay = { ...text, format: 'date' };
const keyNetworkList = { type: 'array', maxItems: 20, items: { ...text, maxLength: 49, description: 'Rede IPv4 ou IPv6 em CIDR; máscara /0 não permitida.' } };
const customRolePermissions = { type: 'array', items: { enum: teamGrants }, minItems: 1, maxItems: teamGrants.length, uniqueItems: true };
const completedSteps = { type: 'array', items: { enum: onboardingSteps }, uniqueItems: true };
const shape = (properties: object, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const emailTemplateUpdate = shape({ kind: { enum: billingEmailKinds }, ...emailTemplateFields }, ['kind', ...emailTemplateKeys]);
const overviewFields = { from: utcDay, to: utcDay, approved: { type: 'integer' }, declined: { type: 'integer' },
  open: { type: 'integer' }, expired: { type: 'integer' }, volume_cents: { ...text, pattern: '^[0-9]+$' } };
const overviewPeriod = shape(overviewFields, Object.keys(overviewFields));
const savedViewFields = {
  screen: { enum: savedViewScreens }, name: { ...text, minLength: 1, maxLength: 64 },
  filters: { anyOf: [
    shape({ query: { ...text, maxLength: 128 }, status: { enum: ['', ...savedChargeStatuses] },
      method: { enum: ['', ...savedChargeMethods] }, sort: { enum: savedChargeSorts }, from: text, to: text }, []),
    shape({ query: { ...text, maxLength: 128 }, status: { enum: ['', ...savedCustomerStatuses] }, sort: { enum: savedCustomerSorts } }, []),
  ] },
};
const eventTypes = { type: 'array', maxItems: 50, uniqueItems: true, items: { ...text, maxLength: 80, pattern: eventTypePattern } };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const paged = (schema: object) => shape({ items: { type: 'array', items: schema }, next_offset: nullable({ type: 'integer' }) }, ['items', 'next_offset']);
const statuses = ['processing', 'pending', 'approved', 'declined', 'unknown', 'partially_refunded', 'refunded', 'requires_review', 'expired'];
const paymentFields = { amount_cents: amount, method: { enum: ['PIX', 'CARD', 'BOLETO'] }, provider: { enum: ['sandbox', 'mercado_pago'] } };
const payment = {
  ...shape({
    ...paymentFields, customer_id: id, provider: { enum: [...paymentFields.provider.enum, null], default: 'sandbox' },
    boleto_due_days: { type: 'integer', minimum: 1, maximum: 30, default: 3, description: 'Apenas para BOLETO no sandbox.' },
    payer_email: { type: 'string', format: 'email', maxLength: 254, description: 'Obrigatório para Pix no Mercado Pago; não envie nos demais casos.' },
  }, ['amount_cents', 'method']),
  if: { required: ['provider', 'method'], properties: { provider: { const: 'mercado_pago' }, method: { const: 'PIX' } } },
  then: { required: ['payer_email'] },
  else: { not: { required: ['payer_email'] } },
  allOf: [{
    if: { required: ['method'], properties: { method: { const: 'BOLETO' } } },
    then: { properties: { provider: { enum: ['sandbox', null] } } },
    else: { not: { required: ['boleto_due_days'] } },
  }],
};
const split = shape({ recipient_id: id, kind: { enum: ['fixed', 'percent'] }, value: amount }, ['recipient_id', 'kind', 'value']);
const applyCredit = { type: 'boolean', default: false };
const chargeInput = { ...payment, properties: { ...payment.properties,
  apply_credit: { ...applyCredit, description: 'Aplicar crédito do cliente em Pix ou cartão sandbox, sem repasses.' },
  splits: { type: 'array', items: split, maxItems: 20,
  description: 'Apenas no sandbox: valor fixo em centavos ou percentual em pontos-base do valor líquido.' } } };
const taxId = nullable({ type: 'string', maxLength: 24, description: 'CPF ou CNPJ com dígitos verificadores. Aceita pontuação padrão.' });
const customer = shape({ name: { type: 'string', maxLength: 120 }, email: { type: 'string', format: 'email' },
  document: nullable({ type: 'string', maxLength: 40 }), tax_id: taxId }, ['name', 'email']);
const plan = shape({ name: { type: 'string', maxLength: 120 }, amount_cents: amount, interval: { enum: ['month', 'year'] },
  trial_days: { type: 'integer', minimum: 0, maximum: 365, default: 0 },
  trial_reminder_days: nullable({ type: 'integer', minimum: 1, maximum: 365,
    description: 'Quantos dias antes do fim da avaliação enviar um lembrete. Por padrão, 3 ou a duração da avaliação, o que for menor. Null desativa.' }),
  billing_mode: { enum: ['fixed', 'metered'], default: 'fixed' } }, ['name', 'amount_cents', 'interval']);
const usageQuantity = { type: 'integer', minimum: 1, maximum: 100_000_000 };
const catalogProduct = shape({ name: { ...text, minLength: 1, maxLength: 120 }, description: { ...text, maxLength: 1000 } }, ['name']);
const taxRate = shape({ mode: { enum: ['inclusive', 'exclusive'] }, basis_points: { type: 'integer', minimum: 1, maximum: 10000 } },
  ['mode', 'basis_points']);
const taxCents = { type: 'integer', minimum: 0 };
const catalogPrice = shape({ product_id: id, amount_cents: amount, currency: { enum: catalogCurrencies }, tax_rate: taxRate }, ['product_id', 'amount_cents', 'currency']);
const catalogLifecycle = { id, created_at: timestamp, archived_at: nullable(timestamp) };
const cartFields = { price_id: id, quantity: { type: 'integer', minimum: 1, maximum: 100 } };
const cartItem = shape(cartFields, ['price_id', 'quantity']);
const checkoutMethod = { enum: ['PIX', 'CARD'] };
const linkFields = { name: { ...text, minLength: 1, maxLength: 120 }, method: checkoutMethod,
  line_items: { type: 'array', items: cartItem, minItems: 1, maxItems: 20 },
  inventory_limit: { type: 'integer', minimum: 1, maximum: 100000 } };
const linkRequired = ['name', 'method', 'line_items', 'inventory_limit'];
const promotionFields = { coupon_id: id, code: { ...text, pattern: '^[A-Z0-9_-]{1,40}$' },
  per_customer_limit: { type: 'integer', minimum: 1, maximum: 10000 } };
const checkoutInput = shape({ method: checkoutMethod, line_items: { type: 'array', items: cartItem, minItems: 1, maxItems: 20 },
  customer_id: id, promotion_code: promotionFields.code },
  ['method', 'line_items']);
const quoteFields = { customer_id: id, description: { ...text, minLength: 1, maxLength: 500 }, amount_cents: amount };
const quoteRequired = ['customer_id', 'description', 'amount_cents'];
const quoteInput = shape(quoteFields, quoteRequired);
const schemas = {
  CatalogPaymentLink: shape({ id, ...linkFields, remaining: { type: 'integer', minimum: 0 }, created_at: timestamp,
    archived_at: nullable(timestamp), url: nullable(text) }, ['id', ...linkRequired, 'remaining', 'created_at', 'archived_at', 'url']),
  Quote: shape({ id, ...quoteFields, created_at: timestamp, charge_id: nullable(id), credit_cents: { type: 'integer', minimum: 0 },
    invoice_number: nullable(text), tax_rate: nullable(taxRate), net_cents: taxCents, tax_cents: taxCents, total_cents: amount },
  ['id', ...quoteRequired, 'created_at', 'charge_id', 'credit_cents', 'invoice_number', 'tax_rate']),
  CreditNote: shape({ id, ...quoteFields, created_at: timestamp, remaining_cents: { type: 'integer', minimum: 0 } },
    ['id', ...quoteRequired, 'created_at', 'remaining_cents']),
  SavedCard: shape({ id, customer_id: id, fixture: { enum: cardFixtures }, last4: text, created_at: timestamp,
    revoked_at: nullable(timestamp) }, ['id', 'customer_id', 'fixture', 'last4', 'created_at', 'revoked_at']),
  PromotionCode: shape({ id, ...promotionFields, created_at: timestamp, archived_at: nullable(timestamp) },
    ['id', 'coupon_id', 'code', 'per_customer_limit', 'created_at', 'archived_at']),
  CheckoutSession: shape({ id, charge_id: id, created_at: timestamp, method: checkoutMethod, status: { enum: statuses },
    amount_cents: { ...amount, minimum: 0 }, tax_cents: taxCents, currency: { enum: catalogCurrencies }, checkout_url: nullable(text),
    customer_id: id, promotion_code: promotionFields.code, discount_cents: taxCents,
    recovery_opted_in_at: { ...timestamp, description: 'Data de solicitação de um lembrete pelo comprador no checkout hospedado.' },
    settlement_currency: { enum: catalogCurrencies }, settlement_amount_cents: { ...amount, minimum: 0 }, brl_cents_per_unit: { type: 'integer', minimum: 1 },
    line_items: { type: 'array', items: shape({ ...cartFields, name: text, unit_amount_cents: amount, tax_rate: taxRate },
      ['price_id', 'quantity', 'name', 'unit_amount_cents']) } },
  ['id', 'charge_id', 'created_at', 'method', 'status', 'amount_cents', 'currency', 'checkout_url', 'line_items',
    'settlement_currency', 'settlement_amount_cents', 'brl_cents_per_unit']),
  CatalogProduct: shape({ ...catalogLifecycle, ...catalogProduct.properties }, ['id', 'name', 'description', 'created_at', 'archived_at']),
  CatalogPrice: shape({ ...catalogLifecycle, ...catalogPrice.properties, tax_rate: nullable(taxRate) },
    ['id', 'product_id', 'amount_cents', 'currency', 'created_at', 'archived_at']),
  Balance: shape({ available_cents: text, pending_cents: text, currency: { enum: catalogCurrencies } }, ['available_cents', 'pending_cents', 'currency']),
  SettlementSettings: shape({ currency: { enum: catalogCurrencies }, locked: { type: 'boolean' } }),
  HostedInvoice: shape({ charge_id: id, due_at: timestamp, reminder_queued_at: nullable(timestamp), url: text }),
  WebhookEndpoint: shape({ id, url: { ...text, format: 'uri' }, created_at: timestamp, disabled_at: nullable(timestamp),
    event_types: eventTypes, previous_secret_until: nullable(timestamp), failure_limit: failureLimit,
    consecutive_failures: { type: 'integer', minimum: 0 }, auto_disabled: { type: 'boolean' },
  }, ['id', 'url', 'created_at', 'disabled_at', 'event_types', 'previous_secret_until', 'failure_limit', 'consecutive_failures', 'auto_disabled']),
  WebhookTestResult: shape({ id, status: nullable({ type: 'integer' }), body: { ...text, maxLength: 2048 },
    truncated: { type: 'boolean' } }, ['id', 'status', 'body', 'truncated']),
  ApiKeyUsageDay: shape({ day: { ...text, format: 'date' }, requests: { type: 'integer' }, errors: { type: 'integer' } },
    ['day', 'requests', 'errors']),
  ApiKeyIpAllowlist: shape({ id, ip_allowlist: keyNetworkList }, ['id', 'ip_allowlist']),
  TeamActivity: shape({ id: text, action: text, actor_id: id, actor_email: nullable(text), target_id: text, created_at: timestamp },
    ['id', 'action', 'actor_id', 'actor_email', 'target_id', 'created_at']),
  BalanceEntry: shape({ id: text, kind: { enum: ['capture', 'fee', 'refund', 'dispute', 'dispute_reversal', 'payout', 'split', 'split_refund', 'split_dispute', 'split_dispute_reversal'] },
    source_id: id, charge_id: nullable(id), currency: { enum: catalogCurrencies }, amount_cents: { type: 'integer' }, counter_account: text,
    counter_cents: { type: 'integer' }, available_at: timestamp, created_at: timestamp }),
  Payout: shape({ id, amount_cents: amount, currency: { enum: catalogCurrencies }, created_at: timestamp, bank_account_id: nullable(id) }),
  SandboxBankAccount: shape({ id, fixture: { enum: ['checking', 'savings'] }, created_at: timestamp }),
  SandboxPayoutSchedule: shape({ bank_account_id: nullable(id), cadence: { enum: ['manual', 'daily', 'weekly'] },
    minimum_balance_cents: { ...amount, minimum: 0 }, next_at: nullable(timestamp) }),
  Recipient: shape({ id, name: text, created_at: timestamp, available_cents: text, pending_cents: text }),
  Dispute: shape({ id, charge_id: id, amount_cents: amount, status: { enum: ['open', 'won', 'lost'] }, evidence: nullable(text),
    evidence_at: nullable(timestamp), evidence_due_at: timestamp, created_at: timestamp, resolved_at: nullable(timestamp) }),
  Boleto: shape({ due_date: { type: 'string', format: 'date' }, expires_at: timestamp, barcode: text, digitable_line: text },
    ['due_date', 'expires_at', 'barcode', 'digitable_line']),
  RevenueDay: shape({ day: { type: 'string', format: 'date' }, pix_cents: text, card_cents: text, boleto_cents: text },
    ['day', 'pix_cents', 'card_cents', 'boleto_cents']),
  RevenueRecognition: shape({ as_of: timestamp, rows: { type: 'array', items: shape({
    source: { enum: ['fixed_subscription', 'metered_subscription', 'plan_adjustment', 'invoice'] },
    currency: { enum: ['BRL'] }, total_cents: text, recognized_cents: text, deferred_cents: text,
  }, ['source', 'currency', 'total_cents', 'recognized_cents', 'deferred_cents']) } }, ['as_of', 'rows']),
  Revenue: shape({ mrr_cents: text, active_subscriptions: { type: 'integer' }, starting_subscriptions: { type: 'integer' },
    churned_subscriptions: { type: 'integer' }, churn_rate: nullable({ type: 'number', minimum: 0, maximum: 1 }),
    days: { type: 'array', items: ref('RevenueDay') } },
  ['mrr_cents', 'active_subscriptions', 'starting_subscriptions', 'churned_subscriptions', 'churn_rate', 'days']),
  Charge: shape({ id, ...paymentFields, amount_cents: { ...amount, minimum: 0 }, customer_id: nullable(id), currency: { const: 'BRL' }, tags, metadata,
    kind: { enum: ['charge', 'payment_link'] }, status: { enum: statuses },
    checkout_challenge: { enum: challengeStates, description: 'Estado do desafio simulado, quando escolhido no checkout de cartão sandbox.' },
    checkout_url: { ...nullable(text), description: 'Omitido como null para chaves com escopos sem charges:write.' },
    refunded_cents: { type: 'integer' }, credit_cents: taxCents, created_at: timestamp, updated_at: timestamp, pix_code: text, boleto: ref('Boleto') },
  ['id', 'amount_cents', 'method', 'provider', 'customer_id', 'currency', 'kind', 'status', 'checkout_url', 'refunded_cents', 'created_at', 'updated_at']),
  Refund: shape({ id, charge_id: id, amount_cents: amount, currency: { const: 'BRL' },
    status: { enum: ['approved', 'pending', 'failed', 'awaiting_approval', 'rejected'] }, created_at: timestamp,
    reason: { enum: refundReasons } }),
  RefundSettings: shape({ threshold_cents: nullable(amount) }, ['threshold_cents']),
  OverviewKpis: shape({ current: overviewPeriod, previous: overviewPeriod }, ['current', 'previous']),
  Customer: shape({ id, ...customer.properties, tags, metadata, created_at: timestamp, anonymized_at: nullable(timestamp) }),
  RecordMetadata: shape({ id, tags, metadata }, ['id', 'tags', 'metadata']),
  CustomerAnonymization: shape({ id, anonymized_at: timestamp }),
  CustomerDataExport: shape({
    version: { const: 1 }, exported_at: timestamp, customer: ref('Customer'),
    ...Object.fromEntries(['payments', 'subscriptions', 'quotes', 'credit_notes', 'saved_cards', 'disputes']
      .map((name) => [name, { type: 'array', items: { type: 'object' } }])),
  }),
  CustomerDetail: shape({ id, ...customer.properties, created_at: timestamp, anonymized_at: nullable(timestamp),
    totals: shape({ count: { type: 'integer' }, paid_cents: text, refunded_cents: text }), charges: paged(ref('Charge')) }),
  Plan: shape({ id, ...plan.properties, created_at: timestamp }),
  UsageRecord: shape({ id, subscription_id: id, period_number: { type: 'integer', minimum: 0 }, quantity: usageQuantity, recorded_at: timestamp },
    ['id', 'subscription_id', 'period_number', 'quantity', 'recorded_at']),
  Coupon: shape({ id, code: text, kind: { enum: ['percent', 'fixed'] }, value: amount, periods: nullable({ type: 'integer' }),
    max_redemptions: nullable({ type: 'integer' }), redeemed: { type: 'integer' }, expires_at: nullable(timestamp),
    archived_at: nullable(timestamp), created_at: timestamp }),
  Subscription: shape({ id, plan_id: id, customer_id: id, current_charge_id: nullable(id), created_at: timestamp,
    coupon_code: nullable(text), dunning_at: nullable(timestamp), apply_credit: applyCredit,
    paused_at: nullable(timestamp), resume_at: nullable(timestamp), trial_ends_at: nullable(timestamp),
    next_bill_at: nullable(timestamp), status: { enum: ['active', 'past_due', 'canceled'] }, cancel_at_period_end: { type: 'boolean' } }),
  PlanChangePreview: shape({ source_plan_id: id, target_plan_id: id, period_start: timestamp, period_end: timestamp,
    effective_at: timestamp, adjustment_cents: { type: 'integer' }, preview_token: text },
  ['source_plan_id', 'target_plan_id', 'period_start', 'period_end', 'effective_at', 'adjustment_cents', 'preview_token']),
  PlanChange: shape({ id, source_plan_id: id, target_plan_id: id, period_start: timestamp, period_end: timestamp,
    effective_at: timestamp, adjustment_cents: { type: 'integer' }, charge_id: nullable(id), credit_note_id: nullable(id) },
  ['id', 'source_plan_id', 'target_plan_id', 'period_start', 'period_end', 'effective_at', 'adjustment_cents', 'charge_id', 'credit_note_id']),
  SandboxClock: shape({ frozen_at: nullable(timestamp), billing_at: timestamp }, ['frozen_at', 'billing_at']),
  DunningSettings: shape({ retry_hours: { type: 'array', maxItems: maxDunningRetries, items: dunningHours },
    grace_hours: dunningHours }, ['retry_hours', 'grace_hours']),
  BillingEmailTemplate: shape(emailTemplateFields, emailTemplateKeys),
  BillingEmailUpdate: emailTemplateUpdate,
  BillingEmailTemplates: shape({ receipt: ref('BillingEmailTemplate'), invoice: ref('BillingEmailTemplate') }, ['receipt', 'invoice']),
  SavedDashboardView: shape({ id, ...savedViewFields, created_at: timestamp }, ['id', 'screen', 'name', 'filters', 'created_at']),
  SandboxOnboarding: shape({ status: { enum: ['draft', 'verified'] }, completed_steps: completedSteps, verified_at: nullable(timestamp),
    limits: shape({ payout_cents: amount, daily_payout_cents: { type: 'integer' } }, ['payout_cents', 'daily_payout_cents']) },
  ['status', 'completed_steps', 'verified_at', 'limits']),
  CustomTeamRole: shape({ id, name: text, permissions: customRolePermissions }, ['id', 'name', 'permissions']),
  Error: shape({ error: text, code: text }, ['error']),
  PortalLink: shape({ id, url: { ...text, format: 'uri' }, expires_at: timestamp }, ['id', 'url', 'expires_at']),
  ReportSettings: shape({ cadence: nullable({ enum: ['weekly', 'monthly'] }), next_at: nullable(timestamp) }, ['cadence', 'next_at']),
  CustomerSearchHit: shape({ id, screen: { const: 'customers' }, name: text, email: { ...text, format: 'email' } }, ['id', 'screen', 'name', 'email']),
  PaymentSearchHit: shape({ id, screen: { enum: ['charges', 'payment-links'] }, amount_cents: { ...amount, minimum: 0 }, status: { enum: statuses } },
    ['id', 'screen', 'amount_cents', 'status']),
  DashboardSearch: shape({ items: { type: 'array', items: { anyOf: [ref('CustomerSearchHit'), ref('PaymentSearchHit')] } } }, ['items']),
};

type Route = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'; resource: string; summary: string; output: object; codes?: number[];
  input?: object; paging?: boolean; idempotency?: boolean; anonymous?: boolean; media?: string;
};
const coupon = shape({ code: { ...text, pattern: '^[A-Za-z0-9_-]{1,40}$' }, kind: { enum: ['fixed', 'percent'] }, value: amount,
  periods: nullable({ type: 'integer', minimum: 1, maximum: 1200 }), max_redemptions: nullable({ type: 'integer', minimum: 1, maximum: 1_000_000_000 }),
  expires_at: nullable(timestamp) }, ['code', 'kind', 'value']);
export const publicRoutes: Route[] = [
  { method: 'GET', resource: 'sandbox-onboarding', summary: 'Consultar status e limites de verificação de teste', output: ref('SandboxOnboarding') },
  { method: 'GET', resource: 'billing-email-templates', summary: 'Consultar modelos de e-mail do lojista', output: ref('BillingEmailTemplates') },
  { method: 'PUT', resource: 'billing-email-templates', summary: `Configurar e-mail de texto simples: ${billingEmailVariables.map((v) => '{{' + v + '}}').join(', ')}`,
    input: ref('BillingEmailUpdate'), output: ref('BillingEmailUpdate') },
  { method: 'GET', resource: 'dunning-settings', summary: 'Consultar tentativas de cobrança de assinatura', output: ref('DunningSettings') },
  { method: 'PUT', resource: 'dunning-settings', summary: 'Configurar tentativas de cobrança de assinatura',
    input: ref('DunningSettings'), output: ref('DunningSettings') },
  { method: 'GET', resource: 'sandbox-test-clock', summary: 'Consultar relógio de teste', output: ref('SandboxClock') },
  { method: 'PUT', resource: 'sandbox-test-clock', summary: 'Avançar relógio de teste',
    input: shape({ frozen_at: { ...timestamp, description: 'UTC com milissegundos no formato YYYY-MM-DDTHH:mm:ss.sssZ.' } }, ['frozen_at']),
    output: ref('SandboxClock') },
  { method: 'GET', resource: 'openapi.json', summary: 'Consultar a especificação', output: { type: 'object' }, anonymous: true },
  { method: 'GET', resource: 'quotes', summary: 'Listar orçamentos de teste', output: paged(ref('Quote')), paging: true },
  { method: 'POST', resource: 'quotes', summary: 'Criar orçamento de teste', input: shape({ ...quoteFields, tax_rate: taxRate }, quoteRequired), output: ref('Quote'),
    codes: [200, 201], idempotency: true },
  { method: 'POST', resource: 'quotes/{id}/convert', summary: 'Converter orçamento em cobrança com faturamento no pagamento',
    output: ref('Quote'), codes: [200, 201] },
  { method: 'GET', resource: 'credit-notes', summary: 'Listar notas de crédito de teste', output: paged(ref('CreditNote')), paging: true },
  { method: 'POST', resource: 'credit-notes', summary: 'Emitir nota de crédito de teste', input: quoteInput, output: ref('CreditNote'),
    codes: [200, 201], idempotency: true },
  { method: 'GET', resource: 'saved-cards', summary: 'Listar cartões de teste de um cliente', output: paged(ref('SavedCard')), paging: true },
  { method: 'POST', resource: 'saved-cards', summary: 'Salvar um cartão de teste',
    input: shape({ customer_id: id, fixture: { enum: cardFixtures } }, ['customer_id', 'fixture']),
    output: ref('SavedCard'), codes: [200, 201], idempotency: true },
  { method: 'DELETE', resource: 'saved-cards/{id}', summary: 'Revogar um cartão de teste', output: {}, codes: [204] },
  { method: 'POST', resource: 'saved-cards/{id}/charges', summary: 'Cobrar um cartão de teste salvo',
    input: shape({ amount_cents: amount }, ['amount_cents']), output: ref('Charge'), codes: [200, 201], idempotency: true },
  { method: 'GET', resource: 'checkout-sessions', summary: 'Listar sessões de checkout sandbox', output: paged(ref('CheckoutSession')), paging: true },
  { method: 'GET', resource: 'checkout-sessions/{id}', summary: 'Consultar sessão de checkout sandbox', output: ref('CheckoutSession') },
  { method: 'POST', resource: 'checkout-sessions', summary: 'Criar checkout sandbox com carrinho', input: checkoutInput,
    output: ref('CheckoutSession'), codes: [200, 201], idempotency: true },
  { method: 'GET', resource: 'catalog-payment-links', summary: 'Listar links de pagamento do catálogo', output: paged(ref('CatalogPaymentLink')), paging: true },
  { method: 'POST', resource: 'catalog-payment-links', summary: 'Criar link de pagamento com estoque por carrinho',
    input: shape(linkFields, linkRequired), output: ref('CatalogPaymentLink'), codes: [200, 201], idempotency: true },
  { method: 'DELETE', resource: 'catalog-payment-links/{id}', summary: 'Arquivar link de pagamento do catálogo', output: {}, codes: [204] },
  { method: 'GET', resource: 'promotion-codes', summary: 'Listar códigos promocionais', output: paged(ref('PromotionCode')), paging: true },
  { method: 'POST', resource: 'promotion-codes', summary: 'Criar código promocional para cupom existente',
    input: shape(promotionFields, ['coupon_id', 'code', 'per_customer_limit']), output: ref('PromotionCode'), codes: [200, 201], idempotency: true },
  { method: 'DELETE', resource: 'promotion-codes/{id}', summary: 'Arquivar código promocional', output: {}, codes: [204] },
  ...([
    ['catalog-products', 'CatalogProduct', catalogProduct],
    ['catalog-prices', 'CatalogPrice', catalogPrice],
  ] as const).flatMap(([resource, schema, input]): Route[] => [
    { method: 'GET', resource, summary: 'Listar itens do catálogo', output: paged(ref(schema)), paging: true },
    { method: 'GET', resource: `${resource}/{id}`, summary: 'Consultar item do catálogo', output: ref(schema) },
    { method: 'POST', resource, summary: 'Criar item do catálogo', input, output: ref(schema), codes: [200, 201], idempotency: true },
    { method: 'DELETE', resource: `${resource}/{id}`, summary: 'Arquivar item do catálogo', output: {}, codes: [204] },
  ]),
  { method: 'GET', resource: 'balance', summary: 'Consultar saldo sandbox', output: ref('Balance') },
  { method: 'GET', resource: 'revenue', summary: 'Consultar receita sandbox e métricas de assinaturas', output: ref('Revenue') },
  { method: 'GET', resource: 'revenue-recognition', summary: 'Consultar receita reconhecida e diferida no sandbox', output: ref('RevenueRecognition') },
  { method: 'GET', resource: 'revenue-recognition.csv', summary: 'Exportar receita reconhecida e diferida', output: text, media: 'text/csv' },
  { method: 'GET', resource: 'balance-entries', summary: 'Consultar extrato sandbox', output: paged(ref('BalanceEntry')), paging: true },
  { method: 'GET', resource: 'recipients', summary: 'Listar contas de repasse sandbox e saldos', output: paged(ref('Recipient')), paging: true },
  { method: 'POST', resource: 'recipients', summary: 'Criar conta de repasse sandbox', input: shape({ name: text }, ['name']),
    output: ref('Recipient'), codes: [201] },
  { method: 'POST', resource: 'payouts', summary: 'Simular saque do saldo disponível', input: shape({ amount_cents: amount }, ['amount_cents']),
    output: ref('Payout'), codes: [200, 201], idempotency: true },
  { method: 'GET', resource: 'disputes', summary: 'Listar contestações sandbox', output: paged(ref('Dispute')), paging: true },
  { method: 'GET', resource: 'invoices/{id}', summary: 'Baixar fatura PDF pelo ID da cobrança',
    output: { type: 'string', format: 'binary' }, media: 'application/pdf' },
  { method: 'POST', resource: 'invoices/{id}/hosted', summary: 'Gerar link assinado para fatura sandbox',
    output: ref('HostedInvoice'), codes: [200, 201] },
  { method: 'POST', resource: 'charges/{id}/disputes', summary: 'Simular uma contestação', output: ref('Dispute'), codes: [200, 201] },
  { method: 'POST', resource: 'charge-batch-tags', summary: 'Adicionar tag às cobranças selecionadas',
    input: shape({ charge_ids: chargeIds, tag }, ['charge_ids', 'tag']),
    output: shape({ items: { type: 'array', items: shape({ id, tags }, ['id', 'tags']) } }, ['items']) },
  { method: 'PUT', resource: 'charges/{id}/metadata', summary: 'Substituir etiquetas e metadados da cobrança',
    input: shape({ tags, metadata }, ['tags', 'metadata']), output: ref('RecordMetadata') },
  { method: 'POST', resource: 'charge-batch-refunds', summary: 'Reembolsar o saldo restante das cobranças selecionadas',
    input: shape({ charge_ids: chargeIds, confirm: { const: true }, reason: { enum: refundReasons } }, ['charge_ids', 'confirm']),
    output: shape({ items: { type: 'array', items: { oneOf: [
      shape({ charge_id: id, refund: ref('Refund') }, ['charge_id', 'refund']),
      shape({ charge_id: id, error: { enum: ['missing', 'conflict', 'balance', 'unavailable'] } }, ['charge_id', 'error']),
    ] } } }, ['items']), idempotency: true },
  { method: 'POST', resource: 'disputes/{id}/evidence', summary: 'Enviar evidência textual',
    input: shape({ evidence: { ...text, minLength: 1, maxLength: 2000 } }, ['evidence']), output: ref('Dispute') },
  { method: 'POST', resource: 'disputes/{id}/resolve', summary: 'Simular resolução',
    input: shape({ outcome: { enum: ['won', 'lost'] } }, ['outcome']), output: ref('Dispute') },
  ...(['charges', 'payment-links'] as const).flatMap((resource): Route[] => [
    { method: 'GET', resource, summary: 'Listar operações', output: paged(ref('Charge')), paging: true },
    { method: 'GET', resource: `${resource}/{id}`, summary: 'Consultar operação', output: ref('Charge') },
    { method: 'POST', resource, summary: 'Criar operação', input: resource === 'charges' ? chargeInput : payment, output: ref('Charge'), codes: [200, 201], idempotency: true },
  ]),
  { method: 'POST', resource: 'charges/{id}/refunds', summary: 'Solicitar reembolso', input: shape({ amount_cents: amount, reason: { enum: refundReasons } }),
    output: ref('Refund'), codes: [200, 201, 202], idempotency: true },
  { method: 'GET', resource: 'customers', summary: 'Listar clientes', output: paged(ref('Customer')), paging: true },
  { method: 'GET', resource: 'customers/{id}', summary: 'Consultar cliente e histórico', output: ref('CustomerDetail'), paging: true },
  { method: 'POST', resource: 'customers', summary: 'Cadastrar cliente', input: customer, output: ref('Customer'), codes: [201] },
  { method: 'PUT', resource: 'customers/{id}/tax-id', summary: 'Definir ou remover CPF/CNPJ do cliente',
    input: shape({ tax_id: taxId }, ['tax_id']), output: ref('Customer') },
  { method: 'PUT', resource: 'customers/{id}/metadata', summary: 'Substituir etiquetas e metadados do cliente',
    input: shape({ tags, metadata }, ['tags', 'metadata']), output: ref('RecordMetadata') },
  { method: 'GET', resource: 'plans', summary: 'Listar planos', output: paged(ref('Plan')), paging: true },
  { method: 'GET', resource: 'plans/{id}', summary: 'Consultar plano', output: ref('Plan') },
  { method: 'POST', resource: 'plans', summary: 'Criar plano', input: plan, output: ref('Plan'), codes: [201] },
  { method: 'GET', resource: 'subscriptions', summary: 'Listar assinaturas', output: paged(ref('Subscription')), paging: true },
  { method: 'GET', resource: 'subscriptions/{id}', summary: 'Consultar assinatura', output: ref('Subscription') },
  { method: 'POST', resource: 'subscriptions', summary: 'Criar assinatura',
    input: shape({ plan_id: id, customer_id: id, coupon_code: nullable(text), apply_credit: applyCredit }, ['plan_id', 'customer_id']),
    output: ref('Subscription'), codes: [201] },
  { method: 'POST', resource: 'subscriptions/{id}/cancel', summary: 'Cancelar ao fim do período', output: ref('Subscription') },
  { method: 'POST', resource: 'subscriptions/{id}/pause', summary: 'Pausar cobranças da assinatura',
    input: shape({ resume_at: nullable({ ...timestamp, description: 'Opcional: data UTC com milissegundos para retomar automaticamente.' }) }),
    output: ref('Subscription'), idempotency: true },
  { method: 'POST', resource: 'subscriptions/{id}/resume', summary: 'Retomar cobranças da assinatura',
    output: ref('Subscription'), idempotency: true },
  { method: 'POST', resource: 'subscriptions/{id}/plan-change-preview', summary: 'Simular mudança de plano proporcional',
    input: shape({ plan_id: id }, ['plan_id']), output: ref('PlanChangePreview') },
  { method: 'POST', resource: 'subscriptions/{id}/plan-changes', summary: 'Alterar plano da assinatura',
    input: shape({ plan_id: id, preview_token: text }, ['plan_id', 'preview_token']), output: ref('PlanChange'), codes: [200, 201], idempotency: true },
  { method: 'GET', resource: 'subscriptions/{id}/usage-records', summary: 'Listar registros de consumo', output: paged(ref('UsageRecord')), paging: true },
  { method: 'POST', resource: 'subscriptions/{id}/usage-records', summary: 'Registrar consumo no período aberto',
    input: shape({ quantity: usageQuantity }, ['quantity']), output: ref('UsageRecord'), codes: [200, 201], idempotency: true },
  { method: 'GET', resource: 'coupons', summary: 'Listar cupons ativos', output: paged(ref('Coupon')), paging: true },
  { method: 'GET', resource: 'coupons/{id}', summary: 'Consultar cupom', output: ref('Coupon') },
  { method: 'POST', resource: 'coupons', summary: 'Cadastrar cupom', input: coupon, output: ref('Coupon'), codes: [201] },
  { method: 'PUT', resource: 'coupons/{id}', summary: 'Editar cupom', input: coupon, output: ref('Coupon') },
  { method: 'DELETE', resource: 'coupons/{id}', summary: 'Arquivar cupom', output: {}, codes: [204] },
  { method: 'GET', resource: 'webhook-endpoints', summary: 'Listar endpoints de webhook sem segredos',
    output: { type: 'array', items: ref('WebhookEndpoint') } },
];

export function matchPublicRoute(method: string | undefined, resource: string) {
  const parts = resource.split('/');
  return publicRoutes.find((route) => {
    const template = route.resource.split('/');
    return route.method === method && parts.length === template.length
      && template.every((part, index) => part === '{id}' ? Boolean(parts[index]) : part === parts[index]);
  });
}

export function scopeFor(route: Route): ApiScope {
  if (route.resource === 'webhook-endpoints') return 'webhooks:read';
  if (route.method === 'GET') return 'read';
  if (route.resource.endsWith('/refunds') || route.resource === 'charge-batch-refunds') return 'refunds:write';
  if (route.resource === 'payouts') return 'payouts:write';
  if (route.resource === 'recipients') return 'recipients:write';
  const resource = route.resource.split('/')[0];
  if (resource === 'catalog-products' || resource === 'catalog-prices') return 'catalog:write';
  if (resource === 'disputes' || route.resource.endsWith('/disputes')) return 'disputes:write';
  if (resource === 'charges' || resource === 'charge-batch-tags' || resource === 'payment-links' || resource === 'checkout-sessions' || resource === 'catalog-payment-links'
    || route.resource === 'saved-cards/{id}/charges') return 'charges:write';
  if (resource === 'saved-cards') return 'customers:write';
  if (resource === 'customers') return 'customers:write';
  return 'billing:write';
}

const jsonContent = (schema: object) => ({ 'application/json': { schema } });
export function openApi() {
  const paths: Record<string, Record<string, object>> = {};
  for (const route of publicRoutes) {
    const parameters = [];
    if (route.resource.includes('{id}')) parameters.push({ name: 'id', in: 'path', required: true, schema: id });
    if (route.resource === 'saved-cards' && route.method === 'GET') {
      parameters.push({ name: 'customer_id', in: 'query', required: true, schema: id });
    }
    if (route.method === 'GET' && (route.resource === 'charges' || route.resource === 'customers'))
      parameters.push({ name: 'tag', in: 'query', schema: tag });
    if (route.paging) parameters.push(
      { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
      { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } },
    );
    if (route.idempotency) parameters.push({ name: 'Idempotency-Key', in: 'header', required: true,
      schema: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' } });
    (paths[`/api/v1/${route.resource}`] ??= {})[route.method.toLowerCase()] = {
      summary: route.summary, parameters,
      ...(route.anonymous ? { security: [] } : { 'x-required-scope': scopeFor(route) }),
      ...(route.input ? { requestBody: { required: true, content: jsonContent(route.input) } } : {}),
      responses: {
        ...Object.fromEntries((route.codes ?? [200]).map((code) => [code, { description: 'Resposta da operação',
          ...(code === 204 ? {} : { content: { [route.media ?? 'application/json']: { schema: route.output } } }) }])),
        ...(route.anonymous ? {} : { 403: { description: 'Escopo insuficiente (insufficient_scope)', content: jsonContent(ref('Error')) } }),
        default: { description: 'Erro da API', content: jsonContent(ref('Error')) },
      },
    };
  }
  const dashboardOperation = (summary: string, code: number, output: object | null, parameters: object[] = [], input?: object) => ({
    summary, parameters, security: [{ dashboardSession: [] }],
    ...(input ? { requestBody: { required: true, content: jsonContent(input) } } : {}),
    responses: {
      [code]: { description: 'Resposta da operação', ...(output ? { content: jsonContent(output) } : {}) },
      default: { description: 'Erro da API', content: jsonContent(ref('Error')) },
    },
  });
  const customerId = { name: 'id', in: 'path', required: true, schema: id };
  const merchantId = { name: 'X-Merchant-Id', in: 'header', required: true, schema: id };
  paths['/dashboard/v1/overview-kpis'] = {
    get: dashboardOperation('Comparar indicadores de dois períodos consecutivos de igual duração em UTC', 200, ref('OverviewKpis'),
      ['from', 'to'].map((name) => ({ name, in: 'query', schema: utcDay }))),
  };
  paths['/dashboard/v1/refund-settings'] = {
    get: dashboardOperation('Consultar limite de aprovação de reembolso', 200, ref('RefundSettings')),
    put: dashboardOperation('Configurar segunda aprovação (proprietário)', 200, ref('RefundSettings'), [merchantId],
      shape({ threshold_cents: nullable(amount) }, ['threshold_cents'])),
  };
  paths['/dashboard/v1/billing-email-templates'] = {
    get: dashboardOperation('Consultar modelos de e-mail de cobrança', 200, ref('BillingEmailTemplates')),
    put: dashboardOperation('Atualizar modelo de comprovante ou fatura (proprietário)', 200, ref('BillingEmailUpdate'),
      [merchantId], ref('BillingEmailUpdate')),
  };
  const refundDecision = dashboardOperation('Aprovar ou rejeitar como segundo operador', 200, ref('Refund'), [customerId, merchantId,
    { name: 'refundId', in: 'path', required: true, schema: id }], shape({ decision: { enum: ['approve', 'reject'] } }, ['decision']));
  paths['/dashboard/v1/charges/{id}/refunds/{refundId}/decision'] = {
    post: { ...refundDecision, responses: { ...refundDecision.responses, 202: refundDecision.responses[200] } },
  };
  const saveView = dashboardOperation('Criar filtro pessoal do painel', 201, ref('SavedDashboardView'), [merchantId],
    shape(savedViewFields, ['screen', 'name', 'filters']));
  paths['/dashboard/v1/saved-views'] = {
    get: dashboardOperation('Listar filtros pessoais deste lojista', 200, shape({
      items: { type: 'array', items: ref('SavedDashboardView') },
    })),
    post: { ...saveView, responses: { ...saveView.responses, 200: saveView.responses[201] } },
  };
  paths['/dashboard/v1/saved-views/{id}'] = {
    delete: dashboardOperation('Excluir filtro pessoal do painel', 204, null, [customerId, merchantId]),
  };
  paths['/dashboard/v1/revenue-recognition'] = {
    get: dashboardOperation('Consultar receita reconhecida e diferida no sandbox', 200, ref('RevenueRecognition')),
  };
  const recognitionExport = dashboardOperation('Exportar receita reconhecida e diferida', 200, null);
  paths['/dashboard/v1/revenue-recognition.csv'] = { get: { ...recognitionExport, responses: {
    ...recognitionExport.responses, 200: { description: 'Arquivo CSV', content: { 'text/csv': { schema: text } } },
  } } };
  paths['/dashboard/v1/sandbox-onboarding'] = {
    get: dashboardOperation('Consultar verificação de teste', 200, ref('SandboxOnboarding')),
    put: dashboardOperation('Atualizar checklist de teste (proprietário)', 200, ref('SandboxOnboarding'), [merchantId],
      shape({ completed_steps: completedSteps }, ['completed_steps'])),
    post: dashboardOperation('Confirmar verificação de teste (proprietário)', 200, ref('SandboxOnboarding'), [merchantId]),
  };
  const createBankAccount = dashboardOperation('Cadastrar conta bancária de teste (proprietário)', 201, ref('SandboxBankAccount'),
    [merchantId], shape({ fixture: { enum: ['checking', 'savings'] } }, ['fixture']));
  paths['/dashboard/v1/sandbox-bank-accounts'] = {
    get: dashboardOperation('Listar contas bancárias de teste', 200, { type: 'array', items: ref('SandboxBankAccount') }),
    post: { ...createBankAccount, responses: { ...createBankAccount.responses, 200: createBankAccount.responses[201] } },
  };
  paths['/dashboard/v1/sandbox-payout-schedule'] = {
    get: dashboardOperation('Consultar agendamento de saques', 200, ref('SandboxPayoutSchedule')),
    put: dashboardOperation('Configurar saques (proprietário)', 200, ref('SandboxPayoutSchedule'), [merchantId],
      shape({ bank_account_id: nullable(id), cadence: { enum: ['manual', 'daily', 'weekly'] },
        minimum_balance_cents: { ...amount, minimum: 0 } }, ['bank_account_id', 'cadence', 'minimum_balance_cents'])),
  };
  paths['/dashboard/v1/customers/{id}/data-export'] = {
    get: dashboardOperation('Exportar dados do cliente em JSON (proprietário)', 200, ref('CustomerDataExport'), [customerId, merchantId]),
  };
  paths['/dashboard/v1/customers/{id}/anonymize'] = {
    put: dashboardOperation('Anonimizar dados do cliente (proprietário)', 200, ref('CustomerAnonymization'), [customerId, merchantId]),
  };
  const roleInput = shape({ name: { ...text, maxLength: 80 }, permissions: customRolePermissions }, ['name', 'permissions']);
  paths['/dashboard/v1/custom-roles'] = {
    get: dashboardOperation('Listar funções personalizadas (proprietário)', 200, { type: 'array', items: ref('CustomTeamRole') }),
    post: dashboardOperation('Criar função personalizada (proprietário)', 201, ref('CustomTeamRole'), [merchantId], roleInput),
  };
  paths['/dashboard/v1/custom-roles/{id}'] = {
    put: dashboardOperation('Editar função personalizada (proprietário)', 200, ref('CustomTeamRole'), [customerId, merchantId], roleInput),
  };
  paths['/dashboard/v1/members/{id}'] = {
    patch: dashboardOperation('Alterar função de membro (proprietário)', 204, null, [customerId, merchantId],
      shape({ role: { enum: ['owner', 'admin', 'viewer'] }, custom_role_id: nullable(id) }, ['role'])),
  };
  paths['/dashboard/v1/webhook-endpoints/{id}/filters'] = {
    put: dashboardOperation('Configurar tipos de evento do endpoint', 200, ref('WebhookEndpoint'), [customerId, merchantId],
      shape({ event_types: eventTypes }, ['event_types'])),
  };
  paths['/dashboard/v1/webhook-endpoints/{id}/failure-limit'] = {
    put: dashboardOperation('Configurar limite de falhas consecutivas', 200, ref('WebhookEndpoint'), [customerId, merchantId],
      shape({ failure_limit: failureLimit }, ['failure_limit'])),
  };
  paths['/dashboard/v1/webhook-endpoints/{id}/re-enable'] = {
    post: dashboardOperation('Reativar um endpoint desativado automaticamente', 200, ref('WebhookEndpoint'), [customerId, merchantId]),
  };
  paths['/dashboard/v1/webhook-endpoints/{id}/rotate-secret'] = {
    post: dashboardOperation('Rotacionar segredo de assinatura', 200, shape({ id, secret: text, previous_secret_until: timestamp }),
      [customerId, merchantId], shape({ overlap_seconds: { type: 'integer', minimum: 60, maximum: 86400 } }, ['overlap_seconds'])),
  };
  paths['/dashboard/v1/webhook-endpoints/{id}/test'] = {
    post: dashboardOperation('Enviar uma amostra assinada ao endpoint e consultar a resposta', 200, ref('WebhookTestResult'),
      [customerId, merchantId, { name: 'Idempotency-Key', in: 'header', required: true, schema: { ...text, maxLength: 128 } }],
      shape({ event_type: { ...text, maxLength: 80, pattern: eventTypePattern } }, ['event_type'])),
  };
  const hostedInvoice = dashboardOperation('Gerar link assinado para fatura sandbox', 201, ref('HostedInvoice'), [customerId, merchantId]);
  paths['/dashboard/v1/invoices/{id}/hosted'] = {
    post: { ...hostedInvoice, responses: { ...hostedInvoice.responses, 200: hostedInvoice.responses[201] } },
  };
  for (const [suffix, mediaType] of [['', 'text/html'], ['/pdf', 'application/pdf']]) {
    paths[`/hosted-invoice/{token}${suffix}`] = { get: {
      summary: suffix ? 'Baixar PDF com link assinado' : 'Abrir fatura sandbox com link assinado',
      security: [], parameters: [{ name: 'token', in: 'path', required: true, schema: text }],
      responses: { 200: { description: 'Fatura sandbox', content: { [mediaType]: { schema: suffix ? { ...text, format: 'binary' } : text } } },
        404: { description: 'Link inválido ou expirado', content: jsonContent(ref('Error')) } },
    } };
  }
  const csvFields = { name: text, method: nullable({ enum: ['PIX', 'CARD', 'BOLETO'] }), cadence: { enum: ['daily', 'weekly'] } };
  const csvSchedule = shape({ id, ...csvFields, next_at: timestamp, disabled_at: nullable(timestamp) });
  const exportCreated = dashboardOperation('Criar um agendamento CSV', 201, csvSchedule, [merchantId, {
    name: 'Idempotency-Key', in: 'header', required: true, schema: text,
  }], shape(csvFields, ['name', 'cadence']));
  paths['/dashboard/v1/csv-schedules'] = {
    get: dashboardOperation('Listar os agendamentos CSV', 200, { type: 'array', items: csvSchedule }),
    post: { ...exportCreated, responses: { ...exportCreated.responses, 200: exportCreated.responses[201] } },
  };
  paths['/dashboard/v1/csv-schedules/{id}'] = {
    delete: dashboardOperation('Desativar um agendamento CSV', 204, null, [customerId, merchantId]),
  };
  paths['/dashboard/v1/csv-exports'] = {
    get: dashboardOperation('Listar arquivos CSV gerados', 200, paged(shape({
      id, schedule_id: id, scheduled_at: timestamp, row_count: { type: 'integer' }, truncated: { type: 'boolean' },
    })), [
      { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
      { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } },
    ]),
  };
  const exportFile = dashboardOperation('Baixar arquivo CSV gerado', 200, null, [customerId]);
  paths['/dashboard/v1/csv-exports/{id}'] = {
    get: { ...exportFile, responses: { ...exportFile.responses,
      200: { description: 'Arquivo CSV', content: { 'text/csv': { schema: text } } } },
    },
  };
  const settings = shape({ payments: { type: 'boolean' }, billing: { type: 'boolean' }, catalog: { type: 'boolean' } },
    ['payments', 'billing', 'catalog']);
  paths['/dashboard/v1/notification-preferences'] = {
    get: dashboardOperation('Consultar as preferências pessoais de notificação', 200, settings),
    put: dashboardOperation('Salvar as preferências pessoais de notificação', 200, settings, [merchantId], settings),
  };
  paths['/dashboard/v1/notifications'] = {
    get: dashboardOperation('Listar as notificações pessoais', 200,
      paged(shape({ id, event_type: text, target_id: id, created_at: timestamp, read_at: nullable(timestamp) })),
      [{ name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
        { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } }]),
  };
  paths['/dashboard/v1/notifications/{id}/read'] = {
    put: dashboardOperation('Marcar uma notificação pessoal como lida', 204, null, [customerId, merchantId]),
  };
  paths['/dashboard/v1/api-request-logs'] = {
    get: dashboardOperation('Listar requisições autenticadas dos últimos 30 dias (proprietário ou administrador)', 200,
      paged(shape({ id, method: text, route: text, status: { type: 'integer' }, duration_ms: { type: 'integer' },
        created_at: timestamp }, ['id', 'method', 'route', 'status', 'duration_ms', 'created_at'])), [
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
        { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } },
      ]),
  };
  paths['/dashboard/v1/api-keys/{id}/usage'] = {
    get: dashboardOperation('Consultar requisições e erros por dia UTC de uma chave (proprietário ou administrador)', 200,
      shape({ days: { type: 'array', items: ref('ApiKeyUsageDay'), minItems: 30, maxItems: 30 } }, ['days']), [customerId]),
  };
  paths['/dashboard/v1/api-keys/{id}/ip-allowlist'] = {
    put: dashboardOperation('Atualizar redes permitidas da chave (proprietário ou administrador)', 200, ref('ApiKeyIpAllowlist'),
      [customerId, merchantId], shape({ ip_allowlist: keyNetworkList }, ['ip_allowlist'])),
  };
  const keyFields = { name: { ...text, minLength: 1, maxLength: 80 }, ip_allowlist: keyNetworkList,
    scopes: nullable({ type: 'array', minItems: 1, maxItems: apiScopes.length, items: { enum: apiScopes } }), expires_at: nullable(timestamp) };
  const keySummary = { ...keyFields, id, prefix: text, created_at: timestamp };
  paths['/dashboard/v1/api-keys'] = {
    get: dashboardOperation('Listar chaves de teste e suas redes permitidas', 200, { type: 'array', items: shape({
      ...keySummary, revoked_at: nullable(timestamp),
    }, [...Object.keys(keySummary), 'revoked_at']) }),
    post: dashboardOperation('Criar uma chave com redes permitidas opcionais', 201, shape({
      ...keySummary, key: text,
    }, [...Object.keys(keySummary), 'key']), [merchantId], shape(keyFields, ['name'])),
  };
  paths['/dashboard/v1/team-activity'] = {
    get: dashboardOperation('Listar alterações de acesso à equipe (proprietário ou administrador)', 200, paged(ref('TeamActivity')), [
      { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
      { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } },
    ]),
  };
  paths['/dashboard/v1/search'] = {
    get: dashboardOperation('Buscar cobranças, links e clientes deste lojista', 200, ref('DashboardSearch'), [
      { name: 'q', in: 'query', description: 'Sem resultados para termos com menos de dois caracteres.', schema: { ...text, maxLength: 128 } },
    ]),
  };
  paths['/dashboard/v1/report-settings'] = {
    get: dashboardOperation('Consultar a frequência do relatório por e-mail', 200, ref('ReportSettings')),
    put: dashboardOperation('Alterar a frequência do relatório por e-mail (proprietário ou administrador)', 200, ref('ReportSettings'), [merchantId],
      shape({ cadence: nullable({ enum: ['weekly', 'monthly'] }) }, ['cadence'])),
  };
  paths['/dashboard/v1/settlement-settings'] = {
    get: dashboardOperation('Consultar a moeda de liquidação', 200, ref('SettlementSettings')),
    put: dashboardOperation('Configurar moeda antes do primeiro checkout ou lançamento (proprietário)', 200,
      ref('SettlementSettings'), [merchantId], shape({ currency: { enum: catalogCurrencies } })),
  };
  paths['/dashboard/v1/customers/{id}/portal'] = {
    get: dashboardOperation('Listar links ativos para o portal (proprietário ou administrador)', 200, paged(ref('PortalLink')), [
      customerId,
      { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
      { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0, maximum: 1_000_000, default: 0 } },
    ]),
    post: dashboardOperation('Criar um link de portal válido por uma hora (proprietário ou administrador)', 201, ref('PortalLink'), [customerId, merchantId]),
  };
  paths['/dashboard/v1/customers/{id}/portal/{linkId}'] = {
    delete: dashboardOperation('Revogar um link de portal (proprietário ou administrador)', 204, null,
      [customerId, { name: 'linkId', in: 'path', required: true, schema: id }, merchantId]),
  };
  const portalToken = { name: 'token', in: 'path', required: true, schema: text };
  const portalBillingFields = { billing_name: { ...text, minLength: 1, maxLength: 120 },
    billing_address: { ...text, minLength: 1, maxLength: 500 } };
  paths['/portal/{token}'] = {
    get: { summary: 'Consultar o portal ou baixar a fatura sandbox do cliente', security: [], parameters: [
      portalToken, { name: 'invoice_pdf', in: 'query', schema: id },
      ...['charges_page', 'subscriptions_page', 'invoices_page', 'cards_page'].map((name) => ({
        name, in: 'query', schema: { type: 'integer', minimum: 0, maximum: 9999 },
      })),
    ], responses: { 200: { description: 'Portal ou fatura PDF', content: { 'text/html': { schema: text },
      'application/pdf': { schema: { ...text, format: 'binary' } } } }, 404: { description: 'Link inválido ou fatura não encontrada' } } },
    post: { summary: 'Atualizar dados de cobrança, trocar cartão de teste ou agendar cancelamento', security: [], parameters: [
      portalToken, { name: 'Origin', in: 'header', required: true, schema: text },
    ], requestBody: { required: true, content: { 'application/x-www-form-urlencoded': { schema: { oneOf: [
      shape(portalBillingFields, Object.keys(portalBillingFields)),
      shape({ card_id: id, fixture: { enum: cardFixtures } }, ['card_id', 'fixture']),
      shape({ subscription_id: id }, ['subscription_id']),
    ] } } } }, responses: { 303: { description: 'Redireciona ao portal' }, 400: { description: 'Formulário inválido' },
      403: { description: 'Origem inválida' }, 404: { description: 'Link ou recurso indisponível' } } },
  };
  return {
    openapi: '3.1.0', info: { title: 'Orquestrador de Pagamentos', version: '1.0.0', description: 'API de pagamentos sandbox. Valores em centavos de BRL.' },
    security: [{ bearerAuth: [] }], paths,
    components: { schemas, securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'sk_test_...' },
      dashboardSession: { type: 'apiKey', in: 'cookie', name: 'payment_session' } } },
  };
}
