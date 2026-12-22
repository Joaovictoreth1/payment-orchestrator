import { useState } from 'react';
import { approvedTrend, paidStatuses } from './dashboard-data.ts';

export function Overview({ data, onCharges, onCreate, language }) {
  const en = language === 'en';
  const money = new Intl.NumberFormat(language, { style: 'currency', currency: 'BRL' });
  const currency = (value) => money.format(value / 100);
  const [focused, setFocused] = useState(null);
  const [hovered, setHovered] = useState(null);
  const byStatus = Object.fromEntries(data.metrics.map((row) => [row.status, row]));
  const approved = paidStatuses.reduce((total, status) => total + (byStatus[status]?.count ?? 0), 0);
  const declined = byStatus.declined?.count ?? 0;
  const open = ['pending', 'processing', 'unknown', 'requires_review'].reduce((sum, key) => sum + (byStatus[key]?.count ?? 0), 0);
  const volume = paidStatuses.reduce((total, status) => total + Number(byStatus[status]?.amount_cents ?? 0), 0);
  const total = approved + declined + open + (byStatus.expired?.count ?? 0);
  const rate = approved + declined ? new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 1 }).format(approved / (approved + declined)) : '—';
  const stats = en ? [
    ['Approved volume', currency(volume), 'Total confirmed payments', '↗'],
    ['Approved', approved, 'Confirmed payments and links', '✓'],
    ['Open', open, 'Pending, processing, in review or reconciling', '◷'],
    ['Declined', declined, 'Declined payments and links', '×'],
    ['Approval rate', rate, 'Approved among approved and declined', '∿'],
    ['Average payment', approved ? currency(volume / approved) : '—', 'Among approved payments', '≈'],
  ] : [
    ['Volume aprovado', currency(volume), 'Total em pagamentos confirmados', '↗'],
    ['Aprovadas', approved, 'Cobranças e links confirmados', '✓'],
    ['Em aberto', open, 'Pendentes, em processo ou reconciliação', '◷'],
    ['Recusadas', declined, 'Pagamentos não concluídos', '×'],
    ['Taxa de aprovação', rate, 'Aprovadas entre as finalizadas', '∿'],
    ['Ticket médio', approved ? currency(volume / approved) : '—', 'Entre pagamentos aprovados', '≈'],
  ];
  const { days, split } = approvedTrend(data.items, undefined, language);
  const active = days[hovered ?? focused];
  const peak = Math.max(1, ...days.map((day) => day.cents));
  const mix = [['Pix', split.PIX, 'bar-fill'], [en ? 'Card' : 'Cartão', split.CARD, 'mix-card'], ['Boleto', split.BOLETO, 'mix-boleto']];
  const mixTotal = split.PIX + split.CARD + split.BOLETO;
  return <>
    <div className="hero">
      <div><p className="eyebrow">{en ? 'OPERATIONS CENTER' : 'CENTRAL DE OPERAÇÕES'}</p><h2>{en ? 'Your business in numbers' : 'Seu negócio, em números.'}</h2>
        <p>{en ? 'Track sandbox payments and payment links.' : 'Acompanhe cobranças e links de pagamento em seu ambiente de testes.'}</p></div>
      {onCreate && <button className="primary" onClick={onCreate}>{en ? '+ New payment' : '+ Nova cobrança'}</button>}
    </div>
    <div className="kpis">{stats.map(([label, value, description, symbol], index) =>
      <section className={index === 0 ? 'panel kpi kpi-featured' : 'panel kpi'} key={label}>
      <span className="kpi-icon" aria-hidden="true">{symbol}</span><h3>{label}</h3><strong>{value}</strong><p>{description}</p>
    </section>)}</div>
    <div className="charts">
      <section className="panel chart"><h3>{en ? 'Daily volume' : 'Volume por dia'}</h3><p className="muted">{en ? 'Approved value by creation date · last 7 days' : 'Valor aprovado por data de criação · últimos 7 dias'}</p>
        <p className="chart-tooltip" aria-hidden="true">{active
          ? `${active.day.split('-').reverse().join('/')} · ${currency(active.cents)}` : en ? 'Select a bar to see its value.' : 'Selecione uma barra para ver o valor.'}</p>
        <div className="bars" role="group" aria-label={en ? 'Daily values' : 'Valores por dia'}>
          {days.map((day, index) => <button type="button" className="bar-column" key={day.day}
            aria-label={day.day.split('-').reverse().join('/') + ': ' + currency(day.cents)}
            onPointerEnter={() => setHovered(index)} onPointerLeave={() => setHovered(null)}
            onFocus={() => setFocused(index)} onBlur={() => setFocused(null)} onClick={() => setFocused(index)}>
            <svg className="bar-track" viewBox="0 0 32 100" preserveAspectRatio="none" aria-hidden="true">
              <rect className="bar-fill" x="0" y={100 - (day.cents ? Math.max(4, day.cents / peak * 100) : 2)} width="32" height="100" />
            </svg>
            <span>{day.label}</span>
          </button>)}
        </div>
        {!mixTotal && <p className="muted">{en ? 'No approved volume for this period.' : 'Nenhum volume aprovado neste período.'}</p>}
      </section>
      <section className="panel chart"><h3>{en ? 'Payment mix' : 'Mix de pagamentos'}</h3><p className="muted">{en ? 'Share of approved value · last 7 days' : 'Participação no valor aprovado · últimos 7 dias'}</p>
        <div className="mix">{mix.map(([label, value], i) => <span key={label} className={['pill', 'pill card-pill', 'pill boleto-pill'][i]}>{label} · {currency(value)}</span>)}</div>
        <svg className="mix-track" viewBox="0 0 100 10" preserveAspectRatio="none" role="img"
          aria-label={mix.map(([label, value]) => `${label} ${mixTotal ? Math.round(100 * value / mixTotal) : 0}%`).join('; ')}>
          {Boolean(mixTotal) && mix.map(([label, value, style], i) => <rect key={label} className={style}
            x={100 * mix.slice(0, i).reduce((sum, [, cents]) => sum + cents, 0) / mixTotal} width={100 * value / mixTotal} height="10" />)}
        </svg>
        <p className="muted">{en ? `${total} total operations.` : `${total} operações registradas no total.`}</p>
      </section>
    </div>
    <div className="section-end"><button className="secondary" onClick={onCharges}>{en ? 'Explore payments →' : 'Explorar cobranças →'}</button>
      {data.truncated && <p className="muted">{en ? 'Charts use up to the 1,000 most recent items from each collection.' : 'Gráficos usam até os mil registros mais recentes de cada coleção.'}</p>}</div>
  </>;
}
