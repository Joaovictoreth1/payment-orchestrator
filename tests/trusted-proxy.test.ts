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

test('IPv4-mapped proxy CIDRs match only their IPv4 subnet', () => {
  const trust = parseTrustProxy('::ffff:10.10.0.0/120');
  assert.equal(clientIp('::ffff:10.10.0.2', '198.51.100.5, 10.10.0.3', trust), '198.51.100.5');
  assert.equal(clientIp('10.10.0.2', '198.51.100.5', trust), '198.51.100.5');
  assert.equal(clientIp('::ffff:10.10.1.2', '198.51.100.5', trust), '::ffff:10.10.1.2');
  assert.equal(clientIp('fd01::2', '198.51.100.5', trust), 'fd01::2');
  assert.equal(clientIp('::ffff:10.10.0.2', '198.51.100.5', parseTrustProxy('::ffff:0.0.0.0/96')), '::ffff:10.10.0.2');
});

test('the narrowest mapped proxy CIDR matches the same single host in both address forms', () => {
  const trust = parseTrustProxy('::ffff:192.0.2.10/128');
  assert.equal(trust?.('192.0.2.10'), true);
  assert.equal(trust?.('::ffff:192.0.2.10'), true);
  assert.equal(trust?.('192.0.2.11'), false);
  assert.equal(trust?.('::ffff:192.0.2.11'), false);
});
