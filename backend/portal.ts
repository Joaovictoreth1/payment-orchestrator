import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { brandBadge, brandStyles, escapeHtml, readBranding } from './branding.ts';
import { languageLinks, type Language } from './language.ts';
import { cardFixtures } from './saved-cards.ts';
import { audit, type Actor } from './teams.ts';

const uuid = '[a-f0-9-]{36}';
const capability = new RegExp(`^(${uuid})\\.(${uuid})\\.(${uuid})\\.(\\d{10})\\.([\\w-]{43})$`);
const signature = (key: Buffer, value: string) => createHmac('sha256', key).update('customer-portal:v2:' + value).digest('base64url');

export function createPortalLink(baseUrl: string, key: Buffer, merchant: string, customer: string, now = Date.now()) {
  return portalLink(baseUrl, key, merchant, customer, randomUUID(), new Date((Math.floor(now / 1000) + 3600) * 1000));
}

export function portalLink(baseUrl: string, key: Buffer, merchant: string, customer: string, id: string, expires_at: Date) {
  const value = `${merchant}.${customer}.${id}.${expires_at.getTime() / 1000}`;
  return { id, url: new URL(`/portal/${value}.${signature(key, value)}`, baseUrl).href, expires_at };
}

export function verifyPortal(key: Buffer, token: string, now = Date.now()) {
  const parts = capability.exec(token);
  if (!parts) return;
  const [, merchant, customer, id, expiry, mac] = parts;
  if (Number(expiry) * 1000 <= now || !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(key, `${merchant}.${customer}.${id}.${expiry}`)))) return;
  return { merchant, customer, id };
}

export async function activePortalLink(client: PoolClient, context: NonNullable<ReturnType<typeof verifyPortal>>) {
  return !!(await client.query(`SELECT 1 FROM portal_links WHERE merchant_id = $1 AND customer_id = $2 AND id = $3
    AND revoked_at IS NULL AND expires_at > statement_timestamp() FOR SHARE`, [context.merchant, context.customer, context.id])).rowCount;
}

const pageSize = 10;
export async function savePortalBilling(client: PoolClient, merchant: string, customer: string, name: string, address: string, actor: Actor) {
  const saved = await client.query(`INSERT INTO customer_billing_details (merchant_id, customer_id, billing_name, billing_address)
    VALUES ($1, $2, $3, $4) ON CONFLICT (merchant_id, customer_id) DO UPDATE SET
    billing_name = EXCLUDED.billing_name, billing_address = EXCLUDED.billing_address
    WHERE (customer_billing_details.billing_name, customer_billing_details.billing_address)
      IS DISTINCT FROM (EXCLUDED.billing_name, EXCLUDED.billing_address)`, [merchant, customer, name, address]);
  if (saved.rowCount) await audit(client, merchant, actor, 'customer.billing_details_updated', customer);
}

