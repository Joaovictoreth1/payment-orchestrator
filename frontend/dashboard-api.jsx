import { dashboardLocale, message } from './dashboard-language.ts';
import { collectionPageSize, collectCursorPages, collectPages } from './dashboard-data.ts';

export async function api(path, { method = 'GET', data, key, signal, merchantId, withStatus } = {}) {
  const response = await fetch(`/dashboard/v1/${path}`, {
    method, signal,
    headers: { 'Accept-Language': dashboardLocale(), ...(data ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}),
      ...(merchantId ? { 'X-Merchant-Id': merchantId } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? message('Could not complete the operation.')),
    { status: response.status, code: result.code });
  return withStatus ? { body: result, status: response.status } : result;
}

function collect(path, read) {
  if (['recipients', 'balance-entries', 'disputes'].includes(path)) return collectCursorPages((limit, after) =>
    read(`${path}?${new URLSearchParams({ limit, ...(after === null ? {} : { after }) })}`));
  return collectPages((offset) => read(`${path}?limit=${collectionPageSize}&offset=${offset}`));
}

export async function loadScreen(screen, signal, merchantId) {
  const read = (path) => api(path, { signal, merchantId });
  if (screen === 'ledger') {
    const [entries, balance, reports] = await Promise.all([collect('balance-entries', read), read('balance'), read('report-settings')]);
    return { ...entries, balance, reports };
  }
  if (['branding', 'risk-rules', 'revenue'].includes(screen)) return read(screen);
  if (screen === 'overview') {
    const [metrics, charges, links, customers] = await Promise.all([read('metrics'), collect('charges', read), collect('payment-links', read), collect('customers', read)]);
    return { metrics, items: [...charges.items, ...links.items], truncated: charges.truncated || links.truncated, customers: customers.items };
  }
  if (['api-keys', 'webhook-endpoints', 'members'].includes(screen)) return { items: await read(screen) };
  if (screen === 'subscriptions') {
    const [subscriptions, plans, customers] = await Promise.all([collect(screen, read), collect('plans', read), collect('customers', read)]);
    return { ...subscriptions, plans: plans.items, customers: customers.items };
  }
  if (screen === 'api-reference') {
    const response = await fetch('/api/v1/openapi.json', { signal });
    if (!response.ok) throw new Error(message('Could not load the specification.'));
    return response.json();
  }
  if (screen === 'charges' || screen === 'payment-links') {
    const [rows, customers, recipients] = await Promise.all([collect(screen, read), collect('customers', read),
      screen === 'charges' ? collect('recipients', read) : null]);
    return { ...rows, customers: customers.items, recipients: recipients?.items };
  }
  if (['settings', 'quickstart', 'audit-log'].includes(screen)) return {};
  return collect(screen, read);
}
