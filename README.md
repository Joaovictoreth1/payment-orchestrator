# Payment Orchestrator

MVP de pagamentos **somente para testes**. Cada lojista tem conta, chaves de API, cobranças, links de pagamento e webhooks próprios. O sandbox local simula Pix pago, cartão aprovado ou recusa, sem movimentar dinheiro nem solicitar dados de cartão.

## Rodar com Docker

Pré-requisitos: Docker com Compose e OpenSSL. Gere os dois valores abaixo para seu ambiente local; não os publique.

```sh
export POSTGRES_PASSWORD="$(openssl rand -hex 32)"
export WEBHOOK_ENCRYPTION_KEY="$(openssl rand -hex 32)"
docker compose up -d --build --wait
curl --fail http://127.0.0.1:3000/health
```

Abra <http://127.0.0.1:3000/> para ver a página pública e <http://127.0.0.1:3000/app> para acessar o painel. Crie uma conta com senha de pelo menos 12 caracteres, gere uma chave `sk_test_` e copie-a na criação. Links antigos do painel com `?screen=…` e convites com `#invite=…` continuam funcionando. Os endereços de checkout não mudaram. Para reiniciar o ambiente preservando dados e segredos, configure os valores gerados em um arquivo local `.env` (veja `.env.example`); não troque a chave de criptografia do volume existente. `docker compose down` para os serviços sem apagar os dados; `docker compose down -v` apaga o volume.

Sem Docker, use Node.js 24 e PostgreSQL 17: configure `DATABASE_URL` e `WEBHOOK_ENCRYPTION_KEY` no ambiente ou em `.env`, depois rode `npm ci && npm run build && npm start`. A aplicação aplica as migrações ao iniciar.

A migração 1058 cria um índice parcial para o worker de conciliação. A criação é transacional e bloqueia escritas em `charges` enquanto constrói o índice; em bases grandes, programe a atualização para uma janela de manutenção.

Antes da migração 1059, desligue as instâncias antigas do worker. Após a atualização, e-mails antes retidos por resultado incerto podem voltar à fila se ainda tiverem tentativas disponíveis e não tiverem expirado.

Use `GET /live` para monitorar o processo sem consultar o banco. `GET /health` continua sendo a verificação de prontidão do contêiner: retorna `200` se o PostgreSQL estiver acessível ou `503` caso contrário.

| Variável | Finalidade |
|---|---|
| `DATABASE_URL` | URL PostgreSQL para Node nativo; Compose monta a sua internamente. |
| `POSTGRES_PASSWORD` | Senha do banco local no Compose. Use hexadecimal para que seja válida na URL. |
| `WEBHOOK_ENCRYPTION_KEY` | Chave de 32 bytes em hexadecimal para criptografar segredos de webhook, TOTP e mensagens na fila. |
| `HOST`, `PORT` | Bind nativo (`127.0.0.1:3000` por padrão); Compose só publica na interface loopback do host. |
| `PUBLIC_BASE_URL` | Origem para checkout, cookies e verificação de origem do painel. Ajuste ao alterar a porta no Compose. Aceita HTTP somente no loopback. |
| `MERCADO_PAGO_ACCESS_TOKEN`, `MERCADO_PAGO_WEBHOOK_SECRET` | Opcionais, devem ser configurados juntos. O adaptador exige token de teste prefixado com `TEST-` e origem pública HTTPS. |
| `TEST_DATABASE_URL` | PostgreSQL descartável para testes de integração. Não aponte para um banco com dados reais. |
| `SMTP_URL`, `SMTP_FROM` | Transporte e remetente. Use `smtps://` ou `smtp://` com STARTTLS fora do Mailpit local. |
| `SANDBOX_RECEIPTS_PER_ACCOUNT`, `SANDBOX_RECEIPTS_PER_RECIPIENT` | Limites de comprovantes sandbox enfileirados em 24 horas: 30 por conta de lojista e 3 por endereço, somando todos os lojistas. Aceitam inteiros positivos; mantenha a mesma configuração nas réplicas. |
| `MAILPIT_PORT` | Porta da caixa de entrada local (padrão: 8025); publicada apenas no loopback. |
| `METRICS_TOKEN` | Token Bearer para `/metrics`; gere com `openssl rand -hex 32`. Sem token, a rota fica indisponível. |
| `TRUST_PROXY` | Lista opcional de CIDRs dos proxies de confiança. Vazio mantém o limite por IP da conexão. Para permitir apenas um proxy IPv4, use seu endereço com `/32` ou o endereço IPv4 mapeado em IPv6 com `/128`. |
| `RATE_LIMIT_STORE` | `memory` (padrão) ou `postgres` para compartilhar os limites entre réplicas. |

