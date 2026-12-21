import { createHmac, timingSafeEqual } from 'node:crypto';

export type RecipientPosition = { timestamp: string; id: string };

function signature(key: Buffer, merchant: string, position: string) {
  return createHmac('sha256', key).update(`recipients:v1:${merchant}:${position}`).digest('base64url');
}

export function encodeRecipientCursor(key: Buffer, merchant: string, { timestamp, id }: RecipientPosition) {
  const position = Buffer.from(`${timestamp},${id}`).toString('base64url');
  return `v1.${position}.${signature(key, merchant, position)}`;
}

export function decodeRecipientCursor(key: Buffer, merchant: string, cursor: string): RecipientPosition | undefined {
  const [, position, tag] = /^v1\.([\w-]{86})\.([\w-]{43})$/.exec(cursor) ?? [];
  if (!position || !timingSafeEqual(Buffer.from(tag), Buffer.from(signature(key, merchant, position)))) return;
  const [timestamp, id] = Buffer.from(position, 'base64url').toString().split(',');
  return { timestamp, id };
}
