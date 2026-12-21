import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { brandBadge, brandStyles, escapeHtml, readBranding } from './branding.ts';
import { languageLinks, type Language } from './language.ts';
import { cursorTimestamp, decodeListCursor, encodeListCursor, type CursorRow, type ListPosition } from './list-cursor.ts';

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
const lists = ['charges', 'subscriptions'] as const;
type PortalList = typeof lists[number];
type PortalContext = NonNullable<ReturnType<typeof verifyPortal>>;
type Direction = 'after' | 'before';
type PortalSeek = { direction: Direction; token: string };
type PortalStart = { page?: number } | (PortalSeek & { position: ListPosition });
type PortalPaging = Record<PortalList, PortalStart>;
const scope = ({ merchant, customer }: PortalContext, list: PortalList, direction: Direction) =>
  `portal:${list}:${direction}:${merchant}:${customer}`;

export function readPortalPaging(search: URLSearchParams, key: Buffer, context: PortalContext): PortalPaging | undefined {
  const start = (list: PortalList): PortalStart | undefined => {
    const number = search.get(`${list}_page`);
    const directions = (['after', 'before'] as const).filter((value) => search.has(`${list}_${value}`));
    if (!directions.length) {
      if (number === null) return {};
      return /^\d{1,4}$/.test(number) ? { page: Number(number) } : undefined;
    }
    const [direction] = directions;
    const values = search.getAll(`${list}_${direction}`);
    if (number !== null || directions.length !== 1 || values.length !== 1) return;
    const [token] = values;
    const position = decodeListCursor(key, scope(context, list, direction), token);
    if (position) return { direction, token, position };
  };
  const charges = start('charges');
  const subscriptions = start('subscriptions');
  if (charges && subscriptions) return { charges, subscriptions };
}

export function portalPagingQuery(language: Language | null, paging: Record<PortalList, { page?: number } | PortalSeek>) {
  const query = new URLSearchParams(language ? { lang: language } : undefined);
  for (const list of lists) {
    const start = paging[list];
    if ('direction' in start) query.set(`${list}_${start.direction}`, start.token);
    else if (start.page !== undefined) query.set(`${list}_page`, String(start.page));
  }
  return query;
}

function portalOrder(column: string, id: string, start: PortalStart) {
  if ('position' in start) {
    const backwards = start.direction === 'before';
    const order = backwards ? 'ASC' : 'DESC';
    return {
      sql: `AND (${column}, ${id}) ${backwards ? '>' : '<'} ($4::timestamptz, $5::uuid) ORDER BY ${column} ${order}, ${id} ${order} LIMIT $3`,
      args: [start.position.timestamp, start.position.id],
      order,
    };
  }
  return {
    sql: `ORDER BY ${column} DESC, ${id} DESC LIMIT $3 OFFSET $4`,
    args: [(start.page ?? 0) * pageSize],
    order: 'DESC',
  };
}

export function listPortalCharges(db: PoolClient, merchant: string, customer: string, start: PortalStart) {
  const { sql, args, order } = portalOrder('created_at', 'id', start);
  return db.query<CursorRow & { amount_cents: number; status: string; created_at: Date }>(`
    SELECT page.*, ${cursorTimestamp('created_at')} AS cursor_timestamp FROM (
      SELECT id, amount_cents, status, created_at FROM charges WHERE merchant_id = $1 AND customer_id = $2 ${sql}
    ) page ORDER BY created_at ${order}, id ${order}`, [merchant, customer, pageSize + 1, ...args]);
}

export function listPortalSubscriptions(db: PoolClient, merchant: string, customer: string, start: PortalStart) {
  const { sql, args, order } = portalOrder('s.created_at', 's.id', start);
  return db.query<CursorRow & { name: string; status: string; cancel_at_period_end: boolean }>(`
    SELECT id, name, status, cancel_at_period_end, ${cursorTimestamp('created_at')} AS cursor_timestamp FROM (
      SELECT s.id, p.name, s.status, s.cancel_at_period_end, s.created_at
      FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      WHERE s.merchant_id = $1 AND s.customer_id = $2 ${sql}
    ) page ORDER BY created_at ${order}, id ${order}`, [merchant, customer, pageSize + 1, ...args]);
}

