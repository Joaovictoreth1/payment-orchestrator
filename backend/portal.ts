import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { brandBadge, brandStyles, escapeHtml, readBranding } from './branding.ts';
import { languageLinks, type Language } from './language.ts';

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
export async function portalPage(db: PoolClient, merchant: string, customer: string, language: Language, chargesPage: number, subscriptionsPage: number) {
  const en = language === 'en';
  const money = (cents: number) => (cents / 100).toLocaleString(language, { style: 'currency', currency: 'BRL' });
  const day = (date: Date) => date.toLocaleDateString(language, { timeZone: 'UTC' });
  const { rows: [person] } = await db.query<{ name: string }>('SELECT name FROM customers WHERE merchant_id = $1 AND id = $2', [merchant, customer]);
  if (!person) return;
  const charges = await db.query<{ amount_cents: number; status: string; created_at: Date }>(`
      SELECT amount_cents, status, created_at FROM charges WHERE merchant_id = $1 AND customer_id = $2
      ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`, [merchant, customer, pageSize + 1, chargesPage * pageSize]);
  const subscriptions = await db.query<{ id: string; name: string; status: string; cancel_at_period_end: boolean }>(`
      SELECT s.id, p.name, s.status, s.cancel_at_period_end FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      WHERE s.merchant_id = $1 AND s.customer_id = $2 ORDER BY s.created_at DESC, s.id DESC LIMIT $3 OFFSET $4`,
  [merchant, customer, pageSize + 1, subscriptionsPage * pageSize]);
  const brand = await readBranding(db, merchant);
  const pager = (list: 'charges' | 'subscriptions', current: number, more: boolean) => {
    const query = (page: number) => `?lang=${language}&amp;charges_page=${list === 'charges' ? page : chargesPage}&amp;subscriptions_page=${list === 'subscriptions' ? page : subscriptionsPage}#${list}`;
    const label = list === 'charges' ? (en ? 'Payment pages' : 'Páginas de cobranças') : (en ? 'Subscription pages' : 'Páginas de assinaturas');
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
      <small>${statuses[row.status]}${row.cancel_at_period_end && row.status !== 'canceled' ? en ? ' · Cancellation scheduled' : ' · Cancelamento agendado' : ''}</small></div>
      ${row.status !== 'canceled' && !row.cancel_at_period_end ? `<form method="post"><button class="secondary" name="subscription_id"
        value="${row.id}">${en ? 'Cancel at the end of the period' : 'Cancelar ao fim do período'}</button></form>` : ''}</li>`).join('');
  const history = charges.rows.slice(0, pageSize).map((row) => `<li><div><strong>${money(row.amount_cents)}</strong>
    <small>${day(row.created_at)}</small></div><span class="pill">${statuses[row.status]}</span></li>`).join('');
  const title = en ? 'Customer portal' : 'Portal do cliente';
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow">
    <title>${title} · Orquestrador</title><link rel="stylesheet" href="/assets/dashboard.css">${brandStyles(brand)}</head>
    <body><main class="saas-shell stack"><section class="panel stack">${languageLinks(language)}${brandBadge(brand)}
    <h1>${title}</h1><p>${en ? 'Hello' : 'Olá'}, ${escapeHtml(person.name)}. ${en ? 'No real money will move.' : 'Este ambiente não movimenta dinheiro real.'}</p></section>
    <section id="subscriptions" class="panel records"><h2>${en ? 'Subscriptions' : 'Assinaturas'}</h2><ul class="integration-list">${billing || (en ? '<li>No subscriptions.</li>' : '<li>Nenhuma assinatura.</li>')}</ul>
    ${pager('subscriptions', subscriptionsPage, subscriptions.rows.length > pageSize)}</section>
    <section id="charges" class="panel records"><h2>${en ? 'Recent payments' : 'Cobranças recentes'}</h2><ul class="integration-list">${history || (en ? '<li>No payments.</li>' : '<li>Nenhuma cobrança.</li>')}</ul>
    ${pager('charges', chargesPage, charges.rows.length > pageSize)}</section></main></body></html>`;
}
