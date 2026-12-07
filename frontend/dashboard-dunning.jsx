import { useState } from 'react';
import { message } from './dashboard-language.ts';

export function DunningSettings({ settings, busy, save }) {
  const [intervals, setIntervals] = useState(() => settings.retry_hours.map(String));
  const [grace, setGrace] = useState(String(settings.grace_hours));
  return <section className="panel">
    <h2>{message('Subscription payment retries')}</h2>
    <p>{message('Delays are measured from the failed payment or the previous retry. Changes apply to future failures only.')}</p>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      save?.({ retry_hours: intervals.map(Number), grace_hours: Number(grace) });
    }}>
      <label>{message('Number of retries')}<select value={intervals.length} disabled={!save || busy} onChange={(event) => {
        const count = Number(event.target.value);
        setIntervals(Array.from({ length: count }, (_, index) => intervals[index] ?? '48'));
      }}>{Array.from({ length: 11 }, (_, count) => <option key={count}>{count}</option>)}</select></label>
      {intervals.map((value, index) => <label key={index}>{message('Hours before retry')} {index + 1}
        <input type="number" min="1" max="720" value={value} required disabled={!save || busy}
          onChange={({ target }) => setIntervals(intervals.map((hours, i) => i === index ? target.value : hours))} /></label>)}
      <label>{message('Hours until cancellation after the last retry')}<input type="number" value={grace}
        min="1" max="720" required disabled={!save || busy} onChange={({ target }) => setGrace(target.value)} /></label>
      <small>{message('With zero retries, the cancellation delay starts at the failed payment.')}</small>
      {save && <button className="primary" disabled={busy}>{message('Save retry schedule')}</button>}
    </form>
  </section>;
}
