import { createElement, useEffect, useMemo, useRef, useState } from 'react';
import { currency, emptyFilters, filterPayments, methods, parseBrl, paymentCsv, statuses, validatePayment } from './dashboard-data.ts';
import { FieldError, fieldErrorProps, focusInvalid } from './dashboard-feedback.jsx';

export const dateTime = (value) => new Date(value).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });

export function Badge({ status }) {
  return <span className={`status status-${status}`}>{statuses[status] ?? status}</span>;
}

export function Pager({ page, total, onPage, size = 10 }) {
  const last = Math.max(0, Math.ceil(total / size) - 1);
  return <div className="pagination">
    <span>{total ? page * size + 1 : 0}–{Math.min(total, (page + 1) * size)} de {total}</span>
    <div className="actions"><button className="secondary" disabled={page === 0} onClick={() => onPage(page - 1)}>Anterior</button>
      <button className="secondary" disabled={page >= last} onClick={() => onPage(page + 1)}>Próxima</button></div>
  </div>;
}

function download(rows, screen) {
  const url = URL.createObjectURL(new Blob([paymentCsv(rows)], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: screen === 'charges' ? 'cobrancas.csv' : 'links.csv' });
  document.body.append(link);
  link.click();
  setTimeout(() => { link.remove(); URL.revokeObjectURL(url); }, 1000);
}

