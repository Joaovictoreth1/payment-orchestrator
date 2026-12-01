import { message } from './dashboard-language.ts';
export function FieldError({ name, message }) {
  return message ? <span id={name + '-error'} className="field-error">{message}</span> : null;
}

export function fieldErrorProps(name, errors, description) {
  const invalid = Boolean(errors[name]);
  return {
    'aria-invalid': invalid || undefined,
    'aria-describedby': [description, invalid && name + '-error'].filter(Boolean).join(' ') || undefined,
  };
}

export function focusInvalid(form, errors) {
  const field = Object.keys(errors).find((name) => errors[name]);
  if (field) form.elements.namedItem(field)?.focus();
}

export function ToastStack({ items, onDismiss, inline = false }) {
  return <div className={inline ? 'toast-stack' : 'toast-stack toast-region'} aria-live="polite" aria-relevant="additions">
    {items.map(({ id, message: copy }) => <div className="toast" key={id}><span>{copy}</span>
      <button type="button" className="text-button compact" aria-label={message('Dismiss notification')} onClick={() => onDismiss(id)}>×</button></div>)}
  </div>;
}

export function Skeleton({ overview = false, compact = false }) {
  return <div role="status" aria-busy="true">
    <span className="sr-only">{message('Loading…')}</span>
    {overview ? <div className="skeleton-layout" aria-hidden="true">
      <div className="panel skeleton-hero"><span /><span /></div>
      <div className="kpis">{Array.from({ length: 6 }, (_, index) => <div className="panel skeleton-kpi" key={index}><span /><span /></div>)}</div>
      <div className="charts"><div className="panel skeleton-chart"><span /></div><div className="panel skeleton-chart"><span /></div></div>
    </div> : <div className="panel skeleton-list" aria-hidden="true">
      <span />{Array.from({ length: compact ? 2 : 5 }, (_, index) => <span key={index} />)}
    </div>}
  </div>;
}
