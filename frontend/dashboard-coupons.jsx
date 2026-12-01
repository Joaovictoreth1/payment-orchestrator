import { message } from './dashboard-language.ts';
import { useState } from 'react';
import { currency } from './dashboard-data.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

export function Coupons({ data, create, edit }) {
  const [index, setIndex] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <section className="panel records">
    <div className="section-header"><div><h2>{message('Subscription coupons')}</h2><p className="muted">{message('Discounts for upcoming billing periods.')}</p></div>
      {create && <button className="primary" onClick={create}>{message('+ New coupon')}</button>}</div>
    {data.truncated && <p className="muted">{message('Showing the 1,000 most recent coupons.')}</p>}
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{row.code}</strong><small>{row.kind === 'percent' ? `${row.value}%` : currency(row.value)} · {row.periods ? `${row.periods} ${message('billing period(s)')}` : message('Forever')}</small>
        <small>{row.redeemed}{row.max_redemptions ? ` / ${row.max_redemptions}` : ''}{" " + message('use(s) ·') + " "}{row.expires_at ? dateTime(row.expires_at) : message('No expiration')}</small></div>
      {edit && <button className="secondary" onClick={() => edit(row)}>{message('Edit')}</button>}
    </li>)}</ul> : <p className="empty">{message('No coupons yet.')}</p>}
    <Pager page={page} total={data.items.length} onPage={setIndex} />
  </section>;
}

export function CouponForm({ row, busy, save, archive }) {
  const [kind, setKind] = useState(row?.kind ?? 'percent');
  const [confirm, setConfirm] = useState(false);
  const expiry = row?.expires_at ? new Date(row.expires_at) : null;
  const local = expiry ? new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '';
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const selectedExpiry = fields.get('expires_at');
    const expiresAt = selectedExpiry === local ? row?.expires_at ?? null : selectedExpiry ? new Date(selectedExpiry).toISOString() : null;
    save({ code: fields.get('code'), kind, value: Number(fields.get('value')), periods: Number(fields.get('periods')) || null,
      max_redemptions: Number(fields.get('max_redemptions')) || null, expires_at: expiresAt });
  }}>
    <label>{message('Code')}<input name="code" defaultValue={row?.code} maxLength={40} pattern="[A-Za-z0-9_\-]+" required /></label>
    <label>{message('Type')}<select value={kind} onChange={(event) => setKind(event.target.value)}><option value="percent">{message('Percentage')}</option><option value="fixed">{message('Fixed amount')}</option></select></label>
    <label>{kind === 'percent' ? message('Percentage (%)') : message('Amount in cents')}<input name="value" type="number" min={1} max={kind === 'percent' ? 100 : 100_000_000} defaultValue={row?.value} required /></label>
    <label>{message('Periods (blank: forever)')}<input name="periods" type="number" min={1} max={1200} defaultValue={row?.periods ?? ''} /></label>
    <label>{message('Maximum uses (optional)')}<input name="max_redemptions" type="number" min={1} max={1_000_000_000} defaultValue={row?.max_redemptions ?? ''} /></label>
    <label>{message('Expiration (optional, local time)')}<input name="expires_at" type="datetime-local" defaultValue={local} /></label>
    <div className="actions"><button className="primary" disabled={busy}>{message('Save coupon')}</button>
      {row && <button type="button" className="danger" disabled={busy} onClick={() => confirm ? archive() : setConfirm(true)}>
        {confirm ? message('Confirm archive') : message('Archive')}</button>}</div>
  </form>;
}
