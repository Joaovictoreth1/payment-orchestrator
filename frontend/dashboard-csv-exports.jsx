import { useRef, useState } from 'react';
import { methods } from './dashboard-data.ts';
import { message } from './dashboard-language.ts';
import { dateTime, Pager } from './dashboard-payments.jsx';

const cadenceLabel = (cadence) => cadence === 'daily' ? message('Daily export') : message('Weekly export');

export function CsvExports({ data, busy, onSave, onDisable }) {
  const [index, setIndex] = useState(0);
  const attempt = useRef(null);
  const page = Math.min(index, Math.max(0, Math.ceil(data.items.length / 10) - 1));
  const names = new Map(data.schedules.map((schedule) => [schedule.id, schedule.name]));
  return <>
    <section className="panel stack">
      <h2>{message('Saved schedules')}</h2>
      <form className="stack" onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const fields = new FormData(form);
        const settings = { name: fields.get('name'), method: fields.get('method') || null, cadence: fields.get('cadence') };
        const fingerprint = JSON.stringify(settings);
        if (attempt.current?.fingerprint !== fingerprint) attempt.current = { fingerprint, key: crypto.randomUUID() };
        if (await onSave(settings, attempt.current.key)) {
          attempt.current = null;
          form.reset();
        }
      }}>
        <label>{message('Name')}<input name="name" required maxLength={120} /></label>
        <label>{message('Payment method')}<select name="method">
          <option value="">{message('All')}</option>
          {Object.entries(methods).map(([method, label]) => <option key={method} value={method}>{label}</option>)}
        </select></label>
        <label>{message('Frequency')}<select name="cadence">
          <option value="daily">{cadenceLabel('daily')}</option><option value="weekly">{cadenceLabel('weekly')}</option>
        </select></label>
        <button className="primary" disabled={busy}>{message('Save export schedule')}</button>
      </form>
      <ul className="integration-list">{data.schedules.map((schedule) => <li key={schedule.id}>
        <div><strong>{schedule.name}</strong><small>{cadenceLabel(schedule.cadence)} · {methods[schedule.method] ?? message('All')}</small></div>
        {schedule.disabled_at ? <span className="pill">{message('Inactive')}</span> : <>
          <time dateTime={schedule.next_at}>{dateTime(schedule.next_at)}</time>
          <button className="secondary" disabled={busy} onClick={() => onDisable(schedule.id)}>{message('Disable schedule')}</button>
        </>}
      </li>)}</ul>
    </section>
    <section className="panel records">
      <h2>{message('Generated files')}</h2>
      {data.truncated && <p>{message('Only the most recent exports are shown.')}</p>}
      {data.items.length ? <ul className="integration-list">{data.items.slice(page * 10, page * 10 + 10).map((row) => <li key={row.id}>
        <div><strong>{names.get(row.schedule_id)}</strong><small>{dateTime(row.scheduled_at)} · {row.row_count}</small>
          {row.truncated && <small>{message('Export limited to 10,000 rows')}</small>}</div>
        <a href={`/dashboard/v1/csv-exports/${row.id}`}>{message('Download CSV')}</a>
      </li>)}</ul> : <p>{message('No exports yet.')}</p>}
      <Pager page={page} total={data.items.length} onPage={setIndex} />
    </section>
  </>;
}
