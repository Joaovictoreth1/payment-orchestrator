import { useState } from 'react';
import { api } from './dashboard-api.jsx';

export function TwoFactor({ initialEnabled }) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const [setup, setSetup] = useState(null);
  const [codes, setCodes] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const action = setup ? 'confirm' : enabled ? 'disable' : 'start';
  return <fieldset><legend>Autenticação em dois fatores</legend>
    <p role="status">Status: {enabled ? 'ativada' : 'desativada'}.</p>
    {setup && <div className="stack">
      <p>Adicione a chave ao aplicativo autenticador (6 dígitos, período de 30 segundos), ou importe a URI abaixo.</p>
      <label>Chave secreta<input readOnly value={setup.secret} /></label>
      <label>URI do autenticador<input readOnly value={setup.uri} /></label>
    </div>}
    {codes.length > 0 && <div className="stack"><h3>Códigos de recuperação</h3>
      <p>Guarde-os fora do painel. Cada código funciona uma vez e esta lista não será exibida novamente.</p>
      <label>Códigos<textarea readOnly rows={10} value={codes.join('\n')} /></label>
      <button className="secondary" onClick={() => setCodes([])}>Já guardei os códigos</button>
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
      {action !== 'confirm' && <label>Senha atual<input name="password" type="password" autoComplete="current-password" maxLength={128} required /></label>}
      {action !== 'start' && <label>Código do autenticador<input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required /></label>}
      <button className={enabled ? 'secondary' : 'primary'} disabled={busy}>{setup ? 'Confirmar ativação' : enabled ? 'Desativar 2FA' : 'Configurar 2FA'}</button>
    </form>}
    {error && <p role="alert" className="notice error">{error}</p>}
  </fieldset>;
}