## Autenticação em dois fatores

Em **Configurações → Autenticação em dois fatores**, digite a senha atual, importe a URI ou informe a chave no autenticador e confirme com um código de seis dígitos. Guarde os dez códigos de recuperação exibidos uma única vez. Cada código de recuperação tem uso único e é armazenado como hash; a chave TOTP fica criptografada no banco. O login exige senha e código; desativar exige senha e um código novo do autenticador (não um código de recuperação). A ativação encerra as demais sessões da conta. Não há fluxo automático de recuperação caso você perca o autenticador e todos os códigos.

## E-mail e observabilidade

- Falhas inesperadas do worker são registradas como JSON, por exemplo `{"event":"worker_routine_failed","routine":"charge_reconciliation"}`. Filtre por `event` e agrupe por `routine`; o evento não inclui mensagens de exceção, credenciais ou dados de clientes. Identificadores: `webhook_delivery`, `charge_reconciliation`, `refund_reconciliation`, `subscription_billing`, `subscription_retry`, `scheduled_payout`, `boleto_expiration`, `rate_limit_cleanup`, `receipt_quota_cleanup`, `scheduled_report` e `email_delivery`. Os saques continuam sendo tentados para os demais lojistas se um falhar. O indicador de ciclo bem-sucedido só avança se todas as rotinas do ciclo principal concluírem sem falha; a entrega de webhooks e o SMTP têm ciclos independentes, com no máximo uma execução de cada ciclo em andamento por processo. No desligamento, o worker aguarda as três execuções em andamento.

- Os limites de comprovantes sandbox usam uma janela móvel de 24 horas e contam novos e-mails enfileirados, não retentativas de entrega. Ao atingir qualquer limite, a cobrança continua aprovada e o comprovante não é enfileirado. O evento de auditoria `receipt.quota_skipped` registra o ID da cobrança, sem o endereço do destinatário. Mensagens já enfileiradas antes da atualização não entram na contagem.

- O Compose usa Mailpit por padrão; consulte as mensagens de teste em <http://127.0.0.1:8025/>. Em Node nativo, sem configuração SMTP, os e-mails ficam na fila; para obter o mesmo comportamento no Compose, defina **ambas** as variáveis SMTP como vazias. Os convites continuam compartilháveis pelo link gerado no painel.
- A aprovação de um pagamento gera comprovante de teste se houver e-mail do pagador ou do cliente vinculado. Convites e comprovantes são gravados na mesma transação da operação. Em 24 horas, cada conta pode criar até 10 convites e cada endereço pode receber até 3 e-mails de convite, somando todos os lojistas. Depois do limite de e-mails, o link ainda pode ser criado e compartilhado manualmente. Uma resposta SMTP 4xx ou um resultado incerto gera nova tentativa automática, com espera exponencial, até oito tentativas no total e respeitando a validade da mensagem. Se o processo cair antes de registrar o resultado, a mensagem volta à fila após a reserva de dois minutos mais o atraso de retentativa. Respostas SMTP 5xx são definitivas. Cada tentativa mantém o mesmo `Message-ID`: um destinatário controlado pela integração pode usar esse identificador para deduplicar, mas o SMTP não garante que servidores ou caixas postais o façam.
- `GET /metrics` exige `Authorization: Bearer <token>`. Expõe contagem por status HTTP, histograma de duração e segundos desde o último ciclo bem-sucedido do worker. Os contadores de transições de cobrança e resultados registrados de tentativas de webhook são persistentes; uma tentativa interrompida sem resultado gravado consome o limite, mas não incrementa o contador. Ao coletar múltiplas réplicas, não some as cópias desses contadores globais; as métricas HTTP e de worker são por processo.
- As respostas trazem `X-Request-Id`, usado nos logs JSON. Os logs de requisição não incluem IP, URL, corpo, cabeçalhos do cliente nem credenciais. Em uma origem pública HTTPS, o servidor inclui HSTS; o proxy deve terminar TLS nessa configuração.
- Limites por minuto: 15 requisições de autenticação/2FA por IP, 240 requisições públicas e de API por IP (antes da autenticação da chave), 30 requisições do portal por IP e 120 chamadas por chave válida da API. Uma resposta `429` inclui `Retry-After` e informações de limite. Em memória, os contadores são por processo e novas chaves podem dividir contadores após 20 mil chaves na mesma janela. Com `RATE_LIMIT_STORE=postgres`, réplicas no mesmo banco compartilham contadores em janelas fixas pelo relógio do banco; requisições limitadas consultam o banco e não passam se ele estiver indisponível. Use proteção adicional na borda contra tráfego volumoso. Por padrão o IP da conexão direta é usado. Com `TRUST_PROXY`, o servidor lê `X-Forwarded-For` da direita para a esquerda até o primeiro endereço não confiável. Inclua apenas redes dedicadas aos seus proxies, garanta que o proxy de borda defina ou acrescente o IP real e bloqueie acesso direto à origem.