export async function portalPage(db: PoolClient, merchant: string, customer: string, language: Language,
  chargesPage: number, subscriptionsPage: number, invoicesPage: number, cardsPage: number) {
  const en = language === 'en';
  const money = (cents: number) => (cents / 100).toLocaleString(language, { style: 'currency', currency: 'BRL' });
  const day = (date: Date) => date.toLocaleDateString(language, { timeZone: 'UTC' });
  const { rows: [person] } = await db.query<{ name: string; billing_name: string | null; billing_address: string | null }>(`
    SELECT c.name, d.billing_name, d.billing_address FROM customers c
    LEFT JOIN customer_billing_details d ON (d.merchant_id, d.customer_id) = (c.merchant_id, c.id)
    WHERE c.merchant_id = $1 AND c.id = $2 AND c.anonymized_at IS NULL`, [merchant, customer]);
  if (!person) return;
  const charges = await db.query<{ amount_cents: number; status: string; created_at: Date }>(`
      SELECT amount_cents, status, created_at FROM charges WHERE merchant_id = $1 AND customer_id = $2
      ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, customer, pageSize + 1, chargesPage * pageSize]);
  const subscriptions = await db.query<{ id: string; name: string; status: string; cancel_at_period_end: boolean; paused_at: Date | null }>(`
      SELECT s.id, p.name, s.status, s.cancel_at_period_end, s.paused_at FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      WHERE s.merchant_id = $1 AND s.customer_id = $2 ORDER BY s.created_at DESC, s.id DESC LIMIT $3 OFFSET $4`,
  [merchant, customer, pageSize + 1, subscriptionsPage * pageSize]);
  const invoices = await db.query<{ charge_id: string; number: string; amount_cents: number; issued_at: Date }>(`
    SELECT i.charge_id, i.number, i.amount_cents, i.issued_at FROM invoices i
    JOIN charges c ON (i.merchant_id, i.charge_id) = (c.merchant_id, c.id)
    WHERE c.merchant_id = $1 AND c.customer_id = $2 AND c.provider = 'sandbox'
    ORDER BY i.issued_at DESC, i.charge_id DESC LIMIT $3 OFFSET $4`, [merchant, customer, pageSize + 1, invoicesPage * pageSize]);
  const cards = await db.query<{ id: string; fixture: typeof cardFixtures[number] }>(`
    SELECT id, fixture FROM saved_cards WHERE merchant_id = $1 AND customer_id = $2 AND revoked_at IS NULL
    ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, customer, pageSize + 1, cardsPage * pageSize]);
  const brand = await readBranding(db, merchant);
  const pages = { charges: chargesPage, subscriptions: subscriptionsPage, invoices: invoicesPage, cards: cardsPage };
  const labels = en ? { charges: 'Payment pages', subscriptions: 'Subscription pages', invoices: 'Invoice pages', cards: 'Card pages' }
    : { charges: 'Páginas de cobranças', subscriptions: 'Páginas de assinaturas', invoices: 'Páginas de faturas', cards: 'Páginas de cartões' };
  const pager = (list: keyof typeof pages, more: boolean) => {
    const current = pages[list];
    const query = (page: number) => `?lang=${language}&amp;${Object.entries({ ...pages, [list]: page })
      .map(([name, value]) => name + '_page=' + value).join('&amp;')}#${list}`;
    const label = labels[list];
    return current || more ? `<nav class="actions" aria-label="${label}">
      ${current ? `<a href="${query(current - 1)}">${en ? 'Previous' : 'Anterior'}</a>` : ''}
      ${more ? `<a href="${query(current + 1)}">${en ? 'Next' : 'Próxima'}</a>` : ''}</nav>` : '';
  };
  const statuses: Record<string, string> = en ? { processing: 'Processing', pending: 'Pending', approved: 'Approved', declined: 'Declined',
    requires_review: 'Under review', expired: 'Expired', partially_refunded: 'Partially refunded', refunded: 'Refunded', unknown: 'Unknown',
    active: 'Active', past_due: 'Past due', canceled: 'Canceled' }
    : { processing: 'Em processamento', pending: 'Pendente', approved: 'Aprovada', declined: 'Recusada',
    requires_review: 'Em análise', expired: 'Vencida',
    partially_refunded: 'Parcialmente reembolsada', refunded: 'Reembolsada', unknown: 'Sem confirmação', active: 'Ativa', past_due: 'Em atraso', canceled: 'Cancelada' };
  const billing = subscriptions.rows.slice(0, pageSize).map((row) => `<li><div><strong>${escapeHtml(row.name)}</strong>
      <small>${row.paused_at ? (en ? 'Billing paused' : 'Cobrança pausada') : statuses[row.status]}${row.cancel_at_period_end && row.status !== 'canceled' ? en ? ' · Cancellation scheduled' : ' · Cancelamento agendado' : ''}</small></div>
      ${row.status !== 'canceled' && !row.cancel_at_period_end ? `<form method="post"><button class="secondary" name="subscription_id"
        value="${row.id}">${en ? 'Cancel at the end of the period' : 'Cancelar ao fim do período'}</button></form>` : ''}</li>`).join('');
  const history = charges.rows.slice(0, pageSize).map((row) => `<li><div><strong>${money(row.amount_cents)}</strong>
    <small>${day(row.created_at)}</small></div><span class="pill">${statuses[row.status]}</span></li>`).join('');
  const invoiceHistory = invoices.rows.slice(0, pageSize).map((row) => `<li><div>
    <strong>${en ? 'Invoice' : 'Fatura'} #${row.number} · ${money(row.amount_cents)}</strong><small>${day(row.issued_at)}</small></div>
    <a class="secondary" href="?lang=${language}&amp;invoice_pdf=${row.charge_id}">${en ? 'Download invoice PDF' : 'Baixar fatura PDF'}</a></li>`).join('');
  const cardList = cards.rows.slice(0, pageSize).map(({ id, fixture }) => `<li><div><strong>${fixture === 'visa' ? 'Visa · 4242' : 'Mastercard · 4444'}</strong></div>
    <form method="post"><input type="hidden" name="card_id" value="${id}">
      <button class="secondary" name="fixture" value="${fixture === 'visa' ? 'mastercard' : 'visa'}">
        ${fixture === 'visa' ? (en ? 'Replace with test Mastercard' : 'Trocar por Mastercard de teste')
    : (en ? 'Replace with test Visa' : 'Trocar por Visa de teste')}</button></form></li>`).join('');
  const title = en ? 'Customer portal' : 'Portal do cliente';
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow">
    <title>${title} · Orquestrador</title><link rel="stylesheet" href="/assets/dashboard.css">${brandStyles(brand)}</head>
    <body><main class="saas-shell stack"><section class="panel stack">${languageLinks(language)}${brandBadge(brand)}
    <h1>${title}</h1><p>${en ? 'Hello' : 'Olá'}, ${escapeHtml(person.name)}. ${en ? 'No real money will move.' : 'Este ambiente não movimenta dinheiro real.'}</p></section>
    <section id="subscriptions" class="panel records"><h2>${en ? 'Subscriptions' : 'Assinaturas'}</h2><ul class="integration-list">${billing || (en ? '<li>No subscriptions.</li>' : '<li>Nenhuma assinatura.</li>')}</ul>
    ${pager('subscriptions', subscriptions.rows.length > pageSize)}</section>
    <section id="charges" class="panel records"><h2>${en ? 'Recent payments' : 'Cobranças recentes'}</h2><ul class="integration-list">${history || (en ? '<li>No payments.</li>' : '<li>Nenhuma cobrança.</li>')}</ul>
    ${pager('charges', charges.rows.length > pageSize)}</section>
    <section id="invoices" class="panel records"><h2>${en ? 'Invoice history' : 'Histórico de faturas'}</h2>
    <ul class="integration-list">${invoiceHistory || (en ? '<li>No invoices.</li>' : '<li>Nenhuma fatura.</li>')}</ul>
    ${pager('invoices', invoices.rows.length > pageSize)}</section>
    <section id="cards" class="panel records"><h2>${en ? 'Saved test cards' : 'Cartões de teste salvos'}</h2>
    <ul class="integration-list">${cardList || (en ? '<li>No saved test cards.</li>' : '<li>Nenhum cartão de teste salvo.</li>')}</ul>
    ${pager('cards', cards.rows.length > pageSize)}</section>
    <section id="billing" class="panel stack"><h2>${en ? 'Billing details' : 'Dados de cobrança'}</h2>
    <form method="post" class="stack">
      <label>${en ? 'Billing name' : 'Nome de cobrança'}<input name="billing_name" required maxlength="120" value="${escapeHtml(person.billing_name ?? person.name)}"></label>
      <label>${en ? 'Billing address' : 'Endereço de cobrança'}<textarea name="billing_address" required maxlength="500">${escapeHtml(person.billing_address ?? '')}</textarea></label>
      <button class="primary">${en ? 'Save billing details' : 'Salvar dados de cobrança'}</button>
    </form></section></main></body></html>`;
}
