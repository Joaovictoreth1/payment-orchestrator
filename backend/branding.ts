import type { Pool, PoolClient } from 'pg';
import { transaction } from './db.ts';
import { audit, type Actor } from './teams.ts';

type Branding = { display_name: string; logo_url: string | null; color: string };
export const defaultBranding: Branding = { display_name: 'Orquestrador', logo_url: null, color: '#1749a6' };
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

export function validateBranding(input: Record<string, unknown>) {
  const { display_name: name, logo_url: logo, color } = input;
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || /[\p{Cc}]/u.test(name)
    || typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) return;
  let logoUrl = null;
  if (logo !== null && logo !== undefined && logo !== '') {
    if (typeof logo !== 'string' || logo.length > 500 || !/^https:\/\//i.test(logo)) return;
    try {
      const url = new URL(logo);
      if (url.protocol !== 'https:' || url.username || url.password) return;
      logoUrl = url.href;
    } catch { return; }
  }
  return { display_name: name.trim(), logo_url: logoUrl, color: color.toLowerCase() };
}

export function readableBrandText(color: string) {
  const linear = (part: string) => {
    const srgb = parseInt(part, 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const luma = 0.2126 * linear(color.slice(1, 3)) + 0.7152 * linear(color.slice(3, 5)) + 0.0722 * linear(color.slice(5, 7));
  return (luma + 0.05) / 0.05 >= 1.05 / (luma + 0.05) ? '#000' : '#fff';
}

export async function readBranding(db: Pool | PoolClient, merchant: string) {
  const { rows } = await db.query<Branding>('SELECT display_name, logo_url, color FROM merchant_branding WHERE merchant_id = $1', [merchant]);
  return rows[0] ?? defaultBranding;
}

export async function saveBranding(db: Pool, merchant: string, actor: Actor, branding: Branding) {
  return transaction(db, async (client) => {
    const member = await client.query("SELECT 1 FROM merchant_members WHERE merchant_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE", [merchant, actor.id]);
    if (!member.rowCount) return;
    await client.query(`INSERT INTO merchant_branding (merchant_id, display_name, logo_url, color) VALUES ($1, $2, $3, $4)
      ON CONFLICT (merchant_id) DO UPDATE SET display_name = $2, logo_url = $3, color = $4`,
    [merchant, branding.display_name, branding.logo_url, branding.color]);
    await audit(client, merchant, actor, 'branding.updated', merchant);
    return branding;
  });
}

export function brandStyles(brand: Branding) {
  return `<link rel="stylesheet" href="/assets/checkout-brand/${brand.color.slice(1)}.css">`;
}

export function brandBadge(brand: Branding) {
  const logo = brand.logo_url ? `<img src="${escapeHtml(brand.logo_url)}" width="48" height="48" alt="" referrerpolicy="no-referrer">` : '';
  return `<p class="checkout-brand">${logo}<strong>${escapeHtml(brand.display_name)}</strong></p>`;
}
