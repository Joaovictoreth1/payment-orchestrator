import assert from 'node:assert/strict';
import type { ServerResponse } from 'node:http';
import { test } from 'node:test';
import { limiter } from '../backend/rate-limit.ts';

test('a full rate-limit map does not reject every previously unseen key', () => {
  const check = limiter(2);
  const headers = new Map();
  const res = { setHeader: headers.set.bind(headers) } as unknown as ServerResponse;
  assert.equal(check('known', res), true);
  assert.equal(check('known', res), true);
  for (let index = 1; index < 20_000; index++) assert.equal(check('client:' + index, res), true);
  assert.equal(check('known', res), false);
  headers.clear();

  assert.equal(check('new', res), true);
  assert.equal(check('new', res), true);
  assert.equal(check('new', res), false);
  assert.match(headers.get('RateLimit'), /r=0/);
  assert(headers.get('Retry-After') > 0);
  assert.equal(check('known', res), false);
});
