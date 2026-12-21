import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import type { PaymentRequest } from '../backend/payment_orchestrator.ts';
import { approvedTrend, collectCursorPages, collectPages, emptyFilters, exactCurrency, filterPayments, parseBrl, paymentCsv, readDashboardUrl, validateAccess, validatePayment, writeDashboardUrl } from '../frontend/dashboard-data.ts';

test('dashboard collects recipient pages by server cursor and honors the collection cap', async () => {
  const requested: (string | null)[] = [];
  const page = await collectCursorPages(async (limit, cursor) => {
    assert.equal(limit, 100);
    requested.push(cursor);
    return { items: [requested.length], next_cursor: cursor === null ? 'cursor from server' : null };
  });
  assert.deepEqual(requested, [null, 'cursor from server']);
  assert.deepEqual(page, { items: [1, 2], truncated: false });
  const capped = await collectCursorPages(async (limit) => ({ items: Array(limit).fill(1), next_cursor: 'more' }));
  assert.equal(capped.items.length, 1000);
  assert.equal(capped.truncated, true);
});
import { addHistory, filterHistory, parseAmount, requestSimulation } from '../frontend/simulation.ts';

const payment: PaymentRequest = { amount: 25, currency: 'BRL', method: 'PIX' };
const approved = {
  message: 'Pagamento Aprovado!',
  data: { success: true, gatewayUsed: 'mock', processingTimeMs: 25, retries: 0, attempts: [] },
};
const unavailable = {
  message: 'Pagamento Recusado.',
  data: { ...approved.data, success: false, errorCode: 'GATEWAY_UNAVAILABLE' as const },
};

