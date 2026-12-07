import { message } from './dashboard-language.ts';
import { exactCurrency } from './dashboard-data.ts';
import { dateTime } from './dashboard-payments.jsx';

const steps = {
  business_profile: message('Review the sandbox business profile'),
  test_identity: message('Confirm the fictional identity fixture'),
  sandbox_terms: message('Acknowledge the sandbox terms'),
};

export function SandboxOnboarding({ onboarding, currency, busy, save, verify }) {
  const verified = onboarding.status === 'verified';
  return <section className="panel stack">
    <h2>{message('Sandbox verification')}</h2>
    <p>{message('Simulate merchant verification. Do not submit real identity or business information.')}</p>
    {verified && <p>{message('Sandbox merchant verified:')} {dateTime(onboarding.verified_at)}</p>}
    <form className="stack" key={onboarding.completed_steps.join()} onSubmit={(event) => {
      event.preventDefault();
      save(new FormData(event.currentTarget).getAll('steps'));
    }}>
      <fieldset disabled={busy || verified || !save}>
        <legend>{message('Verification checklist')}</legend>
        {Object.entries(steps).map(([key, name]) => <label key={key}>
          <input type="checkbox" name="steps" value={key} defaultChecked={onboarding.completed_steps.includes(key)} />{name}
        </label>)}
      </fieldset>
      {!verified && save && <div className="actions">
        <button className="secondary" disabled={busy}>{message('Save checklist')}</button>
        <button type="button" className="primary" disabled={busy || onboarding.completed_steps.length !== Object.keys(steps).length}
          onClick={verify}>{message('Verify sandbox merchant')}</button>
      </div>}
    </form>
    <dl className="detail-list">
      <div><dt>{message('Limit per payout')}</dt><dd>{exactCurrency(onboarding.limits.payout_cents, undefined, currency)}</dd></div>
      <div><dt>{message('Daily payout limit (UTC)')}</dt><dd>{exactCurrency(onboarding.limits.daily_payout_cents, undefined, currency)}</dd></div>
    </dl>
  </section>;
}
