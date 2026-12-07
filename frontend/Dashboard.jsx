import { message } from './dashboard-language.ts';
import { createElement, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, loadScreen } from './dashboard-api.jsx';
import { ApiReference } from './dashboard-api-reference.jsx';
import { Catalog } from './dashboard-catalog.jsx';
import { CsvExports } from './dashboard-csv-exports.jsx';
import { CustomerDetails, Customers } from './dashboard-customers.jsx';
import { CouponForm, Coupons } from './dashboard-coupons.jsx';
import { emptyFilters, readDashboardUrl, validateAccess, writeDashboardUrl } from './dashboard-data.ts';
import { TwoFactor } from './dashboard-2fa.jsx';
import { FieldError, fieldErrorProps, focusInvalid, Skeleton, ToastStack } from './dashboard-feedback.jsx';
import { ApiKeyUsage, ApiRequestLogs, Deliveries, Integrations, Payload } from './dashboard-integrations.jsx';
import { Branding, Disputes, Ledger, Recipients } from './dashboard-ledger.jsx';
import { Notifications } from './dashboard-notifications.jsx';
import { Overview } from './dashboard-overview.jsx';
import { Revenue } from './dashboard-revenue.jsx';
import { BulkCharges, PaymentDetails, PaymentForm, Payments, RefundForm } from './dashboard-payments.jsx';
import { MetadataForm } from './dashboard-record-metadata.jsx';
import { Quickstart } from './dashboard-quickstart.jsx';
import { QuoteBilling } from './dashboard-quote-billing.jsx';
import { RiskRules } from './dashboard-risk.jsx';
import { SearchPalette, searchLabels } from './dashboard-search.jsx';
import { Billing, BillingForm, ChangePlan, PauseBilling, UsageRecords } from './dashboard-subscriptions.jsx';
import { SandboxClock } from './dashboard-test-clock.jsx';
import { SandboxOnboarding } from './dashboard-onboarding.jsx';
import { DunningSettings } from './dashboard-dunning.jsx';
import { BillingEmailSettings } from './dashboard-billing-emails.jsx';
import { SavedViews } from './dashboard-saved-views.jsx';
import { AuditLog, CustomRoleForm, InviteAccess, RoleSelect, roles, Team, TeamActivity } from './dashboard-team.jsx';
import './dashboard.css';

const navigation = [
  [message('OPERATIONS'), [['overview', message('Overview'), 'grid'], ['revenue', message('Revenue'), 'grid'], ['charges', message('Payments'), 'wallet'], ['payment-links', message('Payment links'), 'link'], ['customers', message('Customers'), 'people'],
    ['catalog', message('Catalog'), 'list'], ['quotes', message('Quotes and credits'), 'list'], ['plans', message('Plans'), 'list'], ['subscriptions', message('Subscriptions'), 'wallet'], ['coupons', message('Coupons'), 'list'],
    ['ledger', message('Balance and statement'), 'wallet'], ['recipients', message('Recipients'), 'people'], ['disputes', message('Disputes'), 'list'], ['risk-rules', message('Risk'), 'list']]],
  [message('DEVELOPER'), [['quickstart', message('Quickstart'), 'start'], ['api-reference', message('API reference'), 'start'], ['api-keys', message('API keys'), 'key'],
    ['webhook-endpoints', 'Webhooks', 'webhook'], ['webhook-deliveries', message('Event explorer'), 'list'],
    ['api-request-logs', message('API request log'), 'list'], ['csv-exports', message('Scheduled CSV exports'), 'list']]],
  [message('TEAM'), [['members', message('Team'), 'people'], ['team-activity', message('Team activity'), 'list'], ['audit-log', message('Audit log'), 'list']]],
  [message('PREFERENCES'), [['notifications', message('Notifications'), 'list'], ['settings', message('Settings'), 'settings'], ['branding', message('Checkout branding'), 'settings']]],
];
const labels = Object.fromEntries(navigation.flatMap(([, items]) => items.map(([key, label]) => [key, label])));

