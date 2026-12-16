import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg, { type Pool } from 'pg';
import { transaction } from '../backend/db.ts';

function mockPool(failures: Record<string, Error>) {
  const statements: string[] = [];
  const releases: (boolean | undefined)[] = [];
  const pool = {
    async connect() {
      return {
        async query(sql: string) {
          statements.push(sql);
          if (failures[sql]) throw failures[sql];
        },
        release(discard?: boolean) { releases.push(discard); },
      };
    },
  } as unknown as Pool;
  return { pool, statements, releases };
}

test('transaction preserves the operation error and discards a client when rollback fails', async () => {
  const original = new Error('operation failed');
  const { pool, statements, releases } = mockPool({ ROLLBACK: new Error('connection lost') });
  await assert.rejects(transaction(pool, async () => { throw original; }), (error) => error === original);
  assert.deepEqual(statements, ['BEGIN', 'ROLLBACK']);
  assert.deepEqual(releases, [true]);
});

test('transaction discards a client if BEGIN fails without running the operation', async () => {
  const original = new Error('BEGIN failed');
  const { pool, statements, releases } = mockPool({ BEGIN: original });
  await assert.rejects(transaction(pool, async () => assert.fail('operation started')), (error) => error === original);
  assert.deepEqual(statements, ['BEGIN']);
  assert.deepEqual(releases, [true]);
});

test('transaction rolls back an unsuccessful commit and returns the original error', async () => {
  const original = new Error('COMMIT failed');
  const { pool, statements, releases } = mockPool({ COMMIT: original });
  await assert.rejects(transaction(pool, async () => 42), (error) => error === original);
  assert.deepEqual(statements, ['BEGIN', 'COMMIT', 'ROLLBACK']);
  assert.notEqual(releases[0], true);
  assert.equal(releases.length, 1);
});

const connectionString = process.env.TEST_DATABASE_URL;
test('transaction rolls back writes and returns a usable client to PostgreSQL pool', { skip: !connectionString }, async (t) => {
  const pool = new pg.Pool({ connectionString, max: 1 });
  t.after(() => pool.end());
  await pool.query('CREATE TEMP TABLE transaction_test (id integer PRIMARY KEY)');
  const original = new Error('abort write');
  await assert.rejects(transaction(pool, async (client) => {
    await client.query('INSERT INTO transaction_test VALUES (1)');
    throw original;
  }), (error) => error === original);
  assert.equal((await pool.query('SELECT id FROM transaction_test')).rowCount, 0);
  await transaction(pool, async (client) => client.query('INSERT INTO transaction_test VALUES (2)'));
  assert.deepEqual((await pool.query('SELECT id FROM transaction_test')).rows, [{ id: 2 }]);
});
