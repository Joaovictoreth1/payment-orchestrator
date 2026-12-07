import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('customer details save a sandbox card, charge it and revoke it', async ({ page }) => {
  const email = `card-${randomUUID()}@example.test`;
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Customers', exact: true }).click();
  await page.getByRole('button', { name: 'New customer' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Card customer');
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByRole('button', { name: 'Add customer' }).click();
  await dialog.getByRole('button', { name: 'Save test card' }).click();
  await expect(dialog.getByRole('strong').filter({ hasText: 'Visa •••• 4242' })).toBeVisible();
  await dialog.getByLabel('Amount in BRL cents').fill('1200');
  await dialog.getByRole('button', { name: 'Charge saved card' }).click();
  await expect(dialog.getByText(/Sandbox card charge:/)).toContainText('Approved');
  await expect(dialog.getByText('R$12.00 · Payment', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Revoke card' }).click();
  await expect(dialog.getByText('Card revoked', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Charge saved card' })).toHaveCount(0);
});
