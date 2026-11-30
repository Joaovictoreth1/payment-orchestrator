import { createElement, useEffect, useState } from 'react';
import { api } from './dashboard-api.jsx';
import { currency } from './dashboard-data.ts';
import { Badge, dateTime, Pager } from './dashboard-payments.jsx';

export function Customers({ data, open, onCreate }) {
  const [index, setIndex] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <section className="panel records">
    <div className="section-header"><div><h2>Cadastro de clientes</h2><p className="muted">Vincule cobranças e links para acompanhar o histórico por cliente.</p></div>
      {onCreate && <button className="primary" onClick={onCreate}>+ Novo cliente</button>}</div>
    {data.truncated && <p className="muted">Mostrando os mil cadastros mais recentes.</p>}
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{row.name}</strong><small>{row.email}</small></div>
      <button className="secondary" onClick={() => open(row)}>Ver histórico</button>
    </li>)}</ul> : <p className="empty">Nenhum cliente cadastrado.</p>}
    {createElement(Pager, { page, total: data.items.length, onPage: setIndex })}
  </section>;
}

export function CustomerDetails({ row, issuePortal, copy, busy }) {
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState(null);
  const [portal, setPortal] = useState(null);
  const [portalError, setPortalError] = useState('');
  const [issuing, setIssuing] = useState(false);
  useEffect(() => {
    if (!offset) return;
    const controller = new AbortController();
    api(`customers/${row.id}?offset=${offset}`, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setResult({ offset, charges: data.charges });
    }).catch((failure) => {
      if (!controller.signal.aborted) setResult({ offset, error: failure.message });
    });
    return () => controller.abort();
  }, [row.id, offset]);
  const current = result?.offset === offset ? result : null;
  const charges = !offset ? row.charges : current?.charges;
  return <>
    <h3>{row.name}</h3>
    {issuePortal && <div className="stack">
      <button className="secondary" disabled={busy || issuing} onClick={async () => {
        setIssuing(true); setPortalError('');
        try { setPortal(await issuePortal()); } catch (error) { setPortalError(error.message); } finally { setIssuing(false); }
      }}>Gerar link do portal</button>
      {portalError && <p role="alert" className="notice error">{portalError}</p>}
      {portal && <><p className="muted">Expira em {dateTime(portal.expires_at)}. Compartilhe apenas com este cliente.</p>
        <div className="actions"><button className="secondary" onClick={() => copy(portal.url)}>Copiar link do portal</button>
          <a href={portal.url} target="_blank" rel="noreferrer">Abrir portal</a></div></>}
    </div>}
    <dl className="detail-list">
      <div><dt>E-mail</dt><dd>{row.email}</dd></div>
      {row.document && <div><dt>Documento</dt><dd>{row.document}</dd></div>}
      <div><dt>Total de operações</dt><dd>{row.totals.count}</dd></div>
      <div><dt>Pago (bruto)</dt><dd>{currency(row.totals.paid_cents)}</dd></div>
      <div><dt>Reembolsado</dt><dd>{currency(row.totals.refunded_cents)}</dd></div>
    </dl>
    <h3>Histórico de cobranças e links</h3>
    {current?.error && <p role="alert" className="notice error">{current.error}</p>}
    {!charges && !current?.error && <p role="status">Carregando histórico…</p>}
    {charges && (charges.items.length ? <ul className="integration-list">{charges.items.map((charge) => <li key={charge.id}>
      <div><strong>{currency(charge.amount_cents)} · {charge.kind === 'charge' ? 'Cobrança' : 'Link'}</strong>
        <small>{dateTime(charge.created_at)}</small></div>{createElement(Badge, { status: charge.status })}
    </li>)}</ul> : <p className="empty">Nenhuma operação vinculada.</p>)}
    <div className="actions">
      <button className="secondary" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))}>Anterior</button>
      <button className="secondary" disabled={charges?.next_offset == null} onClick={() => setOffset(charges.next_offset)}>Próxima</button>
    </div>
  </>;
}
