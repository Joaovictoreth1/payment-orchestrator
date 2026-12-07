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
  await page.getByRole('button', { name: 'Balance and statement', exact: true }).click();
  await page.getByRole('combobox', { name: 'Settlement currency', exact: true }).selectOption('EUR');
  await page.getByRole('button', { name: 'Save settlement currency' }).click();
  await expect(page.getByText('Settlement currency saved.')).toBeVisible();
  await expect(page.getByText('EUR 0.00', { exact: true })).toHaveCount(2);
});

test('dashboard builds a two-item cart and approves its hosted sandbox checkout', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`cart-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Catalog', exact: true }).click();
  for (const [name, amount, quantity] of [['Tote', '1250', '2'], ['Pin', '500', '1']]) {
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('button', { name: 'Add product' }).click();
    await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption({ label: name });
    await page.getByLabel('Amount in minor units').fill(amount);
    await page.getByRole('button', { name: 'Add price' }).click();
    await page.getByRole('spinbutton', { name: new RegExp(`Quantity: ${name}`) }).fill(quantity);
  }
  await page.getByRole('combobox', { name: 'Payment method' }).selectOption('CARD');
  await page.getByRole('button', { name: 'Create checkout' }).click();
  await page.getByRole('link', { name: 'Open checkout' }).click();
  await expect(page.getByRole('heading', { name: 'Order items' })).toBeVisible();
  await expect(page.getByText(/2 × Tote/)).toBeVisible();
  await expect(page.getByText(/1 × Pin/)).toBeVisible();
  await expect(page.getByText(/R\$30\.00/)).toBeVisible();
  await page.getByRole('button', { name: 'Simulate approval' }).click();
  await expect(page.getByRole('status')).toHaveText('Payment approved');
});

test('dashboard shows the price and BRL settlement for a USD cart', async ({ page }) => {
  await page.goto('/app?signup=1&lang=en');
  await page.getByLabel('Email', { exact: true }).fill(`fx-${randomUUID()}@example.test`);
  await page.getByLabel('Password', { exact: true }).fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByRole('button', { name: 'Catalog', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('USD Tote');
  await page.getByRole('button', { name: 'Add product' }).click();
  await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption({ label: 'USD Tote' });
  await page.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('USD');
  await page.getByLabel('Amount in minor units').fill('400');
  await page.getByRole('button', { name: 'Add price' }).click();
  await page.getByRole('spinbutton', { name: /Quantity: USD Tote/ }).fill('2');
  await page.getByRole('combobox', { name: 'Payment method' }).selectOption('CARD');
  await page.getByRole('button', { name: 'Create checkout' }).click();
  await expect(page.getByText('$8.00', { exact: true })).toBeVisible();
  await expect(page.getByText(/Sandbox settlement: R\$40\.00/)).toBeVisible();
  await page.getByRole('link', { name: 'Open checkout' }).click();
  await expect(page.getByText(/2 × USD Tote · \$4\.00/)).toBeVisible();
  await expect(page.getByText(/R\$40\.00/)).toBeVisible();

  await page.goto('/app?lang=en');
  await page.getByRole('button', { name: 'Catalog', exact: true }).click();
  await page.getByLabel('Name', { exact: true }).fill('Taxed USD Tote');
  await page.getByRole('button', { name: 'Add product' }).click();
  await page.getByRole('combobox', { name: 'Product', exact: true }).selectOption({ label: 'Taxed USD Tote' });
  await page.getByRole('combobox', { name: 'Currency', exact: true }).selectOption('USD');
  await page.getByLabel('Amount in minor units').fill('400');
  await page.getByLabel('Tax mode').selectOption('exclusive');
  await page.getByLabel('Tax rate in basis points').fill('1250');
  await page.getByRole('button', { name: 'Add price' }).click();
  await page.getByRole('spinbutton', { name: /Quantity: Taxed USD Tote/ }).fill('2');
  await page.getByRole('combobox', { name: 'Payment method' }).selectOption('CARD');
  await page.getByRole('button', { name: 'Create checkout' }).click();
  await expect(page.getByText('Tax: $1.00')).toBeVisible();
  await page.getByRole('listitem').filter({ hasText: 'Tax: $1.00' }).getByRole('link', { name: 'Open checkout' }).click();
  await expect(page.getByText('Tax: $1.00')).toBeVisible();
  await expect(page.getByText(/R\$45\.00/)).toBeVisible();
});