## API v1

Para consumir a API a partir de Node.js, veja o [SDK TypeScript](sdk/README.md).

### Saldo e saques sandbox

`GET /api/v1/balance` retorna centavos disponíveis e pendentes como strings inteiras; `GET /api/v1/balance-entries` lista o extrato paginado. Cada lançamento tem uma contrapartida de mesmo valor e sinal oposto. Capturas, tarifas e reembolsos aprovados são lançados na própria transação da cobrança. Cobranças do provedor integrado não entram no saldo sandbox.

Extrato (`/api/v1/balance-entries`) e contestações (`/api/v1/disputes`) retornam `next_cursor`. Envie o valor em `after` na página seguinte com o mesmo lojista e endpoint; `null` indica o fim. `offset` e `next_offset` continuam disponíveis para clientes legados; ao usar `after`, `next_offset` é `null`. Combinar `offset` e `after`, adulterar o cursor ou reutilizá-lo em outro lojista ou endpoint retorna `400`. No SDK, use `client.balanceEntries.list({ after })` ou `client.disputes.list({ after })`; o painel também usa cursores nessas listas.

`POST /api/v1/payouts` simula um saque imediato do saldo disponível, exige `Idempotency-Key` e escopo `payouts:write`, e emite `payout.created`. Não há conta bancária nem movimentação real. `SANDBOX_FEE_BPS` (padrão 0, arredondado para baixo ao centavo) e `SANDBOX_SETTLEMENT_SECONDS` (padrão 86400) valem para novas capturas; configure os mesmos valores em todas as réplicas. Cobranças e reembolsos sandbox anteriores são importados como já liquidados e sem tarifa. Reembolsos seguem a liquidação da captura original, mas não devolvem a tarifa. Um reembolso posterior a um saque pode deixar o saldo negativo, o que impede novos saques até o saldo se recompor.

No painel, **Saldo e extrato** permite simular um saque e exportar os mil lançamentos mais recentes em CSV. Para habilitar saques automáticos de teste, informe os UUIDs dos lojistas em `SANDBOX_DAILY_PAYOUT_MERCHANTS`, separados por vírgulas (desativado por padrão). O worker verifica a lista a cada minuto e realiza no máximo um saque por lojista por dia UTC, quando houver saldo disponível, limitado a R$ 1.000.000,00. Usa o mesmo extrato e evento de webhook do saque manual.

Em **Saldo e extrato → Relatórios por e-mail**, proprietários e administradores podem habilitar um resumo semanal (segunda-feira) ou mensal, à meia-noite UTC. O e-mail contém totais do extrato por tipo e receita líquida de reembolsos por método do período calendário encerrado, sem dados de pagadores. O destinatário é o e-mail do cadastro do lojista. O outbox recebe no máximo um relatório por lojista, frequência e período; após indisponibilidade o worker retoma períodos atrasados. É desativado por padrão e depende da configuração SMTP para entrega.

### Contestações, faturas e marca

