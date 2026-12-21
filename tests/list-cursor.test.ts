import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { decodeListCursor, encodeListCursor } from '../backend/list-cursor.ts';

test('listing cursors preserve microseconds and both primary key formats', () => {
  const key = randomBytes(32);
  const timestamp = '2026-01-02T03:04:05.123456Z';
  for (const [scope, id] of [
    ['balance-entries:merchant', '1'],
    ['balance-entries:merchant', '9223372036854775807'],
    ['disputes:merchant', 'e0fcabb5-09b3-45c6-a2a2-302e2532fa8c'],
  ]) {
    const cursor = encodeListCursor(key, scope, { cursor_timestamp: timestamp, id });
    assert.deepEqual(decodeListCursor(key, scope, cursor), { timestamp, id });
    assert.equal(decodeListCursor(key, scope + '-other', cursor), undefined);
    assert.equal(decodeListCursor(key, scope, cursor.replace(/^v1/, 'v2')), undefined);
  }
});