export function Payments({ data, screen, open, copy, onCreate, filters, index, onFilter, onReset, onPage }) {
  const [draft, setDraft] = useState(filters.query);
  const timer = useRef(null);
  useEffect(() => {
    function sync() {
      clearTimeout(timer.current);
      setDraft(filters.query);
    }
    sync();
    window.addEventListener('popstate', sync);
    return () => { clearTimeout(timer.current); window.removeEventListener('popstate', sync); };
  }, [filters.query]);
  const links = screen === 'payment-links';
  const rows = useMemo(() => filterPayments(data.items, filters), [data.items, filters]);
  const page = Math.min(index, Math.max(0, Math.ceil(rows.length / 10) - 1));
  function change(event) {
    onFilter(event.target.name, event.target.value);
  }
  function search(event) {
    const value = event.target.value;
    setDraft(value);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onFilter('query', value), 250);
  }
  return <section className="panel records">
    <div className="section-header"><div><h2>{links ? 'Seus links' : 'Todas as cobranças'}</h2>
      <p className="muted">Pesquise por ID ou provedor, combine filtros ou exporte os resultados.</p></div>
      <div className="actions"><button className="secondary" disabled={!rows.length} onClick={() => download(rows, screen)}>↓ Exportar CSV</button>
        {onCreate && <button className="primary" onClick={onCreate}>{links ? '+ Novo link' : '+ Nova cobrança'}</button>}</div></div>
    <div className="filters">
      <label>Buscar<input type="search" name="query" value={draft} onChange={search} maxLength={128} placeholder="ID ou provedor" /></label>
      <label>Status<select name="status" value={filters.status} onChange={change}><option value="">Todos</option>
        {Object.entries(statuses).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>Método<select name="method" value={filters.method} onChange={change}><option value="">Todos</option>
        {Object.entries(methods).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      <label>De<input type="date" name="from" value={filters.from} max={filters.to || undefined} onChange={change} /></label>
      <label>Até<input type="date" name="to" value={filters.to} min={filters.from || undefined} onChange={change} /></label>
      <label>Ordenar<select name="sort" value={filters.sort} onChange={change}><option value="newest">Mais recentes</option>
        <option value="oldest">Mais antigas</option><option value="highest">Maior valor</option><option value="lowest">Menor valor</option></select></label>
    </div>
    <div className="results"><span>{rows.length} resultado(s){data.truncated ? ' · filtrando os mil registros mais recentes' : ''}</span>
      {(draft || Object.keys(filters).some((key) => filters[key] !== emptyFilters[key])) && <button className="text-button" onClick={() => {
        clearTimeout(timer.current); setDraft(''); onReset();
      }}>Limpar filtros</button>}</div>
    {rows.length ? <div className="table-wrap" tabIndex="0" role="region" aria-label={links ? 'Tabela de links' : 'Tabela de cobranças'}>
      <table><thead><tr><th scope="col">Operação</th><th scope="col">Valor</th><th scope="col">Método</th><th scope="col">Status</th><th scope="col">Ações</th></tr></thead>
        <tbody>{rows.slice(page * 10, page * 10 + 10).map((row) => <tr key={row.id}>
          <td><strong title={row.id}>#{row.id.slice(0, 8)}</strong><small>{dateTime(row.created_at)}</small></td>
          <td><strong>{currency(row.amount_cents)}</strong></td><td>{methods[row.method]}</td><td>{createElement(Badge, { status: row.status })}</td>
          <td><div className="actions"><button className="secondary compact" aria-label={`Detalhes de ${row.id.slice(0, 8)}`} onClick={() => open(row)}>Detalhes</button>
            <button className="text-button compact" onClick={() => copy(links ? row.checkout_url : row.id)} disabled={links && !row.checkout_url}>{links ? 'Copiar link' : 'Copiar ID'}</button>
            {links && row.checkout_url && <a href={row.checkout_url} target="_blank" rel="noreferrer">Abrir checkout</a>}</div></td>
        </tr>)}</tbody></table>
    </div> : <p className="empty">{data.items.length ? 'Nenhum resultado para estes filtros.' : 'Nenhum registro ainda. Crie a primeira operação para começar.'}</p>}
    {createElement(Pager, { page, total: rows.length, onPage })}
  </section>;
}

export function PaymentForm({ onSubmit, disabled, customers = [], recipients = [] }) {
  const [method, setMethod] = useState('PIX');
  const [provider, setProvider] = useState('sandbox');
  const [amount, setAmount] = useState('');
  const [payerEmail, setPayerEmail] = useState('');
  const [customer, setCustomer] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [splitRecipients, setSplitRecipients] = useState([]);
  const [splitError, setSplitError] = useState(false);
  const [dueDays, setDueDays] = useState('3');
  const { cents, errors } = validatePayment(amount, method, provider, payerEmail);
  const shown = attempted ? errors : {};
  function submit(event) {
    event.preventDefault();
    setAttempted(true);
    if (Object.values(errors).some(Boolean)) { focusInvalid(event.currentTarget, errors); return; }
    const form = new FormData(event.currentTarget);
    const splits = provider === 'sandbox' ? splitRecipients.map((recipient_id) => ({
      recipient_id, kind: form.get(`kind-${recipient_id}`), value: Number(form.get(`value-${recipient_id}`)),
    })) : [];
    const invalid = splits.some(({ value, kind }) => !Number.isInteger(value) || value < 1 || value > (kind === 'percent' ? 10000 : 100000000));
    setSplitError(invalid);
    if (invalid) return;
    onSubmit({ amount_cents: cents, method, provider,
      ...(customer ? { customer_id: customer } : {}),
      ...(method === 'BOLETO' ? { boleto_due_days: Number(dueDays) } : {}),
      ...(splits.length ? { splits } : {}),
      ...(method === 'PIX' && provider === 'mercado_pago' ? { payer_email: payerEmail.trim() } : {}) });
  }
  return <form className="stack" onSubmit={submit} noValidate>
    <label>Valor em reais<input name="amount" type="text" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)}
      onBlur={() => { const value = parseBrl(amount); if (value !== null) setAmount(currency(value)); }}
      placeholder="R$ 25,90" maxLength={24} required {...fieldErrorProps('amount', shown, 'amount-hint')} />
      {createElement(FieldError, { name: 'amount', message: shown.amount })}</label>
    <p id="amount-hint" className="muted">Digite o valor em reais, por exemplo 25,90.</p>
    <label>Método<select value={method} onChange={(event) => setMethod(event.target.value)}><option value="PIX">Pix</option><option value="CARD">Cartão</option>
      {provider === 'sandbox' && <option value="BOLETO">Boleto</option>}</select></label>
    <label>Provedor<select value={provider} onChange={(event) => setProvider(event.target.value)}><option value="sandbox">Sandbox local</option>
      {method !== 'BOLETO' && <option value="mercado_pago">Mercado Pago (teste)</option>}</select></label>
    {method === 'BOLETO' && <label>Vencimento (dias UTC)<input type="number" min="1" max="30" value={dueDays}
      onChange={(event) => setDueDays(event.target.value)} required /></label>}
    {customers.length > 0 && <label>Cliente (opcional)<select value={customer} onChange={(event) => setCustomer(event.target.value)}>
      <option value="">Sem cliente</option>{customers.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.email}</option>)}
    </select></label>}
    {method === 'PIX' && provider === 'mercado_pago' && <label>E-mail de teste do pagador<input name="payer_email" type="email" maxLength={254}
      value={payerEmail} onChange={(event) => setPayerEmail(event.target.value)} required {...fieldErrorProps('payer_email', shown)} />
      {createElement(FieldError, { name: 'payer_email', message: shown.payer_email })}</label>}
    {provider === 'sandbox' && recipients.length > 0 && <fieldset className="stack"><legend>Repasses (opcional)</legend>
      <label>Adicionar recebedor<select value="" disabled={splitRecipients.length >= 20} onChange={(event) => {
        if (event.target.value) setSplitRecipients([...splitRecipients, event.target.value]);
      }}><option value="">Selecione um recebedor</option>
        {recipients.filter((row) => !splitRecipients.includes(row.id)).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      {splitRecipients.map((id) => <div className="stack" key={id}>
        <strong>{recipients.find((row) => row.id === id)?.name}</strong>
        <label>Tipo<select name={`kind-${id}`}><option value="fixed">Fixo em centavos</option><option value="percent">Percentual (100 = 1%)</option></select></label>
        <label>Valor do repasse<input name={`value-${id}`} type="number" min="1" /></label>
        <button className="secondary" type="button" onClick={() => setSplitRecipients(splitRecipients.filter((recipient) => recipient !== id))}>Remover repasse</button>
      </div>)}
      {splitError && <p className="notice error" role="alert">Informe repasses inteiros e positivos dentro do limite.</p>}
    </fieldset>}
    <p className="info">Sem dinheiro real. Dados de cartão nunca são solicitados no painel.</p>
    <button className="primary" disabled={disabled}>{disabled ? 'Salvando…' : 'Criar no sandbox'}</button>
  </form>;
}