- Nos detalhes de uma cobrança sandbox aprovada ou parcialmente reembolsada, **Simular contestação** debita o valor ainda não reembolsado. Equivalente na API: `POST /api/v1/charges/{id}/disputes`. Em **Contestações**, envie evidência textual em até sete dias e simule vitória ou perda. A vitória devolve o débito; a perda o mantém. Não é possível reembolsar enquanto a contestação está aberta ou depois de perdê-la. As operações de escrita exigem `disputes:write`; os eventos `dispute.opened`, `dispute.evidence_submitted`, `dispute.won` e `dispute.lost` aparecem na linha do tempo e nos webhooks. Nenhuma contestação é enviada a um provedor.
- Cada pagamento aprovado, inclusive de assinatura, gera uma fatura de teste numerada por lojista. Baixe-a nos detalhes da cobrança ou por `GET /api/v1/invoices/{id}` usando o ID da cobrança. Quando há endereço para comprovante, o e-mail inclui um link assinado válido por 30 dias. A fatura não tem valor fiscal.
- Em **Marca do checkout**, o proprietário configura nome, cor e logotipo HTTPS do checkout e do portal. O texto usa a cor preta ou branca que oferece maior contraste. O navegador busca o logotipo sem enviar o endereço da página como referência; o servidor não baixa imagens externas.

### Regras de risco no sandbox

Em **Risco**, administradores e proprietários podem bloquear ou enviar para análise por valor mínimo, domínio exato do e-mail ou frequência por e-mail, IP ou cliente. Nas cobranças e links criados pelo painel ou API, um bloqueio tem prioridade sobre a análise. A frequência conta tentativas anteriores de novas operações, inclusive recusadas; reenvios idempotentes não contam. Para o e-mail, usa-se o pagador quando disponível ou o e-mail do cliente associado. Tentativas sem o dado da regra não correspondem à condição. Se sua integração aceita cobranças sem pagador ou cliente identificado, use também uma regra por IP para contar essas tentativas por endereço.

As operações em `requires_review` não são enviadas ao provedor até um administrador ou proprietário aprovar a análise nos detalhes da operação. Bloqueios, análise e decisões emitem eventos `charge.risk_blocked`, `charge.requires_review`, `charge.review_approved` ou `charge.review_declined` nos webhooks e aparecem na auditoria. Chaves de API não podem editar regras nem decidir análises.

As cobranças automáticas de assinatura e as novas cobranças de retentativa passam pelas mesmas regras, sem sinal de IP do pagador. Um bloqueio conta como recusa. Durante a análise não há checkout e os workers não substituem a cobrança nem executam retentativas. Aprovar libera o checkout (ou paga um período de valor zero); recusar retoma as retentativas. No cancelamento ao fim do período, uma cobrança ainda em análise é encerrada sem pagamento.

### Repasses sandbox

Cadastre subcontas em **Recebedores** ou em `POST /api/v1/recipients` (escopo `recipients:write`). `GET /api/v1/recipients` mostra os saldos com o escopo `read`. Em uma cobrança sandbox, envie até 20 entradas em `splits`, cada uma com `recipient_id`, `kind` e `value`: `fixed` em centavos e `percent` em pontos-base do líquido após a tarifa. A soma não pode exceder o líquido e as subcontas devem pertencer ao mesmo lojista. A tarifa de cobranças com repasse é fixada na criação da cobrança.

Para paginar recebedores, comece com `GET /api/v1/recipients?limit=25`. Envie o `next_cursor` retornado como `after` na próxima página, até que seja nulo. O cursor é opaco e específico do lojista; se for rejeitado (HTTP 400), reinicie pela primeira página. A ordem é da criação mais recente para a mais antiga, com desempate pelo ID. A paginação existente com `offset` e `next_offset` continua disponível; não combine `offset` com `after`. Nas páginas por cursor, `next_offset` é nulo.

Os valores são creditados na mesma data de liquidação da captura. Reembolsos estornam a fração acumulada de cada repasse (arredondada para baixo); uma contestação retira o restante e uma vitória o devolve. A diferença de arredondamento fica com o lojista e cada repasse tem uma contrapartida no extrato. Subcontas não recebem saques nem transferências reais.

### Métodos de pagamento sandbox

