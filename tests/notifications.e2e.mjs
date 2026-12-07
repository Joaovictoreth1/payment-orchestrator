import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('dashboard marks an alert read and saves personal notification preferences', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`alerts-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Catalog', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Alert product');
  await page.getByRole('button', { name: 'Add product', exact: true }).click();
  await expect(page.getByRole('strong').filter({ hasText: /^Alert product$/ })).toBeVisible();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await expect(page.getByText('catalog.product.created', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Mark as read', exact: true }).click();
  await expect(page.getByText('Already read', { exact: true })).toBeVisible();
  await page.getByRole('checkbox', { name: 'Unread only' }).check();
  await expect(page.getByText('No matching notifications.')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Catalog', exact: true }).uncheck();
  await page.getByRole('button', { name: 'Save notification preferences' }).click();
  await expect(page.getByText('Notification preferences saved.')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'Catalog', exact: true })).not.toBeChecked();
});
