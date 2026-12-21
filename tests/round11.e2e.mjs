import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test('a dashboard tab cannot mix customer data after another tab switches merchants', async ({ page, request, context }) => {
  const password = 'sandbox-password-123';
  const signup = (email) => ({ data: { email, password } });
  const guest = `guest-${randomUUID()}@example.test`;
  const owner = await request.post('/dashboard/v1/signup', signup(`owner-${randomUUID()}@example.test`));
  expect(owner.status()).toBe(201);
  const { id: ownerId } = await owner.json();
  const invite = await request.post('/dashboard/v1/invites', {
    headers: { 'X-Merchant-Id': ownerId }, data: { email: guest, role: 'viewer' },
  });
  expect(invite.status()).toBe(201);
  const { url } = await invite.json();
  const guestSignup = await page.request.post('/dashboard/v1/signup', signup(guest));
  expect(guestSignup.status()).toBe(201);
  const { id: guestId } = await guestSignup.json();
  const name = `Customer of ${guestId}`;
  const customer = await page.request.post('/dashboard/v1/customers', {
    headers: { 'X-Merchant-Id': guestId }, data: { name, email: guest },
  });
  expect(customer.status()).toBe(201);
  const accepted = await page.request.post('/dashboard/v1/accept-invite', {
    data: { token: new URL(url).hash.slice('#invite='.length) },
  });
  expect(accepted.status()).toBe(200);
  await page.goto('/app?lang=en');
  const selector = (tab) => tab.getByRole('combobox', { name: 'Merchant', exact: true });
  await expect(selector(page)).toHaveValue(ownerId);
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  const other = await context.newPage();
  await other.goto('/app?lang=en');
  await selector(other).selectOption(guestId);
  await expect(selector(other)).toHaveValue(guestId);
  await other.getByRole('button', { name: 'Customers', exact: true }).click();
  await expect(other.getByText(name, { exact: true })).toBeVisible();
  await expect(selector(page)).toHaveValue(ownerId);
  await page.getByRole('button', { name: /Refresh/ }).click();
  await expect(page.getByRole('alert')).toContainText('Merchant context changed; reload the dashboard');
  await expect(page.getByText(name, { exact: true })).toHaveCount(0);
});

test('English dashboard submits a charge after formatting the amount on blur', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`amount-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Payments', exact: true }).click();
  await page.getByRole('button', { name: '+ New payment', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const amount = dialog.getByLabel('Amount in Brazilian reais');
  await amount.fill('25,90');
  await amount.press('Tab');
  await expect(amount).toHaveValue(/R\$\s*25,90/);
  await dialog.getByRole('button', { name: 'Create in sandbox' }).click();
  await expect(page.getByText('Sandbox operation created.', { exact: true })).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('R$25.90');
});

test('English dashboard search, customer portal revocation and report schedule', async ({ page, request }) => {
  const capture = async (name) => {
    if (process.env.ROUND11_SCREENSHOTS) await page.screenshot({ path: join(process.env.ROUND11_SCREENSHOTS, `round11-${name}.png`) });
  };
  const email = `round11-${randomUUID()}@example.test`;
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  await page.getByRole('button', { name: 'New customer' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Round Eleven');
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByRole('button', { name: 'Add customer' }).click();
  await expect(dialog.getByRole('heading', { name: 'Round Eleven' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Round Eleven', { exact: true })).toBeVisible();

  await page.keyboard.press('Control+k');
  await expect(dialog).toHaveAccessibleName('Search dashboard');
  const search = dialog.getByRole('searchbox');
  await expect(search).toBeFocused();
  await search.fill(email);
  const hit = dialog.getByRole('button', { name: /Round Eleven/ });
  await expect(hit).toBeVisible();
  await capture('search');
  await search.press('Enter');
  await expect(dialog.getByRole('heading', { name: 'Round Eleven' })).toBeVisible();
  const create = dialog.getByRole('button', { name: 'Create portal link' });
  const open = dialog.getByRole('link', { name: 'Open portal' });
  await create.click();
  await expect(open).toHaveCount(1);
  const url = await open.getAttribute('href');
  await create.click();
  await expect(open).toHaveCount(2);
  const links = await open.evaluateAll((anchors) => anchors.map((anchor) => anchor.href));
  const second = links.find((link) => link !== url);
  expect(second).toBeTruthy();
  await capture('portal-links');
  await dialog.getByRole('button', { name: 'Revoke link' }).nth(links.indexOf(url)).click();
  await expect(open).toHaveCount(1);
  expect((await request.get(url)).status()).toBe(404);
  expect((await request.get(second)).status()).toBe(200);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.getByRole('button', { name: 'Balance and statement' }).click();
  const cadence = page.getByLabel('Frequency');
  await cadence.selectOption('weekly');
  await page.getByRole('button', { name: 'Save schedule' }).click();
  await expect(page.getByText('Schedule saved.')).toBeVisible();
  await expect(page.getByText(/Next report:/)).toBeVisible();
  await capture('reports-en');
  await page.reload();
  await expect(cadence).toHaveValue('weekly');
});
