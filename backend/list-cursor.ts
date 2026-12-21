import { createHmac, timingSafeEqual } from 'node:crypto';

export type ListPosition = { timestamp: string; id: string };
export type CursorRow = { cursor_timestamp: string; id: string };

export function cursorTimestamp(column: string) {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

function signature(key: Buffer, scope: string, position: string) {
  return createHmac('sha256', key).update(`listing:v1:${scope}:${position}`).digest('base64url');
}

export function encodeListCursor(key: Buffer, scope: string, row: CursorRow) {
  const position = Buffer.from(`${row.cursor_timestamp},${row.id}`).toString('base64url');
  return `v1.${position}.${signature(key, scope, position)}`;
}

export function decodeListCursor(key: Buffer, scope: string, cursor: string): ListPosition | undefined {
  const [, position, tag] = /^v1\.([\w-]{39,86})\.([\w-]{43})$/.exec(cursor) ?? [];
  if (!position || !timingSafeEqual(Buffer.from(tag), Buffer.from(signature(key, scope, position)))) return;
  const [timestamp, id] = Buffer.from(position, 'base64url').toString().split(',');
  return { timestamp, id };
}
