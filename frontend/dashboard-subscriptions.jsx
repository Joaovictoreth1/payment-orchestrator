import { message } from './dashboard-language.ts';
import { createElement, useEffect, useRef, useState } from 'react';
import { api } from './dashboard-api.jsx';
import { currency, parseBrl } from './dashboard-data.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

export function Billing({ screen, data, onCreate, onCancel, onChangePlan, onCharge, onUsage, onPause, onResume, busy }) {
  const plans = screen === 'plans';
  const [index, setIndex] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  const status = { active: message('Active'), past_due: message('Past due'), canceled: message('Canceled') };
  const byPlan = new Map((plans ? [] : data.plans).map((row) => [row.id, row]));
  const customers = new Map((plans ? [] : data.customers).map((row) => [row.id, row.name]));
  return <section className="panel records">
    <div className="section-header"><div><h2>{plans ? message('Plan catalog') : message('Sandbox recurring billing')}</h2>
      <p className="muted">{plans ? message('Set the amount, interval and trial period.') : message('Each period creates a Pix test checkout. No automatic debit.')}</p></div>
      {onCreate && <button className="primary" disabled={busy} onClick={onCreate}>{plans ? message('+ New plan') : message('+ New subscription')}</button>}</div>
    {data.truncated && <p className="muted">{message('Showing the 1,000 most recent records.')}</p>}
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{plans ? row.name : byPlan.get(row.plan_id)?.name ?? row.plan_id}</strong>
        <small>{plans ? `${currency(row.amount_cents)} / ${row.interval === 'month' ? message('month') : message('year')} · ${row.trial_days} ${message('trial day(s)')}`
          : `${customers.get(row.customer_id) ?? row.customer_id} · ${!row.paused_at && row.next_bill_at ? dateTime(row.next_bill_at) : message('No next payment')}`}</small>
        {!plans && row.resume_at && <small>{message('Automatic resume:')} {dateTime(row.resume_at)}</small>}
        {plans && row.trial_days > 0 && <small>{row.trial_reminder_days
          ? `${message('Trial reminder lead time:')} ${row.trial_reminder_days} ${message('day(s)')}` : message('Trial reminder disabled')}</small>}
        {!plans && row.trial_ends_at && <small>{message('Trial end:')} {dateTime(row.trial_ends_at)}</small>}
        {!plans && row.cancel_at_period_end && row.status !== 'canceled' && <small>{message('Cancellation scheduled')}</small>}
        {!plans && row.coupon_code && <small>{message('Coupon:')} {row.coupon_code}</small>}
        {!plans && row.apply_credit && <small>{message('Applies available customer credit')}</small>}
        {!plans && row.dunning_at && <small>{message('Next attempt:') + " "}{dateTime(row.dunning_at)}</small>}</div>
      {plans && row.billing_mode === 'metered' && <span className="pill">{message('Metered billing')}</span>}
      {!plans && <><span className="pill">{row.paused_at ? message('Billing paused') : status[row.status]}</span><div className="actions">
        {byPlan.get(row.plan_id)?.billing_mode === 'metered' &&
          <button className="secondary" onClick={() => onUsage(row)}>{message('Usage records')}</button>}
        {row.current_charge_id && <button className="secondary" onClick={() => onCharge(row.current_charge_id)}>{message('View payment')}</button>}
        {onChangePlan && !row.paused_at && row.status === 'active' && row.current_charge_id && !row.cancel_at_period_end && !row.coupon_code
          && byPlan.get(row.plan_id)?.billing_mode === 'fixed' &&
          <button className="secondary" onClick={() => onChangePlan(row)}>{message('Change plan')}</button>}
        {onPause && !row.paused_at && row.status === 'active' && !row.cancel_at_period_end && <button className="secondary" disabled={busy} onClick={() => onPause(row)}>{message('Pause billing')}</button>}
        {onResume && row.paused_at && <button className="secondary" disabled={busy} onClick={() => onResume(row)}>{message('Resume billing')}</button>}
        {onCancel && row.status !== 'canceled' && !row.cancel_at_period_end && <button className="secondary" disabled={busy} onClick={() => onCancel(row)}>{message('Cancel at the end of the period')}</button>}
      </div></>}
    </li>)}</ul> : <p className="empty">{plans ? message('No plans yet.') : message('No subscriptions yet.')}</p>}
    {createElement(Pager, { page, total: data.items.length, onPage: setIndex })}
  </section>;
}

