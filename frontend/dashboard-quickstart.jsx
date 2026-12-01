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

// rawBody: Buffer original, antes de interpretar o JSON.
function verifyWebhook(rawBody, header, secret) {
  const match = /^t=(\\d+),v1=([a-f0-9]{64})$/.exec(header ?? '');
  if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) > 300) return false;
  const expected = createHmac('sha256', secret)
    .update(match[1] + '.').update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

// Passe o cabeçalho X-Payment-Signature e o segredo do endpoint
// ao chamar verifyWebhook. Deduplicate pelo id do evento.`;

export function Quickstart({ copy }) {
  const [language, setLanguage] = useState('curl');
  return <>
    <section className="panel records stack">
      <h2>1. Crie uma cobrança Pix</h2>
      <p>Gere uma chave de teste em Chaves de API. Use-a apenas no seu servidor; o exemplo mostra um valor fictício.</p>
      <div className="actions" role="group" aria-label="Linguagem do exemplo">{Object.keys(examples).map((option) => <button className="secondary"
        key={option} aria-pressed={language === option} onClick={() => setLanguage(option)}>{option}</button>)}</div>
      <pre tabIndex="0"><code>{examples[language]}</code></pre>
      <button className="secondary" onClick={() => copy(examples[language])}>Copiar exemplo {language}</button>
      <p className="muted">Abra o checkout_url retornado e simule o pagamento. Reutilize a chave de idempotência somente ao repetir a mesma operação.</p>
    </section>
    <section className="panel records stack">
      <h2>2. Valide a assinatura do webhook</h2>
      <p>Cadastre um endpoint HTTPS em Webhooks. Guarde o segredo da assinatura no servidor e valide o corpo bruto antes de ler o evento.</p>
      <pre tabIndex="0"><code>{verify}</code></pre>
      <button className="secondary" onClick={() => copy(verify)}>Copiar verificação HMAC</button>
    </section>
  </>;
}
