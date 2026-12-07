import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('dashboard saves a filtered CSV schedule and disables it', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`csv-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Scheduled CSV exports', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Weekly cards');
  await page.getByRole('combobox', { name: 'Payment method' }).selectOption('CARD');
  await page.getByRole('combobox', { name: 'Frequency' }).selectOption('weekly');
  await page.getByRole('button', { name: 'Save export schedule' }).click();
  await expect(page.getByText('Weekly cards', { exact: true })).toBeVisible();
  await expect(page.getByText('Weekly export · Card', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Disable schedule' }).click();
  await expect(page.getByText('Inactive', { exact: true })).toBeVisible();
});
