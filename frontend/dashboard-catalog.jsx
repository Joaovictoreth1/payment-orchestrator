import { useRef } from 'react';
import { methods, statuses } from './dashboard-data.ts';
import { dashboardLocale, message } from './dashboard-language.ts';
import { TaxFields, taxFields } from './dashboard-tax.jsx';

const currencies = ['BRL', 'USD', 'EUR'];
const money = (cents, currency) => new Intl.NumberFormat(dashboardLocale(), { style: 'currency', currency }).format(cents / 100);

function useCreate(onCreate, resource, fields) {
  const attempt = useRef(null);
  return async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const input = fields(new FormData(form));
    const fingerprint = JSON.stringify(input);
    if (attempt.current?.fingerprint !== fingerprint) {
      attempt.current = { fingerprint, key: crypto.randomUUID() };
    }
    const saved = await onCreate(resource, input, attempt.current.key);
    if (saved) {
      attempt.current = null;
      form.reset();
    }
  };
}

export function Catalog({ data, busy, canWrite, onCreate, onArchive }) {
  const productById = new Map(data.products.map((product) => [product.id, product]));
  const active = data.products.filter((product) => !product.archived_at);
  const checkoutPrices = data.prices.filter((price) =>
    !price.archived_at && productById.get(price.product_id)?.archived_at === null);
  const submitProduct = useCreate(onCreate, 'catalog-products', (form) => ({
    name: form.get('name').trim(),
    description: form.get('description').trim(),
  }));
  const submitPrice = useCreate(onCreate, 'catalog-prices', (form) => ({
    product_id: form.get('product_id'),
    amount_cents: Number(form.get('amount_cents')),
    currency: form.get('currency'),
    ...taxFields(form),
  }));
  const submitCheckout = useCreate(onCreate, 'checkout-sessions', (form) => ({
    method: form.get('method'),
    line_items: checkoutPrices.flatMap((price) => {
      const quantity = Number(form.get(price.id));
      return quantity ? [{ price_id: price.id, quantity }] : [];
    }),
  }));
  return <>
    {data.truncated && <p className="info">{message('Only the most recent catalog items are shown.')}</p>}
    <section className="panel stack">
      <h2>{message('Products')}</h2>
      {canWrite && <form className="stack" onSubmit={submitProduct}>
        <label>{message('Name')}<input name="name" required maxLength={120} /></label>
        <label>{message('Description (optional)')}<textarea name="description" maxLength={1000} /></label>
        <button className="primary" disabled={busy}>{message('Add product')}</button>
      </form>}
      {data.products.length ? <ul>{data.products.map((product) => <li key={product.id}>
        <strong>{product.name}</strong>{product.description && <p>{product.description}</p>}
        {product.archived_at ? <p>{message('Archived')}</p> : canWrite && (
          <button type="button" className="secondary" disabled={busy}
            onClick={() => onArchive('catalog-products', product.id)}>{message('Archive product')}</button>
        )}
      </li>)}</ul> : <p>{message('No products yet.')}</p>}
    </section>
    <section className="panel stack">
      <h2>{message('Checkout sessions')}</h2>
      {canWrite && checkoutPrices.length > 0 && <form className="stack" onSubmit={submitCheckout}>
        <p>{message('Set a quantity for at least one price.')}</p>
        {checkoutPrices.map((price) => <label key={price.id}>
          {message('Quantity')}: {productById.get(price.product_id).name} · {money(price.amount_cents, price.currency)}
          <input name={price.id} type="number" min="0" max="100" step="1" />
        </label>)}
        <label>{message('Payment method')}<select name="method">
          <option value="PIX">{methods.PIX}</option><option value="CARD">{methods.CARD}</option>
        </select></label>
        <button className="primary" disabled={busy}>{message('Create checkout')}</button>
      </form>}
      {data.sessions.length ? <ul>{data.sessions.map((session) => <li key={session.id}>
        <strong>{money(session.amount_cents, session.currency)}</strong>{' · ' + statuses[session.status]}
        {session.tax_cents != null && <p>{message('Tax:')} {money(session.tax_cents, session.currency)}</p>}
        {session.currency !== session.settlement_currency && <p>{message('Sandbox settlement:')}{' '}
          {money(session.settlement_amount_cents, session.settlement_currency)}</p>}
        <ul>{session.line_items.map((line) => <li key={line.price_id}>{line.quantity} × {line.name}</li>)}</ul>
        {session.checkout_url && <a href={session.checkout_url} rel="noreferrer">{message('Open checkout')}</a>}
      </li>)}</ul> : <p>{message('No checkout sessions yet.')}</p>}
    </section>
    <section className="panel stack">
      <h2>{message('Prices')}</h2>
      {canWrite && active.length > 0 && <form className="stack" onSubmit={submitPrice}>
        <label>{message('Product')}<select name="product_id" required>{active.map((product) => (
          <option key={product.id} value={product.id}>{product.name}</option>
        ))}</select></label>
        <label>{message('Currency')}<select name="currency">{currencies.map((code) => <option key={code}>{code}</option>)}</select></label>
        <label>{message('Amount in minor units')}<input name="amount_cents" type="number" required min="1" max="100000000" step="1" /></label>
        <TaxFields />
        <button className="primary" disabled={busy}>{message('Add price')}</button>
      </form>}
      {data.prices.length ? <ul>{data.prices.map((price) => {
        const product = productById.get(price.product_id);
        return <li key={price.id}>
          <strong>{money(price.amount_cents, price.currency)}</strong>{' · ' + (product?.name ?? price.product_id)}
          {price.tax_rate && <p>{price.tax_rate.mode === 'inclusive' ? message('Tax included') : message('Tax added')} · {price.tax_rate.basis_points / 100}%</p>}
          {price.archived_at ? <p>{message('Archived')}</p> : product?.archived_at ? <p>{message('Archived with product')}</p> : canWrite && (
            <button type="button" className="secondary" disabled={busy}
              onClick={() => onArchive('catalog-prices', price.id)}>{message('Archive price')}</button>
          )}
        </li>;
      })}</ul> : <p>{message('No prices yet.')}</p>}
    </section>
  </>;
}
