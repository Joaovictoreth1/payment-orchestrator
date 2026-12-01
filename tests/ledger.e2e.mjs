import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import jsQR from 'jsqr';

test.use({ locale: 'pt-BR' });

test('lojista cria chave, aprova uma cobrança, reembolsa parte e simula contestação', async ({ page, request }) => {
  const capture = async (name, surface = page) => {
    if (process.env.LEDGER_SCREENSHOTS) await surface.screenshot({ path: join(process.env.LEDGER_SCREENSHOTS, `ledger-${name}.png`) });
  };
  await page.goto('/app?signup=1');
  await page.getByLabel('E-mail').fill(`e2e-${randomUUID()}@example.test`);
  await page.getByLabel('Senha').fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  const createPix = async (key) => request.post('/api/v1/charges', {
    headers: { Authorization: `Bearer ${key}`, 'Idempotency-Key': randomUUID() },
    data: { amount_cents: 9900, method: 'PIX' },
  });
  await page.getByRole('button', { name: 'Chaves de API' }).click();
  await page.getByRole('button', { name: 'Nova chave' }).click();
  await page.getByLabel('Nome da chave').fill('Leitura E2E');
  await expect(page.getByRole('dialog').locator('input[name=scope]:checked')).toHaveCount(1);
  await expect(page.getByLabel('Leitura', { exact: true })).toBeChecked();
  await page.getByRole('button', { name: 'Criar chave' }).click();
  const secret = page.getByRole('dialog').locator('code.secret');
  await expect(secret).toBeVisible();
  const denied = await createPix(await secret.textContent());
  expect(denied.status()).toBe(403);
  expect((await denied.json()).code).toBe('insufficient_scope');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Comece aqui' }).click();
  await expect(page.getByText(/mantenha Leitura marcada e marque Cobranças e links/)).toBeVisible();
  await page.getByRole('button', { name: 'Chaves de API' }).click();
  await page.getByRole('button', { name: 'Nova chave' }).click();
  await page.getByLabel('Nome da chave').fill('Integração E2E');
  await page.getByLabel('Cobranças e links').check();
  await page.getByRole('button', { name: 'Criar chave' }).click();
  await expect(secret).toBeVisible();
  const chargeResponse = await createPix(await secret.textContent());
  expect(chargeResponse.status(), chargeResponse.ok() ? undefined : (await chargeResponse.json()).code).toBe(201);
  const charge = await chargeResponse.json();
  const lookup = await request.get(`/api/v1/charges/${charge.id}`, {
    headers: { Authorization: `Bearer ${await secret.textContent()}` },
  });
  expect(lookup.status()).toBe(200);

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
  const qr = checkout.getByRole('img', { name: 'QR Pix' });
  const qrPixels = await checkout.evaluate(async (data) => {
    const bitmap = await globalThis.createImageBitmap(new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: 'image/png' }));
    const canvas = new globalThis.OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, pixels: Array.from(ctx.getImageData(0, 0, bitmap.width, bitmap.height).data) };
  }, (await qr.screenshot()).toString('base64'));
  expect(jsQR(new Uint8ClampedArray(qrPixels.pixels), qrPixels.width, qrPixels.height)?.data).toBe(charge.pix_code);
  if (process.env.RISK_SCREENSHOTS) await checkout.screenshot({ path: join(process.env.RISK_SCREENSHOTS, 'risk-pix.png') });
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

test('revisa cobrança de boleto e simula pagamento no checkout', async ({ page }) => {
  const save = (name) => process.env.RISK_SCREENSHOTS && page.screenshot({ path: join(process.env.RISK_SCREENSHOTS, `risk-${name}.png`) });
  await page.goto('/app?signup=1');
  await page.getByLabel('E-mail').fill(`risk-${randomUUID()}@example.test`);
  await page.getByLabel('Senha').fill('sandbox-password-123');
  await page.getByRole('button', { name: 'Criar conta', exact: true }).click();
  await page.getByRole('button', { name: 'Risco', exact: true }).click();
  await page.getByLabel('Valor mínimo (centavos)').fill('1000');
  await page.getByRole('button', { name: 'Adicionar regra' }).click();
  await expect(page.getByText('Regras de risco salvas.')).toBeVisible();
  await save('rules');
  await page.getByRole('button', { name: 'Cobranças', exact: true }).click();
  await page.getByRole('button', { name: 'Nova cobrança' }).click();
  await page.getByLabel('Valor em reais').fill('29,90');
  await page.getByRole('dialog').getByLabel('Método').selectOption('BOLETO');
  await page.getByRole('button', { name: 'Criar no sandbox' }).click();
  const approve = page.getByRole('button', { name: 'Aprovar análise' });
  await expect(approve).toBeVisible();
  await expect(page.getByRole('link', { name: /Abrir checkout/ })).toHaveCount(0);
  await save('review');
  await approve.click();
  const checkoutLink = page.getByRole('link', { name: /Abrir checkout/ });
  await expect(checkoutLink).toBeVisible();
  const boletoUrl = await checkoutLink.getAttribute('href');
  await page.goto(boletoUrl);
  await expect(page.getByLabel('Linha digitável')).toHaveValue(/^[\d. ]+$/);
  await save('boleto');
  await page.getByRole('button', { name: 'Simular boleto pago' }).click();
  await expect(page.getByRole('status')).toHaveText('Pagamento aprovado');
  await page.goto('/app?screen=revenue');
  await expect(page.getByRole('heading', { name: 'Receita recorrente mensal' })).toBeVisible();
  await page.getByLabel('Idioma').selectOption('en');
  await expect(page.getByRole('heading', { name: 'Monthly recurring revenue' })).toBeVisible();
  await save('revenue-en');
  await page.goto(boletoUrl);
  await expect(page.getByRole('status')).toHaveText('Payment approved');
  await page.getByRole('link', { name: 'Português' }).click();
  await expect(page.getByRole('status')).toHaveText('Pagamento aprovado');
});
