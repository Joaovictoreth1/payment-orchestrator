type PaymentRow = {
  id: string; method: string; status: string; provider: string;
  amount_cents: number; created_at: string;
};

export const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
export const currency = (cents: number) => money.format(cents / 100);
export const statuses: Record<string, string> = {
  processing: 'Processando', pending: 'Pendente', approved: 'Aprovada', declined: 'Recusada', unknown: 'Em reconciliação',
};
export const methods: Record<string, string> = { PIX: 'Pix', CARD: 'Cartão' };
export const emptyFilters = { query: '', status: '', method: '', from: '', to: '', sort: 'newest' };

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
    fields(['ID', 'Método', 'Status', 'Provedor', 'Valor (centavos)', 'Criada em']),
    ...rows.map((row) => fields([row.id, methods[row.method], statuses[row.status], row.provider, row.amount_cents, row.created_at])),
  ].join('\r\n');
}

export function approvedTrend(rows: PaymentRow[], now = new Date()) {
  const days = Array.from({ length: 7 }, (_, index) => {
    const at = new Date(now);
    at.setDate(at.getDate() - 6 + index);
    return { day: localDay(at), label: at.toLocaleDateString('pt-BR', { weekday: 'short' }), cents: 0 };
  });
  const byDay = new Map(days.map((day) => [day.day, day]));
  const split = { PIX: 0, CARD: 0 };
  for (const row of rows) {
    const day = byDay.get(localDay(new Date(row.created_at)));
    if (row.status !== 'approved' || !day) continue;
    day.cents += row.amount_cents;
    if (row.method === 'PIX' || row.method === 'CARD') split[row.method] += row.amount_cents;
  }
  return { days, split };
}
