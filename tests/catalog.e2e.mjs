import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('dashboard creates a catalog product, prices it in USD, and archives it', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`catalog-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Catalog', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Catalog', exact: true })).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill('Canvas Tote');
  await page.getByRole('button', { name: 'Add product' }).click();
  await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption({ label: 'Canvas Tote' });
  await page.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('USD');
  await page.getByLabel('Amount in minor units').fill('1299');
  await page.getByRole('button', { name: 'Add price' }).click();
  await expect(page.getByText('$12.99', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Archive product' }).click();
  await expect(page.getByText('Archived with product', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add price' })).toHaveCount(0);
});