- **Boleto:** use `method: "BOLETO"` com `provider: "sandbox"`. Envie `boleto_due_days` entre 1 e 30 (padrão 3) para definir a data em UTC. A linha digitável e o código de barras seguem o formato e dígitos verificadores FEBRABAN, mas usam um banco fictício (`000`). O checkout permite simular pagamento até o fim da data de vencimento UTC; o worker emite `charge.expired` para boletos não pagos após esse prazo, e um POST tardio não pode aprová-los.
- **Pix:** uma cobrança sandbox pendente devolve `pix_code` e exibe o BR Code copia e cola e QR no checkout. O código segue a estrutura EMV e usa CRC-16/CCITT-FALSE, com chave fictícia em `example.test`. Não escaneie os códigos sandbox em aplicativos bancários.

### Receita e idioma

A tela **Receita** e `GET /api/v1/revenue` (escopo `read`) mostram assinaturas ativas, receita recorrente mensal projetada e cancelamentos dos últimos 30 dias. A projeção inclui assinaturas ativas e em atraso, mas não canceladas; não representa dinheiro recebido. Ela considera o próximo desconto vigente e divide planos anuais por 12. A taxa de cancelamento usa a quantidade de assinaturas ainda não canceladas no início da janela; cancelamentos anteriores à migração, sem data conhecida, não entram no histórico. O gráfico usa lançamentos sandbox: capturas menos reembolsos pela data UTC do lançamento, sem descontar tarifas, repasses ou contestações.

O seletor Português/English guarda a escolha para o painel, checkout e portal. Sem escolha salva, o servidor usa `Accept-Language` e volta ao português quando não há idioma compatível. O painel traduz as telas operacionais e mensagens de validação. Na API pública, `Accept-Language` seleciona o idioma das mensagens de erro (inglês por padrão); os códigos continuam estáveis. Identificadores técnicos, dados do lojista e o documento OpenAPI não são traduzidos.

Use **Buscar no painel** ou **Ctrl+K** (⌘K no Mac) para navegar e buscar clientes por nome, e-mail ou UUID, e cobranças e links pelo UUID ou pela chave de idempotência completa. Os resultados são limitados ao lojista selecionado e a busca não retorna credenciais de checkout.

Chaves existentes mantêm acesso completo. No painel, selecione `read` para consultas gerais, `charges:write` para cobranças e links, `refunds:write` para reembolsos, `customers:write` para cadastro de clientes, `billing:write` para planos, assinaturas e cupons ou `webhooks:read` para listar endpoints em `GET /api/v1/webhook-endpoints` sem expor segredos. Os escopos são independentes; operações de escrita não concedem leitura. Uma chave sem o escopo necessário recebe `403 insufficient_scope`; uma chave expirada não autentica. Configurar endpoints e reenviar entregas continua sendo exclusivo do painel.

### Cupons, retentativas e portal

- Em **Cupons** ou `/api/v1/coupons`, cadastre descontos percentuais inteiros ou fixos em centavos. `periods: 1` vale para um período; `null` vale para todos. O cadastro aceita limite de resgates e expiração. Passe `coupon_code` ao criar a assinatura; editar ou arquivar o cupom não altera os descontos já concedidos. O desconto percentual é arredondado para baixo no centavo; um período gratuito não abre checkout.
- Depois de uma recusa no checkout de assinatura, o worker notifica o cliente e agenda três retentativas sandbox (normalmente nos dias 1, 3 e 5, com pelo menos dois dias entre tentativas efetivas). O mesmo período e desconto são mantidos. Uma aprovação encerra as retentativas; se ainda estiver em atraso dois dias após a última tentativa, a assinatura é cancelada como não paga. Webhooks incluem `subscription.past_due`, `subscription.retry`, `subscription.active`, `subscription.unpaid` e `subscription.canceled`. Não há débito automático.
- Em **Clientes → Ver histórico**, proprietários e administradores podem gerar, listar e revogar links assinados, válidos por uma hora. O portal pagina cobranças e assinaturas separadamente, com dez itens por página, e permite agendar cancelamento. Os links **Anterior** e **Próxima** usam cursores vinculados ao lojista, cliente e lista; os parâmetros legados `charges_page` e `subscriptions_page` ainda funcionam, mas não podem ser combinados com um cursor da mesma lista. A navegação e o cancelamento preservam a posição da outra lista. O link é uma credencial de acesso: compartilhe em privado e exclua a rota `/portal/` de logs de acesso do proxy. Na atualização, gere novos links para substituir os links anteriores sem suporte a revogação.

