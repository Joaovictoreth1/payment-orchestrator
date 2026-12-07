import { exactCurrency } from './dashboard-data.ts';
import { message } from './dashboard-language.ts';

function Recognition({ report, language }) {
  const sourceNames = {
    fixed_subscription: message('Fixed subscriptions'),
    metered_subscription: message('Metered subscriptions'),
    plan_adjustment: message('Plan changes'),
    invoice: message('Standalone invoices'),
  };
  const asOf = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  return <section className="panel stack">
    <h2>{message('Revenue recognition')}</h2>
    <p>{message('Sandbox billing time (UTC):')} {asOf.format(new Date(report.as_of))}</p>
    <a href="/dashboard/v1/revenue-recognition.csv">{message('Download recognition CSV')}</a>
    {report.rows.length ? <div className="table-scroll">
      <table>
        <thead><tr><th scope="col">{message('Billing source')}</th><th scope="col">{message('Net billed amount')}</th>
          <th scope="col">{message('Recognized revenue')}</th><th scope="col">{message('Deferred revenue')}</th></tr></thead>
        <tbody>{report.rows.map((row) => <tr key={row.source}>
          <th scope="row">{sourceNames[row.source]}</th>
          {['total_cents', 'recognized_cents', 'deferred_cents'].map((field) =>
            <td key={field}>{exactCurrency(row[field], language, row.currency)}</td>)}
        </tr>)}</tbody>
      </table>
    </div> : <p>{message('No paid sandbox invoices to report yet.')}</p>}
  </section>;
}

export function Revenue({ data, language }) {
  const en = language === 'en';
  const money = (value) => exactCurrency(value, language);
  const percent = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 1 });
  const date = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const methods = [['pix_cents', 'Pix'], ['card_cents', en ? 'Card' : 'Cartão'], ['boleto_cents', 'Boleto']];
  return <div className="stack">
    <Recognition report={data.recognition} language={language} />
    <div className="kpis">
      <section className="panel kpi"><h3>{en ? 'Monthly recurring revenue' : 'Receita recorrente mensal'}</h3><strong>{money(data.mrr_cents)}</strong></section>
      <section className="panel kpi"><h3>{en ? 'Active subscriptions' : 'Assinaturas ativas'}</h3><strong>{data.active_subscriptions}</strong></section>
      <section className="panel kpi"><h3>{en ? '30-day subscription churn' : 'Cancelamentos em 30 dias'}</h3>
        <strong>{data.churn_rate === null ? '—' : percent.format(data.churn_rate)}</strong>
        <p>{data.churned_subscriptions} / {data.starting_subscriptions}</p></section>
    </div>
    {methods.map(([key, label]) => {
      const peak = Math.max(1, ...data.days.map((day) => Math.abs(Number(day[key]))));
      return <section className="panel chart" key={key}><h3>{label}</h3>
        <p className="muted">{en ? 'Captures minus refunds · last 30 days (UTC)' : 'Capturas menos reembolsos · últimos 30 dias (UTC)'}</p>
        <div className="bars revenue-bars">{data.days.map((day) => {
          const value = Number(day[key]);
          const size = 50 * Math.abs(value) / peak;
          const title = date.format(new Date(day.day)) + ': ' + money(day[key]);
          return <div className="bar-column" key={day.day} title={title}>
            <svg className="bar-track" viewBox="0 0 32 100" preserveAspectRatio="none" role="img" aria-label={title}>
              <path className="mix-card" d="M0 49h32v2H0z" />
              <rect className="bar-fill" x="2" y={value >= 0 ? 50 - size : 50} width="28" height={size} />
            </svg>
          </div>;
        })}</div>
      </section>;
    })}
  </div>;
}