const eventLabels = {
  created: 'Operação criada', provider_submitted: 'Enviada ao provedor', approved: 'Pagamento aprovado',
  declined: 'Pagamento recusado', paid: 'Pix pago', refunded: 'Reembolso aprovado',
  webhook_delivered: 'Webhook entregue', webhook_failed: 'Falha na entrega do webhook',
  'dispute.opened': 'Contestação aberta', 'dispute.evidence_submitted': 'Evidência enviada',
  'dispute.won': 'Contestação ganha', 'dispute.lost': 'Contestação perdida',
  'charge.expired': 'Boleto vencido',
  risk_blocked: 'Bloqueada por regra de risco', review_approved: 'Análise aprovada', review_declined: 'Análise recusada',
};

export function PaymentDetails({ row, copy, onRefund, onDispute, onReview, busy }) {
  const paid = ['approved', 'partially_refunded', 'refunded'].includes(row.status);
  const contestable = !row.dispute_status && row.provider === 'sandbox' && paid && row.amount_cents > row.refunded_cents && !row.pending_refund_cents;
  const refundBlocked = row.dispute_status === 'open' || row.dispute_status === 'lost';
  return <>
    <div className="detail-total"><strong>{currency(row.amount_cents)}</strong>{createElement(Badge, { status: row.status })}</div>
    {onReview && row.status === 'requires_review' && <div className="actions">
      <button className="primary" disabled={busy} onClick={() => onReview(row, 'approve')}>Aprovar análise</button>
      <button className="danger" disabled={busy} onClick={() => onReview(row, 'decline')}>Recusar análise</button>
    </div>}
    <dl className="detail-list">
      <div><dt>ID da operação</dt><dd><code>{row.id}</code><button className="text-button" onClick={() => copy(row.id)}>Copiar ID</button></dd></div>
      <div><dt>Método</dt><dd>{methods[row.method]}</dd></div>
      <div><dt>Provedor</dt><dd>{row.provider}</dd></div>
      <div><dt>Chave de idempotência</dt><dd><code>{row.idempotency_key ?? 'Indisponível'}</code></dd></div>
      {row.customer_id && <div><dt>Cliente</dt><dd><code>{row.customer_id}</code></dd></div>}
      {row.refunded_cents > 0 && <div><dt>Total reembolsado</dt><dd>{currency(row.refunded_cents)}</dd></div>}
      {row.pending_refund_cents > 0 && <div><dt>Reembolso pendente</dt><dd>{currency(row.pending_refund_cents)}</dd></div>}
      {row.boleto && <div><dt>Vencimento do boleto (UTC)</dt><dd>{row.boleto.due_date}</dd></div>}
    </dl>
    <h3>Linha do tempo</h3>
    <ol className="timeline">{(row.events ?? [{ id: 'created', type: 'created', created_at: row.created_at }]).map((event) => <li key={event.id}>
      {eventLabels[event.type] ?? statuses[event.type] ?? event.type}
      {event.type === 'refunded' && event.data?.amount_cents != null && ` · ${currency(event.data.amount_cents)}`}
      {event.data?.attempt != null && ` · Tentativa ${event.data.attempt}${event.data.http_status ? ` (HTTP ${event.data.http_status})` : ''}`}
      <time dateTime={event.created_at}>{dateTime(event.created_at)}</time></li>)}</ol>
    {onRefund && row.kind === 'charge' && paid && !refundBlocked
      && row.refunded_cents + (row.pending_refund_cents ?? 0) < row.amount_cents && <div className="actions">
      <button className="secondary" onClick={() => onRefund(row)}>Reembolsar</button></div>}
    {paid && <div className="actions"><a className="secondary" href={`/dashboard/v1/invoices/${row.id}`}>Baixar fatura PDF</a>
      {onDispute && contestable && <button className="secondary" onClick={() => onDispute(row)}>Simular contestação</button>}</div>}
    {row.checkout_url && <div className="actions"><a className="primary" href={row.checkout_url} target="_blank" rel="noreferrer">Abrir checkout ↗</a>
      <button className="secondary" onClick={() => copy(row.checkout_url)}>Copiar checkout</button></div>}
  </>;
}

