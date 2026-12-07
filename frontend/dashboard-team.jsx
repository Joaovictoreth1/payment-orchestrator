import { message } from './dashboard-language.ts';
import { useEffect, useState } from 'react';
import { api } from './dashboard-api.jsx';
import { dateTime } from './dashboard-payments.jsx';

export const roles = { owner: message('Owner'), admin: message('Admin'), viewer: message('Viewer') };

const grants = {
  'customers:create': message('Create customers'), 'catalog:edit': message('Manage catalog products and prices'),
  'plans:create': message('Create plans'), 'subscriptions:manage': message('Manage subscriptions'),
};

export function RoleSelect({ initial = 'viewer', customRoles = [] }) {
  return <label>{message('Role')}<select name="role" defaultValue={initial}>
    {Object.entries(roles).map(([key, title]) => <option key={key} value={key}>{title}</option>)}
    {customRoles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}
  </select></label>;
}

export function Team({ data, onInvite, onEdit, onRole, busy }) {
  return <><section className="panel records">
    <div className="section-header"><div><h2>{message('Merchant members')}</h2><p className="muted">{message('Manage who has access to this workspace and their permissions.')}</p></div>
      <button className="primary" disabled={busy} onClick={onInvite}>{message('+ Invite member')}</button></div>
    <ul className="integration-list">{data.items.map((row) => <li key={row.id}>
      <div><strong>{row.email}</strong><small>{row.custom_role_name ?? roles[row.role]}</small></div>
      <button className="secondary" disabled={busy} onClick={() => onEdit(row)}>{message('Edit access')}</button>
    </li>)}</ul>
  </section>
  <section className="panel records">
    <div className="section-header">
      <div><h2>{message('Custom roles')}</h2><p className="muted">{message('Add selected permissions to the Viewer role.')}</p></div>
      <button className="primary" disabled={busy} onClick={() => onRole(null)}>{message('New custom role')}</button>
    </div>
    <ul className="integration-list">{data.customRoles.map((role) => <li key={role.id}>
      <div><strong>{role.name}</strong><small>{role.permissions.map((grant) => grants[grant]).join(' · ')}</small></div>
      <button className="secondary" disabled={busy} onClick={() => onRole(role)}>{message('Edit custom role')}</button>
    </li>)}</ul>
  </section></>;
}

export function CustomRoleForm({ row, busy, save }) {
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    save({ name: form.get('name'), permissions: form.getAll('permissions') });
  }}>
    <label>{message('Name')}<input name="name" maxLength={80} defaultValue={row?.name} required /></label>
    <fieldset><legend>{message('Grant permissions')}</legend>
      {Object.entries(grants).map(([grant, label]) => <label key={grant}>
        <input type="checkbox" name="permissions" value={grant} defaultChecked={row?.permissions.includes(grant)} />{label}
      </label>)}
    </fieldset>
    <button className="primary" disabled={busy}>{message('Save role')}</button>
  </form>;
}

export function InviteAccess({ token, signedIn, onAccess, onClose }) {
  const [busy, setBusy] = useState(false);
  const [stepUp, setStepUp] = useState(false);
  const [error, setError] = useState('');
  return <main className="saas-shell"><section className="panel stack"><h1>{message('Accept invitation')}</h1>
    <p>{message('Use the invited email account. For a new account, create a password with at least 12 characters.')}</p>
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
      <label>{message('Account password')}<input type="password" name="password" required={!signedIn} maxLength={128} autoComplete="current-password" /></label>
      {stepUp && <label>{message('Authenticator or recovery code')}<input name="code" autoComplete="one-time-code" maxLength={24} /></label>}
      {signedIn && <p className="muted">{message('If the current session matches the invited email, leave the password blank.')}</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="actions"><button className="primary" disabled={busy}>{message('Accept invitation')}</button>
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>{message('Back')}</button></div>
    </form>
  </section></main>;
}

const actions = {
  'customer.portal_created': message('Portal link created'),
  'key.created': message('Key created'), 'key.revoked': message('Key revoked'), 'webhook.created': message('Webhook registered'),
  'webhook.disabled': message('Webhook disabled'), 'webhook.resent': message('Webhook resent'), 'refund.requested': message('Refund requested'),
  'member.invited': message('Invitation created'), 'member.accepted': message('Invitation accepted'), 'member.removed': message('Member removed'),
  'member.role.owner': message('Changed to owner'), 'member.role.admin': message('Changed to admin'), 'member.role.viewer': message('Changed to viewer'),
  'member.role.custom': message('Assigned a custom role'),
};

export function TeamActivity({ data }) {
  return <section className="panel records">
    <div className="section-header"><div><h2>{message('Recent team changes')}</h2>
      <p className="muted">{message('Invitations, role changes, and removed members.')}</p></div></div>
    {data.items.length ? <ul className="integration-list">{data.items.map((row) => <li key={row.id}>
      <div><strong>{actions[row.action] ?? row.action}</strong>
        <small>{row.actor_email ?? row.actor_id}</small>
        <small>{message('Target:')} {row.target_id}</small></div>
      <time dateTime={row.created_at}>{dateTime(row.created_at)}</time>
    </li>)}</ul> : <p className="empty">{message('No team activity yet.')}</p>}
  </section>;
}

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
    <div><h2>{message('Sensitive activity')}</h2><p className="muted">{message('Append-only log of who performed each action and the connection IP.')}</p></div>
    <form className="actions" onSubmit={(event) => {
      event.preventDefault();
      const form = Object.fromEntries(new FormData(event.currentTarget));
      change({ ...form, actor_id: form.actor_id.trim(), offset: 0 });
    }}>
      <label>{message('Action')}<select name="action"><option value="">{message('All actions')}</option>
        {Object.entries(actions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>{message('Actor ID')}<input name="actor_id" maxLength={36} placeholder={message('User or key UUID')} /></label>
      <button className="secondary">{message('Filter')}</button>
    </form>
    {result?.error && <p role="alert" className="notice error">{result.error}</p>}
    {!result && <p role="status">{message('Loading audit log…')}</p>}
    {result?.items && (result.items.length ? <ul className="integration-list">{result.items.map((row) => <li key={row.id}>
      <div><strong>{actions[row.action] ?? row.action}</strong>
        <small>{{ user: message('User'), api_key: message('Key'), system: message('System') }[row.actor_kind]}: {row.actor_id} · IP {row.ip ?? message('unavailable')}</small>
        <small>{message('Target:')} {row.target_id}</small></div><time dateTime={row.created_at}>{dateTime(row.created_at)}</time>
    </li>)}</ul> : <p className="empty">{message('No activity for these filters.')}</p>)}
    <div className="actions">
      <button className="secondary" disabled={!filters.offset} onClick={() => change({ ...filters, offset: Math.max(0, filters.offset - 25) })}>{message('Previous')}</button>
      <button className="secondary" disabled={result?.next_offset == null} onClick={() => change({ ...filters, offset: result.next_offset })}>{message('Next')}</button>
    </div>
  </section>;
}
