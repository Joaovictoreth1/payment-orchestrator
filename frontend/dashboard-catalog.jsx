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

export function Catalog({ data, busy, canWrite, canEditCatalog, onCreate, onArchive }) {
  const productById = new Map(data.products.map((product) => [product.id, product]));
  const active = data.products.filter((product) => !product.archived_at);
  const checkoutPrices = data.prices.filter((price) =>
    !price.archived_at && productById.get(price.product_id)?.archived_at === null);
  const priceById = new Map(data.prices.map((row) => [row.id, row]));
  const cart = (form) => checkoutPrices.flatMap((price) => {
    const quantity = Number(form.get(price.id));
    return quantity ? [{ price_id: price.id, quantity }] : [];
  });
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
    ...(form.get('customer_id') ? { customer_id: form.get('customer_id') } : {}),
    ...(form.get('promotion_code') ? { promotion_code: form.get('promotion_code') } : {}),
    line_items: cart(form),
  }));
  const submitLink = useCreate(onCreate, 'catalog-payment-links', (form) => ({
    name: form.get('name').trim(), method: form.get('method'),
    inventory_limit: Number(form.get('inventory_limit')), line_items: cart(form),
  }));
  const submitPromotion = useCreate(onCreate, 'promotion-codes', (form) => ({
    code: form.get('code'),
    coupon_id: form.get('coupon_id'),
    per_customer_limit: Number(form.get('per_customer_limit')),
  }));
  const couponNames = new Map(data.coupons.map(({ id, code }) => [id, code]));
  return <>
    {data.truncated && <p className="info">{message('Only the most recent catalog items are shown.')}</p>}
    <section className="panel stack">
      <h2>{message('Products')}</h2>
      {canEditCatalog && <form className="stack" onSubmit={submitProduct}>
        <label>{message('Name')}<input name="name" required maxLength={120} /></label>
        <label>{message('Description (optional)')}<textarea name="description" maxLength={1000} /></label>
        <button className="primary" disabled={busy}>{message('Add product')}</button>
      </form>}
      {data.products.length ? <ul>{data.products.map((product) => <li key={product.id}>
        <strong>{product.name}</strong>{product.description && <p>{product.description}</p>}
        {product.archived_at ? <p>{message('Archived')}</p> : canEditCatalog && (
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
        {data.customers.length > 0 && <label>{message('Customer (optional)')}<select name="customer_id">
          <option value="">{message('No customer')}</option>
          {data.customers.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.email}</option>)}
        </select></label>}
        {data.customers.length > 0 && data.promotions.some((row) => !row.archived_at) &&
          <label>{message('Promotion code')}<input name="promotion_code" maxLength="40" /></label>}
        <button className="primary" disabled={busy}>{message('Create checkout')}</button>
      </form>}
      {data.sessions.length ? <ul>{data.sessions.map((session) => <li key={session.id}>
        <strong>{money(session.amount_cents, session.currency)}</strong>{' · ' + statuses[session.status]}
        {session.tax_cents != null && <p>{message('Tax:')} {money(session.tax_cents, session.currency)}</p>}
        {session.promotion_code && <p>{message('Promotion discount:')} {money(session.discount_cents, session.currency)} · {session.promotion_code}</p>}
        {session.recovery_opted_in_at && <p>{message('Checkout reminder requested.')}</p>}
        {session.currency !== session.settlement_currency && <p>{message('Sandbox settlement:')}{' '}
          {money(session.settlement_amount_cents, session.settlement_currency)}</p>}
        <ul>{session.line_items.map((line) => <li key={line.price_id}>{line.quantity} × {line.name}</li>)}</ul>
        {session.checkout_url && <a href={session.checkout_url} rel="noreferrer">{message('Open checkout')}</a>}
      </li>)}</ul> : <p>{message('No checkout sessions yet.')}</p>}
    </section>
    <section className="panel stack">
      <h2>{message('Promotion codes')}</h2>
      {canWrite && data.coupons.length > 0 && <form className="stack" onSubmit={submitPromotion}>
        <label>{message('Coupon')}<select name="coupon_id" required>
          {data.coupons.map(({ id, code }) => <option key={id} value={id}>{code}</option>)}
        </select></label>
        <label>{message('New promotion code')}<input name="code" required maxLength="40" /></label>
        <label>{message('Redemptions per customer')}<input name="per_customer_limit" type="number" min="1" max="10000" defaultValue="1" required /></label>
        <button className="primary" disabled={busy}>{message('Create promotion code')}</button>
      </form>}
      {canWrite && !data.coupons.length && <p>{message('Create a coupon before adding a promotion code.')}</p>}
      {data.promotions.length ? <ul>{data.promotions.map((row) => <li key={row.id}>
        <strong>{row.code}</strong> · {couponNames.get(row.coupon_id) ?? message('Archived')}
        <p>{message('Redemptions per customer')}: {row.per_customer_limit}</p>
        {row.archived_at ? <p>{message('Archived')}</p> : canWrite && <button type="button" className="secondary"
          disabled={busy} onClick={() => onArchive('promotion-codes', row.id)}>{message('Archive promotion code')}</button>}
      </li>)}</ul> : <p>{message('No promotion codes yet.')}</p>}
    </section>
    <section className="panel stack">
      <h2>{message('Catalog payment links')}</h2>
      {canWrite && checkoutPrices.length > 0 && <form className="stack" onSubmit={submitLink}>
        <label>{message('Link name')}<input name="name" maxLength={120} required /></label>
        <label>{message('Available carts')}<input name="inventory_limit" type="number" min="1" max="100000" required /></label>
        {checkoutPrices.map((price) => <label key={price.id}>
          {message('Items per cart')}: {productById.get(price.product_id).name} · {money(price.amount_cents, price.currency)}
          <input name={price.id} type="number" min="0" max="100" step="1" />
        </label>)}
        <label>{message('Link tender')}<select name="method">
          <option value="PIX">{methods.PIX}</option><option value="CARD">{methods.CARD}</option>
        </select></label>
        <button className="primary" disabled={busy}>{message('Create catalog link')}</button>
      </form>}
      {data.links.length ? <ul>{data.links.map((row) => <li key={row.id}>
        <strong>{row.name}</strong>
        <p>{message('Available carts')}: {row.remaining} / {row.inventory_limit}</p>
        <ul>{row.line_items.map((line) => <li key={line.price_id}>
          {line.quantity} × {productById.get(priceById.get(line.price_id)?.product_id)?.name ?? line.price_id}
        </li>)}</ul>
        {row.url && <a href={row.url} rel="noreferrer">{message('Open catalog link')}</a>}
        {row.archived_at ? <p>{message('Archived')}</p> : canWrite && <button type="button" className="secondary" disabled={busy}
          onClick={() => onArchive('catalog-payment-links', row.id)}>{message('Archive catalog link')}</button>}
      </li>)}</ul> : <p>{message('No catalog payment links yet.')}</p>}
    </section>
    <section className="panel stack">
      <h2>{message('Prices')}</h2>
      {canEditCatalog && active.length > 0 && <form className="stack" onSubmit={submitPrice}>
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
          {price.archived_at ? <p>{message('Archived')}</p> : product?.archived_at ? <p>{message('Archived with product')}</p> : canEditCatalog && (
            <button type="button" className="secondary" disabled={busy}
              onClick={() => onArchive('catalog-prices', price.id)}>{message('Archive price')}</button>
          )}
        </li>;
      })}</ul> : <p>{message('No prices yet.')}</p>}
    </section>
  </>;
}
