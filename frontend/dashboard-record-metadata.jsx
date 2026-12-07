import { useState } from 'react';
import { message } from './dashboard-language.ts';

export function RecordLabels({ row, onEdit }) {
  const tags = row.tags ?? [];
  const pairs = Object.entries(row.metadata ?? {});
  if (!tags.length && !pairs.length && !onEdit) return null;
  return <section className="stack">
    <h3>{message('Internal tags and metadata')}</h3>
    {tags.length > 0 && <ul className="actions" aria-label={message('Tags')}>{tags.map((tag) => <li className="pill" key={tag}>{tag}</li>)}</ul>}
    {pairs.length > 0 && <dl className="detail-list">{pairs.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>}
    {onEdit && <button className="secondary" onClick={() => onEdit(row)}>{message('Edit tags and metadata')}</button>}
  </section>;
}

export function MetadataForm({ row, onSave, busy }) {
  const [invalid, setInvalid] = useState(false);
  const pairs = Object.entries(row.metadata ?? {}).map(([key, value]) => key + '=' + value);
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const tags = data.get('tags').split(',').map((tag) => tag.trim()).filter(Boolean);
    const entries = data.get('metadata').split('\n').filter((line) => line.trim()).map((line) => {
      const position = line.indexOf('=');
      return position > 0 ? [line.slice(0, position).trim(), line.slice(position + 1)] : [];
    });
    if (entries.some(([key]) => !key) || new Set(entries.map(([key]) => key)).size !== entries.length) {
      setInvalid(true); return;
    }
    setInvalid(false);
    onSave({ tags, metadata: Object.fromEntries(entries) });
  }}>
    <label>{message('Tags (comma separated)')}<input name="tags" defaultValue={(row.tags ?? []).join(', ')} maxLength={680} /></label>
    <label>{message('Metadata (one key=value per line)')}<textarea name="metadata" rows={6} maxLength={11600} defaultValue={pairs.join('\n')} /></label>
    <p className="muted">{message('Use up to 20 tags and 20 metadata fields. Do not add personal or payment data.')}</p>
    {invalid && <p className="notice error" role="alert">{message('Enter one unique key=value per line.')}</p>}
    <button className="primary" disabled={busy}>{message('Save tags and metadata')}</button>
  </form>;
}
