import { useEffect, useState } from 'react';
import { api } from './dashboard-api.jsx';
import { dateTime } from './dashboard-payments.jsx';

export const roles = { owner: 'Proprietário', admin: 'Administrador', viewer: 'Leitor' };

export function RoleSelect({ initial = 'viewer' }) {
  return <label>Função<select name="role" defaultValue={initial}>
    {Object.entries(roles).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
  </select></label>;
}

export function Team({ data, onInvite, onEdit, busy }) {
  return <section className="panel records">
    <div className="section-header"><div><h2>Membros do lojista</h2><p className="muted">Gerencie quem pode acessar este espaço e suas permissões.</p></div>
      <button className="primary" disabled={busy} onClick={onInvite}>+ Convidar membro</button></div>
    <ul className="integration-list">{data.items.map((row) => <li key={row.id}>
      <div><strong>{row.email}</strong><small>{roles[row.role]}</small></div>
      <button className="secondary" disabled={busy} onClick={() => onEdit(row)}>Editar acesso</button>
    </li>)}</ul>
  </section>;
}

export function InviteAccess({ token, signedIn, onAccess, onClose }) {
  const [busy, setBusy] = useState(false);
  const [stepUp, setStepUp] = useState(false);
  const [error, setError] = useState('');
  return <main className="saas-shell"><section className="panel stack"><h1>Aceitar convite</h1>
    <p>Use a conta do e-mail convidado. Para uma conta nova, crie uma senha de pelo menos 12 caracteres.</p>
    <form className="stack" onSubmit={async (event) => {
      event.preventDefault(); setBusy(true); setError('');
      const { password, code } = Object.fromEntries(new FormData(event.currentTarget));
      try {
        await api('accept-invite', { method: 'POST', data: { token, ...(password ? { password } : {}), ...(code ? { code: code.trim() } : {}) } });
        onAccess(await api('me'));
      } catch (failure) {
        if (failure.code === 'totp_required') setStepUp(true);
        setError(failure.message);
      } finally { setBusy(false); }
    }}>
      <label>Senha da conta<input type="password" name="password" required={!signedIn} maxLength={128} autoComplete="current-password" /></label>
      {stepUp && <label>Código do autenticador ou de recuperação<input name="code" autoComplete="one-time-code" maxLength={24} /></label>}
      {signedIn && <p className="muted">Se a sessão atual corresponde ao e-mail convidado, deixe a senha em branco.</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="actions"><button className="primary" disabled={busy}>Aceitar convite</button>
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>Voltar</button></div>
    </form>
  </section></main>;
}

const actions = {
  'customer.portal_created': 'Link do portal criado',
  'key.created': 'Chave criada', 'key.revoked': 'Chave revogada', 'webhook.created': 'Webhook cadastrado',
  'webhook.disabled': 'Webhook desativado', 'webhook.resent': 'Webhook reenviado', 'refund.requested': 'Reembolso solicitado',
  'member.invited': 'Convite criado', 'member.accepted': 'Convite aceito', 'member.removed': 'Membro removido',
  'member.role.owner': 'Alteração para proprietário', 'member.role.admin': 'Alteração para administrador', 'member.role.viewer': 'Alteração para leitor',
};

export function AuditLog({ revision }) {
  const [filters, setFilters] = useState({ action: '', actor_id: '', offset: 0 });
  const [result, setResult] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ offset: filters.offset, ...(filters.action ? { action: filters.action } : {}),
      ...(filters.actor_id ? { actor_id: filters.actor_id } : {}) });
    api(`audit-log?${params}`, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setResult(data);
    }).catch((failure) => {
      if (!controller.signal.aborted) setResult({ error: failure.message });
    });
    return () => controller.abort();
  }, [filters, revision]);
  function change(next) { setResult(null); setFilters(next); }
  return <section className="panel records stack">
    <div><h2>Atividade sensível</h2><p className="muted">Registro somente de acréscimo. Mostra quem executou cada ação e o IP da conexão.</p></div>
    <form className="actions" onSubmit={(event) => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.currentTarget));
      change({ ...form, actor_id: form.actor_id.trim(), offset: 0 });
    }}>
      <label>Ação<select name="action"><option value="">Todas</option>
        {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>ID do ator<input name="actor_id" maxLength={36} placeholder="UUID do usuário ou chave" /></label>
      <button className="secondary">Filtrar</button>
    </form>
    {result?.error && <p role="alert" className="notice error">{result.error}</p>}
    {!result && <p role="status">Carregando auditoria…</p>}
    {result?.items && (result.items.length ? <ul className="integration-list">{result.items.map((row) => <li key={row.id}>
      <div><strong>{actions[row.action] ?? row.action}</strong>
        <small>{{ user: 'Usuário', api_key: 'Chave', system: 'Sistema' }[row.actor_kind]}: {row.actor_id} · IP {row.ip ?? 'indisponível'}</small>
        <small>Alvo: {row.target_id}</small></div><time dateTime={row.created_at}>{dateTime(row.created_at)}</time>
    </li>)}</ul> : <p className="empty">Nenhuma atividade para estes filtros.</p>)}
    <div className="actions">
      <button className="secondary" disabled={!filters.offset} onClick={() => change({ ...filters, offset: Math.max(0, filters.offset - 25) })}>Anterior</button>
      <button className="secondary" disabled={result?.next_offset == null} onClick={() => change({ ...filters, offset: result.next_offset })}>Próxima</button>
    </div>
  </section>;
}
