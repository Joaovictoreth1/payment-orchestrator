export async function api(path, { method = 'GET', data, key, signal } = {}) {
  const response = await fetch(`/dashboard/v1/${path}`, {
    method, signal,
    headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? 'Não foi possível concluir a operação.'), { status: response.status });
  return result;
}

async function collect(path, signal) {
  const items = [];
  let offset = 0;
  while (offset !== null && items.length < 1000) {
    const page = await api(`${path}?limit=100&offset=${offset}`, { signal });
    items.push(...page.items);
    offset = page.next_offset;
  }
  return { items, truncated: offset !== null };
}

export async function loadScreen(screen, signal) {
  if (screen === 'overview') {
    const [metrics, charges, links] = await Promise.all([api('metrics', { signal }), collect('charges', signal), collect('payment-links', signal)]);
    return { metrics, items: [...charges.items, ...links.items], truncated: charges.truncated || links.truncated };
  }
  if (screen === 'api-keys' || screen === 'webhook-endpoints') return { items: await api(screen, { signal }) };
  if (screen === 'settings') return {};
  return collect(screen, signal);
}
