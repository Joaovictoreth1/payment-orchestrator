import { useState } from 'react';
import { message } from './dashboard-language.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

export function Notifications({ data, busy, onSave, onRead, onWebhooks }) {
  const [unread, setUnread] = useState(false);
  const [index, setIndex] = useState(0);
  const rows = unread ? data.items.filter((row) => !row.read_at) : data.items;
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  const { payments, billing, catalog } = data.preferences;
  return <>
    <section className="panel stack">
      <h2>{message('Notification preferences')}</h2>
      <form className="stack" key={`${payments}:${billing}:${catalog}`} onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        onSave({ payments: form.has('payments'), billing: form.has('billing'), catalog: form.has('catalog') });
      }}>
        <label><input type="checkbox" name="payments" defaultChecked={payments} />{message('Payments')}</label>
        <label><input type="checkbox" name="billing" defaultChecked={billing} />{message('Subscriptions')}</label>
        <label><input type="checkbox" name="catalog" defaultChecked={catalog} />{message('Catalog')}</label>
        <button className="primary" disabled={busy}>{message('Save notification preferences')}</button>
      </form>
    </section>
    <section className="panel records">
      <div className="section-header"><h2>{message('Inbox')}</h2><label>
        <input type="checkbox" checked={unread} onChange={(event) => { setUnread(event.target.checked); setIndex(0); }} />
        {message('Unread only')}</label></div>
      {data.truncated && <p>{message('Showing the 1,000 most recent notifications.')}</p>}
      {rows.length ? <ul className="integration-list">{rows.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
        <div><strong>{row.event_type === 'webhook.auto_disabled' ? message('Webhook endpoint automatically disabled') : row.event_type}</strong>
          <small>{dateTime(row.created_at)}</small><small><code>{row.target_id}</code></small></div>
        {row.event_type === 'webhook.auto_disabled' && <button className="secondary" onClick={onWebhooks}>{message('View webhook endpoints')}</button>}
        {row.read_at ? <span className="pill">{message('Already read')}</span> : (
          <button className="secondary" disabled={busy} onClick={() => onRead(row.id)}>{message('Mark as read')}</button>
        )}
      </li>)}</ul> : <p className="empty">{message('No matching notifications.')}</p>}
      <Pager page={page} total={rows.length} onPage={setIndex} />
    </section>
  </>;
}