```sh
BASE_URL=http://127.0.0.1:3000
read -rs API_KEY # Bash: cole a chave de teste gerada no painel
curl --fail-with-body "$BASE_URL/api/v1/charges" \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: exemplo-pix-1' \
  -d '{"amount_cents":2590,"method":"PIX"}'

curl --fail-with-body "$BASE_URL/api/v1/payment-links" \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: exemplo-cartao-1' \
  -d '{"amount_cents":2590,"method":"CARD","provider":"sandbox"}'

curl --fail-with-body "$BASE_URL/api/v1/charges?limit=10&offset=0" \
  -H "Authorization: Bearer $API_KEY"
```

As coleções `charges` e `payment-links` também oferecem `GET /api/v1/<coleção>/<id>`. Os valores são em centavos de BRL. Abra o `checkout_url` para simular o pagamento. Cada link corresponde a uma cobrança, não a uma página reutilizável. Listagens retornam `items` e `next_offset` (ou `null`). O primeiro POST válido retorna `201`; repetir a mesma operação com a mesma chave retorna o registro existente com `200`; reutilizar a chave com outra operação ou valores retorna `409`.

Links sandbox são assinados e permitem simular o pagamento sem login: compartilhe-os somente com o pagador. Chaves com escopos sem `charges:write` recebem `checkout_url: null`. Links antigos compostos só pelo ID não funcionam mais; consulte novamente a cobrança ou o link com uma chave autorizada ou pelo painel.

### Clientes e reembolsos

| Endpoint | Uso |
|---|---|
| `POST /api/v1/customers` | Cadastro com `name`, `email` e `document` opcional. |
| `GET /api/v1/customers` | Lista paginada de clientes do lojista. |
| `GET /api/v1/customers/:id` | Cadastro, total de operações, valores brutos pagos e reembolsados (centavos em strings) e histórico paginado de cobranças e links. |
| `POST /api/v1/charges/:id/refunds` | Reembolso total ou parcial de pagamento aprovado. Requer `Idempotency-Key`. |

Ao criar uma cobrança ou link, envie `customer_id` para associar um cliente do mesmo lojista. A associação não substitui o `payer_email` exigido pelo Pix do Mercado Pago. No painel, abra **Clientes** para consultar o histórico ou cadastre um cliente e selecione-o ao criar uma operação.

```sh
curl --fail-with-body "$BASE_URL/api/v1/charges/$CHARGE_ID/refunds" \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: reembolso-42' \
  -d '{"amount_cents":500}'
```

Envie `{}` para reembolsar todo o saldo disponível. Reembolsos aprovados mudam o status da cobrança para `partially_refunded` ou `refunded` e emitem `charge.refunded`. Reembolsos que excedam o saldo disponível ou tentativas sobre cobranças não aprovadas retornam `409`. O mesmo pedido com a mesma chave retorna o reembolso já registrado. A resposta inclui o status do reembolso: `approved`, `failed` ou `pending`. Se o Mercado Pago não confirmar o resultado, a API retorna `202` com `pending` e reserva o valor. O worker consulta o reembolso no Mercado Pago; se ainda não recebeu o ID do provedor, repete a solicitação com a mesma chave de idempotência. Um resultado confirmado atualiza a cobrança ou libera a reserva se o reembolso for recusado. Reenvie o pedido original com a mesma chave da API para consultar o estado; não use uma chave nova para a mesma operação. O painel permite iniciar o reembolso e consultar os 100 eventos mais recentes nos detalhes da cobrança.

Se um reembolso sandbox ficar pendente após uma interrupção, o worker retoma a reserva após o intervalo inicial de um minuto. O lançamento no extrato e o evento `charge.refunded` são registrados uma única vez.

### Reenvio de webhook e início rápido

Na tela **Entregas**, **Reenviar** agenda uma nova entrega para um endpoint ativo, sem alterar a original. O evento mantém o ID e o corpo e recebe uma nova assinatura no envio. A rota `POST /dashboard/v1/webhook-deliveries/:id/resend` exige sessão do painel (não aceita chave de API) e permite até 10 novos reenvios por minuto por lojista. Se já houver um reenvio pendente para o mesmo evento e endpoint, a rota retorna esse reenvio com `200` em vez de criar outro com `201`.

