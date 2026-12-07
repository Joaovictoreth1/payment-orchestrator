import { dashboardLocale, message } from './dashboard-language.ts';
import { collectionPageSize, collectPages } from './dashboard-data.ts';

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

async function collect(path, signal) {
  return collectPages((offset) => api(`${path}?limit=${collectionPageSize}&offset=${offset}`, { signal }));
}

export async function loadScreen(screen, signal, overviewRange = '') {
  if (screen === 'revenue') {
    const [analytics, recognition] = await Promise.all([api('revenue', { signal }), api('revenue-recognition', { signal })]);
    return { ...analytics, recognition };
  }
  if (screen === 'team-activity') return api('team-activity?limit=25', { signal });
  if (screen === 'quotes') {
    const [quotes, credits, customers] = await Promise.all([collect('quotes', signal), collect('credit-notes', signal), collect('customers', signal)]);
    return { quotes: quotes.items, credits: credits.items, customers: customers.items,
      truncated: quotes.truncated || credits.truncated || customers.truncated };
  }
  if (screen === 'csv-exports') {
    const [entries, schedules] = await Promise.all([collect(screen, signal), api('csv-schedules', { signal })]);
    return { ...entries, schedules };
  }
  if (screen === 'notifications') {
    const [entries, preferences] = await Promise.all([collect(screen, signal), api('notification-preferences', { signal })]);
    return { ...entries, preferences };
  }
  if (screen === 'catalog') {
    const [products, prices, sessions, customers, coupons, promotions, links] = await Promise.all([
      collect('catalog-products', signal), collect('catalog-prices', signal), collect('checkout-sessions', signal),
      collect('customers', signal), collect('coupons', signal), collect('promotion-codes', signal),
      collect('catalog-payment-links', signal),
    ]);
    return { products: products.items, prices: prices.items, sessions: sessions.items,
      customers: customers.items, coupons: coupons.items, promotions: promotions.items,
      links: links.items, truncated: [products, prices, sessions, customers, coupons, promotions, links].some((result) => result.truncated) };
  }
  if (screen === 'ledger') {
    const [entries, balance, reports, settlement, bankAccounts, payoutSchedule] = await Promise.all([
      collect('balance-entries', signal), api('balance', { signal }), api('report-settings', { signal }), api('settlement-settings', { signal }),
      api('sandbox-bank-accounts', { signal }), api('sandbox-payout-schedule', { signal }),
    ]);
    return { ...entries, balance, reports, settlement, bankAccounts, payoutSchedule };
  }
  if (['branding', 'risk-rules', 'revenue'].includes(screen)) return api(screen, { signal });
  if (screen === 'overview') {
    const [comparison, charges, links] = await Promise.all([api('overview-kpis' + overviewRange, { signal }),
      collect('charges', signal), collect('payment-links', signal)]);
    return { comparison, items: [...charges.items, ...links.items], truncated: charges.truncated || links.truncated };
  }
  if (screen === 'members') {
    const [items, customRoles] = await Promise.all([api(screen, { signal }), api('custom-roles', { signal })]);
    return { items, customRoles };
  }
  if (['api-keys', 'webhook-endpoints'].includes(screen)) return { items: await api(screen, { signal }) };
  if (screen === 'subscriptions') {
    const [subscriptions, plans, customers] = await Promise.all([collect(screen, signal), collect('plans', signal), collect('customers', signal)]);
    return { ...subscriptions, plans: plans.items, customers: customers.items };
  }
  if (screen === 'api-reference') {
    const response = await fetch('/api/v1/openapi.json', { signal });
    if (!response.ok) throw new Error(message('Could not load the specification.'));
    return response.json();
  }
  if (screen === 'charges' || screen === 'payment-links') {
    const [rows, customers, recipients, views] = await Promise.all([collect(screen, signal), collect('customers', signal),
      screen === 'charges' ? collect('recipients', signal) : null,
      screen === 'charges' ? api('saved-views', { signal }) : null]);
    return { ...rows, customers: customers.items, recipients: recipients?.items, views: views?.items };
  }
  if (screen === 'customers') {
    const [rows, views] = await Promise.all([collect(screen, signal), api('saved-views', { signal })]);
    return { ...rows, views: views.items };
  }
  if (screen === 'settings') {
    const [clock, onboarding, settlement, refunds, dunning, billingEmails] = await Promise.all([
      api('sandbox-test-clock', { signal }), api('sandbox-onboarding', { signal }), api('settlement-settings', { signal }),
      api('refund-settings', { signal }), api('dunning-settings', { signal }), api('billing-email-templates', { signal }),
    ]);
    return { clock, onboarding, settlement, refunds, dunning, billingEmails };
  }
  if (['quickstart', 'audit-log'].includes(screen)) return {};
  return collect(screen, signal);
}
