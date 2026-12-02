import { message } from './dashboard-language.ts';
import { useState } from 'react';

const examples = {
  curl: `curl --fail-with-body http://localhost:3000/api/v1/charges \\
  -H 'Authorization: Bearer sk_test_...' \\
  -H 'Content-Type: application/json' \\
  -H 'Idempotency-Key: pedido-42' \\
  -d '{"amount_cents":2590,"method":"PIX"}'`,
  'Node.js': `const res = await fetch('http://localhost:3000/api/v1/charges', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer sk_test_...',
    'Content-Type': 'application/json',
    'Idempotency-Key': 'pedido-42',
  },
  body: JSON.stringify({ amount_cents: 2590, method: 'PIX' }),
});
if (!res.ok) throw new Error(await res.text());
console.log(await res.json());`,
  Python: `import json
from urllib.request import Request, urlopen

req = Request('http://localhost:3000/api/v1/charges',
    data=json.dumps({'amount_cents': 2590, 'method': 'PIX'}).encode(),
    headers={'Authorization': 'Bearer sk_test_...',
             'Content-Type': 'application/json',
             'Idempotency-Key': 'pedido-42'})
with urlopen(req) as res:
    print(json.load(res))`,
};
const verify = `import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody: the original Buffer before parsing JSON.
function verifyWebhook(rawBody, header, secret) {
  const match = /^t=(\\d+),v1=([a-f0-9]{64})$/.exec(header ?? '');
  if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) > 300) return false;
  const expected = createHmac('sha256', secret)
    .update(match[1] + '.').update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

// Pass the X-Payment-Signature header and endpoint secret
// to verifyWebhook. Deduplicate by event ID.`;

export function Quickstart({ copy }) {
  const [language, setLanguage] = useState('curl');
  return <>
    <section className="panel records stack">
      <h2>{message('1. Create a Pix payment')}</h2>
      <p>{message('Under API keys, keep Read selected and select Payments and links to create a test key for this example. Use it only on your server; this example uses a placeholder.')}</p>
      <div className="actions" role="group" aria-label={message('Sample language')}>{Object.keys(examples).map((option) => <button className="secondary"
        key={option} aria-pressed={language === option} onClick={() => setLanguage(option)}>{option}</button>)}</div>
      <pre tabIndex="0"><code>{examples[language]}</code></pre>
      <button className="secondary" onClick={() => copy(examples[language])}>{message('Copy example') + " "}{language}</button>
      <p className="muted">{message('Open the returned checkout_url and simulate payment. Reuse the idempotency key only when retrying the same operation.')}</p>
    </section>
    <section className="panel records stack">
      <h2>{message('2. Verify the webhook signature')}</h2>
      <p>{message('Register an HTTPS endpoint under Webhooks. Keep the signing secret on your server and verify the raw body before reading the event.')}</p>
      <pre tabIndex="0"><code>{verify}</code></pre>
      <button className="secondary" onClick={() => copy(verify)}>{message('Copy HMAC verifier')}</button>
    </section>
  </>;
}
