import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { queueBillingEmail } from './billing-email-templates.ts';
import type { Currency } from './catalog.ts';
import { cartTax } from './checkout-sessions.ts';
import { taxIdLabel } from './customer-tax-id.ts';
import { transaction } from './db.ts';
import type { Language } from './language.ts';
import { brlCentsPerUnit, settlementAmount } from './ledger.ts';
import { audit, type Actor } from './teams.ts';

type InvoiceDetails = { tax_id: string | null; tax_currency: Currency | null; net_cents: number | null; tax_cents: number | null;
  quantity: number | null; unit_amount_cents: number | null; period_start: Date | null; period_end: Date | null;
  checkout_currency: Currency | null; line_items: Parameters<typeof cartTax>[0] | null;
  discount_cents: number | null; brl_cents_per_unit: number | null; settlement_currency: Currency };
type Invoice = { number: string; charge_id: string; amount_cents: number; issued_at: Date } & InvoiceDetails;
const checkoutFields = `s.currency AS checkout_currency, s.line_items, s.discount_cents, s.brl_cents_per_unit, merchant.settlement_currency`;
const checkoutJoins = `LEFT JOIN checkout_sessions s ON (s.merchant_id, s.charge_id) = (c.merchant_id, c.id)
    JOIN merchants merchant ON merchant.id = c.merchant_id`;
const sign = (key: Buffer, value: string, purpose: string) => createHmac('sha256', key).update(purpose + ':v1:' + value).digest('base64url');

export function invoiceLink(baseUrl: string, key: Buffer, charge: string, now = Date.now(), purpose = 'invoice') {
  const value = `${charge}.${Math.floor(now / 1000) + 30 * 86400}`;
  return new URL(`/${purpose}/${value}.${sign(key, value, purpose)}`, baseUrl).href;
}

export function verifyInvoiceLink(key: Buffer, token: string, now = Date.now(), purpose = 'invoice') {
  const parts = /^([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.(\d{10})\.([\w-]{43})$/.exec(token);
  if (!parts) return;
  const [, charge, expires, mac] = parts;
  if (Number(expires) * 1000 <= now || !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(key, `${charge}.${expires}`, purpose)))) return;
  return charge;
}

export async function findInvoice(db: Pool | PoolClient, charge: string, merchant?: string, customer?: string) {
  const { rows } = await db.query<Invoice>(`
    SELECT i.number, i.charge_id, i.amount_cents, i.issued_at, t.currency AS tax_currency, t.net_cents, t.tax_cents,
      m.quantity, m.unit_amount_cents, m.period_start, m.period_end, customer.tax_id, ${checkoutFields}
    FROM invoices i LEFT JOIN charge_tax t USING (merchant_id, charge_id)
    LEFT JOIN metered_invoice_details m USING (merchant_id, charge_id)
    JOIN charges c ON (c.merchant_id, c.id) = (i.merchant_id, i.charge_id)
    ${checkoutJoins}
    LEFT JOIN customers customer ON (customer.merchant_id, customer.id) = (c.merchant_id, c.customer_id)
    WHERE i.charge_id = $1 AND ($2::uuid IS NULL OR i.merchant_id = $2)
      AND ($3::uuid IS NULL OR (c.customer_id = $3 AND c.provider = 'sandbox'))`, [charge, merchant ?? null, customer ?? null]);
  return rows[0];
}

export function invoiceCheckoutLines(invoice: InvoiceDetails & { amount_cents: number }, language?: Language) {
  const { checkout_currency: source, line_items: items, discount_cents: discount, brl_cents_per_unit: sourceRate,
    settlement_currency: target, amount_cents: brl } = invoice;
  if (!source || !items || discount === null || sourceRate === null) return [];
  const en = language === 'en';
  const money = (currency: Currency, cents: number) => `${currency} ${language
    ? (cents / 100).toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : (cents / 100).toFixed(2)}`;
  const lines = discount > 0 ? [`${en ? 'Promotion discount' : 'Desconto promocional'}: ${money(source, -discount)}`] : [];
  if (source !== 'BRL' || target !== 'BRL') {
    const original = money(source, cartTax(items).total_cents - discount);
    const settlement = money(target, settlementAmount(brl, target));
    const amounts = source !== 'BRL' && target !== 'BRL' ? [original, money('BRL', brl), settlement] : [original, settlement];
    lines.push(`${en ? 'FX conversion' : language ? 'Conversão cambial' : 'Conversao cambial'}: ${amounts.join(language ? ' → ' : ' -> ')}`);
    const rates = [
      ...(source !== 'BRL' ? [`1 ${source} = ${money('BRL', sourceRate)}`] : []),
      ...(target !== 'BRL' && target !== source ? [`1 ${target} = ${money('BRL', brlCentsPerUnit[target])}`] : []),
    ];
    lines.push(`${en ? 'FX rate' : language ? 'Taxa de câmbio' : 'Taxa de cambio'}: ${rates.join('; ')}`);
  }
  return lines;
}

