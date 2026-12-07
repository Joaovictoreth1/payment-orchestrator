import { useState } from 'react';
import { message } from './dashboard-language.ts';

export function SavedViews({ screen, views, filters, apply, save, remove, busy }) {
  const [selected, select] = useState('');
  const saved = views.find((row) => row.id === selected && row.screen === screen);
  return <div className="stack">
    <div className="actions">
      <label>{message('Saved views')}<select value={saved?.id ?? ''} onChange={(event) => select(event.target.value)}>
        <option value="">{message('Select a saved view')}</option>
        {views.filter((row) => row.screen === screen).map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <button type="button" className="secondary" disabled={!saved || busy} onClick={() => apply(saved.filters)}>{message('Apply view')}</button>
      <button type="button" className="secondary" disabled={!saved || busy} onClick={() => remove(saved.id)}>{message('Delete saved view')}</button>
    </div>
    <form className="actions" onSubmit={async (event) => {
      event.preventDefault();
      const form = event.currentTarget;
      const item = await save({ screen, name: new FormData(form).get('name'), filters });
      if (item) { select(item.id); form.reset(); }
    }}>
      <label>{message('View name')}<input name="name" required maxLength={64} /></label>
      <button className="secondary" disabled={busy}>{message('Save current filters')}</button>
    </form>
  </div>;
}
