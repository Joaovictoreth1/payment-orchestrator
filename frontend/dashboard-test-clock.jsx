import { message } from './dashboard-language.ts';
import { dateTime } from './dashboard-payments.jsx';

export function SandboxClock({ clock, busy, advance }) {
  return <section className="panel stack">
    <h2>{message('Sandbox test clock')}</h2>
    <p>{clock.frozen_at ? message('Billing time is frozen:') : message('Billing follows real time:')} {dateTime(clock.billing_at)}</p>
    <p className="muted">{message('Advancing this clock affects all sandbox subscriptions and invoice reminders for this merchant. It cannot be reset.')}</p>
    {advance && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const days = Number(new FormData(event.currentTarget).get('days'));
      const base = Date.parse(clock.billing_at);
      if (Number.isInteger(days) && days >= 1 && days <= 366) advance(new Date(base + days * 86400000).toISOString());
    }}>
      <label>{message('Days to advance')}<input name="days" type="number" defaultValue={1} min={1} max={366} required /></label>
      <button className="primary" disabled={busy}>{message('Advance sandbox clock')}</button>
    </form>}
  </section>;
}
