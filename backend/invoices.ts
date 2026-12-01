import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';

type Invoice = { number: string; charge_id: string; amount_cents: number; issued_at: Date };
const sign = (key: Buffer, value: string) => createHmac('sha256', key).update('invoice:v1:' + value).digest('base64url');

export function invoiceLink(baseUrl: string, key: Buffer, charge: string, now = Date.now()) {
  const value = `${charge}.${Math.floor(now / 1000) + 30 * 86400}`;
  return new URL(`/invoice/${value}.${sign(key, value)}`, baseUrl).href;
}

export function verifyInvoiceLink(key: Buffer, token: string, now = Date.now()) {
  const parts = /^([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.(\d{10})\.([\w-]{43})$/.exec(token);
  if (!parts) return;
  const [, charge, expires, mac] = parts;
  if (Number(expires) * 1000 <= now || !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(key, `${charge}.${expires}`)))) return;
  return charge;
}

export async function findInvoice(db: Pool, charge: string, merchant?: string) {
  const { rows } = await db.query<Invoice>(`SELECT number, charge_id, amount_cents, issued_at FROM invoices
    WHERE charge_id = $1 AND ($2::uuid IS NULL OR merchant_id = $2)`, [charge, merchant ?? null]);
  return rows[0];
}

export function invoicePdf(invoice: Invoice) {
  const lines = ['ORQUESTRADOR - SANDBOX', `Fatura de teste #${invoice.number}`, `Cobranca: ${invoice.charge_id}`,
    `Emissao UTC: ${invoice.issued_at.toISOString().slice(0, 10)}`, `Valor: BRL ${(invoice.amount_cents / 100).toFixed(2)}`,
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
