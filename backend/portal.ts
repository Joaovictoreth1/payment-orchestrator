import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { brandBadge, brandStyles, escapeHtml, readBranding } from './branding.ts';

const uuid = '[a-f0-9-]{36}';
const capability = new RegExp(`^(${uuid})\\.(${uuid})\\.(\\d{10})\\.([\\w-]{43})$`);
const signature = (key: Buffer, value: string) => createHmac('sha256', key).update('customer-portal:v1:' + value).digest('base64url');
const money = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const day = (date: Date) => date.toLocaleDateString('pt-BR', { timeZone: 'UTC' });

export function createPortalLink(baseUrl: string, key: Buffer, merchant: string, customer: string, now = Date.now()) {
  const expiry = Math.floor(now / 1000) + 60 * 60;
  const value = `${merchant}.${customer}.${expiry}`;
  return { url: new URL(`/portal/${value}.${signature(key, value)}`, baseUrl).href, expires_at: new Date(expiry * 1000) };
}

export function verifyPortal(key: Buffer, token: string, now = Date.now()) {
  const parts = capability.exec(token);
  if (!parts) return;
  const [, merchant, customer, expiry, mac] = parts;
  if (Number(expiry) * 1000 <= now || !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(key, `${merchant}.${customer}.${expiry}`)))) return;
  return { merchant, customer };
}

export async function portalPage(db: Pool, merchant: string, customer: string) {
  const { rows: [person] } = await db.query<{ name: string }>('SELECT name FROM customers WHERE merchant_id = $1 AND id = $2', [merchant, customer]);
  if (!person) return;
  const [charges, subscriptions, brand] = await Promise.all([
    db.query<{ amount_cents: number; status: string; created_at: Date }>(`
      SELECT amount_cents, status, created_at FROM charges WHERE merchant_id = $1 AND customer_id = $2
      ORDER BY created_at DESC, id DESC LIMIT 100`, [merchant, customer]),
    db.query<{ id: string; name: string; status: string; cancel_at_period_end: boolean }>(`
      SELECT s.id, p.name, s.status, s.cancel_at_period_end FROM subscriptions s JOIN plans p ON p.merchant_id = s.merchant_id AND p.id = s.plan_id
      WHERE s.merchant_id = $1 AND s.customer_id = $2 ORDER BY s.created_at DESC, s.id DESC LIMIT 100`, [merchant, customer]),
    readBranding(db, merchant),
  ]);
  const statuses: Record<string, string> = { processing: 'Em processamento', pending: 'Pendente', approved: 'Aprovada', declined: 'Recusada',
    requires_review: 'Em análise', expired: 'Vencida',
    partially_refunded: 'Parcialmente reembolsada', refunded: 'Reembolsada', unknown: 'Sem confirmação', active: 'Ativa', past_due: 'Em atraso', canceled: 'Cancelada' };
  const billing = subscriptions.rows.map((row) => `<li><div><strong>${escapeHtml(row.name)}</strong>
      <small>${statuses[row.status]}${row.cancel_at_period_end && row.status !== 'canceled' ? ' · Cancelamento agendado' : ''}</small></div>
      ${row.status !== 'canceled' && !row.cancel_at_period_end ? `<form method="post"><button class="secondary" name="subscription_id"
        value="${row.id}">Cancelar ao fim do período</button></form>` : ''}</li>`).join('');
  const history = charges.rows.map((row) => `<li><div><strong>${money(row.amount_cents)}</strong>
    <small>${day(row.created_at)}</small></div><span class="pill">${statuses[row.status]}</span></li>`).join('');
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow">
    <title>Portal do cliente · Orquestrador</title><link rel="stylesheet" href="/assets/dashboard.css">${brandStyles(brand)}</head>
    <body><main class="saas-shell stack"><section class="panel stack">${brandBadge(brand)}
    <h1>Portal do cliente</h1><p>Olá, ${escapeHtml(person.name)}. Este ambiente não movimenta dinheiro real.</p></section>
    <section class="panel records"><h2>Assinaturas</h2><ul class="integration-list">${billing || '<li>Nenhuma assinatura.</li>'}</ul></section>
    <section class="panel records"><h2>Cobranças recentes</h2><ul class="integration-list">${history || '<li>Nenhuma cobrança.</li>'}</ul>
    <p class="muted">São exibidos até 100 itens em cada lista.</p></section></main></body></html>`;
}
