import { message } from './dashboard-language.ts';
import { useState } from 'react';
import { currency, exactCurrency, parseBrl } from './dashboard-data.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

const kinds = { capture: message('Capture'), fee: message('Fee'), refund: message('Refund'), dispute: message('Dispute'), dispute_reversal: message('Dispute reversal'), payout: message('Payout'),
  split: message('Transfer'), split_refund: message('Transfer refund'), split_dispute: message('Disputed transfer'), split_dispute_reversal: message('Disputed transfer reversal') };
const statuses = { open: message('Open'), won: message('Won'), lost: message('Lost') };

function exportStatement(items) {
  const fields = ['id', 'kind', 'source_id', 'charge_id', 'currency', 'amount_cents', 'counter_account', 'counter_cents', 'available_at', 'created_at'];
  const csv = [fields.join(','), ...items.map((entry) => fields.map((field) => entry[field] ?? '').join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: 'extrato-sandbox.csv' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Ledger({ data, busy, onPayout, onReport, onSettlement }) {
  const [index, setPage] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  const code = data.balance.currency;
  return <div className="stack">
    {onReport && <form className="panel stack" key={data.reports.cadence ?? 'off'} onSubmit={(event) => {
      event.preventDefault();
      onReport(new FormData(event.currentTarget).get('cadence') || null);
    }}>
      <h2>{message('Email reports')}</h2>
      <p className="muted">{message('Emails a UTC statement and revenue summary to the merchant.')}</p>
      <label>{message('Frequency')}<select name="cadence" defaultValue={data.reports.cadence ?? ''}>
        <option value="">{message('Disabled')}</option><option value="weekly">{message('Weekly')}</option><option value="monthly">{message('Monthly')}</option>
      </select></label>
      {data.reports.next_at && <p className="muted">{message('Next report:') + " "}{dateTime(data.reports.next_at)}</p>}
      <button className="secondary" disabled={busy}>{message('Save schedule')}</button>
    </form>}
    <section className="panel records"><h2>{message('Sandbox balance')}</h2>
      {onSettlement && <form className="stack" key={data.settlement.currency} onSubmit={(event) => {
        event.preventDefault();
        onSettlement(new FormData(event.currentTarget).get('currency'));
      }}>
        <label>{message('Settlement currency')}<select name="currency" defaultValue={data.settlement.currency} disabled={data.settlement.locked}>
          {['BRL', 'USD', 'EUR'].map((option) => <option key={option}>{option}</option>)}
        </select></label>
        {data.settlement.locked ? <p className="muted">{message('Settlement currency is locked after the first checkout or ledger entry.')}</p>
          : <button className="secondary" disabled={busy}>{message('Save settlement currency')}</button>}
      </form>}
      <dl className="detail-list">
        <div><dt>{message('Available')}</dt><dd><strong>{exactCurrency(data.balance.available_cents, undefined, code)}</strong></dd></div>
        <div><dt>{message('Pending settlement')}</dt><dd><strong>{exactCurrency(data.balance.pending_cents, undefined, code)}</strong></dd></div>
      </dl>
      {onPayout && <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        const input = String(new FormData(event.currentTarget).get('amount'));
        const amount = code === 'BRL' ? parseBrl(input) : Number(input);
        const allowed = amount !== null && amount >= 1 && amount <= 100_000_000 && BigInt(amount) <= BigInt(data.balance.available_cents);
        setInvalid(!allowed);
        if (allowed) onPayout(amount);
      }}>
        {code === 'BRL' ? <label>{message('Amount in Brazilian reais')}<input name="amount" inputMode="decimal" maxLength={24} required placeholder="R$ 25,90" /></label>
          : <label>{message('Amount in minor units')} ({code})<input name="amount" type="number" min="1" max="100000000" step="1" required /></label>}
        {invalid && <p className="notice error" role="alert">{message('Enter an amount within the available balance.')}</p>}
        <div className="actions"><button className="primary" disabled={busy || BigInt(data.balance.available_cents) < 1n}>{message('Simulate payout')}</button></div>
      </form>}
    </section>
    <section className="panel records">
      <div className="section-header"><div><h2>{message('Transaction statement')}</h2><p className="muted">{message('Every entry has an equal counter-entry.')}</p></div>
        <button className="secondary" disabled={!data.items.length} onClick={() => exportStatement(data.items)}>{message('Download CSV')}</button></div>
      {data.truncated && <p className="muted">{message('Showing and exporting the 1,000 most recent entries.')}</p>}
      {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
        <div><strong>{kinds[row.kind]}</strong><small>{dateTime(row.created_at)}{" " + message('· Settlement') + " "}{dateTime(row.available_at)}</small></div>
        <strong>{row.currency === 'BRL' ? currency(row.amount_cents) : exactCurrency(row.amount_cents, undefined, row.currency)}</strong></li>)}</ul> : <p className="empty">{message('No entries.')}</p>}
      <Pager page={page} total={data.items.length} onPage={setPage} />
    </section>
  </div>;
}

