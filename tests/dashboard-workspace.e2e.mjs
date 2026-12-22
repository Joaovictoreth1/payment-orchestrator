import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test.use({ locale: 'pt-BR', viewport: { width: 360, height: 900 }, colorScheme: 'dark', reducedMotion: 'reduce' });

test('painel mantém navegação, tema e tabela compacta em 360 px', async ({ page }) => {
  const signup = await page.request.post('/dashboard/v1/signup', {
    data: { email: `workspace-${randomUUID()}@example.test`, password: 'sandbox-password-123' },
  });
  expect(signup.status()).toBe(201);
  const { id } = await signup.json();
  const charge = await page.request.post('/dashboard/v1/charges', {
    headers: { 'X-Merchant-Id': id, 'Idempotency-Key': randomUUID() },
    data: { amount_cents: 9900, method: 'PIX' },
  });
  expect(charge.status()).toBe(201);

  await page.goto('/app?lang=pt-BR');
  await expect(page.getByText('Volume aprovado', { exact: true })).toBeVisible();
  const featured = page.locator('.kpi').filter({ hasText: 'Volume aprovado' });
  await expect(featured).toHaveClass(/kpi-featured/);
  const menu = page.getByRole('button', { name: /Menu/ });
  await menu.click();
  await page.keyboard.press('Escape');
  await expect(menu).toBeFocused();
  await expect(menu).toHaveCSS('outline-style', 'solid');

  await menu.click();
  await page.getByRole('button', { name: 'Configurações', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');
  const workspace = page.locator('.app');
  const dark = await workspace.evaluate((app) => globalThis.getComputedStyle(app).backgroundColor);
  await page.getByRole('button', { name: 'Claro', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(workspace).not.toHaveCSS('background-color', dark);
  await expect(menu).toHaveCSS('transition-duration', '0s');

  await menu.click();
  await page.getByRole('button', { name: 'Cobranças', exact: true }).click();
  const table = page.getByRole('region', { name: 'Tabela de cobranças' });
  const cell = table.getByRole('columnheader').first();
  await expect(cell).toBeVisible();
  expect(parseFloat(await cell.evaluate((el) => globalThis.getComputedStyle(el).paddingBlockStart))).toBeLessThan(9);
  expect(await table.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth)).toBe(360);
});
