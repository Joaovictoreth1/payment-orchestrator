import { useEffect, useState } from 'react';
import { api } from './dashboard-api.jsx';

export const searchLabels = {
  en: { title: 'Search dashboard', query: 'Search by customer, payment ID, idempotency key or tag:label', looking: 'Searching…', empty: 'No results found.' },
  'pt-BR': { title: 'Buscar no painel', query: 'Busque por cliente, ID da operação, chave de idempotência ou tag:etiqueta', looking: 'Buscando…', empty: 'Nenhum resultado encontrado.' },
};
const normalize = (value) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function SearchPalette({ language, merchantId, destinations, onSelect }) {
  const labels = searchLabels[language];
  const [query, setQuery] = useState('');
  const [result, setResult] = useState(null);
  const term = query.trim();
  const local = destinations.filter(({ screen, label }) => normalize(label + ' ' + screen).includes(normalize(term)));
  const current = result?.term === term ? result : null;
  const items = [...(current?.items ?? []), ...local];
  useEffect(() => {
    if (term.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const { items } = await api(`search?q=${encodeURIComponent(term)}`, { signal: controller.signal, merchantId });
        if (!controller.signal.aborted) setResult({ term, items });
      } catch (error) {
        if (!controller.signal.aborted) setResult({ term, error: error.message });
      }
    }, 150);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [term, merchantId]);

  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    if (items[0]) onSelect(items[0]);
  }}>
    <label>{labels.query}<input data-initial-focus type="search" value={query} maxLength={128} onChange={(event) => setQuery(event.target.value)} /></label>
    {current?.error && <p role="alert" className="notice error">{current.error}</p>}
    <p role="status" className="muted">{term.length >= 2 && !current ? labels.looking : !items.length && !current?.error ? labels.empty : ''}</p>
    <ul className="integration-list">{items.map((item) => <li key={item.id ?? item.screen}>
      <button type="button" className="secondary search-result" onClick={() => onSelect(item)}>
        {item.name ?? item.label ?? destinations.find(({ screen }) => screen === item.screen)?.label}
        {item.id && <small>{item.email ?? item.id}</small>}
      </button>
    </li>)}</ul>
  </form>;
}
