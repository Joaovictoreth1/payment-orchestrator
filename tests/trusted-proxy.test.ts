import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientIp, parseTrustProxy } from '../backend/trusted-proxy.ts';

test('only explicitly trusted peers and proxy hops influence the rate-limit IP', () => {
  const trust = parseTrustProxy('10.10.0.0/24, fd01::/64');
  assert.equal(clientIp('10.10.0.2', '198.51.100.5'), '10.10.0.2');
  assert.equal(clientIp('192.0.2.5', '198.51.100.5', trust), '192.0.2.5');
  assert.equal(clientIp('::ffff:10.10.0.2', '198.51.100.5, 203.0.113.3, fd01::1', trust), '203.0.113.3');
  assert.equal(clientIp('10.10.0.2', 'invalid, fd01::1', trust), '10.10.0.2');
  assert.throws(() => parseTrustProxy('0.0.0.0/0'), /TRUST_PROXY/);
});
