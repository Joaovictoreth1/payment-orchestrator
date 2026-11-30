import { createElement, useState } from 'react';
import { dateTime, Pager } from './dashboard-payments.jsx';

const deliveryStatus = (row) => row.delivered_at ? 'Entregue' : row.disabled_at ? 'Desativada' : row.attempts >= 6 ? 'Esgotada' : 'Aguardando';

export function Deliveries({ data, open, resend, busy }) {
  const [filter, setFilter] = useState('');
  const [index, setIndex] = useState(0);
  const rows = data.items.filter((row) => !filter || filter === deliveryStatus(row));
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  return <section className="panel records">
    <div className="section-header"><div><h2>Registro de entregas</h2><p className="muted">Acompanhe as retentativas automáticas e inspecione o evento enviado.</p></div>
      <label>Status<select value={filter} onChange={(event) => { setFilter(event.target.value); setIndex(0); }}>
        <option value="">Todos</option>{['Entregue', 'Aguardando', 'Esgotada', 'Desativada'].map((value) => <option key={value}>{value}</option>)}</select></label></div>
    {data.truncated && <p className="muted">Mostrando as mil entregas mais recentes.</p>}
    {rows.length ? <ul className="integration-list">{rows.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{row.event.type}</strong><small>{dateTime(row.created_at)} · {row.attempts} tentativa(s){row.replay_of ? ' · Reenvio manual' : ''}</small></div>
      <span className="pill">{deliveryStatus(row)}</span><div className="actions"><button className="secondary" onClick={() => open(row)}>Ver payload</button>
        {resend && !row.disabled_at && <button className="secondary" disabled={busy} onClick={() => resend(row)}>Reenviar</button>}</div>
    </li>)}</ul> : <p className="empty">{data.items.length ? 'Nenhuma entrega com este status.' : 'As entregas serão exibidas quando ocorrer um evento.'}</p>}
    {createElement(Pager, { page, total: rows.length, onPage: setIndex })}
  </section>;
}

export function Payload({ row, copy }) {
  const json = JSON.stringify(row.event, null, 2);
  return <><p>{deliveryStatus(row)} · {row.attempts} tentativa(s){row.last_status ? ` · HTTP ${row.last_status}` : ''}</p>
    {row.last_error && <p className="notice error">{row.last_error}</p>}
    {!row.delivered_at && deliveryStatus(row) === 'Aguardando' && <p>Próxima tentativa: {dateTime(row.next_attempt_at)}</p>}
    <pre>{json}</pre><button className="secondary" onClick={() => copy(json)}>Copiar JSON</button></>;
}

export function Integrations({ screen, data, onCreate, onRemove, onDeliveries }) {
  const keys = screen === 'api-keys';
  return <section className="panel records">
    <div className="section-header"><div><h2>{keys ? 'Chaves de teste' : 'Destinos cadastrados'}</h2>
      <p className="muted">{keys ? 'Use chaves revogáveis para autenticar sua integração com a API.' : 'Receba eventos assinados em endpoints HTTPS públicos.'}</p></div>
      <div className="actions">{!keys && <button className="secondary" onClick={onDeliveries}>Ver entregas</button>}
        {onCreate && <button className="primary" onClick={onCreate}>{keys ? '+ Nova chave' : '+ Novo endpoint'}</button>}</div></div>
    {data.items.length ? <ul className="integration-list">{data.items.map((row) => {
      const expired = keys && row.expires_at && Date.parse(row.expires_at) <= Date.now();
      const inactive = row.revoked_at || row.disabled_at || expired;
      return <li key={row.id}><div><strong>{keys ? row.name : row.url}</strong>
        <small>{keys && <><code>{row.prefix}…</code> · </>}{dateTime(row.created_at)}</small>
        {keys && <small>{row.scopes?.join(', ') ?? 'Acesso completo'} · {row.expires_at ? `Expira: ${dateTime(row.expires_at)}` : 'Sem expiração'}</small>}</div>
        <span className="pill">{expired && !row.revoked_at ? 'Expirada' : inactive ? 'Inativo' : 'Ativo'}</span>
        {onRemove && !inactive && <button className="secondary" onClick={() => onRemove(row)}>{keys ? 'Revogar' : 'Desativar'}</button>}</li>;
    })}</ul> : <p className="empty">{keys ? 'Nenhuma chave criada.' : 'Nenhum endpoint cadastrado.'}</p>}
  </section>;
}
