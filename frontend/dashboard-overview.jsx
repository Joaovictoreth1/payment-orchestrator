import { useState } from 'react';
import { approvedTrend, currency, paidStatuses } from './dashboard-data.ts';

export function Overview({ data, onCharges, onCreate }) {
  const [focused, setFocused] = useState(null);
  const [hovered, setHovered] = useState(null);
  const byStatus = Object.fromEntries(data.metrics.map((row) => [row.status, row]));
  const approved = paidStatuses.reduce((total, status) => total + (byStatus[status]?.count ?? 0), 0);
  const declined = byStatus.declined?.count ?? 0;
  const open = ['pending', 'processing', 'unknown'].reduce((sum, key) => sum + (byStatus[key]?.count ?? 0), 0);
  const volume = paidStatuses.reduce((total, status) => total + Number(byStatus[status]?.amount_cents ?? 0), 0);
  const total = approved + declined + open;
  const rate = approved + declined ? new Intl.NumberFormat('pt-BR', { style: 'percent', maximumFractionDigits: 1 }).format(approved / (approved + declined)) : '—';
  const stats = [
    ['Volume aprovado', currency(volume), 'Total em pagamentos confirmados', '↗'],
    ['Aprovadas', approved, 'Cobranças e links confirmados', '✓'],
    ['Em aberto', open, 'Pendentes, em processo ou reconciliação', '◷'],
    ['Recusadas', declined, 'Pagamentos não concluídos', '×'],
    ['Taxa de aprovação', rate, 'Aprovadas entre as finalizadas', '∿'],
    ['Ticket médio', approved ? currency(volume / approved) : '—', 'Entre pagamentos aprovados', '≈'],
  ];
  const { days, split } = approvedTrend(data.items);
  const active = days[hovered ?? focused];
  const peak = Math.max(1, ...days.map((day) => day.cents));
  const share = split.PIX + split.CARD ? Math.round(100 * split.PIX / (split.PIX + split.CARD)) : 0;
  return <>
    <div className="hero">
      <div><p className="eyebrow">CENTRAL DE OPERAÇÕES</p><h2>Seu negócio, em números.</h2>
        <p>Acompanhe cobranças e links de pagamento em seu ambiente de testes.</p></div>
      {onCreate && <button className="primary" onClick={onCreate}>+ Nova cobrança</button>}
    </div>
    <div className="kpis">{stats.map(([label, value, description, symbol]) => <section className="panel kpi" key={label}>
      <span className="kpi-icon" aria-hidden="true">{symbol}</span><h3>{label}</h3><strong>{value}</strong><p>{description}</p>
    </section>)}</div>
    <div className="charts">
      <section className="panel chart"><h3>Volume por dia</h3><p className="muted">Valor aprovado por data de criação · últimos 7 dias</p>
        <p className="chart-tooltip" aria-hidden="true">{active
          ? `${active.day.split('-').reverse().join('/')} · ${currency(active.cents)}` : 'Selecione uma barra para ver o valor.'}</p>
        <div className="bars" role="group" aria-label="Valores por dia">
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
        {!split.PIX && !split.CARD && <p className="muted">Nenhum volume aprovado neste período.</p>}
      </section>
      <section className="panel chart"><h3>Mix de pagamentos</h3><p className="muted">Participação no valor aprovado · últimos 7 dias</p>
        <div className="mix"><span className="pill">Pix · {currency(split.PIX)}</span><span className="pill card-pill">Cartão · {currency(split.CARD)}</span></div>
        <svg className="mix-track" viewBox="0 0 100 10" preserveAspectRatio="none" role="img"
          aria-label={`Pix ${share}%; cartão ${split.PIX + split.CARD ? 100 - share : 0}%`}>
          {Boolean(split.PIX + split.CARD) && <><rect width="100" height="10" className="mix-card" /><rect width={share} height="10" className="bar-fill" /></>}
        </svg>
        <p className="muted">{total} operações registradas no total.</p>
      </section>
    </div>
    <div className="section-end"><button className="secondary" onClick={onCharges}>Explorar cobranças →</button>
      {data.truncated && <p className="muted">Gráficos usam até os mil registros mais recentes de cada coleção.</p>}</div>
  </>;
}
