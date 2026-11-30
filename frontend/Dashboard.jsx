import { createElement, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './dashboard.css';

const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const labels = { processing: 'Em processamento', pending: 'Pendente', approved: 'Aprovada', declined: 'Recusada', unknown: 'Em reconciliação' };
const tabs = {
  charges: 'Cobranças', 'payment-links': 'Links de pagamento', 'api-keys': 'Chaves de API',
  'webhook-endpoints': 'Endpoints de webhook', 'webhook-deliveries': 'Entregas',
};

async function api(path, { method = 'GET', data, key } = {}) {
  const response = await fetch(`/dashboard/v1/${path}`, {
    method,
    headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error ?? 'Não foi possível concluir a operação.'), { status: response.status });
  return result;
}

function Access({ onAccess }) {
  const [signup, setSignup] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    const { email, password } = Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);
    setMessage('');
    try {
      await api(signup ? 'signup' : 'login', { method: 'POST', data: { email, password } });
      onAccess(await api('me'));
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }
  return <section className="panel login">
    <h2>{signup ? 'Criar conta de lojista' : 'Acessar o painel'}</h2>
    <form onSubmit={submit}>
      <label>E-mail<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
      <label>Senha<input name="password" type="password" autoComplete={signup ? 'new-password' : 'current-password'} minLength={signup ? 12 : 1} maxLength={128} required /></label>
      <button disabled={busy}>{signup ? 'Criar conta' : 'Entrar'}</button>
    </form>
    <button type="button" className="secondary" disabled={busy} onClick={() => { setSignup(!signup); setMessage(''); }}>
      {signup ? 'Já tenho uma conta' : 'Criar uma conta'}
    </button>
    {message && <p role="alert" className="notice error">{message}</p>}
  </section>;
}

function ChargeDetails({ charge }) {
  return <div className="record">
    <p><strong>{money.format(charge.amount_cents / 100)}</strong> · {charge.method} · {labels[charge.status]}</p>
    <p>ID: <code>{charge.id}</code></p>
    <p>Provedor: {charge.provider} · {new Date(charge.created_at).toLocaleString('pt-BR')}</p>
    {charge.checkout_url && <a href={charge.checkout_url} target="_blank" rel="noreferrer">Abrir checkout de teste</a>}
  </div>;
}