export function invoicePdf(invoice: Omit<Invoice, 'number'> & { number: string | null }) {
  const lines = ['ORQUESTRADOR - SANDBOX', invoice.number ? `Fatura de teste #${invoice.number}` : 'Cobranca de teste - nao quitada', `Cobranca: ${invoice.charge_id}`,
    `Emissao UTC: ${invoice.issued_at.toISOString().slice(0, 10)}`, `Valor a pagar: BRL ${(invoice.amount_cents / 100).toFixed(2)}`,
    ...(invoice.tax_id ? [`${taxIdLabel(invoice.tax_id)}: ${invoice.tax_id}`] : []),
    ...(invoice.tax_currency ? [
      `Valor antes de impostos e creditos: ${invoice.tax_currency} ${((invoice.net_cents ?? 0) / 100).toFixed(2)}`,
      `Imposto: ${invoice.tax_currency} ${((invoice.tax_cents ?? 0) / 100).toFixed(2)}`,
    ] : []),
    ...invoiceCheckoutLines(invoice),
    ...(invoice.period_start && invoice.period_end ? [
      `Periodo UTC: ${invoice.period_start.toISOString()} - ${invoice.period_end.toISOString()}`,
      `Consumo: ${invoice.quantity} x BRL ${((invoice.unit_amount_cents ?? 0) / 100).toFixed(2)}`,
    ] : []),
    'Sem valor fiscal e sem movimentacao de dinheiro real.'];
  const stream = `BT /F1 13 Tf 54 780 Td 25 TL ${lines.map((line) => `(${line}) Tj`).join(' T* ')} ET\n`;
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

type Hosted = {
  charge_id: string; amount_cents: number; number: string | null; status: string; can_pay: boolean;
  created_at: Date; issued_at: Date; due_at: Date; reminder_queued_at: Date | null;
} & InvoiceDetails;
export const hostedInvoicePath = 'hosted-invoice';
const hostedStatuses = ['pending', 'approved', 'partially_refunded', 'refunded'];

export async function findHostedInvoice(db: Pool | PoolClient, charge: string) {
  return (await db.query<Hosted>(`
    SELECT h.charge_id, c.amount_cents, c.status, h.created_at, h.due_at, h.reminder_queued_at,
      i.number, COALESCE(i.issued_at, h.created_at) AS issued_at, t.currency AS tax_currency, t.net_cents, t.tax_cents,
      m.quantity, m.unit_amount_cents, m.period_start, m.period_end, customer.tax_id, ${checkoutFields},
      c.status = 'pending' AND (c.boleto_expires_at IS NULL OR c.boleto_expires_at > now()) AS can_pay
    FROM hosted_invoices h JOIN charges c ON c.merchant_id = h.merchant_id AND c.id = h.charge_id
    LEFT JOIN invoices i ON i.merchant_id = h.merchant_id AND i.charge_id = h.charge_id
    LEFT JOIN charge_tax t ON t.merchant_id = h.merchant_id AND t.charge_id = h.charge_id
    LEFT JOIN metered_invoice_details m ON m.merchant_id = h.merchant_id AND m.charge_id = h.charge_id
    ${checkoutJoins}
    LEFT JOIN customers customer ON (customer.merchant_id, customer.id) = (c.merchant_id, c.customer_id)
    WHERE h.charge_id = $1`, [charge])).rows[0];
}

export function hostInvoice(db: Pool, merchant: string, charge: string, actor: Actor, authorize: (client: PoolClient) => Promise<void>,
  baseUrl: string, key: Buffer) {
  return transaction(db, async (client) => {
    await authorize(client);
    const { rows: [payment] } = await client.query<{ status: string }>(`
      SELECT status FROM charges WHERE merchant_id = $1 AND id = $2 AND provider = 'sandbox' FOR NO KEY UPDATE`, [merchant, charge]);
    if (!payment) return { error: 'missing' as const };
    if (!hostedStatuses.includes(payment.status)) return { error: 'state' as const };
    const { rowCount } = await client.query(`
      INSERT INTO hosted_invoices (merchant_id, charge_id, due_at)
      SELECT merchant_id, id, LEAST(sandbox_billing_now(merchant_id) + interval '168 hours', boleto_expires_at)
      FROM charges WHERE merchant_id = $1 AND id = $2 ON CONFLICT DO NOTHING`, [merchant, charge]);
    if (rowCount) await audit(client, merchant, actor, 'invoice.hosted', charge);
    const row = await findHostedInvoice(client, charge);
    return { created: Boolean(rowCount), item: { charge_id: charge, due_at: row.due_at, reminder_queued_at: row.reminder_queued_at,
      url: invoiceLink(baseUrl, key, charge, Date.now(), hostedInvoicePath) } };
  });
}

export function queueOverdueInvoice(db: Pool, baseUrl: string, key: Buffer) {
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ charge_id: string; merchant_id: string; email: string; amount_cents: number }>(`
      SELECT h.charge_id, h.merchant_id, c.amount_cents, COALESCE(c.payer_email, customer.email) AS email
      FROM hosted_invoices h JOIN charges c ON c.merchant_id = h.merchant_id AND c.id = h.charge_id
      LEFT JOIN customers customer ON customer.merchant_id = c.merchant_id AND customer.id = c.customer_id
      WHERE h.reminder_queued_at IS NULL AND h.due_at <= sandbox_billing_now(h.merchant_id) AND c.status = 'pending'
        AND (c.boleto_expires_at IS NULL OR c.boleto_expires_at > now())
        AND COALESCE(c.payer_email, customer.email) IS NOT NULL AND customer.anonymized_at IS NULL
      ORDER BY h.due_at, h.charge_id LIMIT 1 FOR UPDATE OF c, h SKIP LOCKED`);
    if (!job) return false;
    const url = invoiceLink(baseUrl, key, job.charge_id, Date.now(), hostedInvoicePath);
    await queueBillingEmail(client, key, job.merchant_id, 'invoice', {
      to: job.email, chargeId: job.charge_id, cents: job.amount_cents, link: url, expires: new Date(Date.now() + 86_400_000),
    });
    await client.query('UPDATE hosted_invoices SET reminder_queued_at = clock_timestamp() WHERE merchant_id = $1 AND charge_id = $2',
      [job.merchant_id, job.charge_id]);
    return true;
  });
}
