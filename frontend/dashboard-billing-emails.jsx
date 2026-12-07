import { useState } from 'react';
import { billingEmailAmount, billingEmailField, billingEmailKinds, billingEmailLimits, billingEmailVariables,
  defaultBillingEmails, renderBillingEmail } from '../backend/billing-email-render.ts';
import { message } from './dashboard-language.ts';

const labels = { subject: message('Email subject'), intro: message('Email introduction'), footer: message('Email footer') };
const sample = { charge_id: '01234567-89ab-4cde-8012-3456789abcde', amount: billingEmailAmount(2590) };

export function BillingEmailSettings({ templates, busy, save }) {
  const [kind, setKind] = useState('receipt');
  const [drafts, setDrafts] = useState({});
  const template = drafts[kind] ?? templates[kind];
  const valid = Object.entries(template).every(([field, value]) => billingEmailField(field, value));
  const preview = renderBillingEmail(kind, template, sample, 'https://example.test/' + (kind === 'receipt' ? 'invoice.pdf' : 'hosted-invoice'));
  const setTemplate = (value) => setDrafts((current) => ({ ...current, [kind]: value }));
  const input = (field) => ({
    value: template[field], maxLength: billingEmailLimits[field], readOnly: !save,
    disabled: busy, 'aria-invalid': !billingEmailField(field, template[field]),
    onChange: (event) => setTemplate({ ...template, [field]: event.target.value }),
  });
  return <section className="panel">
    <h2>{message('Billing email templates')}</h2>
    <p>{message('Customize sandbox receipts and overdue invoice reminders. The invoice link and sandbox notice are always included.')}</p>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (valid) save?.({ kind, ...template });
    }}>
      <label>{message('Email type')}<select value={kind} disabled={busy} onChange={(event) => setKind(event.target.value)}>
        {billingEmailKinds.map((name) => <option key={name} value={name}>
          {name === 'receipt' ? message('Payment receipt') : message('Overdue invoice')}
        </option>)}
      </select></label>
      <p>{message('Available variables:')} {billingEmailVariables.map((variable) => <code key={variable}>{'{{' + variable + '}}'}{' '}</code>)}</p>
      <label>{labels.subject}<input required {...input('subject')} /></label>
      <label>{labels.intro}<textarea rows={4} {...input('intro')} /></label>
      <label>{labels.footer}<textarea rows={3} {...input('footer')} /></label>
      {!valid && <p className="notice error" role="alert">{message('Enter a subject and use only the listed variables.')}</p>}
      {save && <div className="actions">
        <button className="primary" disabled={!valid || busy}>{message('Save email template')}</button>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => setTemplate(defaultBillingEmails[kind])}>{message('Restore default draft')}</button>
      </div>}
    </form>
    <div className="billing-email-preview" role="region" aria-label={message('Email preview')}>
      <h3>{message('Email preview')}</h3>
      <p className="muted">{message('Sample data only. No email is sent from this preview.')}</p>
      <p><strong>{preview.subject}</strong></p>
      <p className="billing-email-text">{preview.text}</p>
    </div>
  </section>;
}