Em **Comece aqui**, copie exemplos de criação de cobrança com curl, Node.js e Python e de verificação de HMAC sobre o corpo bruto. Os exemplos usam `sk_test_...`, nunca uma chave real.

### Planos e assinaturas

| Endpoint | Uso |
|---|---|
| `POST /api/v1/plans` | Cria um plano com `name`, `amount_cents`, `interval` (`month` ou `year`) e `trial_days` opcional (0–365). |
| `GET /api/v1/plans` / `GET /api/v1/plans/:id` | Lista ou consulta planos. |
| `POST /api/v1/subscriptions` | Cria uma assinatura com `plan_id` e `customer_id` do mesmo lojista. |
| `GET /api/v1/subscriptions` / `GET /api/v1/subscriptions/:id` | Consulta assinaturas, próxima data e ID da cobrança do período atual. |
| `POST /api/v1/subscriptions/:id/cancel` | Agenda cancelamento ao fim do período ou da avaliação; não requer corpo. Períodos já iniciados continuam elegíveis para faturamento mesmo se o worker estiver atrasado. Sem avaliação, o primeiro período é sempre faturado. |
| `GET /api/v1/openapi.json` | Retorna a especificação OpenAPI 3.1 sem autenticação. A tela **Documentação da API** exibe o mesmo documento. |

O worker gera uma cobrança Pix no sandbox no início de cada período, após a avaliação quando configurada. Use `GET /api/v1/charges/:id` para obter o checkout hospedado e simular o pagamento. Não há débito automático ou cartão armazenado. Se a cobrança do período atual for recusada, ou ficar em aberto até o próximo período, a assinatura passa de `active` para `past_due`; pagar a cobrança atual reativa a assinatura. O cancelamento programado impede novas cobranças a partir do próximo vencimento e muda o estado para `canceled`. Cada período, cobrança e avanço do calendário são registrados na mesma transação, com unicidade por assinatura e número do período. As datas mensais e anuais usam o calendário UTC ancorado no primeiro vencimento.

Eventos disponíveis: `subscription.created`, `subscription.billed`, `subscription.past_due`, `subscription.active`, `subscription.cancel_scheduled` e `subscription.canceled`. O evento de faturamento inclui a cobrança gerada.

## Equipes e auditoria

- **Proprietário:** tem as permissões de administrador e pode convidar, alterar funções e remover membros. Sempre deve restar pelo menos um proprietário.
- **Administrador:** gerencia cobranças, reembolsos, clientes, planos, assinaturas, chaves e webhooks e pode consultar a auditoria.
- **Leitor:** consulta dados no painel, sem acesso à auditoria nem a operações de escrita do lojista.

Em **Equipe**, gere um link para o e-mail do convidado e compartilhe-o por um canal privado. Ele aparece uma vez, expira em 24 horas e pode ser usado uma vez. O convidado pode criar sua conta ou aceitar com a conta existente desse e-mail. Quem criou a conta por convite pode usar o cadastro com o mesmo e-mail e senha para abrir seu próprio lojista, sem perder os acessos existentes. O seletor **Lojista** alterna entre os espaços da conta. Se você trocar de lojista em outra aba, recarregue a página: o painel rejeita novas consultas com o contexto antigo em vez de exibir dados do novo lojista sob o anterior. As migrações preservam as credenciais e sessões existentes e atribuem a cada conta anterior a função de proprietário do respectivo lojista.

Em **Auditoria**, filtre por ação e/ou UUID do ator. O registro inclui ator (usuário ou chave de API), IP da conexão, data e alvo. São registradas alterações efetivas de equipe, chaves e webhooks, novas solicitações de reembolso, novos reenvios e geração de links do portal. Não são armazenados segredos no histórico. Em ambientes com proxy, a auditoria registra o IP da conexão direta, mesmo quando o limitador usa `TRUST_PROXY`. As assinaturas só geram cobranças sandbox e não fazem cobrança recorrente real.

## Arquitetura