function Workspace({ merchant, onLogout }) {
  const [tab, setTab] = useState('charges');
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [list, setList] = useState(null);
  const [detail, setDetail] = useState(null);
  const [metrics, setMetrics] = useState([]);
  const [message, setMessage] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [method, setMethod] = useState('PIX');
  const [provider, setProvider] = useState('sandbox');
  const retry = useRef(new Map());
  const paymentTab = tab === 'charges' || tab === 'payment-links';

  useEffect(() => {
    let live = true;
    Promise.all([api(`${tab}?offset=${offset}`), api('metrics')]).then(([data, totals]) => {
      if (live) {
        setList(data);
        setMetrics(totals);
      }
    }).catch((error) => {
      if (live) setMessage(error.message);
    });
    return () => { live = false; };
  }, [tab, offset, revision]);

  const rows = list?.items ?? list ?? [];
  const approved = metrics.find((entry) => entry.status === 'approved');
  function reload() { setRevision((value) => value + 1); }
  function changeTab(value) {
    setList(null); setDetail(null); setSecret(''); setMessage(''); setOffset(0); setTab(value);
  }
  async function perform(work) {
    setBusy(true); setMessage('');
    try {
      await work();
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }
  function create(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const data = paymentTab ? {
      amount_cents: Number(values.get('amount_cents')), method, provider,
      ...(method === 'PIX' && provider === 'mercado_pago' ? { payer_email: values.get('payer_email') } : {}),
    } : Object.fromEntries(values);
    const fingerprint = JSON.stringify([tab, data]);
    let key;
    if (paymentTab) {
      key = retry.current.get(fingerprint) ?? crypto.randomUUID();
      retry.current.set(fingerprint, key);
    }
    void perform(async () => {
      const result = await api(tab, { method: 'POST', data, key });
      retry.current.delete(fingerprint);
      if (paymentTab) setDetail(result);
      else { setSecret(result.key ?? result.secret); form.reset(); }
      setOffset(0);
      reload();
    });
  }
  return <>
    <section className="panel">
      <div className="section-header">
        <h2>{merchant.email}</h2>
        <button className="secondary" disabled={busy} onClick={() => perform(async () => {
          await api('logout', { method: 'POST' });
          onLogout();
        })}>Sair</button>
      </div>
      <dl className="totals">
        <div><dt>Total de cobranças e links</dt><dd>{metrics.reduce((total, row) => total + row.count, 0)}</dd></div>
        <div><dt>Aprovadas</dt><dd>{approved?.count ?? 0} · {money.format(Number(approved?.amount_cents ?? 0) / 100)}</dd></div>
      </dl>
    </section>
    <nav aria-label="Áreas do painel" className="topics">
      {Object.entries(tabs).map(([value, label]) => <button type="button" className="secondary" key={value}
        aria-pressed={tab === value} disabled={busy} onClick={() => changeTab(value)}>{label}</button>)}
    </nav>
    <section className="panel">
      <div className="section-header"><h2>{tabs[tab]}</h2>
        <button className="secondary" disabled={busy} onClick={() => perform(async () => {
          if (detail) setDetail(await api(`${tab}/${detail.id}`));
          reload();
        })}>Atualizar</button>
      </div>
      {message && <p role="alert" className="notice error">{message}</p>}
      {tab !== 'webhook-deliveries' && <form key={tab} className="create-form" onSubmit={create}>
        {paymentTab ? <>
          <label>Valor em centavos<input name="amount_cents" type="number" min="1" max="100000000" required /></label>
          <label>Método<select value={method} onChange={(event) => setMethod(event.target.value)}><option value="PIX">Pix</option><option value="CARD">Cartão</option></select></label>
          <label>Provedor<select value={provider} onChange={(event) => setProvider(event.target.value)}><option value="sandbox">Sandbox local</option><option value="mercado_pago">Mercado Pago (teste)</option></select></label>
          {provider === 'mercado_pago' && method === 'PIX' && <label>E-mail de teste do pagador<input name="payer_email" type="email" maxLength={254} required /></label>}
        </> : tab === 'api-keys'
          ? <label>Nome da chave<input name="name" maxLength={80} required /></label>
          : <label>URL HTTPS do endpoint<input name="url" type="url" maxLength={2048} required /></label>}
        <button disabled={busy}>{paymentTab ? 'Criar no sandbox' : 'Criar'}</button>
      </form>}
      {secret && <p role="status" className="notice success">Copie agora; não será exibido novamente: <code>{secret}</code></p>}
      {detail && createElement(ChargeDetails, { charge: detail })}
      {list === null ? <p role="status">Carregando…</p> : rows.length === 0 ? <p className="empty">Nenhum registro.</p> :
        <ul className="saas-list">{rows.map((row) => <li key={row.id}>
          {paymentTab ? <>
            <span>{money.format(row.amount_cents / 100)} · {row.method} · {labels[row.status]}</span>
            <button className="secondary" disabled={busy} onClick={() => perform(async () => setDetail(await api(`${tab}/${row.id}`)))}>Detalhes</button>
          </> : tab === 'webhook-deliveries' ? <span>
            {row.event.type} · {row.attempts} tentativa(s) · {row.delivered_at ? 'Entregue' : row.disabled_at ? 'Desativada' : row.attempts >= 6 ? 'Esgotada' : 'Aguardando'} {row.last_error && `· ${row.last_error}`} · <code>{row.id}</code>
          </span> : <>
            <span>{row.name ? `${row.name} · ${row.prefix}…` : row.url} {row.revoked_at || row.disabled_at ? '· Inativo' : ''}</span>
            {!row.revoked_at && !row.disabled_at && <button className="secondary" disabled={busy} onClick={() => perform(async () => {
              await api(`${tab}/${row.id}`, { method: 'DELETE' }); setSecret(''); reload();
            })}>{tab === 'api-keys' ? 'Revogar' : 'Desativar'}</button>}
          </>}
        </li>)}</ul>}
      <div className="topics">
        {offset > 0 && <button className="secondary" onClick={() => setOffset(offset - 25)}>Anterior</button>}
        {list?.next_offset != null && <button className="secondary" onClick={() => setOffset(list.next_offset)}>Próxima</button>}
      </div>
    </section>
  </>;
}

function App() {
  const [merchant, setMerchant] = useState(undefined);
  useEffect(() => { api('me').then(setMerchant).catch(() => setMerchant(null)); }, []);
  return <main className="shell saas-shell">
    <header className="top"><span className="brand">Orquestrador <span>/</span> Pagamentos</span><span className="badge">AMBIENTE DE TESTE</span></header>
    <section className="intro"><p className="eyebrow">PORTAL DO LOJISTA</p><h1>Pagamentos sandbox</h1><p>Crie cobranças Pix ou cartão, acompanhe resultados e teste integrações sem dados reais.</p></section>
    {merchant === undefined ? <p role="status">Carregando…</p>
      : merchant ? createElement(Workspace, { merchant, onLogout: () => setMerchant(null) })
        : createElement(Access, { onAccess: setMerchant })}
  </main>;
}

createRoot(document.getElementById('root')).render(createElement(App));