function LanguageSelect({ language }) {
  return <label>{language === 'en' ? 'Language' : message('Language')}<select value={language} onChange={(event) => {
    const url = new URL(location.href);
    url.searchParams.set('lang', event.target.value);
    location.assign(url.href);
  }}><option value="pt-BR">Português</option><option value="en">English</option></select></label>;
}
const paths = {
  grid: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  wallet: 'M3 6h18v13H3zM3 10h18M7 15h4',
  link: 'M10 14l4-4m-6 6-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m0 12a4 4 0 0 0 6 0l5-5a4 4 0 0 0-6-6l-1 1',
  key: 'M14 13a5 5 0 1 0-5-5v1L3 15v6h5v-3h3v-3l2-2zM15 7h1',
  webhook: 'M12 2v7m0 0-6 4m6-4 6 4M6 13v7m12-7v7M3 20h6m6 0h6',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h1M3 12h1M3 19h1',
  people: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-4M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm8-8a4 4 0 0 1 0 8',
  start: 'M4 4h16v16H4zM7 8l4 4-4 4m6 0h4',
  settings: 'M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M19 5l-3 3m-8 8-3 3m7-9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
};
function icon(name) {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function Access({ onAccess, language }) {
  const en = language === 'en';
  const [signup, setSignup] = useState(() => new URLSearchParams(location.search).get('signup') === '1');
  const [stepUp, setStepUp] = useState(false);
  const [accessError, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState({});
  async function submit(event) {
    event.preventDefault();
    setMessage('');
    const form = event.currentTarget;
    const { email, password, code } = Object.fromEntries(new FormData(form));
    const invalid = validateAccess(email, password, signup);
    setErrors(invalid);
    if (Object.values(invalid).some(Boolean)) { focusInvalid(form, invalid); return; }
    setBusy(true);
    try {
      await api(signup ? 'signup' : 'login', { method: 'POST', data: { email: email.trim(), password, ...(code ? { code: code.trim() } : {}) } });
      const account = await api('me');
      const url = new URL(location.href);
      if (url.searchParams.has('signup')) {
        url.searchParams.delete('signup');
        history.replaceState(null, '', url);
      }
      onAccess(account);
    } catch (error) {
      if (error.code === 'totp_required') setStepUp(true);
      setMessage(error.message);
    } finally { setBusy(false); }
  }
  return <main className="access">
    <div className="access-intro">
      <a href="/">{en ? '← Home' : message('← Home')}</a>
      <p className="eyebrow">{en ? 'ORQUESTRADOR / PAYMENTS' : message('ORQUESTRADOR / PAYMENTS')}</p>
      <h1>{en ? 'Manage your payments in one place.' : message('Manage your payments in one place.')}</h1>
      <p>{en ? 'Manage payments, links and integrations in a sandbox.' : message('Manage payments, links and integrations in a sandbox.')}</p>
      <span className="badge">{en ? 'SANDBOX · NO REAL MONEY' : message('SANDBOX · NO REAL MONEY')}</span>
    </div>
    <section className="panel"><LanguageSelect language={language} /><h2>{en ? signup ? 'Create a merchant account' : 'Sign in' : signup ? message('Create a merchant account') : message('Sign in to the dashboard')}</h2>
      <form className="stack" onSubmit={submit} noValidate>
        <label>{message('Email')}<input name="email" type={signup ? 'email' : 'text'} inputMode="email" autoComplete="username" maxLength={254} required {...fieldErrorProps('email', errors)} />
          {createElement(FieldError, { name: 'email', message: errors.email })}</label>
        <label>{en ? 'Password' : message('Password')}<input name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'} minLength={signup ? 12 : 1}
          maxLength={128} required {...fieldErrorProps('password', errors, signup ? 'password-hint' : undefined)} />
          {createElement(FieldError, { name: 'password', message: errors.password })}</label>
        {signup && <p id="password-hint" className="muted">{en ? 'Use at least 12 characters.' : message('Use at least 12 characters.')}</p>}
        {stepUp && <label>{en ? 'Authenticator or recovery code' : message('Authenticator or recovery code')}<input name="code" autoComplete="one-time-code" maxLength={24} /></label>}
        <button className="primary" disabled={busy}>{en ? signup ? 'Create account' : 'Sign in' : signup ? message('Create account') : message('Sign in')}</button>
      </form>
      <button className="text-button" disabled={busy} onClick={() => { setSignup(!signup); setStepUp(false); setMessage(''); setErrors({}); }}>{en ? signup ? 'I already have an account' : 'Create an account' : signup ? message('I already have an account') : message('Create an account')}</button>
      {accessError && <p role="alert" className="notice error">{accessError}</p>}
    </section>
  </main>;
}

function Dialog({ title, children, onClose, drawer, busy }) {
  const ref = useRef(null);
  const heading = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => { (ref.current?.querySelector('[data-initial-focus]') ?? heading.current)?.focus(); }, [title]);
  return <dialog ref={ref} className={drawer ? 'drawer' : ''} aria-labelledby="dialog-heading" onCancel={(event) => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <div className="dialog-body"><div className="section-header"><h2 ref={heading} id="dialog-heading" tabIndex="-1">{title}</h2>
      <button className="secondary" aria-label={message('Close dialog')} onClick={onClose} disabled={busy}>×</button></div>
      {children}</div>
  </dialog>;
}

function Settings({ merchant, theme, setTheme }) {
  return <section className="panel records"><h2>{message('Dashboard preferences')}</h2>
    <dl className="detail-list"><div><dt>{message('Account')}</dt><dd>{merchant.email}</dd></div><div><dt>{message('Language')}</dt><dd>{document.documentElement.lang === 'en' ? 'English' : message('Portuguese (Brazil)')}</dd></div>
      <div><dt>{message('Currency')}</dt><dd>{message('Brazilian real (BRL)')}</dd></div></dl>
    <fieldset><legend>{message('Appearance')}</legend><p className="muted">{message('This preference is saved in this browser.')}</p>
      <div className="actions">{[['light', message('Light')], ['dark', message('Dark')], ['system', message('System')]].map(([value, label]) => <button
        className="secondary" type="button" key={value} aria-pressed={theme === value} onClick={() => setTheme(value)}>{label}</button>)}</div>
    </fieldset><TwoFactor initialEnabled={merchant.totp_enabled} /></section>;
}

const stateFromLocation = () => readDashboardUrl(new URLSearchParams(location.search));

function MerchantSelect({ merchant, onSwitch, busy }) {
  return <label>{message('Merchant')}<select value={merchant.id ?? ''} disabled={busy} onChange={(event) => onSwitch(event.target.value)}>
    {!merchant.id && <option value="" disabled>{message('Select')}</option>}
    {merchant.merchants.map((row) => <option key={row.id} value={row.id}>{row.name} · {roles[row.role]}</option>)}
  </select></label>;
}

function Workspace({ merchant, onLogout, onSwitch, refreshAccount, theme, setTheme, language }) {
  const en = language === 'en';
  const screenLabels = labels;
  const [view, setView] = useState(stateFromLocation);
  const { screen, selected } = view;
  const canWrite = merchant.role !== 'viewer';
  const can = (permission) => canWrite || merchant.permissions?.includes(permission);
  const owner = merchant.role === 'owner';
  const accessible = (entry) => (!['members', 'branding'].includes(entry) || owner)
    && (!['team-activity', 'audit-log', 'risk-rules', 'api-request-logs', 'csv-exports'].includes(entry) || canWrite);
  const [mobile, setMobile] = useState(false);
  const [revision, setRevision] = useState(0);
  const [overviewRange, setOverviewRange] = useState('');
  const [result, setResult] = useState(null);
  const [modal, setModal] = useState(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const [toasts, setToasts] = useState([]);
  const [busy, setBusy] = useState(false);
  const retry = useRef(new Map());
  const heading = useRef(null);
  const menu = useRef(null);
  const write = (path, options) => api(path, { ...options, merchantId: merchant.id });

  useEffect(() => {
    function shortcut(event) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
      event.preventDefault();
      if (!document.querySelector('dialog[open]')) setSearchOpen(true);
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  useEffect(() => {
    function restore() {
      setView(stateFromLocation());
      setModal(null); setMobile(false); setError('');
    }
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  useEffect(() => {
    if ((['members', 'branding'].includes(screen) && merchant.role !== 'owner')
      || (['team-activity', 'audit-log', 'risk-rules', 'api-request-logs', 'csv-exports'].includes(screen) && merchant.role === 'viewer')) return;
    const controller = new AbortController();
    loadScreen(screen, controller.signal, overviewRange).then((data) => {
      if (!controller.signal.aborted) setResult({ screen, data });
    }).catch((failure) => {
      if (!controller.signal.aborted) setResult({ screen, error: failure.message });
    });
    return () => controller.abort();
  }, [screen, revision, merchant.role, overviewRange]);
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    api(`${screen}/${selected}`, { signal: controller.signal }).then((row) => {
      if (!controller.signal.aborted) setDetail({ screen, selected, row });
    }).catch((failure) => {
      if (!controller.signal.aborted) setDetail({ screen, selected, error: failure.message });
    });
    return () => controller.abort();
  }, [screen, selected, revision]);
  useEffect(() => {
    if (!toasts.length) return;
    const timer = setTimeout(() => setToasts((items) => items.filter((item) => item.expires > Date.now())),
      Math.max(0, toasts[0].expires - Date.now()));
    return () => clearTimeout(timer);
  }, [toasts]);

  function notify(message) {
    const item = { id: crypto.randomUUID(), message, expires: Date.now() + 6000 };
    setToasts((items) => [...items.slice(-3), item]);
  }
  function dismiss(id) { setToasts((items) => items.filter((item) => item.id !== id)); }
  function navigate(update, push = false) {
    const url = new URL(location.href);
    url.search = writeDashboardUrl(url.searchParams, update(stateFromLocation())).toString();
    if (url.href !== location.href) history[push ? 'pushState' : 'replaceState'](null, '', url);
    setView((previous) => {
      const next = readDashboardUrl(url.searchParams);
      if (Object.keys(next.filters).every((key) => next.filters[key] === previous.filters[key])) next.filters = previous.filters;
      return next;
    });
  }
  function go(next) {
    setMobile(false);
    if (next !== screen) {
      setResult(null); setModal(null); setError('');
      navigate(() => ({ screen: next, filters: emptyFilters, page: 0, selected: '' }), true);
    }
    heading.current?.focus();
  }
  function reload() { setRevision((value) => value + 1); }
  function savedViews(filters, apply) {
    return <SavedViews screen={screen} views={data.views} filters={filters} apply={apply} busy={busy}
      save={(input) => run(async () => {
        const item = await write('saved-views', { method: 'POST', data: input });
        reload();
        return item;
      })}
      remove={(id) => run(async () => {
        await write(`saved-views/${id}`, { method: 'DELETE' });
        reload();
      })} />;
  }
  function show(value) { setError(''); setModal(value); }
  function editMetadata(row) { show({ kind: 'metadata', row, title: message('Edit tags and metadata') }); }
  async function run(action) {
    setBusy(true); setError('');
    try { return await action(); } catch (failure) {
      if (failure.code === 'merchant_context_changed') location.replace('/app');
      else setError(failure.message);
    } finally { setBusy(false); }
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); notify(message('Copied to the clipboard.')); }
    catch { notify(message('Could not copy automatically. Select and copy the text.')); }
  }
  function openRecord(row) {
    setError(''); setDetail(null);
    navigate((current) => ({ ...current, selected: row.id }), true);
  }
  function createPayment(resource) {
    show({ kind: 'payment', resource, title: resource === 'charges' ? message('New payment') : message('New payment link') });
  }
  function submitPayment(data) {
    const resource = modal.resource;
    const fingerprint = JSON.stringify([resource, data]);
    const key = retry.current.get(fingerprint) ?? crypto.randomUUID();
    retry.current.set(fingerprint, key);
    void run(async () => {
      const row = await write(resource, { method: 'POST', key, data });
      retry.current.delete(fingerprint);
      notify(message('Sandbox operation created.'));
      setDetail({ screen: resource, selected: row.id, row: { ...row, idempotency_key: key } });
      setModal(null);
      navigate((current) => ({ ...current, screen: resource, selected: row.id }), true);
      reload();
    });
  }
  function submitIntegration(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void run(async () => {
      const scopes = fields.getAll('scope');
      if (keys && !scopes.length) throw new Error(message('Select at least one permission.'));
      const date = fields.get('expires_at');
      const form = keys ? { name: fields.get('name'), scopes, ip_allowlist: keyNetworks(fields), ...(date ? { expires_at: new Date(date).toISOString() } : {}) }
        : { url: fields.get('url') };
      const row = await write(screen, { method: 'POST', data: form });
      setModal({ kind: 'secret', title: screen === 'api-keys' ? message('Your new API key') : message('Your signing secret'), secret: row.key ?? row.secret });
      reload();
    });
  }
  function keyNetworks(fields) {
    return String(fields.get('ip_allowlist') ?? '').split(/[\n,]+/).map((value) => value.trim()).filter(Boolean);
  }
  function submitCustomer(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    if (!form.document.trim()) delete form.document;
    if (!form.tax_id.trim()) delete form.tax_id;
    void run(async () => {
      const customer = await write('customers', { method: 'POST', data: form });
      show(null); openRecord(customer); reload(); notify(message('Customer added.'));
    });
  }
  function submitRefund(row, amount, reason) {
    const path = `charges/${row.id}/refunds`;
    const fingerprint = JSON.stringify([path, amount, reason]);
    const key = retry.current.get(fingerprint) ?? crypto.randomUUID();
    retry.current.set(fingerprint, key);
    void run(async () => {
      const refund = await write(path, { method: 'POST', key, data: { amount_cents: amount, reason: reason || undefined } });
      if (refund.status !== 'pending' && refund.status !== 'awaiting_approval') retry.current.delete(fingerprint);
      show(null); reload();
      notify(({ approved: message('Refund approved.'), pending: message('Refund pending with the provider. Do not submit another request for this payment.'),
        awaiting_approval: message('Refund submitted for a second approval.'), rejected: message('Refund rejected.'),
        failed: message('The provider declined the refund.') })[refund.status]);
    });
  }
  function submitPayout(amount) {
    const fingerprint = JSON.stringify(['payouts', amount]);
    const key = retry.current.get(fingerprint) ?? crypto.randomUUID();
    retry.current.set(fingerprint, key);
    void run(async () => {
      await write('payouts', { method: 'POST', key, data: { amount_cents: amount } });
      retry.current.delete(fingerprint);
      reload(); notify(message('Sandbox payout recorded.'));
    });
  }
  function submitTeam(event) {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(event.currentTarget));
    void run(async () => {
      if (modal.kind === 'invite-member') {
        const invite = await write('invites', { method: 'POST', data });
        show({ kind: 'invite-url', title: message('Invitation link'), invite });
      } else {
        const assignment = roles[data.role] ? data : { role: 'viewer', custom_role_id: data.role };
        await write(`members/${modal.row.id}`, { method: 'PATCH', data: assignment });
        show(null); reload(); notify(message('Access updated.'));
        if (modal.row.id === merchant.user_id && data.role !== merchant.role) await refreshAccount();
      }
    });
  }
  const keys = screen === 'api-keys';
  const current = result?.screen === screen ? result : null;
  const data = current?.data;
  const selectedDetail = detail?.screen === screen && detail.selected === selected ? detail : null;
  const activeModal = modal ?? (selected ? { kind: 'detail', title: screen === 'customers' ? message('Customer details') : message('Payment details') } : null);
  function closeModal() {
    if (selected && !modal) navigate((current) => ({ ...current, selected: '' }));
    show(null);
  }
  function toggleMenu() {
    if (mobile) { setMobile(false); return; }
    setMobile(true);
    requestAnimationFrame(() => document.querySelector('.sidebar [aria-pressed="true"]')?.focus());
  }
  return <div className="app" onKeyDown={(event) => {
    if (event.key === 'Escape' && mobile) { setMobile(false); menu.current?.focus(); }
  }}>
    <a className="skip-link" href="#painel">{en ? 'Skip to content' : message('Skip to content')}</a>
    <aside className={mobile ? 'sidebar sidebar-open' : 'sidebar'} id="navigation">
      <div className="brand"><span className="brand-icon" aria-hidden="true">O</span><div>Orquestrador<small>PAYMENT WORKSPACE</small></div></div>
      <nav aria-label={en ? 'Dashboard sections' : message('Dashboard sections')}>{navigation.filter(([, entries]) => entries.some(([value]) => accessible(value))).map(([group, entries]) => <div className="nav-group" key={group}>
        <p>{group}</p>{entries.filter(([value]) => accessible(value)).map(([value, , symbol]) => <button className="secondary nav-button" key={value}
          aria-pressed={screen === value} onClick={() => go(value)}>{icon(symbol)}{screenLabels[value]}</button>)}</div>)}</nav>
      <div className="sidebar-footer"><span className="badge">SANDBOX</span><p>{en ? 'Test operations only. No real transactions.' : message('Test operations only. No real transactions.')}</p></div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <button ref={menu} className="secondary menu-button" aria-expanded={mobile} aria-controls="navigation" onClick={toggleMenu}>☰ Menu</button>
        <span className="breadcrumb">Workspace <span>/</span> {screenLabels[screen]}</span>
        <button className="secondary" aria-keyshortcuts="Control+k Meta+k" onClick={() => setSearchOpen(true)}>
          {searchLabels[language].title} <kbd>Ctrl+K</kbd>
        </button>
        <div className="profile"><span className="badge"><span aria-hidden="true">●</span> Sandbox</span>
          <LanguageSelect language={language} />
          <span className="avatar" aria-hidden="true">{merchant.email.slice(0, 2).toUpperCase()}</span>
          <span className="merchant" title={merchant.email}>{merchant.email}</span>
          {merchant.merchants.length > 1 && createElement(MerchantSelect, { merchant, busy, onSwitch: (id) => run(() => onSwitch(id)) })}
          <button className="secondary" disabled={busy} onClick={() => run(async () => { await api('logout', { method: 'POST' }); onLogout(); })}>{en ? 'Sign out' : message('Sign out')}</button></div>
      </header>
      <main id="painel" className="content" tabIndex="-1">
        <div className="page-title"><div><p className="eyebrow">{en ? 'MERCHANT DASHBOARD' : message('MERCHANT DASHBOARD')}</p><h1 ref={heading} tabIndex="-1">{screenLabels[screen]}</h1></div>
          {!['settings', 'quickstart'].includes(screen) && <button className="secondary" onClick={reload}>{en ? '↻ Refresh' : message('↻ Refresh')}</button>}</div>
        {!activeModal && error && <p role="alert" className="notice error">{error}</p>}
        {!accessible(screen) && <p className="notice error" role="alert">{message('You do not have access to this section.')}</p>}
        {!current && accessible(screen) && createElement(Skeleton, { overview: screen === 'overview' })}
        {current?.error && <p className="notice error" role="alert">{message('Could not load this section.') + " "}{current.error}{" " + message('Try refreshing.')}</p>}
        {data && screen === 'overview' && createElement(Overview, { data, language, onCharges: () => go('charges'),
          onRange: (range) => setOverviewRange(range ? '?' + new URLSearchParams(range) : ''),
          onCreate: canWrite ? () => createPayment('charges') : null })}
        {data && screen === 'revenue' && createElement(Revenue, { data, language })}
        {data && ['charges', 'payment-links'].includes(screen) && createElement(Payments, { key: screen, data, screen, copy, open: openRecord, onCreate: canWrite ? () => createPayment(screen) : null,
          onBulk: canWrite && screen === 'charges' ? (action, ids) => show({ kind: 'bulk-charges', action, ids,
            title: action === 'refunds' ? message('Refund selected') : message('Tag selected') }) : null,
          filters: view.filters, index: view.page,
          onFilter: (key, value) => navigate((current) => current.screen === screen
            ? { ...current, filters: { ...current.filters, [key]: value }, page: 0 } : current),
          onPage: (page) => navigate((current) => ({ ...current, page }), true),
          onReset: () => navigate((current) => ({ ...current, filters: emptyFilters, page: 0 })),
          savedViews: screen === 'charges' ? (filters, sync) => savedViews(filters, (saved) => {
            sync(saved);
            navigate((current) => ({ ...current, filters: { ...emptyFilters, ...saved }, page: 0 }), true);
          }) : null,
        })}
        {data && ['api-keys', 'webhook-endpoints'].includes(screen) && createElement(Integrations, { data, screen, busy,
          onUsage: canWrite ? (row) => show({ kind: 'key-usage', title: message('API key usage'), row }) : null,
          onNetworks: canWrite ? (row) => show({ kind: 'key-networks', title: message('API key IP allowlist'), row }) : null,
          onWebhookTest: canWrite ? (row) => show({ kind: 'webhook-test', title: message('Webhook test console'), row }) : null,
          onWebhookSettings: canWrite ? (row) => show({ kind: 'webhook-settings', title: message('Webhook settings'), row }) : null,
          onReEnable: canWrite ? (row) => run(async () => {
            await write(`webhook-endpoints/${row.id}/re-enable`, { method: 'POST' });
            reload(); notify(message('Webhook endpoint re-enabled.'));
          }) : null,
          onCreate: canWrite ? () => show({ kind: 'integration', title: keys ? message('New API key') : message('New endpoint') }) : null,
          onRemove: canWrite ? (row) => show({ kind: 'confirm', title: keys ? message('Revoke key?') : message('Disable endpoint?'), row }) : null, onDeliveries: () => go('webhook-deliveries') })}
        {data && screen === 'webhook-deliveries' && createElement(Deliveries, { data, busy, open: (row) => show({ kind: 'payload', title: message('Delivery payload'), row }),
          resend: canWrite ? (row) => run(async () => {
            await write(`webhook-deliveries/${row.id}/resend`, { method: 'POST' });
            reload(); notify(message('Retry scheduled. The original record was preserved.'));
          }) : null })}
        {data && screen === 'api-request-logs' && canWrite && createElement(ApiRequestLogs, { data })}
        {data && screen === 'csv-exports' && canWrite && createElement(CsvExports, { data, busy,
          onSave: (settings, key) => run(async () => {
            await write('csv-schedules', { method: 'POST', data: settings, key });
            reload();
            return true;
          }),
          onDisable: (id) => run(async () => {
            await write(`csv-schedules/${id}`, { method: 'DELETE' });
            reload();
          }) })}
        {data && screen === 'customers' && createElement(Customers, { key: merchant.id, data, open: openRecord, savedViews,
          onCreate: can('customers:create') ? () => show({ kind: 'customer', title: message('New customer') }) : null })}
        {data && screen === 'coupons' && createElement(Coupons, { data,
          create: canWrite ? () => show({ kind: 'coupon', title: message('New coupon') }) : null,
          edit: canWrite ? (row) => show({ kind: 'coupon', title: message('Edit coupon'), row }) : null })}
        {data && screen === 'ledger' && createElement(Ledger, { data, busy, onPayout: canWrite ? submitPayout : null,
          onBank: owner ? (fixture) => run(async () => {
            await write('sandbox-bank-accounts', { method: 'POST', data: { fixture } });
            reload(); notify(message('Sandbox bank account added.'));
          }) : null,
          onPayoutSchedule: owner ? (data) => run(async () => {
            await write('sandbox-payout-schedule', { method: 'PUT', data });
            reload(); notify(message('Payout schedule saved.'));
          }) : null,
          onSettlement: owner ? (currency) => run(async () => {
            await write('settlement-settings', { method: 'PUT', data: { currency } }); reload(); notify(message('Settlement currency saved.'));
          }) : null,
          onReport: canWrite ? (cadence) => run(async () => {
            await write('report-settings', { method: 'PUT', data: { cadence } }); reload(); notify(message('Schedule saved.'));
          }) : null })}
        {data && screen === 'recipients' && createElement(Recipients, { data, busy, onCreate: canWrite ? (name) => run(async () => {
          await write('recipients', { method: 'POST', data: { name } }); reload(); notify(message('Recipient added.'));
        }) : null })}
        {data && screen === 'disputes' && createElement(Disputes, { data, busy,
          onCharge: (id) => navigate(() => ({ screen: 'charges', filters: emptyFilters, page: 0, selected: id }), true),
          onEvidence: canWrite ? (id, evidence) => run(async () => {
            await write(`disputes/${id}/evidence`, { method: 'POST', data: { evidence } }); reload(); notify(message('Evidence submitted.'));
          }) : null,
          onResolve: (id, outcome) => run(async () => {
            await write(`disputes/${id}/resolve`, { method: 'POST', data: { outcome } }); reload(); notify(message('Dispute resolved.'));
          }) })}
        {data && screen === 'branding' && owner && createElement(Branding, { data, busy, onSave: (data) => run(async () => {
          await write('branding', { method: 'PUT', data }); reload(); notify(message('Checkout branding saved.'));
        }) })}
        {data && screen === 'catalog' && createElement(Catalog, { data, busy, canWrite, canEditCatalog: can('catalog:edit'),
          onCreate: (resource, input, key) => run(async () => {
            await write(resource, { method: 'POST', data: input, key });
            reload();
            notify(message('Catalog item created.'));
            return true;
          }),
          onArchive: (resource, id) => run(async () => {
            await write(`${resource}/${id}`, { method: 'DELETE' });
            reload();
            notify(message('Catalog item archived.'));
          }) })}
        {data && screen === 'quotes' && <QuoteBilling data={data} busy={busy} canWrite={canWrite}
          onWrite={(path, input, key) => run(async () => {
            await write(path, { method: 'POST', data: input, key });
            reload();
            return true;
          })}
          onCharge={(id) => navigate(() => ({ screen: 'charges', filters: emptyFilters, page: 0, selected: id }), true)} />}
        {data && ['plans', 'subscriptions'].includes(screen) && createElement(Billing, { key: screen, screen, data, busy,
          onPause: can('subscriptions:manage') ? (row) => show({ kind: 'pause-subscription', title: message('Pause billing'), row }) : null,
          onResume: can('subscriptions:manage') ? (row) => run(async () => {
            await write(`subscriptions/${row.id}/resume`, { method: 'POST', key: crypto.randomUUID() });
            reload(); notify(message('Billing resumed.'));
          }) : null,
          onUsage: (row) => show({ kind: 'usage-records', title: message('Usage records'), row }),
          onChangePlan: can('subscriptions:manage') ? (row) => show({ kind: 'change-plan', title: message('Change plan'), row, plans: data.plans }) : null,
          onCharge: (id) => navigate(() => ({ screen: 'charges', filters: emptyFilters, page: 0, selected: id }), true),
          onCreate: can(screen === 'plans' ? 'plans:create' : 'subscriptions:manage') ?
            () => show({ kind: 'billing', title: screen === 'plans' ? message('New plan') : message('New subscription') }) : null,
          onCancel: can('subscriptions:manage') ? (row) => show({ kind: 'cancel-subscription', title: message('Cancel at the end of the period?'), row }) : null })}
        {data && screen === 'members' && owner && createElement(Team, { data, busy,
          onInvite: () => show({ kind: 'invite-member', title: message('Invite member') }),
          onEdit: (row) => show({ kind: 'edit-member', title: message('Edit access'), row, customRoles: data.customRoles }),
          onRole: (row) => show({ kind: 'custom-role', title: row ? message('Edit custom role') : message('New custom role'), row }) })}
        {data && screen === 'audit-log' && canWrite && createElement(AuditLog, { revision })}
        {data && screen === 'team-activity' && canWrite && createElement(TeamActivity, { data })}
        {data && screen === 'risk-rules' && canWrite && createElement(RiskRules, { data, busy, onSave: (rules) => run(async () => {
          await write('risk-rules', { method: 'PUT', data: { rules } }); reload(); notify(message('Risk rules saved.'));
        }) })}
        {data && screen === 'api-reference' && createElement(ApiReference, { data })}
        {data && screen === 'quickstart' && createElement(Quickstart, { copy })}
        {data && screen === 'settings' && <>
          {createElement(Settings, { merchant, theme, setTheme })}
          <DunningSettings key={JSON.stringify(data.dunning)} settings={data.dunning} busy={busy} save={owner ? (data) => run(async () => {
            await write('dunning-settings', { method: 'PUT', data });
            reload(); notify(message('Retry schedule saved.'));
          }) : null} />
          <BillingEmailSettings templates={data.billingEmails} busy={busy} save={owner ? (data) => run(async () => {
            await write('billing-email-templates', { method: 'PUT', data });
            reload(); notify(message('Email template saved.'));
          }) : null} />
          <section className="panel"><h2>{message('Refund approval')}</h2>
            <form key={data.refunds.threshold_cents} className="stack" onSubmit={(event) => {
              event.preventDefault();
              const value = new FormData(event.currentTarget).get('threshold');
              void run(async () => {
                await write('refund-settings', { method: 'PUT', data: { threshold_cents: value === '' ? null : Number(value) } });
                reload(); notify(message('Refund policy saved.'));
              });
            }}>
              <label>{message('Second approval threshold (BRL cents)')}<input name="threshold" type="number" min="1" max="100000000"
                defaultValue={data.refunds.threshold_cents ?? ''} disabled={!owner} /></label>
              <p>{message('Leave blank to disable second approval. Refunds above the threshold need another team member.')}</p>
              {owner && <button className="primary" disabled={busy}>{message('Save refund policy')}</button>}
            </form>
          </section>
          <SandboxOnboarding onboarding={data.onboarding} currency={data.settlement.currency} busy={busy}
            save={owner ? (completed_steps) => run(async () => {
              await write('sandbox-onboarding', { method: 'PUT', data: { completed_steps } });
              reload(); notify(message('Checklist saved.'));
            }) : null}
            verify={owner ? () => run(async () => {
              await write('sandbox-onboarding', { method: 'POST' });
              reload(); notify(message('Sandbox verification completed.'));
            }) : null} />
          <SandboxClock clock={data.clock} busy={busy} advance={owner ? (frozen_at) => run(async () => {
            await write('sandbox-test-clock', { method: 'PUT', data: { frozen_at } });
            reload();
            notify(message('Sandbox clock advanced.'));
          }) : null} />
        </>}
        {data && screen === 'notifications' && createElement(Notifications, { data, busy, onWebhooks: () => go('webhook-endpoints'),
          onSave: (settings) => run(async () => {
            await write('notification-preferences', { method: 'PUT', data: settings });
            reload();
            notify(message('Notification preferences saved.'));
          }),
          onRead: (id) => run(async () => {
            await write(`notifications/${id}/read`, { method: 'PUT' });
            reload();
          }) })}
        <footer>ORQUESTRADOR <span>·</span>{" " + message('Test environment')}</footer>
      </main>
    </div>
    {searchOpen && createElement(Dialog, { title: searchLabels[language].title, onClose: () => setSearchOpen(false) },
      createElement(SearchPalette, { language, merchantId: merchant.id,
        destinations: navigation.flatMap(([, entries]) => entries.filter(([value]) => accessible(value))
          .map(([value]) => ({ screen: value, label: screenLabels[value] }))),
        onSelect: ({ screen: target, id }) => {
          setSearchOpen(false);
          if (!id) go(target);
          else {
            if (screen !== target) setResult(null);
            setDetail(null); setModal(null); setError('');
            navigate(() => ({ screen: target, filters: emptyFilters, page: 0, selected: id }), true);
          }
        },
      }))}
    {activeModal && createElement(Dialog, { title: activeModal.title, drawer: ['detail', 'payment', 'payload'].includes(activeModal.kind), onClose: closeModal, busy },
      error && <p role="alert" className="notice error">{error}</p>,
      activeModal.kind === 'payment' && createElement(PaymentForm, { disabled: busy, onSubmit: submitPayment, customers: data?.customers, recipients: data?.recipients,
        allowCredit: activeModal.resource === 'charges' }),
      activeModal.kind === 'bulk-charges' && <BulkCharges action={modal.action} ids={modal.ids} busy={busy} result={modal.result}
        onSubmit={(data) => run(async () => {
          const fingerprint = JSON.stringify(['bulk', [...modal.ids].sort(), data.reason ?? null]);
          const key = modal.action === 'refunds' ? retry.current.get(fingerprint) ?? crypto.randomUUID() : undefined;
          if (key) retry.current.set(fingerprint, key);
          const result = await write(`charge-batch-${modal.action}`, { method: 'POST', data, key });
          reload();
          if (key) {
            retry.current.delete(fingerprint);
            setModal({ ...modal, result: result.items });
          } else { show(null); notify(message('Tag applied.')); }
        })} />,
      activeModal.kind === 'key-usage' && canWrite && <ApiKeyUsage key={modal.row.id} id={modal.row.id} />,
      activeModal.kind === 'metadata' && <MetadataForm row={modal.row} busy={busy}
        onSave={(data) => run(async () => {
          await write(`${screen}/${modal.row.id}/metadata`, { method: 'PUT', data });
          show(null); reload(); notify(message('Tags and metadata saved.'));
        })} />,
      activeModal.kind === 'detail' && (selectedDetail?.row ? (screen === 'customers'
        ? createElement(CustomerDetails, { key: selected, row: selectedDetail.row, copy, busy,
          onEditMetadata: canWrite && !selectedDetail.row.anonymized_at ? editMetadata : null,
          onTaxId: canWrite && !selectedDetail.row.anonymized_at ? (tax_id) => run(async () => {
            await write(`customers/${selected}/tax-id`, { method: 'PUT', data: { tax_id } });
            reload(); notify(message('Tax ID saved.'));
          }) : null,
          merchantId: merchant.id, managePortal: canWrite && !selectedDetail.row.anonymized_at, onCardCharge: reload,
          onExport: owner ? () => run(async () => {
            const payload = await write(`customers/${selected}/data-export`);
            const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
            Object.assign(document.createElement('a'), { href: url, download: `customer-${selected}.json` }).click();
            setTimeout(() => URL.revokeObjectURL(url), 0);
          }) : null,
          onAnonymize: owner ? () => run(async () => {
            await write(`customers/${selected}/anonymize`, { method: 'PUT' });
            setDetail(null); reload(); notify(message('Customer data anonymized.'));
          }) : null })
        : createElement(PaymentDetails, { key: selected, row: selectedDetail.row, copy,
          onEditMetadata: canWrite && screen === 'charges' ? editMetadata : null,
          onHostInvoice: canWrite ? (row, setHosted) => run(async () => {
            const invoice = await write(`invoices/${row.id}/hosted`, { method: 'POST' });
            const url = new URL(invoice.url);
            url.searchParams.set('lang', language);
            setHosted({ ...invoice, url: url.href });
          }) : null,
          busy, onReview: canWrite ? (row, outcome) => run(async () => {
            await write(`${screen}/${row.id}/review`, { method: 'POST', data: { outcome } }); reload(); notify(message('Review decision recorded.'));
          }) : null,
          onRefund: canWrite ? (row) => show({ kind: 'refund', row, title: message('Refund payment') }) : null,
          currentUser: merchant.user_id,
          onRefundDecision: canWrite ? (row, refund, decision) => run(async () => {
            const result = await write(`charges/${row.id}/refunds/${refund.id}/decision`, { method: 'POST', data: { decision } });
            reload(); notify(({ approved: message('Refund approved.'), rejected: message('Refund rejected.'),
              failed: message('The provider declined the refund.'), pending: message('Refund pending with the provider. Do not submit another request for this payment.') })[result.status]);
          }) : null,
          onDispute: canWrite && screen === 'charges' ? (row) => run(async () => {
            const { status } = await write(`charges/${row.id}/disputes`, { method: 'POST', withStatus: true });
            go('disputes'); reload(); notify(status === 201 ? message('Sandbox dispute opened.') : message('A dispute already exists for this payment.'));
          }) : null }))
        : selectedDetail?.error ? <p role="alert" className="notice error">{selectedDetail.error}</p> : createElement(Skeleton, { compact: true })),
      activeModal.kind === 'refund' && createElement(RefundForm, { row: modal.row, disabled: busy, onSubmit: submitRefund }),
      activeModal.kind === 'coupon' && createElement(CouponForm, { row: modal.row, busy, save: (data) => run(async () => {
        await write(modal.row ? `coupons/${modal.row.id}` : 'coupons', { method: modal.row ? 'PUT' : 'POST', data });
        show(null); reload(); notify(message('Coupon saved.'));
      }), archive: () => run(async () => {
        await write(`coupons/${modal.row.id}`, { method: 'DELETE' }); show(null); reload(); notify(message('Coupon archived.'));
      }) }),
      activeModal.kind === 'billing' && createElement(BillingForm, { plans: screen === 'plans', data, busy, onSubmit: (data) => run(async () => {
        await write(screen, { method: 'POST', data }); show(null); reload(); notify(message('Record saved.'));
      }) }),
      activeModal.kind === 'cancel-subscription' && <>
        <p>{message('The subscription stays active until the end of the period. No new payment will be created after cancellation.')}</p>
        <button className="danger" disabled={busy} onClick={() => run(async () => {
          await write(`subscriptions/${modal.row.id}/cancel`, { method: 'POST' });
          show(null); reload(); notify(message('Cancellation scheduled.'));
        })}>{message('Schedule cancellation')}</button></>,
      activeModal.kind === 'pause-subscription' && <PauseBilling busy={busy} onSubmit={(data) => run(async () => {
        await write(`subscriptions/${modal.row.id}/pause`, { method: 'POST', data, key: crypto.randomUUID() });
        show(null); reload(); notify(message('Billing paused.'));
      })} />,
      activeModal.kind === 'change-plan' && <ChangePlan key={modal.row.id} row={modal.row} plans={modal.plans} busy={busy}
        preview={(plan_id) => run(() => write(`subscriptions/${modal.row.id}/plan-change-preview`, { method: 'POST', data: { plan_id } }))}
        save={(plan_id, preview_token, key) => run(async () => {
          const result = await write(`subscriptions/${modal.row.id}/plan-changes`, { method: 'POST', data: { plan_id, preview_token }, key });
          reload();
          return result;
        })}
        openCharge={(id) => {
          show(null);
          navigate(() => ({ screen: 'charges', filters: emptyFilters, page: 0, selected: id }), true);
        }} />,
      activeModal.kind === 'usage-records' && <UsageRecords key={modal.row.id} row={modal.row} busy={busy}
        save={can('subscriptions:manage') ? (path, quantity, key) => run(async () => {
          await write(path, { method: 'POST', data: { quantity }, key });
          return true;
        }) : null} />,
      activeModal.kind === 'custom-role' && <CustomRoleForm row={modal.row} busy={busy} save={(data) => run(async () => {
        await write(modal.row ? `custom-roles/${modal.row.id}` : 'custom-roles', { method: modal.row ? 'PUT' : 'POST', data });
        show(null); reload(); notify(message('Role saved.'));
      })} />,
      ['invite-member', 'edit-member'].includes(activeModal.kind) && <form className="stack" onSubmit={submitTeam}>
        {modal.kind === 'invite-member' ? <label>{message('Email')}<input name="email" type="email" required maxLength={254} /></label> : <p>{modal.row.email}</p>}
        {createElement(RoleSelect, { key: modal.row?.id, initial: modal.row?.custom_role_id ?? modal.row?.role, customRoles: modal.customRoles })}
        <button className="primary" disabled={busy}>{modal.kind === 'invite-member' ? message('Create invitation') : message('Save role')}</button>
        {modal.kind === 'edit-member' && <button type="button" className="danger" disabled={busy}
          onClick={() => show({ kind: 'remove-member', title: message('Remove member?'), row: modal.row })}>{message('Remove access')}</button>}
      </form>,
      activeModal.kind === 'remove-member' && <><p>{modal.row.email}{" " + message('will lose access to this merchant.')}</p>
        <button className="danger" disabled={busy} onClick={() => run(async () => {
          await write(`members/${modal.row.id}`, { method: 'DELETE' }); show(null); reload(); notify(message('Access removed.'));
          if (modal.row.id === merchant.user_id) await refreshAccount();
        })}>{message('Confirm removal')}</button></>,
      activeModal.kind === 'invite-url' && <><p>{message('Copy now. The link expires in 24 hours and can only be used once.')}</p>
        <p><code className="secret">{modal.invite.url}</code></p><button className="primary" onClick={() => copy(modal.invite.url)}>{message('Copy invitation link')}</button></>,
      activeModal.kind === 'customer' && <form className="stack" onSubmit={submitCustomer}>
        <label>{message('Name')}<input name="name" required maxLength={120} /></label>
        <label>{message('Email')}<input name="email" type="email" required maxLength={254} /></label>
        <label>{message('Document (optional)')}<input name="document" maxLength={40} /></label>
        <label>{message('CPF or CNPJ (optional)')}<input name="tax_id" maxLength={24} autoComplete="off" /></label>
        <button className="primary" disabled={busy}>{message('Add customer')}</button></form>,
      activeModal.kind === 'payload' && createElement(Payload, { row: modal.row, copy }),
      activeModal.kind === 'webhook-test' && <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        const event_type = new FormData(event.currentTarget).get('event_type').trim();
        void run(async () => {
          const result = await write(`webhook-endpoints/${modal.row.id}/test`, {
            method: 'POST', key: crypto.randomUUID(), data: { event_type },
          });
          setModal((current) => current === modal ? { ...current, result } : current);
        });
      }}>
        <p>{message('Send a signed sample without using real payment data or changing the endpoint filters.')}</p>
        <label>{message('Sample event type')}<input name="event_type" defaultValue="charge.created" maxLength={80} required /></label>
        <button className="primary" disabled={busy}>{message('Send sample event')}</button>
        {modal.result && <div role="status">
          <p>{modal.result.status === null ? message('Connection, DNS, or TLS failure') : `HTTP ${modal.result.status}`}</p>
          {modal.result.body && <pre className="secret">{modal.result.body}</pre>}
          {modal.result.truncated && <p>{message('Response preview truncated.')}</p>}
        </div>}
      </form>,
      activeModal.kind === 'webhook-settings' && <>
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const failure_limit = Number(new FormData(event.currentTarget).get('failure_limit'));
          void run(async () => {
            await write(`webhook-endpoints/${modal.row.id}/failure-limit`, { method: 'PUT', data: { failure_limit } });
            show(null); reload(); notify(message('Webhook failure limit saved.'));
          });
        }}>
          <label>{message('Consecutive failure limit')}<input name="failure_limit" type="number" min="1" max="100"
            defaultValue={modal.row.failure_limit} required /></label>
          <small>{message('A successful delivery resets the count. Test samples do not count.')}</small>
          <button className="secondary" disabled={busy}>{message('Save failure limit')}</button>
        </form>
        {!modal.row.disabled_at && <><form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const types = new FormData(event.currentTarget).get('types').trim().split(/\s+/).filter(Boolean);
          void run(async () => {
            await write(`webhook-endpoints/${modal.row.id}/filters`, { method: 'PUT', data: { event_types: types } });
            show(null); reload(); notify(message('Webhook filters saved.'));
          });
        }}>
          <label>{message('Event types (one per line; blank means all)')}<textarea name="types" defaultValue={modal.row.event_types.join('\n')} /></label>
          <button className="secondary" disabled={busy}>{message('Save event filters')}</button>
        </form>
        <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const overlap = Number(new FormData(event.currentTarget).get('overlap'));
          void run(async () => {
            const row = await write(`webhook-endpoints/${modal.row.id}/rotate-secret`, {
              method: 'POST', data: { overlap_seconds: overlap },
            });
            show({ kind: 'secret', title: message('Your signing secret'), secret: row.secret });
            reload();
          });
        }}>
          <label>{message('Secret overlap (seconds)')}<input name="overlap" type="number" min="60" max="86400" defaultValue="3600" required /></label>
          <button className="secondary" disabled={busy}>{message('Rotate signing secret')}</button>
        </form></>}
      </>,
      activeModal.kind === 'integration' && <form className="stack" onSubmit={submitIntegration}>
        {keys ? <><label>{message('Key name')}<input name="name" required maxLength={80} /></label>
          <fieldset><legend>{message('Permissions')}</legend>{[['read', message('Read')], ['charges:write', message('Payments and links')], ['refunds:write', message('Refunds')],
            ['customers:write', message('Customers')], ['billing:write', message('Plans, subscriptions and coupons')], ['webhooks:read', message('View webhooks')],
            ['payouts:write', message('Sandbox payouts')], ['disputes:write', message('Sandbox disputes')], ['recipients:write', message('Sandbox recipients')],
            ['catalog:write', message('Catalog management')]].map(([scope, label]) =>
            <label key={scope}><input type="checkbox" name="scope" value={scope} defaultChecked={scope === 'read'} /> {label}</label>)}</fieldset>
          <label>{message('Expiration (optional, local time)')}<input type="datetime-local" name="expires_at" /></label>
          <label>{message('IP allowlist (CIDR)')}<textarea name="ip_allowlist" rows="3" maxLength={1000} placeholder="192.0.2.0/24" /></label>
        </>
          : <label>{message('HTTPS endpoint URL')}<input name="url" type="url" required maxLength={2048} /></label>}
        <button className="primary" disabled={busy}>{keys ? message('Create key') : message('Create endpoint')}</button></form>,
      activeModal.kind === 'secret' && <><p className="info">{message('Save this value now. It cannot be displayed again.')}</p>
        <p><code className="secret">{modal.secret}</code></p><button className="primary" onClick={() => copy(modal.secret)}>{message('Copy secret')}</button></>,
      activeModal.kind === 'key-networks' && <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        const ip_allowlist = keyNetworks(new FormData(event.currentTarget));
        void run(async () => {
          await write(`api-keys/${modal.row.id}/ip-allowlist`, { method: 'PUT', data: { ip_allowlist } });
          show(null); reload(); notify(message('API key allowlist saved.'));
        });
      }}>
        <p>{message('Enter one IPv4 or IPv6 network per line. An empty list allows all networks.')}</p>
        <label>{message('IP allowlist (CIDR)')}<textarea name="ip_allowlist" defaultValue={modal.row.ip_allowlist.join('\n')}
          rows="5" maxLength={1000} /></label>
        <button className="primary" disabled={busy}>{message('Save IP allowlist')}</button>
      </form>,
      activeModal.kind === 'confirm' && <><p>{message('This action is permanent.') + " "}{keys ? message('The integration will no longer be able to authenticate with this key.') : message('This endpoint will stop receiving new events.')}</p>
        <div className="actions"><button className="secondary" disabled={busy} onClick={() => show(null)}>{message('Cancel')}</button>
          <button className="danger" disabled={busy} onClick={() => run(async () => {
            await write(`${screen}/${modal.row.id}`, { method: 'DELETE' });
            show(null); reload(); notify(keys ? message('Key revoked.') : message('Endpoint disabled.'));
          })}>{keys ? message('Revoke key') : message('Disable endpoint')}</button></div></>,
      createElement(ToastStack, { items: toasts, onDismiss: dismiss, inline: true }))}
    {!activeModal && createElement(ToastStack, { items: toasts, onDismiss: dismiss })}
  </div>;
}