export function PauseBilling({ busy, onSubmit }) {
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const date = new FormData(event.currentTarget).get('resume_at');
    onSubmit({ resume_at: date ? new Date(date).toISOString() : null });
  }}>
    <p>{message('Billing and usage recording stop during the pause. Existing payments and usage are retained.')}</p>
    <label>{message('Automatic resume date and time (optional)')}<input name="resume_at" type="datetime-local" /></label>
    <button className="primary" disabled={busy}>{message('Confirm pause')}</button>
  </form>;
}

export function BillingForm({ plans, data, onSubmit, busy }) {
  const [error, setError] = useState('');
  const [days, setDays] = useState('0');
  if (!plans && (!data.plans.length || !data.customers.length)) return <p>{message('Add at least one plan and one customer before creating a subscription.')}</p>;
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault(); setError('');
    const form = Object.fromEntries(new FormData(event.currentTarget));
    if (!plans) {
      if (!form.coupon_code) delete form.coupon_code;
      if (form.apply_credit) form.apply_credit = true;
      onSubmit(form);
      return;
    }
    const amount = parseBrl(form.amount);
    if (!amount || amount > 100_000_000) { setError(message('Enter a positive amount up to BRL 1,000,000.00.')); return; }
    const lead = form.trial_reminder_days;
    onSubmit({ name: form.name, amount_cents: amount, interval: form.interval, trial_days: Number(days), billing_mode: form.billing_mode,
      ...(Number(days) > 0 && lead ? { trial_reminder_days: Number(lead) || null } : {}) });
  }}>
    {plans ? <>
      <label>{message('Name')}<input name="name" required maxLength={120} /></label>
      <label>{message('Billing mode')}<select name="billing_mode">
        <option value="fixed">{message('Fixed per period')}</option><option value="metered">{message('Metered billing')}</option>
      </select></label>
      <label>{message('Amount in Brazilian reais')}<input name="amount" required inputMode="decimal" placeholder="R$ 25,90" maxLength={24} /></label>
      <small>{message('For metered plans, enter the price per unit.')}</small>
      <label>{message('Interval')}<select name="interval"><option value="month">{message('Monthly')}</option><option value="year">{message('Yearly')}</option></select></label>
      <label>{message('Trial days')}<input name="trial_days" type="number" value={days} onChange={(event) => setDays(event.target.value)} min={0} max={365} required /></label>
      {Number(days) > 0 && <label>{message('Trial reminder lead time (days)')}
        <input name="trial_reminder_days" type="number" min={0} max={days} placeholder={String(Math.min(3, Number(days)))} />
        <small>{message('Leave blank for the default or enter 0 to disable email reminders.')}</small></label>}
    </> : <>
      <label>{message('Plan')}<select name="plan_id" required>{data.plans.map((row) => <option value={row.id} key={row.id}>{row.name}</option>)}</select></label>
      <label>{message('Customer')}<select name="customer_id" required>{data.customers.map((row) => <option value={row.id} key={row.id}>{row.name} · {row.email}</option>)}</select></label>
      <label>{message('Coupon code (optional)')}<input name="coupon_code" maxLength={40} pattern="[A-Za-z0-9_\-]+" /></label>
      <label><input name="apply_credit" type="checkbox" />{message('Apply available customer credit')}</label>
    </>}
    {error && <p className="notice error" role="alert">{error}</p>}
    <button className="primary" disabled={busy}>{plans ? message('Create plan') : message('Create subscription')}</button>
  </form>;
}