export function Disputes({ data, busy, onEvidence, onResolve, onCharge }) {
  const [index, setPage] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <section className="panel records"><h2>{message('Sandbox disputes')}</h2>
    <p className="muted">{message("Open a dispute from an approved payment's details. Submit evidence before the deadline.")}</p>
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{currency(row.amount_cents)} · {statuses[row.status]}</strong>
        <small>{message('Evidence deadline:') + " "}{dateTime(row.evidence_due_at)}</small>
        <button className="text-button" onClick={() => onCharge(row.charge_id)}>{message('View payment')}</button>
        {row.evidence && <p>{row.evidence}</p>}
        {row.status === 'open' && onEvidence && <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          onEvidence(row.id, new FormData(event.currentTarget).get('evidence'));
        }}>
          <label>{message('Evidence')}<textarea name="evidence" required maxLength={2000} defaultValue={row.evidence ?? ''} /></label>
          <div className="actions">
            <button className="secondary" disabled={busy || Date.parse(row.evidence_due_at) <= Date.now()}>{message('Submit evidence')}</button>
            <button className="secondary" type="button" disabled={busy} onClick={() => onResolve(row.id, 'won')}>{message('Simulate win')}</button>
            <button className="danger" type="button" disabled={busy} onClick={() => onResolve(row.id, 'lost')}>{message('Simulate loss')}</button>
          </div>
        </form>}
      </div>
    </li>)}</ul> : <p className="empty">{message('No disputes.')}</p>}
    <Pager page={page} total={data.items.length} onPage={setPage} />
  </section>;
}

export function Branding({ data, busy, onSave }) {
  return <section className="panel records"><h2>{message('Brand identity')}</h2>
    <p className="muted">{message('The name, logo and color appear in sandbox checkout and the customer portal.')}</p>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      onSave(Object.fromEntries(new FormData(event.currentTarget)));
    }}>
      <label>{message('Display name')}<input name="display_name" defaultValue={data.display_name} maxLength={80} required /></label>
      <label>{message('HTTPS logo URL')}<input type="url" name="logo_url" defaultValue={data.logo_url ?? ''} maxLength={500} placeholder="https://exemplo.com/logo.png" /></label>
      <label>{message('Brand color')}<input type="color" name="color" defaultValue={data.color} required /></label>
      <div className="actions"><button className="primary" disabled={busy}>{message('Save branding')}</button></div>
    </form>
  </section>;
}

export function Recipients({ data, busy, onCreate }) {
  const [index, setPage] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <section className="panel records">
    <h2>{message('Sandbox recipients')}</h2>
    {onCreate && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      onCreate(new FormData(event.currentTarget).get('name'));
    }}>
      <label>{message('Recipient name')}<input name="name" maxLength={120} required /></label>
      <div className="actions"><button className="primary" disabled={busy}>{message('Add recipient')}</button></div>
    </form>}
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) =>
      <li key={row.id}><div><strong>{row.name}</strong><small>{row.id}</small></div>
        <div>{message('Available:')} {exactCurrency(row.available_cents)}<small>{message('Pending:')} {exactCurrency(row.pending_cents)}</small></div></li>)}</ul>
      : <p className="empty">{message('No recipients yet.')}</p>}
    <Pager page={page} total={data.items.length} onPage={setPage} />
  </section>;
}
