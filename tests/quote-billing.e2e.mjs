import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('dashboard applies a customer credit to a sandbox quote', async ({ page }) => {
  const email = `quote-${randomUUID()}@example.test`;
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  await page.getByRole('button', { name: 'New customer' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Quote customer');
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByRole('button', { name: 'Add customer' }).click();
  await expect(dialog.getByRole('heading', { name: 'Quote customer' })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Quotes and credits' }).click();
  for (const [label, description] of [['Issue credit note', 'Courtesy credit'], ['Create quote', 'Consulting']]) {
    const button = page.getByRole('button', { name: label, exact: true });
    const form = page.locator('form').filter({ has: button });
    await form.getByLabel('Description').fill(description);
    await form.getByLabel('Amount in BRL cents').fill('1200');
    await button.click();
    await expect(page.getByText(description, { exact: true })).toBeVisible();
  }
  await page.getByRole('button', { name: 'Convert quote' }).click();
  await expect(page.getByText(/Applied credit: R\$12\.00/)).toBeVisible();
  await expect(page.getByText(/Remaining credit: R\$0\.00/)).toBeVisible();
  await expect(page.getByText(/Invoice number: \d+/)).toBeVisible();

  const credit = page.locator('form').filter({ has: page.getByRole('button', { name: 'Issue credit note' }) });
  await credit.getByLabel('Description').fill('Standalone credit');
  await credit.getByLabel('Amount in BRL cents').fill('200');
  await credit.getByRole('button').click();
  await expect(page.getByText('Standalone credit', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Payments', exact: true }).click();
  await page.getByRole('button', { name: '+ New payment', exact: true }).click();
  await dialog.getByLabel('Amount in Brazilian reais').fill('10,00');
  await dialog.getByRole('combobox', { name: 'Customer (optional)' }).selectOption({ label: `Quote customer · ${email}` });
  await dialog.getByRole('checkbox', { name: 'Apply available customer credit' }).check();
  await dialog.getByRole('button', { name: 'Create in sandbox' }).click();
  await expect(dialog.getByText('Applied credit', { exact: true })).toBeVisible();
  await expect(dialog).toContainText('R$8.00');
});
