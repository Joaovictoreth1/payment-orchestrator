import { useState } from 'react';
import { currency, parseBrl } from './dashboard-data.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

const kinds = { capture: 'Captura', fee: 'Tarifa', refund: 'Reembolso', dispute: 'Contestação', dispute_reversal: 'Reversão de contestação', payout: 'Saque',
  split: 'Repasse', split_refund: 'Estorno de repasse', split_dispute: 'Repasse contestado', split_dispute_reversal: 'Devolução de repasse contestado' };
const statuses = { open: 'Aberta', won: 'Ganha', lost: 'Perdida' };
const amountFormatter = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 0 });

function exactMoney(cents) {
  const amount = BigInt(cents);
  const absolute = amount < 0n ? -amount : amount;
  return `${amount < 0n ? '−' : ''}R$ ${amountFormatter.format(absolute / 100n)},${String(absolute % 100n).padStart(2, '0')}`;
}

function exportStatement(items) {
  const fields = ['id', 'kind', 'source_id', 'charge_id', 'amount_cents', 'counter_account', 'counter_cents', 'available_at', 'created_at'];
  const csv = [fields.join(','), ...items.map((entry) => fields.map((field) => entry[field] ?? '').join(','))].join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = Object.assign(document.createElement('a'), { href: url, download: 'extrato-sandbox.csv' });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Ledger({ data, busy, onPayout, onReport }) {
  const [index, setPage] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <div className="stack">
    {onReport && <form className="panel stack" key={data.reports.cadence ?? 'off'} onSubmit={(event) => {
      event.preventDefault();
      onReport(new FormData(event.currentTarget).get('cadence') || null);
    }}>
      <h2>Relatórios por e-mail</h2>
      <p className="muted">Resume o extrato e a receita em UTC para o e-mail do lojista.</p>
      <label>Frequência<select name="cadence" defaultValue={data.reports.cadence ?? ''}>
        <option value="">Desativado</option><option value="weekly">Semanal</option><option value="monthly">Mensal</option>
      </select></label>
      {data.reports.next_at && <p className="muted">Próximo envio: {dateTime(data.reports.next_at)}</p>}
      <button className="secondary" disabled={busy}>Salvar frequência</button>
    </form>}
    <section className="panel records"><h2>Saldo sandbox</h2>
      <dl className="detail-list">
        <div><dt>Disponível</dt><dd><strong>{exactMoney(data.balance.available_cents)}</strong></dd></div>
        <div><dt>Pendente de liquidação</dt><dd><strong>{exactMoney(data.balance.pending_cents)}</strong></dd></div>
      </dl>
      {onPayout && <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        const amount = parseBrl(String(new FormData(event.currentTarget).get('amount')));
        const allowed = amount !== null && amount >= 1 && amount <= 100_000_000 && BigInt(amount) <= BigInt(data.balance.available_cents);
        setInvalid(!allowed);
        if (allowed) onPayout(amount);
      }}>
        <label>Valor em reais<input name="amount" inputMode="decimal" maxLength={24} required placeholder="R$ 25,90" /></label>
        {invalid && <p className="notice error" role="alert">Informe um valor dentro do saldo disponível (até R$ 1.000.000,00).</p>}
        <div className="actions"><button className="primary" disabled={busy || BigInt(data.balance.available_cents) < 1n}>Simular saque</button></div>
      </form>}
    </section>
    <section className="panel records">
      <div className="section-header"><div><h2>Extrato de operações</h2><p className="muted">Cada lançamento tem uma contrapartida de igual valor.</p></div>
        <button className="secondary" disabled={!data.items.length} onClick={() => exportStatement(data.items)}>Baixar CSV</button></div>
      {data.truncated && <p className="muted">Exibindo e exportando os mil lançamentos mais recentes.</p>}
      {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
        <div><strong>{kinds[row.kind]}</strong><small>{dateTime(row.created_at)} · Liquidação {dateTime(row.available_at)}</small></div>
        <strong>{currency(row.amount_cents)}</strong></li>)}</ul> : <p className="empty">Nenhum lançamento.</p>}
      <Pager page={page} total={data.items.length} onPage={setPage} />
    </section>
  </div>;
}

export function Disputes({ data, busy, onEvidence, onResolve, onCharge }) {
  const [index, setPage] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <section className="panel records"><h2>Contestações sandbox</h2>
    <p className="muted">Abra uma contestação nos detalhes de uma cobrança aprovada. Envie evidências até o prazo informado.</p>
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{currency(row.amount_cents)} · {statuses[row.status]}</strong>
        <small>Prazo para evidências: {dateTime(row.evidence_due_at)}</small>
        <button className="text-button" onClick={() => onCharge(row.charge_id)}>Ver cobrança</button>
        {row.evidence && <p>{row.evidence}</p>}
        {row.status === 'open' && onEvidence && <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          onEvidence(row.id, new FormData(event.currentTarget).get('evidence'));
        }}>
          <label>Evidência<textarea name="evidence" required maxLength={2000} defaultValue={row.evidence ?? ''} /></label>
          <div className="actions">
            <button className="secondary" disabled={busy || Date.parse(row.evidence_due_at) <= Date.now()}>Enviar evidência</button>
            <button className="secondary" type="button" disabled={busy} onClick={() => onResolve(row.id, 'won')}>Simular vitória</button>
            <button className="danger" type="button" disabled={busy} onClick={() => onResolve(row.id, 'lost')}>Simular perda</button>
          </div>
        </form>}
      </div>
    </li>)}</ul> : <p className="empty">Nenhuma contestação.</p>}
    <Pager page={page} total={data.items.length} onPage={setPage} />
  </section>;
}

export function Branding({ data, busy, onSave }) {
  return <section className="panel records"><h2>Identidade visual</h2>
    <p className="muted">O nome, o logotipo e a cor serão usados no checkout sandbox e no portal do cliente.</p>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      onSave(Object.fromEntries(new FormData(event.currentTarget)));
    }}>
      <label>Nome exibido<input name="display_name" defaultValue={data.display_name} maxLength={80} required /></label>
      <label>URL HTTPS do logotipo<input type="url" name="logo_url" defaultValue={data.logo_url ?? ''} maxLength={500} placeholder="https://exemplo.com/logo.png" /></label>
      <label>Cor da marca<input type="color" name="color" defaultValue={data.color} required /></label>
      <div className="actions"><button className="primary" disabled={busy}>Salvar marca</button></div>
    </form>
  </section>;
}

export function Recipients({ data, busy, onCreate }) {
  const [index, setPage] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  return <section className="panel records">
    <h2>Recebedores sandbox</h2>
    {onCreate && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      onCreate(new FormData(event.currentTarget).get('name'));
    }}>
      <label>Nome do recebedor<input name="name" maxLength={120} required /></label>
      <div className="actions"><button className="primary" disabled={busy}>Cadastrar recebedor</button></div>
    </form>}
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) =>
      <li key={row.id}><div><strong>{row.name}</strong><small>{row.id}</small></div>
        <div>Disponível: {exactMoney(row.available_cents)}<small>Pendente: {exactMoney(row.pending_cents)}</small></div></li>)}</ul>
      : <p className="empty">Nenhum recebedor cadastrado.</p>}
    <Pager page={page} total={data.items.length} onPage={setPage} />
  </section>;
}
