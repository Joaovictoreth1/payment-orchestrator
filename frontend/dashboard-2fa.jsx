import { message } from './dashboard-language.ts';
import { useState } from 'react';
import { api } from './dashboard-api.jsx';

export function TwoFactor({ initialEnabled }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [setup, setSetup] = useState(null);
  const [codes, setCodes] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const action = setup ? 'confirm' : enabled ? 'disable' : 'start';
  return <fieldset><legend>{message('Two-factor authentication')}</legend>
    <p role="status">Status: {enabled ? 'ativada' : 'desativada'}.</p>
    {setup && <div className="stack">
      <p>{message('Add the key to your authenticator app (6 digits, 30-second period), or import the URI below.')}</p>
      <label>{message('Secret key')}<input readOnly value={setup.secret} /></label>
      <label>{message('Authenticator URI')}<input readOnly value={setup.uri} /></label>
    </div>}
    {codes.length > 0 && <div className="stack"><h3>{message('Recovery codes')}</h3>
      <p>{message('Store them outside the dashboard. Each code works once and this list will not be displayed again.')}</p>
      <label>{message('Codes')}<textarea readOnly rows={10} value={codes.join('\n')} /></label>
      <button className="secondary" onClick={() => setCodes([])}>{message('I saved the codes')}</button>
    </div>}
    {!codes.length && <form className="stack" key={action} onSubmit={async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const { password, code } = Object.fromEntries(new FormData(form));
      setBusy(true); setError('');
      try {
        const result = await api(`2fa/${action}`, { method: 'POST', data: { ...(password ? { password } : {}), ...(code ? { code } : {}) } });
        if (action === 'start') setSetup(result);
        if (action === 'confirm') { setSetup(null); setCodes(result.recovery_codes); setEnabled(true); }
        if (action === 'disable') setEnabled(false);
        form.reset();
      } catch (failure) { setError(failure.message); } finally { setBusy(false); }
    }}>
      {action !== 'confirm' && <label>{message('Current password')}<input name="password" type="password" autoComplete="current-password" maxLength={128} required /></label>}
      {action !== 'start' && <label>{message('Authenticator code')}<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <button className={enabled ? 'secondary' : 'primary'} disabled={busy}>{setup ? message('Confirm enrollment') : enabled ? message('Disable 2FA') : message('Set up 2FA')}</button>
    </form>}
    {error && <p role="alert" className="notice error">{error}</p>}
  </fieldset>;
}
