import { message } from './dashboard-language.ts';
import { createElement, useState } from 'react';
import { dateTime, Pager } from './dashboard-payments.jsx';

const deliveryStatus = (row) => row.delivered_at ? message('Delivered') : row.disabled_at ? message('Disabled endpoint') : row.attempts >= 6 ? message('Exhausted') : message('Waiting');

export function Deliveries({ data, open, resend, busy }) {
  const [filter, setFilter] = useState('');
  const [eventType, setEventType] = useState('');
  const [index, setIndex] = useState(0);
  const eventTypes = [...new Set(data.items.map((row) => row.event.type))].sort();
  const rows = data.items.filter((row) => (!filter || filter === deliveryStatus(row)) && (!eventType || row.event.type === eventType));
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  return <section className="panel records">
    <div className="section-header"><div><h2>{message('Delivery log')}</h2><p className="muted">{message('Track automatic retries and inspect the event sent.')}</p></div>
      <label>Status<select value={filter} onChange={(event) => { setFilter(event.target.value); setIndex(0); }}>
        <option value="">{message('All')}</option>{[message('Delivered'), message('Waiting'), message('Exhausted'), message('Disabled endpoint')].map((value) => <option key={value}>{value}</option>)}</select></label>
      <label>{message('Event type')}<select value={eventType} onChange={(event) => { setEventType(event.target.value); setIndex(0); }}>
        <option value="">{message('All')}</option>{eventTypes.map((value) => <option key={value}>{value}</option>)}</select></label></div>
    {data.truncated && <p className="muted">{message('Showing the 1,000 most recent deliveries.')}</p>}
    {rows.length ? <ul className="integration-list">{rows.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{row.event.type}</strong><small>{dateTime(row.created_at)} · {row.attempts} {message('attempt(s)')}{row.replay_of ? ' ' + message('· Manual resend') : ''}</small></div>
      <span className="pill">{deliveryStatus(row)}</span><div className="actions"><button className="secondary" onClick={() => open(row)}>{message('View payload')}</button>
        {resend && !row.disabled_at && <button className="secondary" disabled={busy} onClick={() => resend(row)}>{message('Resend')}</button>}</div>
    </li>)}</ul> : <p className="empty">{data.items.length ? message('No deliveries with this status.') : message('Deliveries will appear when an event occurs.')}</p>}
    {createElement(Pager, { page, total: rows.length, onPage: setIndex })}
  </section>;
}

export function ApiRequestLogs({ data }) {
  const [index, setIndex] = useState(0);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const rows = failuresOnly ? data.items.filter((row) => row.status >= 400) : data.items;
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  return <section className="panel records">
    <div className="section-header"><p>{message('Authenticated API requests from the last 30 days.')}</p>
      <label><input type="checkbox" checked={failuresOnly} onChange={(event) => { setFailuresOnly(event.target.checked); setIndex(0); }} />
        {message('Errors only')}</label></div>
    {data.truncated && <p className="muted">{message('Showing the 1,000 most recent requests.')}</p>}
    {rows.length ? <ul className="integration-list">{rows.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{row.method} {row.route}</strong><small>{dateTime(row.created_at)} · {row.duration_ms} ms</small><small><code>{row.id}</code></small></div>
      <span className="pill">HTTP {row.status}</span>
    </li>)}</ul> : <p className="empty">{message('No matching API requests.')}</p>}
    {createElement(Pager, { page, total: rows.length, onPage: setIndex })}
  </section>;
}

export function Payload({ row, copy }) {
  const json = JSON.stringify(row.event, null, 2);
  return <><p>{deliveryStatus(row)} · {row.attempts} {message('attempt(s)')}{row.last_status ? ` · HTTP ${row.last_status}` : ''}</p>
    {row.last_error && <p className="notice error">{row.last_error}</p>}
    {!row.delivered_at && deliveryStatus(row) === message('Waiting') && <p>{message('Next attempt:') + " "}{dateTime(row.next_attempt_at)}</p>}
    <pre>{json}</pre><button className="secondary" onClick={() => copy(json)}>{message('Copy JSON')}</button></>;
}

export function Integrations({ screen, data, onCreate, onRemove, onDeliveries }) {
  const keys = screen === 'api-keys';
  return <section className="panel records">
    <div className="section-header"><div><h2>{keys ? message('Test keys') : message('Registered destinations')}</h2>
      <p className="muted">{keys ? message('Use revocable keys to authenticate your API integration.') : message('Receive signed events at public HTTPS endpoints.')}</p></div>
      <div className="actions">{!keys && <button className="secondary" onClick={onDeliveries}>{message('View deliveries')}</button>}
        {onCreate && <button className="primary" onClick={onCreate}>{keys ? message('+ New key') : message('+ New endpoint')}</button>}</div></div>
    {data.items.length ? <ul className="integration-list">{data.items.map((row) => {
      const expired = keys && row.expires_at && Date.parse(row.expires_at) <= Date.now();
      const inactive = row.revoked_at || row.disabled_at || expired;
      return <li key={row.id}><div><strong>{keys ? row.name : row.url}</strong>
        <small>{keys && <><code>{row.prefix}…</code> · </>}{dateTime(row.created_at)}</small>
        {keys && <small>{row.scopes?.join(', ') ?? message('Full access')} · {row.expires_at ? `${message('Expires:')} ${dateTime(row.expires_at)}` : message('No expiration')}</small>}</div>
        <span className="pill">{expired && !row.revoked_at ? message('Expired key') : inactive ? message('Inactive') : message('Active key')}</span>
        {onRemove && !inactive && <button className="secondary" onClick={() => onRemove(row)}>{keys ? message('Revoke') : message('Disable')}</button>}</li>;
    })}</ul> : <p className="empty">{keys ? message('No keys yet.') : message('No endpoints yet.')}</p>}
  </section>;
}
