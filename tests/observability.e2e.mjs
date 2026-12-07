import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('dashboard filters webhook events and rotates the signing secret', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`webhook-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Webhooks', exact: true }).click();
  await page.getByRole('button', { name: '+ New endpoint', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('HTTPS endpoint URL').fill('https://example.test/events');
  await dialog.getByRole('button', { name: 'Create endpoint' }).click();
  await expect(dialog.locator('code.secret')).toBeVisible();
  const original = await dialog.locator('code.secret').textContent();
  await page.keyboard.press('Escape');
  const settings = page.getByRole('button', { name: 'Webhook settings' });
  await settings.click();
  await dialog.getByLabel('Event types', { exact: false }).fill('charge.created');
  await dialog.getByRole('button', { name: 'Save event filters' }).click();
  await expect(page.getByText('charge.created', { exact: true })).toBeVisible();
  await settings.click();
  await expect(dialog.getByLabel('Consecutive failure limit')).toHaveValue('10');
  await dialog.getByLabel('Consecutive failure limit').fill('3');
  await dialog.getByRole('button', { name: 'Save failure limit' }).click();
  await expect(page.getByText('Consecutive failures: 0 / 3')).toBeVisible();
  await settings.click();
  await dialog.getByRole('button', { name: 'Rotate signing secret' }).click();
  await expect(dialog.locator('code.secret')).toHaveText(/^whsec_/);
  expect(await dialog.locator('code.secret').textContent()).not.toBe(original);
  await page.keyboard.press('Escape');
  await expect(page.getByText(/Previous secret valid until:/)).toBeVisible();
  await page.getByRole('button', { name: 'Test webhook' }).click();
  await dialog.getByLabel('Sample event type').fill('custom.sandbox_sample');
  await page.route('**/webhook-endpoints/*/test', async (route) => {
    expect(route.request().postDataJSON()).toEqual({ event_type: 'custom.sandbox_sample' });
    expect(route.request().headers()['idempotency-key']).toBeTruthy();
    await route.fulfill({ json: { id: randomUUID(), status: 418, body: '<b>sample preview</b>', truncated: true } });
  });
  await dialog.getByRole('button', { name: 'Send sample event' }).click();
  await expect(dialog.getByText('HTTP 418')).toBeVisible();
  await expect(dialog.locator('pre')).toHaveText('<b>sample preview</b>');
  await expect(dialog.getByText('Response preview truncated.')).toBeVisible();
  await page.keyboard.press('Escape');
  let autoDisabled = true;
  await page.route('**/dashboard/v1/webhook-endpoints', async (route) => {
    const response = await route.fetch();
    const [endpoint] = await response.json();
    await route.fulfill({ response, json: autoDisabled
      ? [{ ...endpoint, auto_disabled: true, disabled_at: new Date().toISOString(), consecutive_failures: 3 }]
      : [endpoint] });
  });
  await page.route('**/dashboard/v1/webhook-endpoints/*/re-enable', async (route) => {
    expect(route.request().method()).toBe('POST');
    autoDisabled = false;
    await route.fulfill({ json: {} });
  });
  await page.route('**/dashboard/v1/notifications?*', async (route) => {
    await route.fulfill({ json: { items: [{ id: randomUUID(), event_type: 'webhook.auto_disabled', target_id: randomUUID(),
      created_at: new Date().toISOString(), read_at: null }], next_offset: null } });
  });
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(page.getByText('Webhook endpoint automatically disabled')).toBeVisible();
  await page.getByRole('button', { name: 'View webhook endpoints' }).click();
  await expect(page.getByText('Automatically disabled', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Re-enable endpoint' }).click();
  await expect(page.getByText('Webhook endpoint re-enabled.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Re-enable endpoint' })).toHaveCount(0);
});

test('dashboard shows team changes and API key usage counts', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`analytics-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Team', exact: true }).click();
  await page.getByRole('button', { name: 'New custom role' }).click();
  const roleDialog = page.getByRole('dialog');
  await roleDialog.getByLabel('Name').fill('Catalog operator');
  await roleDialog.getByRole('checkbox', { name: 'Manage catalog products and prices' }).check();
  await roleDialog.getByRole('button', { name: 'Save role' }).click();
  await expect(page.getByText('Catalog operator', { exact: true })).toBeVisible();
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
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Edit IP allowlist' }).click();
  await dialog.getByLabel('IP allowlist (CIDR)').fill('192.0.2.0/24\n2001:db8::/32');
  await dialog.getByRole('button', { name: 'Save IP allowlist' }).click();
  await expect(page.getByText('API key allowlist saved.')).toBeVisible();
  await expect(page.getByText(/192\.0\.2\.0\/24.*2001:db8::\/32/)).toBeVisible();
  expect((await page.request.get('/api/v1/customers', { headers: { Authorization: `Bearer ${key}` } })).status()).toBe(403);
});

test('dashboard correlates authenticated API requests and resends a webhook from the event explorer', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`logs-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Overview', exact: true })).toBeVisible();
  await page.getByLabel('KPI start date').fill('2024-04-01');
  await page.getByLabel('KPI end date').fill('2024-04-07');
  await page.getByRole('button', { name: 'Compare periods' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Current period:' })).toHaveText(
    'Current period: 2024-04-01 – 2024-04-07 · Previous period: 2024-03-25 – 2024-03-31');
  await expect(page.getByRole('heading', { name: 'Approved volume' }).locator('..')).toContainText('Previous: BRL 0.00');
  await page.getByRole('button', { name: 'Reset to last 30 days' }).click();
  await expect(page.getByLabel('KPI start date')).not.toHaveValue('2024-04-01');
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
