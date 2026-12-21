import { dashboardLocale, message } from './dashboard-language.ts';
type PaymentRow = {
  id: string; method: string; status: string; provider: string;
  amount_cents: number; created_at: string;
};

export const money = new Intl.NumberFormat(dashboardLocale(), { style: 'currency', currency: 'BRL' });
export const currency = (cents: number) => money.format(cents / 100);
const integerFormats = { en: new Intl.NumberFormat('en'), 'pt-BR': new Intl.NumberFormat('pt-BR') };

export function exactCurrency(cents: string, language = dashboardLocale()) {
  const amount = BigInt(cents);
  const absolute = amount < 0n ? -amount : amount;
  const sign = amount < 0n ? '−' : '';
  const whole = (language === 'en' ? integerFormats.en : integerFormats['pt-BR']).format(absolute / 100n);
  const fraction = String(absolute % 100n).padStart(2, '0');
  return language === 'en' ? `${sign}BRL ${whole}.${fraction}` : `${sign}R$ ${whole},${fraction}`;
}

const brlInput = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
export const formatBrlInput = (cents: number) => brlInput.format(cents / 100);
export const statuses: Record<string, string> = {
  processing: message('Processing'), pending: message('Pending'), approved: message('Approved'), declined: message('Declined'), unknown: message('Reconciliation in progress'),
  partially_refunded: message('Partially refunded'), refunded: message('Refunded'), expired: message('Expired'),
  requires_review: message('Under review'),
};
export const paidStatuses = ['approved', 'partially_refunded', 'refunded'];
export const methods: Record<string, string> = { PIX: 'Pix', CARD: message('Card'), BOLETO: 'Boleto' };
export const emptyFilters = { query: '', status: '', method: '', from: '', to: '', sort: 'newest' };
export const collectionPageSize = 100;
const collectionLimit = 1000;

const screens = ['overview', 'revenue', 'charges', 'payment-links', 'customers', 'plans', 'subscriptions', 'coupons', 'ledger', 'recipients', 'disputes', 'branding', 'risk-rules', 'quickstart',
  'api-reference', 'api-keys', 'webhook-endpoints', 'webhook-deliveries', 'members', 'audit-log', 'settings'];
const paymentScreen = (screen: string) => screen === 'charges' || screen === 'payment-links';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const filterKeys = Object.keys(emptyFilters) as (keyof typeof emptyFilters)[];

export function readDashboardUrl(params: URLSearchParams) {
  const requested = params.get('screen');
  const screen = requested && screens.includes(requested) ? requested : 'overview';
  const filters = { ...emptyFilters };
  let page = 0;
  let selected = '';
  if (paymentScreen(screen)) {
    for (const key of filterKeys) filters[key] = params.get(key) ?? emptyFilters[key];
    filters.query = filters.query.slice(0, 128);
    if (!Object.hasOwn(statuses, filters.status)) filters.status = '';
    if (!Object.hasOwn(methods, filters.method)) filters.method = '';
    if (!['newest', 'oldest', 'highest', 'lowest'].includes(filters.sort)) filters.sort = 'newest';
    for (const key of ['from', 'to'] as const) {
      const day = filters[key];
      const timestamp = Date.parse(day);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== day) filters[key] = '';
    }
    if (filters.from && filters.to && filters.from > filters.to) filters.to = '';
    const rawPage = params.get('page');
    if (rawPage && /^[1-9]\d{0,2}$/.test(rawPage)) page = Math.min(99, Number(rawPage) - 1);
    const id = params.get('selected');
    if (id && uuid.test(id)) selected = id;
  } else if (screen === 'customers') {
    const id = params.get('selected');
    if (id && uuid.test(id)) selected = id;
  }
  return { screen, filters, page, selected };
}

export function writeDashboardUrl(current: URLSearchParams, state: ReturnType<typeof readDashboardUrl>) {
  const params = new URLSearchParams(current);
  for (const key of ['screen', 'page', 'selected', ...filterKeys]) params.delete(key);
  if (state.screen !== 'overview') params.set('screen', state.screen);
  if (paymentScreen(state.screen)) {
    for (const key of filterKeys) if (state.filters[key] !== emptyFilters[key]) params.set(key, state.filters[key]);
    if (state.page > 0) params.set('page', String(state.page + 1));
  }
  if ((paymentScreen(state.screen) || state.screen === 'customers') && state.selected) params.set('selected', state.selected);
  return params;
}