export function RefundForm({ row, onSubmit, disabled }) {
  const available = row.amount_cents - row.refunded_cents - (row.pending_refund_cents ?? 0);
  const [amount, setAmount] = useState('');
  const [invalid, setInvalid] = useState(false);
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const cents = amount.trim() ? parseBrl(amount) : undefined;
    if (cents === null || (cents !== undefined && (cents < 1 || cents > available))) { setInvalid(true); return; }
    onSubmit(row, cents);
  }}>
    <p>Saldo ainda não reembolsado: <strong>{currency(available)}</strong>.</p>
    <label>Valor do reembolso em reais<input name="refund-amount" inputMode="decimal" placeholder={currency(available)}
      maxLength={24} value={amount} onChange={(event) => { setAmount(event.target.value); setInvalid(false); }}
      aria-invalid={invalid || undefined} aria-describedby="refund-help" /></label>
    <p id="refund-help" className={invalid ? 'notice error' : 'muted'} role={invalid ? 'alert' : undefined}>
      {invalid ? 'Informe um valor positivo até o saldo ainda não reembolsado.' : 'Deixe em branco para reembolsar todo o saldo disponível.'}</p>
    <button className="primary" disabled={disabled}>{disabled ? 'Enviando…' : 'Confirmar reembolso'}</button>
  </form>;
}