export function ChangePlan({ row, plans, busy, preview, save, openCharge }) {
  const current = plans.find((plan) => plan.id === row.plan_id);
  const choices = plans.filter((plan) => plan.id !== row.plan_id && plan.billing_mode === 'fixed' && plan.interval === current?.interval);
  const [planId, setPlanId] = useState(choices[0]?.id ?? '');
  const [offer, setOffer] = useState(null);
  const [change, setChange] = useState(null);
  if (change) return <div className="stack">
    <p role="status">{message('Subscription plan changed.')}</p>
    {change.charge_id && <button className="secondary" onClick={() => openCharge(change.charge_id)}>{message('View proration payment')}</button>}
    {change.credit_note_id && <p>{message('Proration credit issued.')}</p>}
  </div>;
  if (!choices.length) return <p>{message('Add another fixed plan with the same billing interval.')}</p>;
  return <form className="stack" onSubmit={async (event) => {
    event.preventDefault();
    const result = await preview(planId);
    if (result) setOffer({ ...result, key: crypto.randomUUID() });
  }}>
    <label>{message('New plan')}<select disabled={busy} value={planId} onChange={(event) => {
      setPlanId(event.target.value); setOffer(null);
    }}>{choices.map((plan) => <option key={plan.id} value={plan.id}>{plan.name} · {currency(plan.amount_cents)}</option>)}</select></label>
    <button className="secondary" disabled={busy}>{message('Preview proration')}</button>
    {offer && <section className="stack" aria-label={message('Proration preview')}>
      <p>{message('Next regular payment:')} {dateTime(offer.period_end)}</p>
      <p>{offer.adjustment_cents > 0 ? message('Additional payment:') : offer.adjustment_cents < 0
        ? message('Customer credit:') : message('No proration adjustment.')}
      {offer.adjustment_cents !== 0 && ' ' + currency(Math.abs(offer.adjustment_cents))}</p>
      <button type="button" className="primary" disabled={busy} onClick={async () => {
        const result = await save(planId, offer.preview_token, offer.key);
        if (result) setChange(result);
      }}>{message('Confirm plan change')}</button>
    </section>}
  </form>;
}

export function UsageRecords({ row, busy, save }) {
  const path = `subscriptions/${row.id}/usage-records`;
  const attempt = useRef(null);
  const [revision, refresh] = useState(0);
  const [offset, setOffset] = useState(0);
  const [records, setRecords] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    api(`${path}?limit=10&offset=${offset}`, { signal: controller.signal }).then(setRecords, (failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [path, offset, revision]);
  return <div className="stack">
    {save && row.status !== 'canceled' && <form className="stack" onSubmit={async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const quantity = Number(new FormData(form).get('quantity'));
      if (attempt.current?.quantity !== quantity) attempt.current = { quantity, key: crypto.randomUUID() };
      if (await save(path, quantity, attempt.current.key)) {
        attempt.current = null;
        form.reset();
        setOffset(0);
        refresh((value) => value + 1);
      }
    }}>
      <label>{message('Units consumed')}<input name="quantity" type="number" min="1" max="100000000" required /></label>
      <button className="primary" disabled={busy}>{message('Record usage')}</button>
    </form>}
    {error && <p role="alert">{error}</p>}
    {records && (records.items.length ? <ul>{records.items.map((record) =>
      <li key={record.id}>{message('Units consumed')}: {record.quantity} · {message('Billing period')}: {record.period_number + 1} · {dateTime(record.recorded_at)}</li>
    )}</ul> : <p>{message('No usage records yet.')}</p>)}
    {records && <Pager page={offset / 10} total={offset + records.items.length + Number(records.next_offset !== null)}
      onPage={(next) => setOffset(next * 10)} />}
  </div>;
}
