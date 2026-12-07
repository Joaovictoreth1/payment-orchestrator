import { message } from './dashboard-language.ts';
import { createElement, useEffect, useState } from 'react';
import { api } from './dashboard-api.jsx';
import { currency } from './dashboard-data.ts';
import { Badge, dateTime, Pager } from './dashboard-payments.jsx';
import { SavedCards } from './dashboard-saved-cards.jsx';
import { RecordLabels } from './dashboard-record-metadata.jsx';

const defaultFilters = { query: '', status: '', sort: 'newest' };

export function Customers({ data, open, onCreate, savedViews }) {
  const [index, setIndex] = useState(0);
  const [filters, setFilters] = useState(defaultFilters);
  function apply(saved) {
    setFilters({ ...defaultFilters, ...saved });
    setIndex(0);
  }
  const query = filters.query.trim().toLowerCase();
  const rows = data.items.filter((row) => (query.startsWith('tag:') ? row.tags?.includes(query.slice(4).trim())
    : !query || [row.name, row.email, row.id].some((value) => value.toLowerCase().includes(query)))
    && (!filters.status || (filters.status === 'anonymized') === Boolean(row.anonymized_at)));
  if (filters.sort === 'oldest') rows.reverse();
  if (filters.sort === 'name') rows.sort((a, b) => a.name.localeCompare(b.name));
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  return <section className="panel records">
    <div className="section-header"><div><h2>{message('Customer directory')}</h2><p className="muted">{message("Associate payments and links to view a customer's history.")}</p></div>
      {onCreate && <button className="primary" onClick={onCreate}>{message('+ New customer')}</button>}</div>
    {data.truncated && <p className="muted">{message('Showing the 1,000 most recent customers.')}</p>}
    <div className="filters">
      <label>{message('Search customers')}<input type="search" maxLength={128} value={filters.query} placeholder={message('Name, email or tag:label')}
        onChange={(event) => apply({ ...filters, query: event.target.value })} /></label>
      <label>{message('Customer status')}<select value={filters.status} onChange={(event) => apply({ ...filters, status: event.target.value })}>
        <option value="">{message('All')}</option><option value="active">{message('Active')}</option>
        <option value="anonymized">{message('Anonymized')}</option>
      </select></label>
      <label>{message('Sort')}<select value={filters.sort} onChange={(event) => apply({ ...filters, sort: event.target.value })}>
        <option value="newest">{message('Newest first')}</option><option value="oldest">{message('Oldest first')}</option>
        <option value="name">{message('Name')}</option>
      </select></label>
    </div>
    {savedViews(filters, apply)}
    {rows.length ? <ul className="integration-list">{rows.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{row.name}</strong><small>{row.email}</small>{row.tags?.length > 0 && <small>{row.tags.join(', ')}</small>}</div>
      <button className="secondary" onClick={() => open(row)}>{message('View history')}</button>
    </li>)}</ul> : <p className="empty">{data.items.length ? message('No results for these filters.') : message('No customers yet.')}</p>}
    {createElement(Pager, { page, total: rows.length, onPage: setIndex })}
  </section>;
}

