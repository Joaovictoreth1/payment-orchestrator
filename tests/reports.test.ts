import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { signup } from '../backend/auth.ts';
import { migrate, openDatabase } from '../backend/db.ts';
import { sendMailOne } from '../backend/email.ts';
import { queueScheduledReport, reportSettings, saveReportSettings } from '../backend/reports.ts';

const connection = process.env.TEST_DATABASE_URL;
test('scheduled reports queue one tenant-scoped statement and revenue summary per UTC period', { skip: !connection }, async (t) => {
  const schema = 'reports_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(connection!);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(connection!);
  url.searchParams.set('options', `-c search_path=${schema}`);
  const db = openDatabase(url.href);
  t.after(async () => {
    await db.end();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); } finally { await admin.end(); }
  });
  await migrate(db);
  const email = 'reports@example.test';
  const merchant = (await signup(db, email, 'sandbox-password-123'))!;
  const other = (await signup(db, 'other@example.test', 'sandbox-password-123'))!;
  const actor = { kind: 'user' as const, id: merchant, ip: null };
  assert.equal(await saveReportSettings(db, other, actor, 'weekly'), false);
  assert.equal(await saveReportSettings(db, merchant, actor, 'monthly'), true);
  const schedule = await reportSettings(db, merchant);
  assert.equal(schedule.cadence, 'monthly');
  assert.ok(schedule.next_at);
  assert.equal(schedule.next_at.getUTCDate(), 1);
  assert.equal(schedule.next_at.getUTCHours(), 0);
  const key = randomBytes(32);
  assert.equal(await queueScheduledReport(db, key), false);
  const ends = new Date(schedule.next_at);
  ends.setUTCMonth(ends.getUTCMonth() - 1);
  const starts = new Date(ends);
  starts.setUTCMonth(starts.getUTCMonth() - 1);
  await db.query('UPDATE merchant_reports SET next_at = $2 WHERE merchant_id = $1', [merchant, ends]);
  assert.equal(await saveReportSettings(db, merchant, actor, 'monthly'), true);
  assert.deepEqual((await reportSettings(db, merchant)).next_at, ends);
  const { rows: charges } = await db.query<{ id: string; merchant_id: string }>(`
    INSERT INTO charges (id, merchant_id, method, provider, kind, status, amount_cents)
    VALUES (gen_random_uuid(), $1, 'PIX', 'sandbox', 'charge', 'pending', 1234),
      (gen_random_uuid(), $2, 'CARD', 'sandbox', 'charge', 'pending', 9999)
    RETURNING id, merchant_id`, [merchant, other]);
  for (const row of charges) {
    await db.query(`INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at, created_at)
      VALUES ($1, 'capture', $2, $2, $3, 'sandbox_clearing', $4, $4)`, [row.merchant_id, row.id, row.merchant_id === merchant ? 1234 : 9999, starts]);
  }
  assert.deepEqual((await Promise.all([queueScheduledReport(db, key), queueScheduledReport(db, key)])).sort(), [false, true]);
  assert.deepEqual((await reportSettings(db, merchant)).next_at, schedule.next_at);
  await db.query('UPDATE merchant_reports SET next_at = $2 WHERE merchant_id = $1', [merchant, ends]);
  assert.equal(await queueScheduledReport(db, key), true);
  assert.equal((await db.query('SELECT id FROM email_outbox')).rowCount, 1);
  assert.equal(await sendMailOne(db, key, async ({ to, text }) => {
    assert.equal(to, email);
    assert.match(text, /capture: 1 · 1234/);
    assert.match(text, /PIX: 1234/);
    assert.doesNotMatch(text, /9999/);
  }), 'sent');
  assert.equal(await saveReportSettings(db, merchant, actor, 'weekly'), true);
  const weekly = await reportSettings(db, merchant);
  assert.equal(weekly.cadence, 'weekly');
  assert.equal(weekly.next_at?.getUTCDay(), 1);
  assert.equal(weekly.next_at?.getUTCHours(), 0);
  assert.equal(await saveReportSettings(db, merchant, actor, null), true);
  assert.deepEqual(await reportSettings(db, merchant), { cadence: null, next_at: null });
});
