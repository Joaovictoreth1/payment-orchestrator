import { dashboardLocale, message } from './dashboard-language.ts';
import { createElement, useEffect, useMemo, useRef, useState } from 'react';
import { currency, emptyFilters, filterPayments, formatBrlInput, methods, parseBrl, paymentCsv, statuses, validatePayment } from './dashboard-data.ts';
import { FieldError, fieldErrorProps, focusInvalid } from './dashboard-feedback.jsx';
import { RecordLabels } from './dashboard-record-metadata.jsx';

export const dateTime = (value) => new Date(value).toLocaleString(dashboardLocale(), { dateStyle: 'short', timeStyle: 'short' });

export function Badge({ status }) {
  return <span className={`status status-${status}`}>{statuses[status] ?? status}</span>;
}

export function Pager({ page, total, onPage, size = 10 }) {
  const last = Math.max(0, Math.ceil(total / size) - 1);
  return <div className="pagination">
    <span>{total ? page * size + 1 : 0}–{Math.min(total, (page + 1) * size)} {message('of')} {total}</span>
    <div className="actions"><button className="secondary" disabled={page === 0} onClick={() => onPage(page - 1)}>{message('Previous')}</button>
      <button className="secondary" disabled={page >= last} onClick={() => onPage(page + 1)}>{message('Next')}</button></div>
  </div>;
}