- **React + esbuild:** painel de mesma origem com cadastro, login, métricas, criação e consulta de cobranças e links, chaves, endpoints e histórico de entregas.
- **Node.js + TypeScript:** API HTTP com chave Bearer e API do painel com cookie de sessão. Senhas usam scrypt com salt; sessões e chaves de API ficam armazenadas como hashes. As consultas autenticadas são escopadas pelo ID do lojista.
- **PostgreSQL:** migrações versionadas, cobranças e idempotência persistente. A cobrança e a primeira notificação são gravadas antes de chamar o provedor; a transação protege chaves idempotentes concorrentes.
- **Provedores:** sandbox local e Mercado Pago opcional. Para Mercado Pago use `provider: "mercado_pago"`; Pix exige `payer_email` de teste e usa Payments API, e cartão usa Checkout Pro hospedado. No Mercado Pago configure notificações de pagamentos para `/webhooks/mercado-pago` na sua origem HTTPS. A API verifica a assinatura e consulta o pagamento no provedor antes de atualizar a cobrança. Um timeout deixa o status `unknown`; o worker consulta o mesmo provedor pela referência externa, sem reenviar a cobrança a outro provedor.
- **Webhooks do lojista:** o worker envia `charge.created`, `charge.updated` e `charge.refunded` a destinos HTTPS públicos. O header `X-Payment-Signature: t=<segundos Unix>,v1=<hex>` contém HMAC-SHA256 de `timestamp.corpo_bruto`. Depois de verificar o timestamp e a assinatura, confirme que `Idempotency-Key` corresponde ao campo `id` no corpo assinado. Guarde esse ID sob uma restrição única no escopo da integração, na mesma transação que aplica os efeitos do evento, e devolva 2xx para duplicatas. Reenvios manuais também mantêm a chave. Pode haver duplicatas e não há garantia de ordem.
- O worker confirma a reserva antes de iniciar o HTTP; não mantém uma transação aberta durante a rede. Falhas e respostas não-2xx são reagendadas com atraso de 15 segundos, dobrando a cada tentativa. Se o processo cair antes de gravar o resultado, a mesma notificação pode voltar após a reserva de 30 segundos mais o atraso. O máximo é de seis tentativas por entrega, inclusive se o resultado da última for incerto.

## Segurança e limites

Não envie PAN, CVV, dados reais ou credenciais de produção. O checkout local é acessível a quem possui a URL, apenas para simulação. O app usa verificações de origem no painel, resolução de DNS com validação de IP para entrega de webhooks e não segue redirecionamentos de webhook. Preserve a chave de criptografia do ambiente e os segredos de cada endpoint fora do Git.

Este MVP não é indicado para produção: ainda não tem onboarding de contas Mercado Pago por lojista (a configuração de teste é do ambiente), recuperação de senha nem políticas de retenção e operação de filas. Após um timeout, o checkout de cartão pode ficar `unknown` se nenhuma transação tiver sido registrada; não crie outra cobrança só para destravar o status. Use dados fictícios nos cadastros de clientes. Os testes do adaptador usam HTTP simulado, sem certificar a integração com uma conta externa.

## Verificação

Na raiz do repositório, use Node.js 24 e instale as versões do lockfile:

```sh
npm ci
npm audit --audit-level=low
npm run lint
npm run typecheck
npm run sdk:check
npm test
npm run build
```

Sem `TEST_DATABASE_URL`, rodam os testes unitários e a integração é ignorada.
Para executar a integração, exporte `TEST_DATABASE_URL` com a URL de um banco
PostgreSQL 17 descartável e rode `npm test` novamente. Não use o banco do
painel nem um banco com dados que precise preservar.

Com Docker, suba um banco descartável que aceite conexões apenas na máquina local:

```sh
name=$(docker run --rm -d -e POSTGRES_PASSWORD=local_test \
  -p 127.0.0.1::5432 postgres:17-alpine)
# Aguarde este comando informar "accepting connections":
docker exec "$name" pg_isready -h 127.0.0.1 -U postgres
port=$(docker port "$name" 5432/tcp | cut -d: -f2)
TEST_DATABASE_URL="postgres://postgres:local_test@127.0.0.1:$port/postgres" npm test
docker stop "$name"
```

Para executar só os testes do SDK, sem banco de dados, rode
`node --test tests/sdk.test.ts` com Node.js 24.

Com o app local em execução, instale o Chromium com
`npx playwright install chromium` e rode `npm run test:e2e`. Se o servidor
não estiver na porta 3000, defina `E2E_BASE_URL` com a origem correta.
A suíte cria contas descartáveis no sandbox.