export function CustomerDetails({ row, merchantId, managePortal, copy, busy, onCardCharge, onExport, onAnonymize, onTaxId, onEditMetadata }) {
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState(null);
  const [portal, setPortal] = useState(null);
  const [portalOffset, setPortalOffset] = useState(0);
  const [portalRevision, setPortalRevision] = useState(0);
  const [portalError, setPortalError] = useState('');
  const [issuing, setIssuing] = useState(false);
  const [confirmErasure, setConfirmErasure] = useState(false);
  const portalPath = `customers/${row.id}/portal`;
  useEffect(() => {
    if (!managePortal) return;
    const controller = new AbortController();
    api(`${portalPath}?offset=${portalOffset}&limit=10`, { signal: controller.signal, merchantId })
      .then((links) => { if (!controller.signal.aborted) setPortal(links); })
      .catch((error) => { if (!controller.signal.aborted) setPortalError(error.message); });
    return () => controller.abort();
  }, [portalPath, portalOffset, portalRevision, managePortal, merchantId]);
  async function changeLink(path, method) {
    setIssuing(true); setPortalError('');
    try {
      await api(path, { method, merchantId });
      setPortalOffset(0);
      setPortalRevision((value) => value + 1);
    } catch (error) { setPortalError(error.message); } finally { setIssuing(false); }
  }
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
    {row.anonymized_at && <p>{message('Customer data anonymized.')}</p>}
    {onExport && <div className="stack">
      <h4>{message('Customer privacy')}</h4>
      <div className="actions">
        <button className="secondary" disabled={busy} onClick={onExport}>{message('Download customer JSON')}</button>
        {!row.anonymized_at && !confirmErasure && <button className="secondary" disabled={busy}
          onClick={() => setConfirmErasure(true)}>{message('Anonymize customer')}</button>}
      </div>
      {!row.anonymized_at && confirmErasure && <>
        <p>{message('This permanently removes identifying fields and revokes access links and saved cards. Payment history remains.')}</p>
        <div className="actions">
          <button className="secondary" disabled={busy} onClick={() => setConfirmErasure(false)}>{message('Cancel')}</button>
          <button className="primary" disabled={busy} onClick={onAnonymize}>{message('Confirm anonymization')}</button>
        </div>
      </>}
    </div>}
    {managePortal && !row.anonymized_at && <SavedCards customerId={row.id} merchantId={merchantId} onCharge={onCardCharge} />}
    {managePortal && !row.anonymized_at && <div className="stack">
      <button className="secondary" disabled={busy || issuing} onClick={() => changeLink(portalPath, 'POST')}>{message('Create portal link')}</button>
      {portalError && <p role="alert" className="notice error">{portalError}</p>}
      {portal && <><h4>{message('Active portal links')}</h4>
        {portal.items.length ? <><p className="muted">{message('Share only with this customer.')}</p>
          <ul className="integration-list">{portal.items.map((link) => <li key={link.id}>
            <span>{message('Expires at') + " "}{dateTime(link.expires_at)}</span>
            <div className="actions"><button className="secondary" onClick={() => copy(link.url)}>{message('Copy portal link')}</button>
              <a href={link.url} target="_blank" rel="noreferrer">{message('Open portal')}</a>
              <button className="secondary" disabled={busy || issuing} onClick={() => changeLink(`${portalPath}/${link.id}`, 'DELETE')}>{message('Revoke link')}</button>
            </div></li>)}</ul></> : <p className="muted">{message('No active links.')}</p>}
        {(portalOffset > 0 || portal.next_offset !== null) && <div className="actions">
          <button className="secondary" disabled={!portalOffset} onClick={() => setPortalOffset(portalOffset - 10)}>{message('Previous')}</button>
          <button className="secondary" disabled={portal.next_offset === null} onClick={() => setPortalOffset(portal.next_offset)}>{message('Next')}</button>
        </div>}</>}
    </div>}
    <dl className="detail-list">
      <div><dt>{message('Email')}</dt><dd>{row.email}</dd></div>
      {row.document && <div><dt>{message('Document')}</dt><dd>{row.document}</dd></div>}
      {row.tax_id && <div><dt>{row.tax_id.length === 11 ? 'CPF' : 'CNPJ'}</dt><dd>{row.tax_id}</dd></div>}
      <div><dt>{message('Total operations')}</dt><dd>{row.totals.count}</dd></div>
      <div><dt>{message('Gross paid')}</dt><dd>{currency(row.totals.paid_cents)}</dd></div>
      <div><dt>{message('Refunded total')}</dt><dd>{currency(row.totals.refunded_cents)}</dd></div>
    </dl>
    <RecordLabels row={row} onEdit={onEditMetadata} />
    {onTaxId && <form className="stack" key={row.tax_id} onSubmit={(event) => {
      event.preventDefault();
      onTaxId(new FormData(event.currentTarget).get('tax_id').trim() || null);
    }}>
      <label>{message('CPF or CNPJ (optional)')}<input name="tax_id" defaultValue={row.tax_id ?? ''} maxLength={24} autoComplete="off" /></label>
      <small>{message('Leave blank to remove it from invoices.')}</small>
      <button className="secondary" disabled={busy}>{message('Save tax ID')}</button>
    </form>}
    <h3>{message('Payment and link history')}</h3>
    {current?.error && <p role="alert" className="notice error">{current.error}</p>}
    {!charges && !current?.error && <p role="status">{message('Loading history…')}</p>}
    {charges && (charges.items.length ? <ul className="integration-list">{charges.items.map((charge) => <li key={charge.id}>
      <div><strong>{currency(charge.amount_cents)} · {charge.kind === 'charge' ? message('Payment') : 'Link'}</strong>
        <small>{dateTime(charge.created_at)}</small></div>{createElement(Badge, { status: charge.status })}
    </li>)}</ul> : <p className="empty">{message('No linked payments or links.')}</p>)}
    <div className="actions">
      <button className="secondary" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))}>{message('Previous')}</button>
      <button className="secondary" disabled={charges?.next_offset == null} onClick={() => setOffset(charges.next_offset)}>{message('Next')}</button>
    </div>
  </>;
}