export function parseBrl(value: string) {
  const amount = value.trim().replace(/^R\$\s*/, '');
  const match = /^(\d+|\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?$/.exec(amount);
  if (!match) return null;
  const cents = Number(match[1].replaceAll('.', '')) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}

export function emailError(value: string) {
  const [local, domain, extra] = value.trim().split('@');
  const labels = domain?.split('.') ?? [];
  const domainLabel = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?$/u;
  return value.length > 254 || !local || /\s/.test(local) || extra !== undefined
    || labels.length < 2 || !labels.every((label) => domainLabel.test(label)) ? message('Enter a valid email address.') : '';
}

export function validateAccess(email: string, password: string, signup: boolean) {
  return {
    email: signup ? emailError(email) : !email.trim() || email.length > 254 ? message('Enter your email.') : '',
    password: password.length < (signup ? 12 : 1) || password.length > 128 || password.includes('\0')
      ? (signup ? message('Use 12 to 128 characters.') : message('Enter your password (up to 128 characters).')) : '',
  };
}

export function validatePayment(amount: string, method: string, provider: string, payerEmail: string) {
  const cents = parseBrl(amount);
  return {
    cents, errors: {
      amount: cents === null || cents < 1 || cents > 100_000_000 ? message('Enter an amount between BRL 0.01 and BRL 1,000,000.00.') : '',
      payer_email: method === 'PIX' && provider === 'mercado_pago' ? emailError(payerEmail) : '',
    },
  };
}

export async function collectPages<T>(fetchPage: (offset: number) => Promise<{ items: T[]; next_offset: number | null }>) {
  const first = await fetchPage(0);
  const items = [...first.items];
  let offset = first.next_offset;
  while (offset !== null && offset < collectionLimit) {
    const offsets = [offset, offset + collectionPageSize, offset + 2 * collectionPageSize]
      .filter((start) => start < collectionLimit);
    const batch = await Promise.all(offsets.map(fetchPage));
    for (const page of batch) {
      items.push(...page.items);
      offset = page.next_offset;
      if (offset === null) break;
    }
  }
  return { items, truncated: offset !== null };
}

export async function collectCursorPages<T>(fetchPage: (limit: number, cursor: string | null) => Promise<{ items: T[]; next_cursor: string | null }>) {
  const items: T[] = [];
  let cursor: string | null = null;
  for (let start = 0; start < collectionLimit; start += collectionPageSize) {
    const page = await fetchPage(Math.min(collectionPageSize, collectionLimit - start), cursor);
    items.push(...page.items);
    cursor = page.next_cursor;
    if (cursor === null) break;
  }
  return { items, truncated: cursor !== null };
}

function localDay(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

export function filterPayments<T extends PaymentRow>(rows: T[], filters: typeof emptyFilters) {
  const query = filters.query.trim().toLowerCase();
  return rows.filter((row) => {
    const day = localDay(new Date(row.created_at));
    return (!query || [row.id, row.provider].some((field) => field.toLowerCase().includes(query)))
      && (!filters.status || row.status === filters.status) && (!filters.method || row.method === filters.method)
      && (!filters.from || day >= filters.from) && (!filters.to || day <= filters.to);
  }).sort((a, b) => {
    if (filters.sort === 'highest') return b.amount_cents - a.amount_cents || b.created_at.localeCompare(a.created_at);
    if (filters.sort === 'lowest') return a.amount_cents - b.amount_cents || b.created_at.localeCompare(a.created_at);
    return filters.sort === 'oldest' ? a.created_at.localeCompare(b.created_at) : b.created_at.localeCompare(a.created_at);
  });
}

export function paymentCsv(rows: PaymentRow[]) {
  const fields = (values: (string | number)[]) => values.map((value) => '"' + String(value).replaceAll('"', '""') + '"').join(';');
  return '\uFEFF' + [
    fields(['ID', message('Method'), 'Status', message('Provider'), message('Amount (cents)'), message('Created at')]),
    ...rows.map((row) => fields([row.id, methods[row.method], statuses[row.status], row.provider, row.amount_cents, row.created_at])),
  ].join('\r\n');
}

export function approvedTrend(rows: PaymentRow[], now = new Date(), language = 'pt-BR') {
  const days = Array.from({ length: 7 }, (_, index) => {
    const at = new Date(now);
    at.setDate(at.getDate() - 6 + index);
    return { day: localDay(at), label: at.toLocaleDateString(language, { weekday: 'short' }), cents: 0 };
  });
  const byDay = new Map(days.map((day) => [day.day, day]));
  const split = { PIX: 0, CARD: 0, BOLETO: 0 };
  for (const row of rows) {
    const day = byDay.get(localDay(new Date(row.created_at)));
    if (!paidStatuses.includes(row.status) || !day) continue;
    day.cents += row.amount_cents;
    if (row.method === 'PIX' || row.method === 'CARD' || row.method === 'BOLETO') split[row.method] += row.amount_cents;
  }
  return { days, split };
}
