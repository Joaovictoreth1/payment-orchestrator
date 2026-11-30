import { createElement, useState } from 'react';
import { currency, emptyFilters, filterPayments, methods, paymentCsv, statuses } from './dashboard-data.ts';

export const dateTime = (value) => new Date(value).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

export function Badge({ status }) {
  return <span className={`status status-${status}`}>{statuses[status] ?? status}</span>;
}

export function Pager({ page, total, onPage, size = 10 }) {
  const last = Math.max(0, Math.ceil(total / size) - 1);
  return <div className="pagination">
    <span>{total ? page * size + 1 : 0}–{Math.min(total, (page + 1) * size)} de {total}</span>
    <div className="actions"><button className="secondary" disabled={page === 0} onClick={() => onPage(page - 1)}>Anterior</button>
      <button className="secondary" disabled={page >= last} onClick={() => onPage(page + 1)}>Próxima</button></div>
  </div>;
}

function download(rows, screen) {
  const url = URL.createObjectURL(new Blob([paymentCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: screen === 'charges' ? 'cobrancas.csv' : 'links.csv' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Payments({ data, screen, open, copy, onCreate }) {
  const [filters, setFilters] = useState(emptyFilters);
  const [index, setIndex] = useState(0);
  const links = screen === 'payment-links';
  const rows = filterPayments(data.items, filters);
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  function change(event) {
    setIndex(0);
    setFilters({ ...filters, [event.target.name]: event.target.value });
  }
  return <section className="panel records">
    <div className="section-header"><div><h2>{links ? 'Seus links' : 'Todas as cobranças'}</h2>
      <p className="muted">Pesquise por ID ou provedor, combine filtros ou exporte os resultados.</p></div>
      <div className="actions"><button className="secondary" disabled={!rows.length} onClick={() => download(rows, screen)}>↓ Exportar CSV</button>
        <button className="primary" onClick={onCreate}>{links ? '+ Novo link' : '+ Nova cobrança'}</button></div></div>
    <div className="filters">
      <label>Buscar<input type="search" name="query" value={filters.query} onChange={change} placeholder="ID ou provedor" /></label>
      <label>Status<select name="status" value={filters.status} onChange={change}><option value="">Todos</option>
        {Object.entries(statuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>Método<select name="method" value={filters.method} onChange={change}><option value="">Todos</option>
        {Object.entries(methods).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>De<input type="date" name="from" value={filters.from} max={filters.to || undefined} onChange={change} /></label>
      <label>Até<input type="date" name="to" value={filters.to} min={filters.from || undefined} onChange={change} /></label>
      <label>Ordenar<select name="sort" value={filters.sort} onChange={change}><option value="newest">Mais recentes</option>
        <option value="oldest">Mais antigas</option><option value="highest">Maior valor</option><option value="lowest">Menor valor</option></select></label>
    </div>
    <div className="results"><span>{rows.length} resultado(s){data.truncated ? ' · filtrando os mil registros mais recentes' : ''}</span>
      {Object.keys(filters).some((key) => filters[key] !== emptyFilters[key]) && <button className="text-button" onClick={() => { setFilters(emptyFilters); setIndex(0); }}>Limpar filtros</button>}</div>
    {rows.length ? <div className="table-wrap" tabIndex="0" role="region" aria-label={links ? 'Tabela de links' : 'Tabela de cobranças'}>
      <table><thead><tr><th scope="col">Operação</th><th scope="col">Valor</th><th scope="col">Método</th><th scope="col">Status</th><th scope="col">Ações</th></tr></thead>
        <tbody>{rows.slice(page * 10, page * 10 + 10).map((row) => <tr key={row.id}>
          <td><strong title={row.id}>#{row.id.slice(0, 8)}</strong><small>{dateTime(row.created_at)}</small></td>
          <td><strong>{currency(row.amount_cents)}</strong></td><td>{methods[row.method]}</td><td>{createElement(Badge, { status: row.status })}</td>
          <td><div className="actions"><button className="secondary compact" aria-label={`Detalhes de ${row.id.slice(0, 8)}`} onClick={() => open(row)}>Detalhes</button>
            <button className="text-button compact" onClick={() => copy(links ? row.checkout_url : row.id)} disabled={links && !row.checkout_url}>{links ? 'Copiar link' : 'Copiar ID'}</button>
            {links && row.checkout_url && <a href={row.checkout_url} target="_blank" rel="noreferrer">Abrir checkout</a>}</div></td>
        </tr>)}</tbody></table>
    </div> : <p className="empty">{data.items.length ? 'Nenhum resultado para estes filtros.' : 'Nenhum registro ainda. Crie a primeira operação para começar.'}</p>}
    {createElement(Pager, { page, total: rows.length, onPage: setIndex })}
  </section>;
}

export function PaymentForm({ onSubmit, disabled }) {
  const [method, setMethod] = useState('PIX');
  const [provider, setProvider] = useState('sandbox');
  function submit(event) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    onSubmit({ amount_cents: Number(values.get('amount_cents')), method, provider,
      ...(method === 'PIX' && provider === 'mercado_pago' ? { payer_email: values.get('payer_email') } : {}) });
  }
  return <form className="stack" onSubmit={submit}>
    <label>Valor em centavos<input name="amount_cents" type="number" min="1" max="100000000" required /></label>
    <p className="muted">Exemplo: 2590 equivale a R$ 25,90.</p>
    <label>Método<select value={method} onChange={(event) => setMethod(event.target.value)}><option value="PIX">Pix</option><option value="CARD">Cartão</option></select></label>
    <label>Provedor<select value={provider} onChange={(event) => setProvider(event.target.value)}><option value="sandbox">Sandbox local</option><option value="mercado_pago">Mercado Pago (teste)</option></select></label>
    {method === 'PIX' && provider === 'mercado_pago' && <label>E-mail de teste do pagador<input name="payer_email" type="email" maxLength={254} required /></label>}
    <p className="info">Sem dinheiro real. Dados de cartão nunca são solicitados no painel.</p>
    <button className="primary" disabled={disabled}>{disabled ? 'Salvando…' : 'Criar no sandbox'}</button>
  </form>;
}

export function PaymentDetails({ row, copy }) {
  return <>
    <div className="detail-total"><strong>{currency(row.amount_cents)}</strong>{createElement(Badge, { status: row.status })}</div>
    <dl className="detail-list">
      <div><dt>ID da operação</dt><dd><code>{row.id}</code><button className="text-button" onClick={() => copy(row.id)}>Copiar ID</button></dd></div>
      <div><dt>Método</dt><dd>{methods[row.method]}</dd></div>
      <div><dt>Provedor</dt><dd>{row.provider}</dd></div>
      <div><dt>Chave de idempotência</dt><dd><code>{row.idempotency_key ?? 'Indisponível'}</code></dd></div>
    </dl>
    <h3>Linha do tempo</h3>
    <ol className="timeline"><li>Operação criada <time dateTime={row.created_at}>{dateTime(row.created_at)}</time></li>
      {row.updated_at !== row.created_at && <li>Última atualização · {statuses[row.status]} <time dateTime={row.updated_at}>{dateTime(row.updated_at)}</time></li>}</ol>
    {row.checkout_url && <div className="actions"><a className="primary" href={row.checkout_url} target="_blank" rel="noreferrer">Abrir checkout ↗</a>
      <button className="secondary" onClick={() => copy(row.checkout_url)}>Copiar checkout</button></div>}
  </>;
}
