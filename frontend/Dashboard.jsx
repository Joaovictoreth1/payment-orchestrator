import { createElement, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, loadScreen } from './dashboard-api.jsx';
import { Deliveries, Integrations, Payload } from './dashboard-integrations.jsx';
import { Overview } from './dashboard-overview.jsx';
import { PaymentDetails, PaymentForm, Payments } from './dashboard-payments.jsx';
import './dashboard.css';

const navigation = [
  ['OPERAÇÃO', [['overview', 'Visão geral', 'grid'], ['charges', 'Cobranças', 'wallet'], ['payment-links', 'Links', 'link']]],
  ['DESENVOLVEDOR', [['api-keys', 'Chaves de API', 'key'], ['webhook-endpoints', 'Webhooks', 'webhook'], ['webhook-deliveries', 'Entregas', 'list']]],
  ['PREFERÊNCIAS', [['settings', 'Configurações', 'settings']]],
];
const labels = Object.fromEntries(navigation.flatMap(([, items]) => items.map(([key, label]) => [key, label])));
const paths = {
  grid: 'M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z',
  wallet: 'M3 6h18v13H3zM3 10h18M7 15h4',
  link: 'M10 14l4-4m-6 6-1 1a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m0 12a4 4 0 0 0 6 0l5-5a4 4 0 0 0-6-6l-1 1',
  key: 'M14 13a5 5 0 1 0-5-5v1L3 15v6h5v-3h3v-3l2-2zM15 7h1',
  webhook: 'M12 2v7m0 0-6 4m6-4 6 4M6 13v7m12-7v7M3 20h6m6 0h6',
  list: 'M8 5h13M8 12h13M8 19h13M3 5h1M3 12h1M3 19h1',
  settings: 'M12 2v4m0 12v4M2 12h4m12 0h4M5 5l3 3m8 8 3 3M19 5l-3 3m-8 8-3 3m7-9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
};
function icon(name) {
  return <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]} /></svg>;
}

function Access({ onAccess }) {
  const [signup, setSignup] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    setBusy(true); setMessage('');
    try {
      await api(signup ? 'signup' : 'login', { method: 'POST', data: Object.fromEntries(new FormData(event.currentTarget)) });
      onAccess(await api('me'));
    } catch (error) { setMessage(error.message); } finally { setBusy(false); }
  }
  return <main className="access">
    <div className="access-intro">
      <p className="eyebrow">ORQUESTRADOR / PAGAMENTOS</p>
      <h1>Seu controle de pagamentos começa aqui.</h1><p>Gerencie cobranças, links e integrações em um ambiente seguro de testes.</p>
      <span className="badge">SANDBOX · SEM DINHEIRO REAL</span>
    </div>
    <section className="panel"><h2>{signup ? 'Criar conta de lojista' : 'Acessar o painel'}</h2>
      <form className="stack" onSubmit={submit}>
        <label>E-mail<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
        <label>Senha<input name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'} minLength={signup ? 12 : 1} maxLength={128} required /></label>
        {signup && <p className="muted">Use pelo menos 12 caracteres.</p>}
        <button className="primary" disabled={busy}>{signup ? 'Criar conta' : 'Entrar'}</button>
      </form>
      <button className="text-button" disabled={busy} onClick={() => { setSignup(!signup); setMessage(''); }}>{signup ? 'Já tenho uma conta' : 'Criar uma conta'}</button>
      {message && <p role="alert" className="notice error">{message}</p>}
    </section>
  </main>;
}

function Dialog({ title, children, onClose, drawer, busy }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return <dialog ref={ref} className={drawer ? 'drawer' : ''} aria-labelledby="dialog-heading" onCancel={(event) => {
    event.preventDefault();
    if (!busy) onClose();
  }}>
    <div className="dialog-body"><div className="section-header"><h2 id="dialog-heading">{title}</h2>
      <button className="secondary" aria-label="Fechar janela" onClick={onClose} disabled={busy}>×</button></div>
      {children}</div>
  </dialog>;
}

function Settings({ merchant, theme, setTheme }) {
  return <section className="panel records"><h2>Preferências do painel</h2>
    <dl className="detail-list"><div><dt>Conta</dt><dd>{merchant.email}</dd></div><div><dt>Idioma</dt><dd>Português (Brasil)</dd></div>
      <div><dt>Moeda</dt><dd>Real brasileiro (BRL)</dd></div></dl>
    <fieldset><legend>Aparência</legend><p className="muted">A preferência é salva neste navegador.</p>
      <div className="actions">{[['light', 'Claro'], ['dark', 'Escuro'], ['system', 'Sistema']].map(([value, label]) => <button
        className="secondary" type="button" key={value} aria-pressed={theme === value} onClick={() => setTheme(value)}>{label}</button>)}</div>
    </fieldset></section>;
}