function App() {
  const language = document.documentElement.lang;
  const [merchant, setMerchant] = useState(undefined);
  const [error, setError] = useState('');
  const [invite, setInvite] = useState(() => /^#invite=([\w-]{43})$/.exec(location.hash)?.[1]);
  const [switching, setSwitching] = useState(false);
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('dashboard-theme') ?? 'system'; } catch { return 'system'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('dashboard-theme', theme); } catch { /* storage may be unavailable */ }
  }, [theme]);
  useEffect(() => {
    api('me').then(setMerchant).catch((failure) => {
      if (failure.status !== 401) setError(message('Could not verify your session. Try signing in again.'));
      setMerchant(null);
    });
  }, []);
  function closeInvite() {
    const url = new URL(location.href);
    url.hash = '';
    history.replaceState(null, '', url);
    setInvite(undefined);
  }
  async function switchMerchant(id) {
    await api('switch-merchant', { method: 'POST', data: { merchant_id: id } });
    history.replaceState(null, '', '/app');
    setMerchant(await api('me'));
  }
  async function refreshAccount() {
    history.replaceState(null, '', '/app');
    setMerchant(await api('me'));
  }
  if (merchant === undefined) return <p className="initial" role="status">{message('Loading dashboard…')}</p>;
  if (invite) return createElement(InviteAccess, { token: invite, signedIn: Boolean(merchant), onClose: closeInvite,
    onAccess: (account) => { closeInvite(); setError(''); setMerchant(account); } });
  if (merchant && !merchant.id) return <main className="saas-shell"><section className="panel stack"><h1>{message('Select a merchant')}</h1>
    {merchant.merchants.length ? createElement(MerchantSelect, { merchant, busy: switching, onSwitch: async (id) => {
      setSwitching(true); setError('');
      try { await switchMerchant(id); } catch (failure) { setError(failure.message); } finally { setSwitching(false); }
    } }) : <p>{message('This account does not have access to any merchant.')}</p>}
    {error && <p role="alert">{error}</p>}
    <button className="secondary" onClick={async () => {
      try { await api('logout', { method: 'POST' }); setMerchant(null); } catch (failure) { setError(failure.message); }
    }}>{message('Sign out')}</button></section></main>;
  return merchant ? createElement(Workspace, { key: `${merchant.id}:${merchant.role}`, merchant, onSwitch: switchMerchant, refreshAccount,
    onLogout: () => setMerchant(null), theme, setTheme, language })
    : <>{error && <p className="initial" role="alert">{error}</p>}{createElement(Access, { language, onAccess: (account) => { setError(''); setMerchant(account); } })}</>;
}

createRoot(document.getElementById('root')).render(createElement(App));