function download(rows, screen) {
  const url = URL.createObjectURL(new Blob([paymentCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: screen === 'charges' ? 'cobrancas.csv' : 'links.csv' });
  document.body.append(link);
  link.click();
  setTimeout(() => { link.remove(); URL.revokeObjectURL(url); }, 1000);
}

export function Payments({ data, screen, open, copy, onCreate, filters, index, onFilter, onReset, onPage, savedViews, onBulk }) {
  const [draft, setDraft] = useState(filters.query);
  const [selection, setSelection] = useState([]);
  const timer = useRef(null);
  useEffect(() => {
    function sync() {
      clearTimeout(timer.current);
      setDraft(filters.query);
    }
    sync();
    window.addEventListener('popstate', sync);
    return () => { clearTimeout(timer.current); window.removeEventListener('popstate', sync); };
  }, [filters.query]);
  const links = screen === 'payment-links';
  const rows = useMemo(() => filterPayments(data.items, filters), [data.items, filters]);
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  const visible = rows.slice(page * 10, page * 10 + 10);
  const selected = data.items.filter((row) => selection.includes(row.id));
  const selectedIds = selected.map(({ id }) => id);
  function toggle(ids, checked) {
    setSelection(checked ? [...new Set([...selectedIds, ...ids])].slice(0, 20) : selectedIds.filter((id) => !ids.includes(id)));
  }
  function change(event) {
    onFilter(event.target.name, event.target.value);
  }
  function search(event) {
    const value = event.target.value;
    setDraft(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onFilter('query', value), 250);
  }
  return <section className="panel records">
    <div className="section-header"><div><h2>{links ? message('Your links') : message('All payments')}</h2>
      <p className="muted">{message('Search by ID or provider, combine filters or export results.')}</p></div>
      <div className="actions"><button className="secondary" disabled={!rows.length} onClick={() => download(rows, screen)}>{message('↓ Export CSV')}</button>
        {onCreate && <button className="primary" onClick={onCreate}>{links ? message('+ New link') : message('+ New payment')}</button>}</div></div>
    <div className="filters">
      <label>{message('Search')}<input type="search" name="query" value={draft} onChange={search} maxLength={128} placeholder={links ? message('ID or provider') : message('ID, provider or tag:label')} /></label>
      <label>Status<select name="status" value={filters.status} onChange={change}><option value="">{message('All')}</option>
        {Object.entries(statuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>{message('Method')}<select name="method" value={filters.method} onChange={change}><option value="">{message('All')}</option>
        {Object.entries(methods).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>{message('From')}<input type="date" name="from" value={filters.from} max={filters.to || undefined} onChange={change} /></label>
      <label>{message('To')}<input type="date" name="to" value={filters.to} min={filters.from || undefined} onChange={change} /></label>
      <label>{message('Sort')}<select name="sort" value={filters.sort} onChange={change}><option value="newest">{message('Newest first')}</option>
        <option value="oldest">{message('Oldest first')}</option><option value="highest">{message('Highest amount')}</option><option value="lowest">{message('Lowest amount')}</option></select></label>
    </div>
    {savedViews?.({ ...filters, query: draft }, (apply) => {
      clearTimeout(timer.current);
      setDraft(apply.query ?? '');
    })}
    <div className="results"><span>{rows.length} {message('result(s)')}{data.truncated ? ' ' + message('· filtering the 1,000 most recent records') : ''}</span>
      {(draft || Object.keys(filters).some((key) => filters[key] !== emptyFilters[key])) && <button className="text-button" onClick={() => {
        clearTimeout(timer.current); setDraft(''); onReset();
      }}>{message('Clear filters')}</button>}</div>
    {!links && selected.length > 0 && <div className="actions" aria-label={message('Selected charge actions')}>
      <span role="status">{selected.length} {message('selected (maximum 20)')}</span>
      <button className="secondary" onClick={() => download(selected, screen)}>{message('Export selected')}</button>
      {onBulk && <><button className="secondary" onClick={() => onBulk('tags', selectedIds)}>{message('Tag selected')}</button>
        <button className="secondary" onClick={() => onBulk('refunds', selectedIds)}>{message('Refund selected')}</button></>}
      <button className="text-button" onClick={() => setSelection([])}>{message('Clear selection')}</button>
    </div>}
    {rows.length ? <div className="table-wrap" tabIndex="0" role="region" aria-label={links ? message('Payment links table') : message('Payments table')}>
      <table><thead><tr>{!links && <th scope="col"><input type="checkbox" aria-label={message('Select charges on this page')}
        checked={visible.every(({ id }) => selectedIds.includes(id))}
        disabled={!visible.every(({ id }) => selectedIds.includes(id)) && new Set([...selectedIds, ...visible.map(({ id }) => id)]).size > 20}
        onChange={(event) => toggle(visible.map(({ id }) => id), event.target.checked)} /></th>}
        <th scope="col">{message('Operation')}</th><th scope="col">{message('Amount')}</th><th scope="col">{message('Method')}</th><th scope="col">Status</th><th scope="col">{message('Actions')}</th></tr></thead>
        <tbody>{visible.map((row) => <tr key={row.id}>
          {!links && <td><input type="checkbox" aria-label={`${message('Select charge')} ${row.id.slice(0, 8)}`}
            checked={selectedIds.includes(row.id)} disabled={selected.length >= 20 && !selectedIds.includes(row.id)}
            onChange={(event) => toggle([row.id], event.target.checked)} /></td>}
          <td><strong title={row.id}>#{row.id.slice(0, 8)}</strong><small>{dateTime(row.created_at)}</small>
            {row.tags?.length > 0 && <small>{row.tags.join(', ')}</small>}</td>
          <td><strong>{currency(row.amount_cents)}</strong></td><td>{methods[row.method]}</td><td>{createElement(Badge, { status: row.status })}</td>
          <td><div className="actions"><button className="secondary compact" aria-label={`${message('Details for')} ${row.id.slice(0, 8)}`} onClick={() => open(row)}>{message('Details')}</button>
            <button className="text-button compact" onClick={() => copy(links ? row.checkout_url : row.id)} disabled={links && !row.checkout_url}>{links ? message('Copy link') : message('Copy ID')}</button>
            {links && row.checkout_url && <a href={row.checkout_url} target="_blank" rel="noreferrer">{message('Open checkout')}</a>}</div></td>
        </tr>)}</tbody></table>
    </div> : <p className="empty">{data.items.length ? message('No results for these filters.') : message('No records yet. Create your first transaction to get started.')}</p>}
    {createElement(Pager, { page, total: rows.length, onPage })}
  </section>;
}

export function PaymentForm({ onSubmit, disabled, customers = [], recipients = [], allowCredit }) {
  const [method, setMethod] = useState('PIX');
  const [provider, setProvider] = useState('sandbox');
  const [amount, setAmount] = useState('');
  const [payerEmail, setPayerEmail] = useState('');
  const [customer, setCustomer] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [splitRecipients, setSplitRecipients] = useState([]);
  const [splitError, setSplitError] = useState(false);
  const [dueDays, setDueDays] = useState('3');
  const { cents, errors } = validatePayment(amount, method, provider, payerEmail);
  const shown = attempted ? errors : {};
  const canApplyCredit = allowCredit && customer && provider === 'sandbox' && method !== 'BOLETO' && !splitRecipients.length;
  function submit(event) {
    event.preventDefault();
    setAttempted(true);
    if (Object.values(errors).some(Boolean)) { focusInvalid(event.currentTarget, errors); return; }
    const form = new FormData(event.currentTarget);
    const splits = provider === 'sandbox' ? splitRecipients.map((recipient_id) => ({
      recipient_id, kind: form.get(`kind-${recipient_id}`), value: Number(form.get(`value-${recipient_id}`)),
    })) : [];
    const invalid = splits.some(({ value, kind }) => !Number.isInteger(value) || value < 1 || value > (kind === 'percent' ? 10000 : 100000000));
    setSplitError(invalid);
    if (invalid) return;
    onSubmit({ amount_cents: cents, method, provider,
      ...(customer ? { customer_id: customer } : {}),
      ...(canApplyCredit && form.has('apply_credit') ? { apply_credit: true } : {}),
      ...(method === 'BOLETO' ? { boleto_due_days: Number(dueDays) } : {}),
      ...(splits.length ? { splits } : {}),
      ...(method === 'PIX' && provider === 'mercado_pago' ? { payer_email: payerEmail.trim() } : {}) });
  }
  return <form className="stack" onSubmit={submit} noValidate>
    <label>{message('Amount in Brazilian reais')}<input name="amount" type="text" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)}
      onBlur={() => { const value = parseBrl(amount); if (value !== null) setAmount(formatBrlInput(value)); }}
      placeholder="R$ 25,90" maxLength={24} required {...fieldErrorProps('amount', shown, 'amount-hint')} />
      {createElement(FieldError, { name: 'amount', message: shown.amount })}</label>
    <p id="amount-hint" className="muted">{message('Enter the amount in Brazilian reais, using a comma for decimals (e.g. 25,90).')}</p>
    <label>{message('Method')}<select value={method} onChange={(event) => setMethod(event.target.value)}><option value="PIX">Pix</option><option value="CARD">{message('Card')}</option>
      {provider === 'sandbox' && <option value="BOLETO">Boleto</option>}</select></label>
    <label>{message('Provider')}<select value={provider} onChange={(event) => setProvider(event.target.value)}><option value="sandbox">{message('Local sandbox')}</option>
      {method !== 'BOLETO' && <option value="mercado_pago">{message('Mercado Pago (test)')}</option>}</select></label>
    {method === 'BOLETO' && <label>{message('Due date (UTC days)')}<input type="number" min="1" max="30" value={dueDays}
      onChange={(event) => setDueDays(event.target.value)} required /></label>}
    {customers.length > 0 && <label>{message('Customer (optional)')}<select value={customer} onChange={(event) => setCustomer(event.target.value)}>
      <option value="">{message('No customer')}</option>{customers.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.email}</option>)}
    </select></label>}
    {canApplyCredit && <label><input name="apply_credit" type="checkbox" />{message('Apply available customer credit')}</label>}
    {method === 'PIX' && provider === 'mercado_pago' && <label>{message('Payer test email')}<input name="payer_email" type="email" maxLength={254}
      value={payerEmail} onChange={(event) => setPayerEmail(event.target.value)} required {...fieldErrorProps('payer_email', shown)} />
      {createElement(FieldError, { name: 'payer_email', message: shown.payer_email })}</label>}
    {provider === 'sandbox' && recipients.length > 0 && <fieldset className="stack"><legend>{message('Transfers (optional)')}</legend>
      <label>{message('Add another recipient')}<select value="" disabled={splitRecipients.length >= 20} onChange={(event) => {
        if (event.target.value) setSplitRecipients([...splitRecipients, event.target.value]);
      }}><option value="">{message('Select a recipient')}</option>
        {recipients.filter((row) => !splitRecipients.includes(row.id)).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      {splitRecipients.map((id) => <div className="stack" key={id}>
        <strong>{recipients.find((row) => row.id === id)?.name}</strong>
        <label>{message('Type')}<select name={`kind-${id}`}><option value="fixed">{message('Fixed amount in cents')}</option><option value="percent">{message('Percentage (100 = 1%)')}</option></select></label>
        <label>{message('Transfer amount')}<input name={`value-${id}`} type="number" min="1" /></label>
        <button className="secondary" type="button" onClick={() => setSplitRecipients(splitRecipients.filter((recipient) => recipient !== id))}>{message('Remove transfer')}</button>
      </div>)}
      {splitError && <p className="notice error" role="alert">{message('Enter positive whole-number transfers within the limit.')}</p>}
    </fieldset>}
    <p className="info">{message('No real money. The dashboard never asks for card data.')}</p>
    <button className="primary" disabled={disabled}>{disabled ? message('Saving…') : message('Create in sandbox')}</button>
  </form>;
}

const eventLabels = {
  created: message('Operation created'), provider_submitted: message('Submitted to the provider'), approved: message('Payment approved'),
  declined: message('Payment declined'), paid: message('Pix paid'), refunded: message('Refund approved'),
  webhook_delivered: message('Webhook delivered'), webhook_failed: message('Webhook delivery failed'),
  'dispute.opened': message('Dispute opened'), 'dispute.evidence_submitted': message('Evidence submitted'),
  'dispute.won': message('Dispute won'), 'dispute.lost': message('Dispute lost'),
  'charge.expired': message('Boleto expired'),
  risk_blocked: message('Blocked by risk rule'), review_approved: message('Review approved'), review_declined: message('Review declined'),
};

const refundReasonLabels = { duplicate: message('Duplicate payment'), requested_by_customer: message('Requested by customer'),
  service_issue: message('Service issue'), other: message('Other reason') };
const refundEventLabels = { 'refund.awaiting_approval': message('Refund awaiting approval'),
  'refund.approval_granted': message('Second approval recorded'), 'refund.rejected': message('Refund rejected.') };

export function BulkCharges({ action, ids, busy, result, onSubmit }) {
  if (result) {
    const problems = { missing: message('Payment not found'), balance: message('No refundable balance'),
      unavailable: message('Refund provider unavailable'), conflict: message('Refund request conflict') };
    const states = { ...statuses, pending: message('Pending with provider'), failed: message('Refund failed'),
      awaiting_approval: message('Refund awaiting approval'), rejected: message('Refund rejected.') };
    return <section className="stack"><h3>{message('Bulk refund results')}</h3><ul className="integration-list">
      {result.map(({ charge_id, refund, error }) => <li key={charge_id}><code>{charge_id}</code>
        {refund ? <span>{currency(refund.amount_cents)} · {states[refund.status]}</span> : <span>{problems[error]}</span>}</li>)}
    </ul></section>;
  }
  const refund = action === 'refunds';
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const reason = fields.get('reason');
    onSubmit(refund ? { charge_ids: ids, confirm: fields.has('confirm'), ...(reason ? { reason } : {}) }
      : { charge_ids: ids, tag: fields.get('tag') });
  }}>
    <p>{ids.length} {message('selected charge(s)')}</p>
    {refund ? <>
      <p>{message('This requests the full remaining balance for each selected charge. Approval rules still apply.')}</p>
      <label>{message('Refund reason (optional)')}<select name="reason"><option value="">{message('No reason')}</option>
        {Object.entries(refundReasonLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      <label><input type="checkbox" name="confirm" required />{message('I confirm these refund requests')}</label>
    </> : <label>{message('Tag')}<input name="tag" required maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,31}" /></label>}
    <button className={refund ? 'danger' : 'primary'} disabled={busy}>{refund ? message('Confirm selected refunds') : message('Apply tag')}</button>
  </form>;
}

export function PaymentDetails({ row, copy, onRefund, onDispute, onReview, onHostInvoice, onRefundDecision, currentUser, busy, onEditMetadata }) {
  const [hosted, setHosted] = useState(null);
  const paid = ['approved', 'partially_refunded', 'refunded'].includes(row.status);
  const contestable = !row.dispute_status && row.provider === 'sandbox' && paid && row.amount_cents > row.refunded_cents && !row.pending_refund_cents;
  const refundBlocked = row.dispute_status === 'open' || row.dispute_status === 'lost';
  return <>
    <div className="detail-total"><strong>{currency(row.amount_cents)}</strong>{createElement(Badge, { status: row.status })}</div>
    {onReview && row.status === 'requires_review' && <div className="actions">
      <button className="primary" disabled={busy} onClick={() => onReview(row, 'approve')}>{message('Approve review')}</button>
      <button className="danger" disabled={busy} onClick={() => onReview(row, 'decline')}>{message('Decline review')}</button>
    </div>}
    <dl className="detail-list">
      <div><dt>{message('Operation ID')}</dt><dd><code>{row.id}</code><button className="text-button" onClick={() => copy(row.id)}>{message('Copy ID')}</button></dd></div>
      <div><dt>{message('Method')}</dt><dd>{methods[row.method]}</dd></div>
      <div><dt>{message('Provider')}</dt><dd>{row.provider}</dd></div>
      <div><dt>{message('Idempotency key')}</dt><dd><code>{row.idempotency_key ?? message('Unavailable')}</code></dd></div>
      {row.customer_id && <div><dt>{message('Customer')}</dt><dd><code>{row.customer_id}</code></dd></div>}
      {row.credit_cents > 0 && <div><dt>{['declined', 'expired'].includes(row.status) ? message('Credit restored') : message('Applied credit')}</dt>
        <dd>{currency(row.credit_cents)}</dd></div>}
      {row.refunded_cents > 0 && <div><dt>{message('Total refunded')}</dt><dd>{currency(row.refunded_cents)}</dd></div>}
      {row.pending_refund_cents > 0 && <div><dt>{message('Pending refund')}</dt><dd>{currency(row.pending_refund_cents)}</dd></div>}
      {row.boleto && <div><dt>{message('Boleto due date (UTC)')}</dt><dd>{row.boleto.due_date}</dd></div>}
    </dl>
    {row.kind === 'charge' && <RecordLabels row={row} onEdit={onEditMetadata} />}
    {row.refund_approvals?.length > 0 && <section><h3>{message('Refunds awaiting approval')}</h3>
      <ul className="integration-list">{row.refund_approvals.map((refund) => <li key={refund.id}>
        <span>{currency(refund.amount_cents)}{refund.reason && ` · ${refundReasonLabels[refund.reason]}`}</span>
        {onRefundDecision && refund.requested_by !== currentUser && <div className="actions">
          <button disabled={busy} onClick={() => onRefundDecision(row, refund, 'approve')}>{message('Approve refund')}</button>
          <button disabled={busy} onClick={() => onRefundDecision(row, refund, 'reject')}>{message('Reject refund')}</button>
        </div>}
      </li>)}</ul>
    </section>}
    <h3>{message('Timeline')}</h3>
    <ol className="timeline">{(row.events ?? [{ id: 'created', type: 'created', created_at: row.created_at }]).map((event) => <li key={event.id}>
      {eventLabels[event.type] ?? statuses[event.type] ?? refundEventLabels[event.type] ?? event.type}
      {event.type === 'refunded' && event.data?.amount_cents != null && ` · ${currency(event.data.amount_cents)}`}
      {event.data?.attempt != null && ` ${message('· Attempt')} ${event.data.attempt}${event.data.http_status ? ` (HTTP ${event.data.http_status})` : ''}`}
      <time dateTime={event.created_at}>{dateTime(event.created_at)}</time></li>)}</ol>
    {onRefund && row.kind === 'charge' && paid && !refundBlocked
      && row.refunded_cents + (row.pending_refund_cents ?? 0) < row.amount_cents && <div className="actions">
      <button className="secondary" onClick={() => onRefund(row)}>{message('Issue refund')}</button></div>}
    {paid && <div className="actions"><a className="secondary" href={`/dashboard/v1/invoices/${row.id}`}>{message('Download invoice PDF')}</a>
      {onDispute && contestable && <button className="secondary" onClick={() => onDispute(row)}>{message('Simulate dispute')}</button>}</div>}
    {onHostInvoice && row.provider === 'sandbox' && (paid || row.status === 'pending') && <div className="actions">
      <button className="secondary" disabled={busy} onClick={() => onHostInvoice(row, setHosted)}>{message('Create hosted invoice link')}</button>
      {hosted && <><a className="secondary" href={hosted.url} target="_blank" rel="noreferrer">{message('Open hosted invoice')}</a>
        <button className="secondary" onClick={() => copy(hosted.url)}>{message('Copy hosted invoice URL')}</button></>}
    </div>}
    {row.checkout_url && <div className="actions"><a className="primary" href={row.checkout_url} target="_blank" rel="noreferrer">{message('Open checkout ↗')}</a>
      <button className="secondary" onClick={() => copy(row.checkout_url)}>{message('Copy checkout URL')}</button></div>}
  </>;
}

export function RefundForm({ row, onSubmit, disabled }) {
  const available = row.amount_cents - row.refunded_cents - (row.pending_refund_cents ?? 0);
  const [amount, setAmount] = useState('');
  const [invalid, setInvalid] = useState(false);
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const cents = amount.trim() ? parseBrl(amount) : undefined;
    if (cents === null || (cents !== undefined && (cents < 1 || cents > available))) { setInvalid(true); return; }
    onSubmit(row, cents, new FormData(event.currentTarget).get('reason'));
  }}>
    <p>{message('Remaining refundable balance:') + " "}<strong>{currency(available)}</strong>.</p>
    <label>{message('Refund amount in Brazilian reais')}<input name="refund-amount" inputMode="decimal" placeholder={(available / 100).toFixed(2).replace('.', ',')}
      maxLength={24} value={amount} onChange={(event) => { setAmount(event.target.value); setInvalid(false); }}
      aria-invalid={invalid || undefined} aria-describedby="refund-help" /></label>
    <p id="refund-help" className={invalid ? 'notice error' : 'muted'} role={invalid ? 'alert' : undefined}>
      {invalid ? message('Enter a positive amount up to the remaining refundable balance.') : message('Leave blank to refund the full available balance.')}</p>
    <label>{message('Refund reason (optional)')}<select name="reason">
      <option value="">{message('No reason')}</option>
      {Object.entries(refundReasonLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select></label>
    <button className="primary" disabled={disabled}>{disabled ? message('Submitting…') : message('Confirm refund')}</button>
  </form>;
}
