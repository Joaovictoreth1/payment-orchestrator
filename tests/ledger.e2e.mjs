import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

test('lojista cria chave, aprova uma cobrança, reembolsa parte e simula contestação', async ({ page, request }) => {
  const capture = async (name, surface = page) => {
    if (process.env.LEDGER_SCREENSHOTS) await surface.screenshot({ path: join(process.env.LEDGER_SCREENSHOTS, `ledger-${name}.png`) });
  };
  await page.goto('/app?signup=1');
  await page.getByLabel('E-mail').fill(`e2e-${randomUUID()}@example.test`);
  await page.getByLabel('Senha').fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await page.getByRole('button', { name: 'Chaves de API' }).click();
  await page.getByRole('button', { name: 'Nova chave' }).click();
  await page.getByLabel('Nome da chave').fill('Integração E2E');
  await page.getByLabel('Cobranças e links').check();
  await page.getByRole('button', { name: 'Criar chave' }).click();
  const secret = page.getByRole('dialog').locator('code.secret');
  await expect(secret).toBeVisible();
  const chargeResponse = await request.post('/api/v1/charges', {
    headers: { Authorization: `Bearer ${await secret.textContent()}`, 'Idempotency-Key': randomUUID() },
    data: { amount_cents: 9900, method: 'PIX', provider: 'sandbox' },
  });
  expect(chargeResponse.status()).toBe(201);
  const charge = await chargeResponse.json();

  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Marca do checkout' }).click();
  await page.getByLabel('Nome exibido').fill('Loja Sandbox');
  await page.locator('input[name=color]').fill('#6f35bb');
  await page.getByRole('button', { name: 'Salvar marca' }).click();
  await expect(page.getByText('Marca do checkout salva.')).toBeVisible();
  await capture('branding');

  const checkout = await page.context().newPage();
  await checkout.goto(charge.checkout_url);
  await expect(checkout.getByText('Loja Sandbox')).toBeVisible();
  await checkout.getByRole('button', { name: 'Simular Pix pago' }).click();
  await expect(checkout.getByRole('status')).toHaveText('Pagamento aprovado');
  await capture('checkout', checkout);
  await checkout.close();

  await page.goto(`/app?screen=charges&selected=${charge.id}`);
  await page.getByRole('button', { name: 'Reembolsar', exact: true }).click();
  await page.getByLabel('Valor do reembolso em reais').fill('19,00');
  await page.getByRole('button', { name: 'Confirmar reembolso' }).click();
  await expect(page.getByText('Reembolso aprovado.', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /fatura/i })).toBeVisible();
  await page.route(`**/dashboard/v1/charges/${charge.id}/disputes`, async (route) => {
    expect((await route.fetch()).status()).toBe(201);
    const existing = await route.fetch();
    expect(existing.status()).toBe(200);
    await route.fulfill({ response: existing });
  }, { times: 1 });
  await page.getByRole('button', { name: 'Simular contestação' }).click();
  await expect(page.getByRole('heading', { name: 'Contestações sandbox' })).toBeVisible();
  await expect(page.getByText('Já existe uma contestação para esta cobrança.', { exact: true })).toBeVisible();
  await expect(page.getByText('Contestação sandbox aberta.', { exact: true })).toHaveCount(0);
  await page.goto(`/app?screen=charges&selected=${charge.id}`);
  await expect(page.getByText('Contestação aberta', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reembolsar', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Simular contestação' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Contestações', exact: true }).click();
  await page.getByLabel('Evidência').fill('Comprovante de uma operação sandbox.');
  await page.getByRole('button', { name: 'Enviar evidência' }).click();
  await expect(page.getByRole('paragraph').filter({ hasText: 'Comprovante de uma operação sandbox.' })).toBeVisible();
  await capture('disputes');
  await page.getByRole('button', { name: 'Simular vitória' }).click();
  await expect(page.getByText(/R\$\s*80,00 · Ganha/)).toBeVisible();
  await page.goto(`/app?screen=charges&selected=${charge.id}`);
  await expect(page.getByRole('button', { name: 'Reembolsar', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Simular contestação' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Saldo e extrato' }).click();
  await expect(page.getByText('Reversão de contestação', { exact: true })).toBeVisible();
  const [csv] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Baixar CSV' }).click()]);
  expect(csv.suggestedFilename()).toBe('extrato-sandbox.csv');
  await capture('statement');
});