function Workspace({ merchant, onLogout, theme, setTheme }) {
  const [screen, setScreen] = useState('overview');
  const [mobile, setMobile] = useState(false);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState(null);
  const [modal, setModal] = useState(null);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const retry = useRef(new Map());
  const heading = useRef(null);
  const menu = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    loadScreen(screen, controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult({ screen, data });
    }).catch((failure) => {
      if (!controller.signal.aborted) setResult({ screen, error: failure.message });
    });
    return () => controller.abort();
  }, [screen, revision]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(''), 3500);
    return () => clearTimeout(timer);
  }, [toast]);

  function go(next) {
    setMobile(false);
    if (next !== screen) { setResult(null); setScreen(next); }
    heading.current?.focus();
  }
  function reload() { setRevision((value) => value + 1); }
  function show(value) { setError(''); setModal(value); }
  async function run(action) {
    setBusy(true); setError('');
    try { await action(); } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); setToast('Copiado para a área de transferência.'); }
    catch { setToast('Não foi possível copiar automaticamente. Selecione e copie o texto.'); }
  }
  function openPayment(row) {
    show({ kind: 'detail', title: 'Detalhes da operação' });
    void run(async () => setModal({ kind: 'detail', title: 'Detalhes da operação', row: await api(`${screen}/${row.id}`) }));
  }
  function createPayment(resource) {
    show({ kind: 'payment', resource, title: resource === 'charges' ? 'Nova cobrança' : 'Novo link de pagamento' });
  }
  function submitPayment(data) {
    const resource = modal.resource;
    const fingerprint = JSON.stringify([resource, data]);
    const key = retry.current.get(fingerprint) ?? crypto.randomUUID();
    retry.current.set(fingerprint, key);
    void run(async () => {
      const row = await api(resource, { method: 'POST', key, data });
      retry.current.delete(fingerprint);
      setToast('Operação criada no sandbox.');
      setModal({ kind: 'detail', title: 'Detalhes da operação', row: { ...row, idempotency_key: key } });
      reload();
    });
  }
  function submitIntegration(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    void run(async () => {
      const row = await api(screen, { method: 'POST', data: form });
      setModal({ kind: 'secret', title: screen === 'api-keys' ? 'Sua nova chave de API' : 'Seu segredo de assinatura', secret: row.key ?? row.secret });
      reload();
    });
  }
  const keys = screen === 'api-keys';
  const current = result?.screen === screen ? result : null;
  const data = current?.data;
  function toggleMenu() {
    if (mobile) { setMobile(false); return; }
    setMobile(true);
    requestAnimationFrame(() => document.querySelector('.sidebar [aria-pressed="true"]')?.focus());
  }
  return <div className="app" onKeyDown={(event) => {
    if (event.key === 'Escape' && mobile) { setMobile(false); menu.current?.focus(); }
  }}>
    <a className="skip-link" href="#painel">Ir para o conteúdo</a>
    <aside className={mobile ? 'sidebar sidebar-open' : 'sidebar'} id="navigation">
      <div className="brand"><span className="brand-icon" aria-hidden="true">O</span><div>Orquestrador<small>PAYMENT WORKSPACE</small></div></div>
      <nav aria-label="Áreas do painel">{navigation.map(([group, entries]) => <div className="nav-group" key={group}>
        <p>{group}</p>{entries.map(([value, label, symbol]) => <button className="secondary nav-button" key={value}
          aria-pressed={screen === value} onClick={() => go(value)}>{icon(symbol)}{label}</button>)}</div>)}</nav>
      <div className="sidebar-footer"><span className="badge">SANDBOX</span><p>Operações de teste, sem transações reais.</p></div>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <button ref={menu} className="secondary menu-button" aria-expanded={mobile} aria-controls="navigation" onClick={toggleMenu}>☰ Menu</button>
        <span className="breadcrumb">Workspace <span>/</span> {labels[screen]}</span>
        <div className="profile"><span className="badge"><span aria-hidden="true">●</span> Sandbox</span>
          <span className="avatar" aria-hidden="true">{merchant.email.slice(0, 2).toUpperCase()}</span>
          <span className="merchant" title={merchant.email}>{merchant.email}</span>
          <button className="secondary" disabled={busy} onClick={() => run(async () => { await api('logout', { method: 'POST' }); onLogout(); })}>Sair</button></div>
      </header>
      <main id="painel" className="content" tabIndex="-1">
        <div className="page-title"><div><p className="eyebrow">PAINEL DO LOJISTA</p><h1 ref={heading} tabIndex="-1">{labels[screen]}</h1></div>
          {screen !== 'settings' && <button className="secondary" onClick={reload}>↻ Atualizar</button>}</div>
        {!modal && error && <p role="alert" className="notice error">{error}</p>}
        {!current && <p className="panel" role="status">Carregando…</p>}
        {current?.error && <p className="notice error" role="alert">Não foi possível carregar. {current.error} Tente atualizar.</p>}
        {data && screen === 'overview' && createElement(Overview, { data, onCharges: () => go('charges'), onCreate: () => createPayment('charges') })}
        {data && ['charges', 'payment-links'].includes(screen) && createElement(Payments, { key: screen, data, screen, copy, open: openPayment, onCreate: () => createPayment(screen) })}
        {data && ['api-keys', 'webhook-endpoints'].includes(screen) && createElement(Integrations, { data, screen, onCreate: () => show({ kind: 'integration', title: keys ? 'Nova chave de API' : 'Novo endpoint' }),
          onRemove: (row) => show({ kind: 'confirm', title: keys ? 'Revogar chave?' : 'Desativar endpoint?', row }), onDeliveries: () => go('webhook-deliveries') })}
        {data && screen === 'webhook-deliveries' && createElement(Deliveries, { data, open: (row) => show({ kind: 'payload', title: 'Payload da entrega', row }) })}
        {data && screen === 'settings' && createElement(Settings, { merchant, theme, setTheme })}
        <footer>ORQUESTRADOR <span>·</span> Ambiente de testes</footer>
      </main>
    </div>
    {modal && createElement(Dialog, { title: modal.title, drawer: ['detail', 'payment', 'payload'].includes(modal.kind), onClose: () => show(null), busy },
      error && <p role="alert" className="notice error">{error}</p>,
      toast && <p role="status" className="notice">{toast}</p>,
      modal.kind === 'payment' && createElement(PaymentForm, { disabled: busy, onSubmit: submitPayment }),
      modal.kind === 'detail' && (modal.row ? createElement(PaymentDetails, { row: modal.row, copy }) : busy && <p role="status">Carregando detalhes…</p>),
      modal.kind === 'payload' && createElement(Payload, { row: modal.row, copy }),
      modal.kind === 'integration' && <form className="stack" onSubmit={submitIntegration}>
        {keys ? <label>Nome da chave<input name="name" required maxLength={80} /></label> : <label>URL HTTPS do endpoint<input name="url" type="url" required maxLength={2048} /></label>}
        <button className="primary" disabled={busy}>Criar {keys ? 'chave' : 'endpoint'}</button></form>,
      modal.kind === 'secret' && <><p className="info">Salve este valor agora. Ele não poderá ser exibido novamente.</p>
        <p><code className="secret">{modal.secret}</code></p><button className="primary" onClick={() => copy(modal.secret)}>Copiar segredo</button></>,
      modal.kind === 'confirm' && <><p>Esta ação é definitiva. {keys ? 'A integração deixará de autenticar com esta chave.' : 'Este endpoint deixará de receber novos eventos.'}</p>
        <div className="actions"><button className="secondary" disabled={busy} onClick={() => show(null)}>Cancelar</button>
          <button className="danger" disabled={busy} onClick={() => run(async () => {
            await api(`${screen}/${modal.row.id}`, { method: 'DELETE' });
            show(null); reload(); setToast(keys ? 'Chave revogada.' : 'Endpoint desativado.');
          })}>{keys ? 'Revogar chave' : 'Desativar endpoint'}</button></div></>)}
    {!modal && <div className="toast-region" role="status">{toast && <p className="toast">{toast}</p>}</div>}
  </div>;
}

function App() {
  const [merchant, setMerchant] = useState(undefined);
  const [error, setError] = useState('');
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('dashboard-theme') ?? 'system'; } catch { return 'system'; }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('dashboard-theme', theme); } catch { /* storage may be unavailable */ }
  }, [theme]);
  useEffect(() => {
    api('me').then(setMerchant).catch((failure) => {
      if (failure.status !== 401) setError('Não foi possível verificar a sessão. Tente entrar novamente.');
      setMerchant(null);
    });
  }, []);
  if (merchant === undefined) return <p className="initial" role="status">Carregando painel…</p>;
  return merchant ? createElement(Workspace, { merchant, onLogout: () => setMerchant(null), theme, setTheme })
    : <>{error && <p className="initial" role="alert">{error}</p>}{createElement(Access, { onAccess: (account) => { setError(''); setMerchant(account); } })}</>;
}

createRoot(document.getElementById('root')).render(createElement(App));
