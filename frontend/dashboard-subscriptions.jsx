import { createElement, useState } from 'react';
import { currency, parseBrl } from './dashboard-data.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

export function Billing({ screen, data, onCreate, onCancel, onCharge, busy }) {
  const plans = screen === 'plans';
  const [index, setIndex] = useState(0);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  const status = { active: 'Ativa', past_due: 'Em atraso', canceled: 'Cancelada' };
  const names = new Map((plans ? [] : data.plans).map((row) => [row.id, row.name]));
  const customers = new Map((plans ? [] : data.customers).map((row) => [row.id, row.name]));
  return <section className="panel records">
    <div className="section-header"><div><h2>{plans ? 'Catálogo de planos' : 'Cobrança recorrente em sandbox'}</h2>
      <p className="muted">{plans ? 'Defina o valor, intervalo e período de teste.' : 'Cada período gera um checkout Pix de teste, sem débito automático.'}</p></div>
      {onCreate && <button className="primary" disabled={busy} onClick={onCreate}>{plans ? '+ Novo plano' : '+ Nova assinatura'}</button>}</div>
    {data.truncated && <p className="muted">Mostrando os mil registros mais recentes.</p>}
    {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
      <div><strong>{plans ? row.name : names.get(row.plan_id) ?? row.plan_id}</strong>
        <small>{plans ? `${currency(row.amount_cents)} / ${row.interval === 'month' ? 'mês' : 'ano'} · ${row.trial_days} dia(s) de teste`
          : `${customers.get(row.customer_id) ?? row.customer_id} · ${row.next_bill_at ? dateTime(row.next_bill_at) : 'Sem próxima cobrança'}`}</small>
        {!plans && row.cancel_at_period_end && row.status !== 'canceled' && <small>Cancelamento agendado</small>}
        {!plans && row.coupon_code && <small>Cupom: {row.coupon_code}</small>}
        {!plans && row.dunning_at && <small>Próxima tentativa: {dateTime(row.dunning_at)}</small>}</div>
      {!plans && <><span className="pill">{status[row.status]}</span><div className="actions">
        {row.current_charge_id && <button className="secondary" onClick={() => onCharge(row.current_charge_id)}>Ver cobrança</button>}
        {onCancel && row.status !== 'canceled' && !row.cancel_at_period_end && <button className="secondary" disabled={busy} onClick={() => onCancel(row)}>Cancelar ao fim do período</button>}
      </div></>}
    </li>)}</ul> : <p className="empty">{plans ? 'Nenhum plano cadastrado.' : 'Nenhuma assinatura cadastrada.'}</p>}
    {createElement(Pager, { page, total: data.items.length, onPage: setIndex })}
  </section>;
}

export function BillingForm({ plans, data, onSubmit, busy }) {
  const [error, setError] = useState('');
  if (!plans && (!data.plans.length || !data.customers.length)) return <p>Cadastre ao menos um plano e um cliente antes de criar uma assinatura.</p>;
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault(); setError('');
    const form = Object.fromEntries(new FormData(event.currentTarget));
    if (!plans) { if (!form.coupon_code) delete form.coupon_code; onSubmit(form); return; }
    const amount = parseBrl(form.amount);
    if (!amount || amount > 100_000_000) { setError('Informe um valor positivo de até R$ 1.000.000,00.'); return; }
    onSubmit({ name: form.name, amount_cents: amount, interval: form.interval, trial_days: Number(form.trial_days) });
  }}>
    {plans ? <>
      <label>Nome<input name="name" required maxLength={120} /></label>
      <label>Valor em reais<input name="amount" required inputMode="decimal" placeholder="R$ 25,90" maxLength={24} /></label>
      <label>Intervalo<select name="interval"><option value="month">Mensal</option><option value="year">Anual</option></select></label>
      <label>Dias de teste<input name="trial_days" type="number" defaultValue={0} min={0} max={365} required /></label>
    </> : <>
      <label>Plano<select name="plan_id" required>{data.plans.map((row) => <option value={row.id} key={row.id}>{row.name}</option>)}</select></label>
      <label>Cliente<select name="customer_id" required>{data.customers.map((row) => <option value={row.id} key={row.id}>{row.name} · {row.email}</option>)}</select></label>
      <label>Código do cupom (opcional)<input name="coupon_code" maxLength={40} pattern="[A-Za-z0-9_\-]+" /></label>
    </>}
    {error && <p className="notice error" role="alert">{error}</p>}
    <button className="primary" disabled={busy}>{plans ? 'Criar plano' : 'Criar assinatura'}</button>
  </form>;
}