function portalItems<T>(rows: T[], start: PortalStart) {
  const items = rows.slice(0, pageSize);
  return 'position' in start && start.direction === 'before' ? items.reverse() : items;
}

export async function portalPage(db: PoolClient, context: PortalContext, key: Buffer, language: Language, paging: PortalPaging) {
  const { merchant, customer } = context;
  const en = language === 'en';
  const money = (cents: number) => (cents / 100).toLocaleString(language, { style: 'currency', currency: 'BRL' });
  const day = (date: Date) => date.toLocaleDateString(language, { timeZone: 'UTC' });
  const { rows: [person] } = await db.query<{ name: string }>('SELECT name FROM customers WHERE merchant_id = $1 AND id = $2', [merchant, customer]);
  if (!person) return;
  const charges = await listPortalCharges(db, merchant, customer, paging.charges);
  const subscriptions = await listPortalSubscriptions(db, merchant, customer, paging.subscriptions);
  const payments = portalItems(charges.rows, paging.charges);
  const subscriptionsPage = portalItems(subscriptions.rows, paging.subscriptions);
  const brand = await readBranding(db, merchant);
  const pager = (list: PortalList, items: CursorRow[], more: boolean) => {
    const current = paging[list];
    const offset = 'page' in current ? current.page : undefined;
    const direction = 'position' in current ? current.direction : undefined;
    const seek = (direction: Direction, row: CursorRow) =>
      ({ direction, token: encodeListCursor(key, scope(context, list, direction), row) });
    const query = (start: { page?: number } | PortalSeek) =>
      `?${escapeHtml(portalPagingQuery(language, { ...paging, [list]: start }).toString())}#${list}`;
    const first = items[0];
    const last = items.at(-1);
    const previous = offset !== undefined ? (offset > 0 ? query({ page: offset - 1 }) : '')
      : direction === 'after' || (direction === 'before' && more) ? query(first ? seek('before', first) : {}) : '';
    const next = offset !== undefined ? (offset < 9999 && more ? query({ page: offset + 1 }) : '')
      : last && (direction === 'before' || more) ? query(seek('after', last)) : '';
    const label = list === 'charges' ? (en ? 'Payment pages' : 'Páginas de cobranças') : (en ? 'Subscription pages' : 'Páginas de assinaturas');
    return previous || next ? `<nav class="actions" aria-label="${label}">
      ${previous ? `<a href="${previous}">${en ? 'Previous' : 'Anterior'}</a>` : ''}
      ${next ? `<a href="${next}">${en ? 'Next' : 'Próxima'}</a>` : ''}</nav>` : '';
  };
  const statuses: Record<string, string> = en ? { processing: 'Processing', pending: 'Pending', approved: 'Approved', declined: 'Declined',
    requires_review: 'Under review', expired: 'Expired', partially_refunded: 'Partially refunded', refunded: 'Refunded', unknown: 'Unknown',
    active: 'Active', past_due: 'Past due', canceled: 'Canceled' }
    : { processing: 'Em processamento', pending: 'Pendente', approved: 'Aprovada', declined: 'Recusada',
    requires_review: 'Em análise', expired: 'Vencida',
    partially_refunded: 'Parcialmente reembolsada', refunded: 'Reembolsada', unknown: 'Sem confirmação', active: 'Ativa', past_due: 'Em atraso', canceled: 'Cancelada' };
  const billing = subscriptionsPage.map((row) => `<li><div><strong>${escapeHtml(row.name)}</strong>
      <small>${statuses[row.status]}${row.cancel_at_period_end && row.status !== 'canceled' ? en ? ' · Cancellation scheduled' : ' · Cancelamento agendado' : ''}</small></div>
      ${row.status !== 'canceled' && !row.cancel_at_period_end ? `<form method="post"><button class="secondary" name="subscription_id"
        value="${row.id}">${en ? 'Cancel at the end of the period' : 'Cancelar ao fim do período'}</button></form>` : ''}</li>`).join('');
  const history = payments.map((row) => `<li><div><strong>${money(row.amount_cents)}</strong>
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
    ${pager('charges', payments, charges.rows.length > pageSize)}</section></main></body></html>`;
}
