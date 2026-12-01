import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { migrate, openDatabase } from '../backend/db.ts';
import { sandbox } from '../backend/providers.ts';
import { limiter } from '../backend/rate-limit.ts';
import { createSaasServer } from '../backend/saas.ts';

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

const connection = process.env.TEST_DATABASE_URL;
test('PostgreSQL rate limiting shares one atomic quota across two servers', { skip: !connection }, async (t) => {
  const schema = 'shared_limit_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const pools = [openDatabase(url.href), openDatabase(url.href)];
  const encryptionKey = randomBytes(32);
  const baseUrl = 'http://127.0.0.1';
  const servers = pools.map((db) => createSaasServer({ db, baseUrl, encryptionKey, rateLimitStore: 'postgres',
    providers: { sandbox: sandbox(baseUrl, encryptionKey) }, dashboardDir: '' }));
  t.after(async () => {
    for (const server of servers) server.close();
    await Promise.all(pools.map((db) => db.end()));
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(pools[0]);
  const origins = await Promise.all(servers.map(async (server) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    return baseUrl + ':' + address.port;
  }));
  const { rows: [{ ms }] } = await pools[0].query<{ ms: number }>(
    'SELECT (60000 - mod(floor(extract(epoch FROM clock_timestamp()) * 1000), 60000))::int AS ms');
  if (ms < 1000) await setTimeout(ms + 10);
  const responses = await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(origins[i % 2] + '/portal/invalid')));
  assert.equal(responses.filter((response) => response.status === 404).length, 30);
  const blocked = responses.filter((response) => response.status === 429);
  assert.equal(blocked.length, 10);
  assert(blocked.every((response) => Number(response.headers.get('Retry-After')) > 0));
  await Promise.all(responses.map((response) => response.arrayBuffer()));
});
