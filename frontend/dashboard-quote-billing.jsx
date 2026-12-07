import { useRef, useState } from 'react';
import { currency } from './dashboard-data.ts';
import { message } from './dashboard-language.ts';
import { Pager } from './dashboard-payments.jsx';
import { TaxFields, taxFields } from './dashboard-tax.jsx';

function BillingForm({ title, resource, customers, busy, onWrite }) {
  const attempt = useRef(null);
  return <form className="panel stack" onSubmit={async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const input = { customer_id: fields.get('customer'), description: fields.get('description'),
      amount_cents: Number(fields.get('amount')), ...taxFields(fields) };
    const fingerprint = JSON.stringify(input);
    if (attempt.current?.fingerprint !== fingerprint) attempt.current = { fingerprint, key: crypto.randomUUID() };
    if (await onWrite(resource, input, attempt.current.key)) {
      attempt.current = null;
      form.reset();
    }
  }}>
    <h2>{title}</h2>
    <label>{message('Customer')}<select name="customer" required>
      {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name} · {customer.email}</option>)}
    </select></label>
    <label>{message('Description')}<input name="description" required maxLength={500} /></label>
    <label>{message('Amount in BRL cents')}<input name="amount" type="number" required min="1" max="100000000" step="1" /></label>
    {resource === 'quotes' && <TaxFields />}
    <button className="primary" disabled={busy}>{title}</button>
  </form>;
}

function BillingRows({ title, rows, children }) {
  const [index, setIndex] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  return <section className="panel records">
    <h2>{title}</h2>
    {rows.length ? <ul className="integration-list">{rows.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      {children(row)}
    </li>)}</ul> : <p className="empty">{message('No entries.')}</p>}
    <Pager page={page} total={rows.length} onPage={setIndex} />
  </section>;
}

export function QuoteBilling({ data, busy, canWrite, onWrite, onCharge }) {
  const names = new Map(data.customers.map(({ id, name }) => [id, name]));
  return <div className="stack">
    {data.truncated && <p className="muted">{message('Only the most recent records are shown.')}</p>}
    {canWrite && (data.customers.length ? <>
      <BillingForm title={message('Create quote')} resource="quotes" customers={data.customers} busy={busy} onWrite={onWrite} />
      <BillingForm title={message('Issue credit note')} resource="credit-notes" customers={data.customers} busy={busy} onWrite={onWrite} />
    </> : <p>{message('Add a customer before creating a quote or credit note.')}</p>)}
    <BillingRows title={message('Quotes')} rows={data.quotes}>{(row) => <>
      <div><strong>{row.description}</strong><small>{names.get(row.customer_id) ?? row.customer_id} · {currency(row.total_cents ?? row.amount_cents)}</small>
        {row.tax_cents != null && <small>{message('Tax:')} {currency(row.tax_cents)}</small>}
        {!!row.credit_cents && <small>{message('Applied credit:')}{' '}{currency(row.credit_cents)}</small>}
        {row.invoice_number && <small>{message('Invoice number:')}{' '}{row.invoice_number}</small>}
      </div>
      {row.charge_id ? <button className="secondary" onClick={() => onCharge(row.charge_id)}>{message('View payment')}</button>
        : canWrite && <button className="secondary" disabled={busy} onClick={() => onWrite(`quotes/${row.id}/convert`)}>
          {message('Convert quote')}</button>}
    </>}</BillingRows>
    <BillingRows title={message('Credit notes')} rows={data.credits}>{(row) => <>
      <div><strong>{row.description}</strong><small>{names.get(row.customer_id) ?? row.customer_id} · {currency(row.amount_cents)}</small></div>
      <span>{message('Remaining credit:')}{' '}{currency(row.remaining_cents)}</span>
    </>}</BillingRows>
  </div>;
}
