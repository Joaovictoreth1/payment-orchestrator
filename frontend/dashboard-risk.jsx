import { useState } from 'react';
import { currency } from './dashboard-data.ts';

const dimensions = { email: 'e-mail', ip: 'IP', customer: 'cliente' };
function description(rule) {
  if (rule.kind === 'amount') return `Valor a partir de ${currency(rule.min_cents)}`;
  if (rule.kind === 'domain') return `Domínio ${rule.domain}`;
  return `Após ${rule.max_attempts} tentativas em ${rule.window_seconds}s por ${dimensions[rule.dimension]}`;
}

export function RiskRules({ data, busy, onSave }) {
  const [kind, setKind] = useState('amount');
  return <section className="panel records">
    <h2>Regras de risco</h2>
    <p className="muted">Aplicadas antes do provedor. Um bloqueio tem prioridade sobre a análise manual.</p>
    {data.rules.length ? <ul className="integration-list">{data.rules.map((rule, index) =>
      <li key={index}><div><strong>{description(rule)}</strong><small>{rule.action === 'block' ? 'Bloquear' : 'Analisar'}</small></div>
        <button className="secondary" disabled={busy} onClick={() => onSave(data.rules.filter((_, i) => i !== index))}>Remover</button></li>)}</ul>
      : <p className="empty">Nenhuma regra ativa.</p>}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const action = fields.get('action');
      const rule = kind === 'amount' ? { kind, action, min_cents: Number(fields.get('min')) }
        : kind === 'domain' ? { kind, action, domain: fields.get('domain') }
          : { kind, action, dimension: fields.get('dimension'), max_attempts: Number(fields.get('attempts')), window_seconds: Number(fields.get('window')) };
      onSave([...data.rules, rule]);
    }}>
      <label>Condição<select value={kind} onChange={(event) => setKind(event.target.value)}>
        <option value="amount">Valor mínimo</option><option value="domain">Domínio de e-mail</option><option value="velocity">Frequência</option>
      </select></label>
      {kind === 'amount' ? <label>Valor mínimo (centavos)<input name="min" type="number" min="1" max="100000000" required /></label>
        : kind === 'domain' ? <label>Domínio de e-mail<input name="domain" placeholder="exemplo.com" required /></label>
          : <><label>Chave<select name="dimension">{Object.entries(dimensions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
            <label>Tentativas permitidas<input name="attempts" type="number" min="1" max="10000" required /></label>
            <label>Janela (segundos)<input name="window" type="number" min="1" max="86400" required /></label></>}
      <label>Ação<select name="action"><option value="review">Analisar</option><option value="block">Bloquear</option></select></label>
      <div className="actions"><button className="primary" disabled={busy || data.rules.length >= 30}>Adicionar regra</button></div>
    </form>
  </section>;
}
