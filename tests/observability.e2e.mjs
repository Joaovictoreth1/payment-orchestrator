import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('dashboard shows team changes and API key usage counts', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`analytics-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await page.getByRole('button', { name: '+ Invite member' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Email', { exact: true }).fill(`invite-${randomUUID()}@example.test`);
  await dialog.getByRole('button', { name: 'Create invitation' }).click();
  await expect(dialog.getByRole('button', { name: 'Create invitation' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Team activity', exact: true }).click();
  await expect(page.getByText('Invitation created', { exact: true })).toBeVisible();
  const merchant = await (await page.request.get('/dashboard/v1/me')).json();
  const created = await page.request.post('/dashboard/v1/api-keys', {
    headers: { 'X-Merchant-Id': merchant.id }, data: { name: 'Analytics test' },
  });
  expect(created.status()).toBe(201);
  const { id, key } = await created.json();
  expect((await page.request.get('/api/v1/customers', { headers: { Authorization: `Bearer ${key}` } })).status()).toBe(200);
  await expect.poll(async () => {
    const { days } = await (await page.request.get(`/dashboard/v1/api-keys/${id}/usage`)).json();
    return days.at(-1).requests;
  }).toBe(1);
  await page.getByRole('button', { name: 'API keys', exact: true }).click();
  await page.getByRole('button', { name: 'View key usage', exact: true }).click();
  await expect(dialog.getByRole('img', { name: 'Daily API requests and errors' })).toBeVisible();
  await dialog.getByText('View usage counts').click();
  await expect(dialog.getByRole('row').nth(1).getByRole('cell').first()).toHaveText('1');
});

test('dashboard correlates authenticated API requests and resends a webhook from the event explorer', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`logs-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  const merchant = await (await page.request.get('/dashboard/v1/me')).json();
  const headers = { 'X-Merchant-Id': merchant.id };
  const keyResponse = await page.request.post('/dashboard/v1/api-keys', { headers, data: { name: 'Logs test' } });
  expect(keyResponse.status()).toBe(201);
  const { key } = await keyResponse.json();
  const endpointResponse = await page.request.post('/dashboard/v1/webhook-endpoints', {
    headers, data: { url: 'https://example.test/events' },
  });
  expect(endpointResponse.status()).toBe(201);
  const response = await page.request.post('/api/v1/catalog-products', {
    headers: { Authorization: `Bearer ${key}`, 'Idempotency-Key': randomUUID() },
    data: { name: 'Event explorer test' },
  });
  expect(response.status()).toBe(201);
  await expect.poll(async () => {
    const list = await (await page.request.get('/dashboard/v1/api-request-logs')).json();
    return list.items.some(({ id }) => id === response.headers()['x-request-id']);
  }).toBe(true);
  await page.getByRole('button', { name: 'API request log', exact: true }).click();
  await expect(page.getByText('POST /api/v1/catalog-products', { exact: true })).toBeVisible();
  await expect(page.getByText('HTTP 201', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Event explorer', exact: true }).click();
  await page.getByRole('combobox', { name: 'Event type', exact: true }).selectOption('catalog.product.created');
  await page.getByRole('button', { name: 'View payload', exact: true }).click();
  await expect(page.getByRole('dialog').locator('pre')).toContainText('Event explorer test');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Resend', exact: true }).click();
  await expect(page.getByText('Retry scheduled. The original record was preserved.', { exact: true })).toBeVisible();
});
