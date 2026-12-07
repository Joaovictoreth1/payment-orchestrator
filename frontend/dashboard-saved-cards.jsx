import { useEffect, useRef, useState } from 'react';
import { api } from './dashboard-api.jsx';
import { message } from './dashboard-language.ts';
import { Badge } from './dashboard-payments.jsx';

export function SavedCards({ customerId, merchantId, onCharge }) {
  const [cards, setCards] = useState(null);
  const [revision, setRevision] = useState(0);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const attempts = useRef(new Map());
  useEffect(() => {
    const controller = new AbortController();
    api(`saved-cards?customer_id=${customerId}&offset=${offset}&limit=10`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) setCards(data); })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [customerId, offset, revision]);

  async function write(path, method, data) {
    const fingerprint = JSON.stringify([path, method, data]);
    const key = attempts.current.get(fingerprint) ?? crypto.randomUUID();
    attempts.current.set(fingerprint, key);
    setBusy(true); setError(''); setResult(null);
    try {
      const response = await api(path, { method, data, merchantId, key });
      attempts.current.delete(fingerprint);
      if (path.endsWith('/charges')) {
        setResult(response);
        onCharge();
      } else {
        if (method === 'POST') setOffset(0);
        setRevision((value) => value + 1);
      }
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  return <section className="stack">
    <h4>{message('Saved sandbox cards')}</h4>
    <p className="muted">{message('Use test fixtures only. Never enter real card details.')}</p>
    {error && <p className="notice error" role="alert">{error}</p>}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void write('saved-cards', 'POST', { customer_id: customerId, fixture: new FormData(event.currentTarget).get('fixture') });
    }}>
      <label>{message('Test card fixture')}<select name="fixture">
        <option value="visa">Visa •••• 4242</option><option value="mastercard">Mastercard •••• 4444</option>
      </select></label>
      <button className="secondary" disabled={busy}>{message('Save test card')}</button>
    </form>
    {result && <p>{message('Sandbox card charge:')}{' '}<Badge status={result.status} /></p>}
    {cards?.items.length > 0 && <ul className="integration-list">{cards.items.map((card) => <li key={card.id}>
      <div><strong>{card.fixture === 'visa' ? 'Visa' : 'Mastercard'} •••• {card.last4}</strong>
        {card.revoked_at ? <small>{message('Card revoked')}</small> : <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          const amount_cents = Number(new FormData(event.currentTarget).get('amount'));
          void write(`saved-cards/${card.id}/charges`, 'POST', { amount_cents });
        }}>
          <label>{message('Amount in BRL cents')}<input name="amount" type="number" min="1" max="100000000" step="1" required /></label>
          <div className="actions">
            <button className="primary" disabled={busy}>{message('Charge saved card')}</button>
            <button type="button" className="secondary" disabled={busy}
              onClick={() => write(`saved-cards/${card.id}`, 'DELETE')}>{message('Revoke card')}</button>
          </div>
        </form>}
      </div>
    </li>)}</ul>}
    {cards && (offset > 0 || cards.next_offset !== null) && <div className="actions">
      <button className="secondary" disabled={!offset} onClick={() => setOffset(offset - 10)}>{message('Previous')}</button>
      <button className="secondary" disabled={cards.next_offset === null} onClick={() => setOffset(cards.next_offset)}>{message('Next')}</button>
    </div>}
  </section>;
}
