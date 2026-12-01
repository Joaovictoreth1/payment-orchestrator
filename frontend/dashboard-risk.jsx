import { message } from './dashboard-language.ts';
import { useState } from 'react';
import { currency } from './dashboard-data.ts';

const dimensions = { email: message('Email'), ip: 'IP', customer: message('customer') };
function description(rule) {
  if (rule.kind === 'amount') return `${message('Amount from')} ${currency(rule.min_cents)}`;
  if (rule.kind === 'domain') return `${message('Domain')} ${rule.domain}`;
  return `${message('After')} ${rule.max_attempts} ${message('attempts in')} ${rule.window_seconds}${message('s per')} ${dimensions[rule.dimension]}`;
}

export function RiskRules({ data, busy, onSave }) {
  const [kind, setKind] = useState('amount');
  return <section className="panel records">
    <h2>{message('Risk rules')}</h2>
    <p className="muted">{message('Applied before contacting the provider. Blocking takes priority over manual review.')}</p>
    {data.rules.length ? <ul className="integration-list">{data.rules.map((rule, index) =>
      <li key={index}><div><strong>{description(rule)}</strong><small>{rule.action === 'block' ? message('Block') : message('Review')}</small></div>
        <button className="secondary" disabled={busy} onClick={() => onSave(data.rules.filter((_, i) => i !== index))}>{message('Remove')}</button></li>)}</ul>
      : <p className="empty">{message('No active rules.')}</p>}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const action = fields.get('action');
      const rule = kind === 'amount' ? { kind, action, min_cents: Number(fields.get('min')) }
        : kind === 'domain' ? { kind, action, domain: fields.get('domain') }
          : { kind, action, dimension: fields.get('dimension'), max_attempts: Number(fields.get('attempts')), window_seconds: Number(fields.get('window')) };
      onSave([...data.rules, rule]);
    }}>
      <label>{message('Condition')}<select value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="amount">{message('Minimum amount')}</option><option value="domain">{message('Email domain')}</option><option value="velocity">{message('Frequency')}</option>
      </select></label>
      {kind === 'amount' ? <label>{message('Minimum amount (cents)')}<input name="min" type="number" min="1" max="100000000" required /></label>
        : kind === 'domain' ? <label>{message('Email domain')}<input name="domain" placeholder="exemplo.com" required /></label>
          : <><label>{message('Key')}<select name="dimension">{Object.entries(dimensions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label>{message('Allowed attempts')}<input name="attempts" type="number" min="1" max="10000" required /></label>
            <label>{message('Window (seconds)')}<input name="window" type="number" min="1" max="86400" required /></label></>}
      <label>{message('Action')}<select name="action"><option value="review">{message('Review')}</option><option value="block">{message('Block')}</option></select></label>
      <div className="actions"><button className="primary" disabled={busy || data.rules.length >= 30}>{message('Add rule')}</button></div>
    </form>
  </section>;
}