test('secondary hover excludes selected dashboard tabs', async () => {
  const css = await readFile(new URL('../frontend/dashboard.css', import.meta.url), 'utf8');
  const hoverRules = css.match(/^\.secondary:hover[^\n{]+/gm);
  assert.deepEqual(hoverRules?.map((selector) => selector.trim()), [
    '.secondary:hover:not(:disabled, [aria-pressed="true"])',
  ]);
});

const demoRows = [
  { id: 'sample-1', method: 'PIX', status: 'approved', provider: 'sandbox', amount_cents: 1000, created_at: '2026-11-25T12:00:00' },
  { id: 'sample-2', method: 'CARD', status: 'pending', provider: 'sandbox', amount_cents: 5000, created_at: '2026-11-25T13:00:00' },
  { id: 'sample-3', method: 'CARD', status: 'approved', provider: 'mercado_pago', amount_cents: 3200, created_at: '2026-11-30T14:00:00' },
  { id: 'sample-4', method: 'PIX', status: 'approved', provider: 'sandbox', amount_cents: 9000, created_at: '2026-11-23T12:00:00' },
];

test('dashboard combines filters, sorts matches and exports only the filtered set', () => {
  const matches = filterPayments(demoRows, { ...emptyFilters, query: ' SAMPLE ', status: 'approved', from: '2026-11-25', to: '2026-11-30', sort: 'highest' });
  assert.deepEqual(matches.map(({ id }) => id), ['sample-3', 'sample-1']);
  assert.deepEqual(filterPayments(demoRows, { ...emptyFilters, method: 'CARD', query: 'MERCADO' }).map(({ id }) => id), ['sample-3']);
  assert.deepEqual(demoRows.map(({ id }) => id), ['sample-1', 'sample-2', 'sample-3', 'sample-4']);
  const csv = paymentCsv(matches);
  assert.match(csv, /"sample-3";"Cartão";"Aprovada";"mercado_pago";"3200"/);
  assert.doesNotMatch(csv, /sample-2|sample-4/);
});

test('weekly dashboard charts count only approved payments in the same displayed period', () => {
  const { days, split } = approvedTrend(demoRows, new Date('2026-11-30T15:00:00'));
  assert.deepEqual(days.map(({ cents }) => cents), [0, 1000, 0, 0, 0, 0, 3200]);
  assert.deepEqual(split, { PIX: 1000, CARD: 3200, BOLETO: 0 });
});

test('refund statuses preserve historical gross volume and appear in filters', () => {
  const rows = demoRows.map((row, index) => ({ ...row, status: index === 0 ? 'refunded' : index === 2 ? 'partially_refunded' : row.status }));
  assert.deepEqual(approvedTrend(rows, new Date('2026-11-30T15:00:00')).split, { PIX: 1000, CARD: 3200, BOLETO: 0 });
  assert.deepEqual(filterPayments(rows, { ...emptyFilters, status: 'refunded' }).map(({ id }) => id), ['sample-1']);
});

test('page collection limits concurrency, preserves order, and stops at the display cap', async () => {
  let active = 0;
  let peak = 0;
  const offsets: number[] = [];
  const fetchPages = (total: number) => collectPages(async (offset) => {
    offsets.push(offset);
    peak = Math.max(peak, ++active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return { items: Array.from({ length: Math.max(0, Math.min(100, total - offset)) }, (_, index) => offset + index),
      next_offset: offset + 100 < total ? offset + 100 : null };
  });
  const capped = await fetchPages(1100);
  assert.deepEqual(capped, { items: Array.from({ length: 1000 }, (_, index) => index), truncated: true });
  assert.equal(peak, 3);
  assert.deepEqual(offsets, [0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
  const partial = await fetchPages(145);
  assert.deepEqual(partial, { items: Array.from({ length: 145 }, (_, index) => index), truncated: false });
  const exact = await fetchPages(1000);
  assert.equal(exact.items.length, 1000);
  assert.equal(exact.truncated, false);
});

test('dashboard URLs restore valid payment state but sanitize invalid filters and selections', () => {
  const selected = '12345678-1234-1234-1234-123456789abc';
  const params = new URLSearchParams(`source=docs&screen=charges&query=Pix+demo&status=pending&method=PIX&from=2026-11-25&to=2026-11-30&sort=highest&page=3&selected=${selected}`);
  const state = readDashboardUrl(params);
  assert.deepEqual(state, { screen: 'charges', filters: { query: 'Pix demo', status: 'pending', method: 'PIX', from: '2026-11-25', to: '2026-11-30', sort: 'highest' }, page: 2, selected });
  assert.equal(writeDashboardUrl(params, state).toString(), params.toString());
  const invalid = readDashboardUrl(new URLSearchParams('screen=charges&status=constructor&method=USD&sort=random&from=2026-02-30&page=-1&selected=secret'));
  assert.deepEqual(invalid, { screen: 'charges', filters: emptyFilters, page: 0, selected: '' });
  assert.equal(writeDashboardUrl(params, { ...state, screen: 'settings' }).toString(), 'source=docs&screen=settings');
});

test('ledger and revenue amounts preserve integer cents beyond Number precision', () => {
  assert.equal(exactCurrency('9007199254740993', 'en'), 'BRL 90,071,992,547,409.93');
  assert.equal(exactCurrency('-9007199254740993', 'pt-BR'), '−R$ 90.071.992.547.409,93');
  assert.equal(exactCurrency('1', 'pt-BR'), 'R$ 0,01');
});

test('BRL and field validation use exact cents and reject out-of-range or ambiguous amounts', () => {
  assert.equal(parseBrl('R$ 25,90'), 2590);
  assert.equal(parseBrl('R$\u00a01.234,5'), 123450);
  assert.equal(parseBrl('25'), 2500);
  assert.equal(parseBrl('0,01'), 1);
  for (const malformed of ['1.23', '100,001', '-25,90', '1e2', '25,']) assert.equal(parseBrl(malformed), null);
  assert.ok(validatePayment('1.000.000,01', 'PIX', 'sandbox', '').errors.amount);
  assert.ok(validatePayment('25,90', 'PIX', 'mercado_pago', 'bad').errors.payer_email);
  assert.deepEqual(validatePayment('25,90', 'CARD', 'mercado_pago', ''), { cents: 2590, errors: { amount: '', payer_email: '' } });
  assert.ok(validateAccess('bad', 'short', true).email);
  assert.ok(validateAccess('lojista@exemplo..com', 'example-password', true).email);
  assert.ok(validatePayment('25,90', 'PIX', 'mercado_pago', 'lojista@exemplo..com').errors.payer_email);
  assert.equal(validateAccess('lojista@sub.exemplo.com', 'example-password', true).email, '');
  assert.equal(validateAccess('lojista@exemplo..com', 'example-password', false).email, '');
  assert.ok(validateAccess('me@example.com', 'short', true).password);
  assert.deepEqual(validateAccess('me@example.com', 'short', false), { email: '', password: '' });
});

test('amount supports comma or dot decimal without accepting ambiguous notation', () => {
  for (const [text, expected] of [[' 25,01 ', 25.01], ['1.2', 1.2], ['1000000,00', 1_000_000], ['0,01', 0.01]] as const) {
    assert.equal(parseAmount(text), expected, text);
  }
  for (const value of ['', '0', '-1', '1e3', '1.000,00', '1000000.01', '1.005', '0x10', 'Infinity']) {
    assert.equal(parseAmount(value), null, value);
  }
});

test('uncertain transport responses can replay the original payment and key', async () => {
  const sent: unknown[] = [];
  const request: typeof fetch = async (url, init) => {
    sent.push([url, init?.method, new Headers(init?.headers).get('Idempotency-Key'), init?.body]);
    if (sent.length === 1) throw new TypeError('Connection interrupted');
    return Response.json(approved, { status: 200 });
  };
  const uncertain = await requestSimulation(payment, 'attempt-1', request);
  assert.ok('error' in uncertain && uncertain.retryable);
  assert.match(uncertain.error, /Tente novamente/);
  assert.deepEqual(await requestSimulation(payment, 'attempt-1', request), approved);
  const envelope = ['/api/v1/payments/process', 'POST', 'attempt-1', JSON.stringify(payment)];
  assert.deepEqual(sent, [envelope, envelope]);
});

test('structured decline and gateway outage are results rather than transport failures', async () => {
  const declined = { ...approved, data: { ...approved.data, success: false } };
  assert.deepEqual(await requestSimulation(payment, 'key', async () => Response.json(declined, { status: 402 })), declined);
  assert.deepEqual(await requestSimulation(payment, 'key', async () => Response.json(unavailable, { status: 503 })), unavailable);
});

test('malformed or unexpected server responses remain retryable; known request errors do not', async () => {
  for (const response of [
    new Response('<html></html>', { status: 502 }),
    Response.json(approved, { status: 500 }),
    Response.json({ ...approved, data: { ...approved.data, attempts: null } }),
  ]) {
    const result = await requestSimulation(payment, 'key', async () => response);
    assert.ok('retryable' in result && result.retryable);
  }
  const result = await requestSimulation(payment, 'key', async () =>
    Response.json({ error: 'Invalid request' }, { status: 400 }));
  assert.deepEqual(result, { error: 'Invalid request', retryable: false });
});

test('history is newest-first, bounded, deduplicated and filterable by status and method', () => {
  const entries = Array.from({ length: 26 }, (_, index) => ({
    id: String(index),
    time: index,
    payment: index % 2 ? payment : { ...payment, method: 'CREDIT_CARD' as const },
    result: index < 24 ? approved : unavailable,
  }));
  const history = entries.reduce<ReturnType<typeof addHistory>>(addHistory, []);
  assert.equal(history.length, 25);
  assert.equal(history[0].id, '25');
  assert.ok(!history.some(({ id }) => id === '0'));
  assert.deepEqual(addHistory(history, entries[24]).slice(0, 2).map(({ id }) => id), ['24', '25']);
  assert.deepEqual(filterHistory(history, 'unavailable', 'PIX').map(({ id }) => id), ['25']);
  assert.equal(filterHistory(history, 'approved', 'all').length, 23);
  assert.equal(filterHistory(history, 'declined', 'all').length, 0);
});
