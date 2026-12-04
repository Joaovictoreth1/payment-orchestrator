# SDK TypeScript

Cliente sem dependências de execução para Node.js 24 ou ambientes com Fetch e Web Crypto. Importe o código de `sdk/index.ts` no servidor; não exponha a chave de API no navegador. Este SDK não é publicado no npm.

```ts
import { createPaymentClient, verifyWebhookSignature } from './sdk/index.ts';

const sdk = createPaymentClient({ baseUrl: 'http://127.0.0.1:3000', apiKey });
const charge = await sdk.charges.create({ amount_cents: 2990, method: 'PIX', provider: 'sandbox' }, orderId);
const link = await sdk.paymentLinks.create({ amount_cents: 2990, method: 'PIX', provider: 'sandbox' }, linkRequestId);
const refund = await sdk.refunds.create(charge.id, { amount_cents: 990 }, refundId);

// No recebimento do webhook, antes de interpretar o JSON:
const valid = await verifyWebhookSignature(secret, signatureHeader, rawRequestBody);
```

O cliente cobre cobranças, links de pagamento, reembolsos, clientes, planos,
assinaturas e cupons. Use a URL retornada em `link.checkout_url` para abrir o
checkout quando ela estiver disponível.

No sandbox, use `sdk.balance.get()` para consultar o saldo e
`sdk.balance.listEntries({ limit, offset })` para paginar o extrato. Os totais
do saldo vêm em strings de centavos. Para simular um saque, use
`sdk.payouts.create({ amount_cents: 990 }, payoutRequestId)` com o escopo
`payouts:write`. Em uma nova tentativa do mesmo saque, mantenha a chave e o valor.

Com o escopo `read`, `sdk.invoices.download(charge.id)` devolve o PDF da fatura
sandbox como `ArrayBuffer`. Use o ID da cobrança aprovada; a fatura não tem
valor fiscal.

As listagens retornam `items` e `next_offset`. Use o deslocamento retornado
em vez de calculá-lo e encerre quando ele for `null`:

```ts
let offset: number | null = 0;
while (offset !== null) {
  const page = await sdk.paymentLinks.list({ limit: 100, offset });
  for (const link of page.items) console.log(link.id, link.status);
  offset = page.next_offset;
}
```

Erros HTTP retornam `PaymentApiError` com status, código da API e
`Retry-After` quando disponível. O SDK não repete operações automaticamente.
Ao reenviar a mesma criação de cobrança, link ou reembolso após uma falha,
reutilize a chave de idempotência e o mesmo corpo da primeira tentativa.

Use `sdk.disputes.open(chargeId)` para simular uma contestação de uma cobrança
sandbox elegível. A chave precisa do escopo `disputes:write`. Se a cobrança já
tiver uma contestação, a operação retorna a existente.
Use `sdk.disputes.list({ limit, offset })` com o escopo `read` para consultar
contestações. Com `disputes:write`, use
`sdk.disputes.submitEvidence(dispute.id, { evidence: 'Comprovante de entrega' })`
e `sdk.disputes.resolve(dispute.id, { outcome: 'won' })` para praticar o fluxo
no sandbox. Use o ID da contestação, não o da cobrança, nessas duas operações.

Use o cabeçalho `X-Payment-Signature` e o corpo original, sem reformatar o JSON. A janela padrão é de cinco minutos (passado ou futuro); deduplique os eventos no seu próprio armazenamento. A verificação não substitui essa deduplicação.

Os tipos de entrada e saída são gerados da especificação em `backend/openapi.ts`. Para atualizar, rode `node scripts/generate-sdk.mjs`; o CI confere a atualização com `npm run sdk:check` e roda os testes via `npm test`.
