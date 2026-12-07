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
| `MAILPIT_PORT` | Porta da caixa de entrada local (padrão: 8025); publicada apenas no loopback. |
| `METRICS_TOKEN` | Token Bearer para `/metrics`; gere com `openssl rand -hex 32`. Sem token, a rota fica indisponível. |
| `TRUST_PROXY` | Lista opcional de CIDRs dos proxies de confiança. Vazio mantém o limite por IP da conexão. |
| `RATE_LIMIT_STORE` | `memory` (padrão) ou `postgres` para compartilhar os limites entre réplicas. |

## Autenticação em dois fatores

Em **Configurações → Autenticação em dois fatores**, digite a senha atual, importe a URI ou informe a chave no autenticador e confirme com um código de seis dígitos. Guarde os dez códigos de recuperação exibidos uma única vez. Cada código de recuperação tem uso único e é armazenado como hash; a chave TOTP fica criptografada no banco. O login exige senha e código; desativar exige senha e um código novo do autenticador (não um código de recuperação). A ativação encerra as demais sessões da conta. Não há fluxo automático de recuperação caso você perca o autenticador e todos os códigos.

## E-mail e observabilidade

- O Compose usa Mailpit por padrão; consulte as mensagens de teste em <http://127.0.0.1:8025/>. Em Node nativo, sem configuração SMTP, os e-mails ficam na fila; para obter o mesmo comportamento no Compose, defina **ambas** as variáveis SMTP como vazias. Os convites continuam compartilháveis pelo link gerado no painel.
- A aprovação de um pagamento gera comprovante de teste se houver e-mail do pagador ou do cliente vinculado. Convites e comprovantes são gravados na mesma transação da operação. Em 24 horas, cada conta pode criar até 10 convites e cada endereço pode receber até 3 e-mails de convite, somando todos os lojistas. Depois do limite de e-mails, o link ainda pode ser criado e compartilhado manualmente. O worker persiste `sending_at` antes de falar com o SMTP e mantém o mesmo `Message-ID` em cada tentativa. Respostas SMTP 4xx geram até oito tentativas com espera exponencial. Se o resultado for incerto, a mensagem fica retida para conferência; verifique os registros do SMTP pelo `Message-ID` antes de reenfileirar. Uma queda antes do envio efetivo pode deixar uma mensagem sem entrega; liberar manualmente uma mensagem já aceita pode duplicá-la. Não há garantia de deduplicação no destinatário.
- `GET /metrics` exige `Authorization: Bearer <token>`. Expõe contagem por status HTTP, histograma de duração e segundos desde o último ciclo bem-sucedido do worker. Os contadores de transições de cobrança e tentativas de webhooks são persistentes e começam na instalação da migração. Ao coletar múltiplas réplicas, não some as cópias desses contadores globais; as métricas HTTP e de worker são por processo.
- As respostas trazem `X-Request-Id`, usado nos logs JSON. Os logs de requisição não incluem IP, URL, corpo, cabeçalhos do cliente nem credenciais. Em uma origem pública HTTPS, o servidor inclui HSTS; o proxy deve terminar TLS nessa configuração.
- Limites por minuto: 15 requisições de autenticação/2FA por IP, 240 requisições públicas e de API por IP (antes da autenticação da chave), 30 requisições do portal por IP e 120 chamadas por chave válida da API. Uma resposta `429` inclui `Retry-After` e informações de limite. Em memória, os contadores são por processo e novas chaves podem dividir contadores após 20 mil chaves na mesma janela. Com `RATE_LIMIT_STORE=postgres`, réplicas no mesmo banco compartilham contadores em janelas fixas pelo relógio do banco; requisições limitadas consultam o banco e não passam se ele estiver indisponível. Use proteção adicional na borda contra tráfego volumoso. Por padrão o IP da conexão direta é usado. Com `TRUST_PROXY`, o servidor lê `X-Forwarded-For` da direita para a esquerda até o primeiro endereço não confiável. Inclua apenas redes dedicadas aos seus proxies, garanta que o proxy de borda defina ou acrescente o IP real e bloqueie acesso direto à origem.

## API v1

Para consumir a API a partir de Node.js, veja o [SDK TypeScript](sdk/README.md).

### Catálogo

Gerencie produtos e preços na área **Catálogo** do painel ou nos recursos
`/api/v1/catalog-products` e `/api/v1/catalog-prices`. A criação usa
`Idempotency-Key`; para chaves com escopo, use `read` para consultas e
`catalog:write` para criar ou arquivar itens. Um preço tem o ID do produto,
`amount_cents` em unidades menores e a moeda `BRL`, `USD` ou `EUR`.
Arquivar preserva o histórico e impede cadastrar novos preços no produto
arquivado. As moedas do catálogo não alteram a moeda das cobranças.

Crie um checkout hospedado via `POST /api/v1/checkout-sessions` com
`Idempotency-Key` e o escopo `charges:write`:

```json
{"method":"CARD","line_items":[{"price_id":"f318bf6f-3a1f-4fb3-b764-e72937642241","quantity":2}]}
```

O carrinho aceita até 20 preços ativos da mesma moeda (BRL, USD ou EUR), sem repetição, e de 1 a 100
unidades por preço. O checkout guarda uma cópia dos itens e o total é calculado
no servidor. Abra a `checkout_url` retornada para simular o pagamento com
cartão ou Pix. Trate essa URL como privada: quem a tiver pode simular o
pagamento. Chaves somente de leitura não recebem a URL.

Na área **Catálogo**, crie um código promocional a partir de um cupom existente.
A API disponibiliza `GET /api/v1/promotion-codes` (`read`),
`POST /api/v1/promotion-codes` e `DELETE /api/v1/promotion-codes/{id}`
(`billing:write`). Para criar, envie `Idempotency-Key` e os campos
`code`, `coupon_id` e `per_customer_limit`. Informe `promotion_code`
e um `customer_id` do mesmo lojista ao criar a sessão de checkout.
O desconto é aplicado ao total com impostos; cupons de valor fixo só se aplicam
a carrinhos BRL. A sessão informa `discount_cents` na moeda do carrinho.
O limite do cupom é compartilhado com assinaturas e outros códigos associados.
Uma sessão pendente reserva o resgate; recusa ou expiração o libera uma única vez.

### Links de pagamento do catálogo

Em **Catálogo**, escolha preços ativos, as quantidades por carrinho e quantos
carrinhos podem ser vendidos. Um link assinado pode ser usado por vários
compradores. Abrir o link não reduz o estoque: continuar para o checkout reserva
um carrinho por 30 minutos. A aprovação consome a reserva; a recusa ou expiração
devolve o carrinho. Arquivar o link bloqueia novas reservas sem invalidar os
checkouts existentes. Arquivar um preço ou produto impede novas compras dele.

A API oferece `GET /api/v1/catalog-payment-links` (`read`),
`POST /api/v1/catalog-payment-links` com `Idempotency-Key`,
e `DELETE /api/v1/catalog-payment-links/{id}` (ambos `charges:write`).
Para criar, envie `name`, `method`, `line_items` e `inventory_limit`
(número de carrinhos). O campo `remaining` exclui reservas e vendas.
Os links avulsos de valor fixo em `/api/v1/payment-links` não mudam.

Pix aceita apenas BRL. Para cartões, o total do carrinho é convertido ao
centavo mais próximo (meios centavos arredondados para cima) usando taxas
fixas de teste: USD 1 = BRL 5,00 e EUR 1 = BRL 5,50. A sessão registra
`brl_cents_per_unit`, `settlement_amount_cents` e `settlement_currency`.
A cobrança e o extrato usam o valor convertido em BRL; reembolsos também são
expressos em BRL. Essas taxas não representam cotações de mercado.

Na ficha do cliente, proprietários e administradores podem salvar, revogar
e cobrar cartões de teste. A API recebe apenas os identificadores fixos
`visa` ou `mastercard` em `POST /api/v1/saved-cards`; não envie PAN,
data de validade ou código de segurança. O ID retornado é um token interno,
vinculado ao cliente e ao lojista. `POST /api/v1/saved-cards/{id}/charges`
simula uma cobrança em BRL sem checkout quando as regras de risco permitem;
cobranças em análise seguem o fluxo de revisão do painel. Ambas as operações
POST exigem `Idempotency-Key`. Revogar um cartão impede novas cobranças,
mas preserva o histórico e as respostas de tentativas anteriores.

Em **Orçamentos e créditos**, emita notas de crédito sandbox e crie
orçamentos em BRL para clientes do lojista. Converter um orçamento gera uma
única cobrança Pix para o valor restante; a fatura PDF é emitida quando o
pagamento for aprovado. Se o crédito cobrir o total, não há pagamento a
simular. As notas mais antigas são aplicadas primeiro; saldos não utilizados
ficam disponíveis para o próximo orçamento convertido do mesmo cliente.
Se o pagamento restante for recusado, inclusive após análise de risco, o
crédito volta ao saldo do cliente; a cobrança recusada permanece no histórico.

### Crédito em cobranças e assinaturas

Envie `apply_credit: true` na criação de uma cobrança Pix ou cartão sandbox
com `customer_id` e sem repasses, ou na criação de uma assinatura sandbox.
A opção também está nos formulários do painel. As notas de crédito mais antigas
do cliente são aplicadas primeiro, após o desconto de cupom na assinatura.
`amount_cents` na resposta da cobrança é o restante a pagar;
`credit_cents` informa quanto foi aplicado. Crédito suficiente quita a fatura
sem débito. Uma recusa libera o crédito reservado, e uma nova tentativa de
assinatura recalcula o crédito disponível sobre o valor original do período.

### Moeda de liquidação sandbox

O proprietário pode escolher BRL, USD ou EUR em **Saldo e extrato**, antes
do primeiro checkout de catálogo ou lançamento no extrato. Contas existentes
usam BRL; a alteração fica bloqueada quando há histórico para não reinterpretar
lançamentos ou alterar valores já exibidos. O saldo, o extrato, seu CSV e os
saques exibem a moeda selecionada. Cobranças, reembolsos e receitas contábeis
continuam em BRL. O câmbio é fixo e simulado: 1 USD = 5 BRL e 1 EUR = 5,50 BRL.
Os lançamentos de cada cobrança convertem o saldo acumulado para evitar
resíduos de arredondamento após estornos.

### Impostos sandbox

Preços do catálogo e orçamentos aceitam `tax_rate: { mode, basis_points }`.
`inclusive` extrai o imposto do valor informado; `exclusive` o acrescenta.
Por exemplo, 1250 pontos-base equivalem a 12,5%. O imposto é arredondado
por linha de carrinho, após multiplicar pela quantidade. O checkout e a
fatura mostram o valor do imposto na moeda original. Créditos de orçamento
são aplicados após o cálculo do imposto. Estes valores não têm efeito fiscal.

### Filtros e rotação de webhooks

Nas configurações do endpoint, proprietários e administradores podem selecionar
tipos exatos, como `charge.created`. Uma lista vazia recebe todos os tipos.
Alterações afetam apenas eventos novos; entregas já enfileiradas podem ser
reenviadas. O SDK permite listar a configuração com `client.webhookEndpoints.list()`.

Durante a rotação (60 a 86.400 segundos), novas tentativas carregam a assinatura
do novo segredo em `X-Payment-Signature` e a assinatura do segredo anterior em
`X-Payment-Previous-Signature`. Use o cabeçalho correspondente ao segredo
configurado no consumidor e valide o corpo bruto com `verifyWebhookSignature`.
Após o prazo, apenas a assinatura nova é enviada. O novo segredo só é exibido
no momento da rotação; não é possível iniciar outra durante a sobreposição.

### Atividade da equipe e uso de chaves

Em **Equipe**, o proprietário pode criar e editar **Funções personalizadas**
e atribuí-las a membros que já aceitaram um convite. Uma função adiciona
permissões ao papel de visualizador, não substitui as regras de proprietário
e administrador. As opções são cadastro de clientes, gerenciamento de
produtos e preços (não de links), criação de planos, ou gerenciamento de
assinaturas. Chaves, reembolsos, saques e configurações não são delegados.
Alterar a função afeta todos os membros que a usam; escolha **Visualizador**
para remover as permissões adicionais de um membro. As alterações são auditadas.

As rotas de gestão `/dashboard/v1/custom-roles` e
`PATCH /dashboard/v1/members/{id}` requerem sessão de proprietário; não
aceitam chaves de API. O OpenAPI documenta as operações e o SDK inclui
o tipo `Schemas['CustomTeamRole']`.

Proprietários e administradores podem consultar convites, mudanças de função
e remoções na aba **Atividade da equipe**. A lista usa o histórico de auditoria
sem expor endereços IP. Na aba **Chaves de API**, cada chave tem um gráfico
dos últimos 30 dias UTC, com contagens de requisições autenticadas e erros
HTTP (status 400 ou superior). As contagens por chave começam após a migração;
requisições antigas não são atribuídas retroativamente.

### Faturas hospedadas sandbox

Um proprietário ou administrador pode criar um link de fatura no detalhe da
cobrança. Na API, use `POST /api/v1/invoices/{id}/hosted` com `billing:write`
(SDK: `client.invoices.host(id)`). O link assinado é válido por 30 dias e deve
ser compartilhado apenas com o cliente. Ele abre uma página em português ou
inglês com um PDF e, enquanto o pagamento estiver pendente, o checkout sandbox.
O PDF autenticado existente continua disponível após a aprovação.

Quando SMTP está configurado, uma fatura hospedada que estiver pendente sete
dias depois da criação entra na fila de e-mail uma única vez, se houver um
e-mail do pagador ou cliente. Boletos vencidos ou pagamentos finalizados não
entram na fila. Nenhum desses fluxos movimenta dinheiro real.

### Saldo e saques sandbox

`GET /api/v1/balance` retorna centavos disponíveis e pendentes como strings inteiras; `GET /api/v1/balance-entries` lista o extrato paginado. Cada lançamento tem uma contrapartida de mesmo valor e sinal oposto. Capturas, tarifas e reembolsos aprovados são lançados na própria transação da cobrança. Cobranças do provedor integrado não entram no saldo sandbox.

`POST /api/v1/payouts` simula um saque imediato do saldo disponível, exige `Idempotency-Key` e escopo `payouts:write`, e emite `payout.created`. Não há movimentação real. `SANDBOX_FEE_BPS` (padrão 0, arredondado para baixo ao centavo) e `SANDBOX_SETTLEMENT_SECONDS` (padrão 86400) valem para novas capturas; configure os mesmos valores em todas as réplicas. Cobranças e reembolsos sandbox anteriores são importados como já liquidados e sem tarifa. Reembolsos seguem a liquidação da captura original, mas não devolvem a tarifa. Um reembolso posterior a um saque pode deixar o saldo negativo, o que impede novos saques até o saldo se recompor.

No painel, **Saldo e extrato** permite simular um saque e exportar os mil lançamentos mais recentes em CSV. O proprietário pode cadastrar contas fictícias (corrente ou poupança, sem número de conta ou credenciais) e selecionar frequência manual, diária ou semanal (segunda-feira), à meia-noite UTC. Saques mantêm o saldo mínimo na moeda de liquidação. Os automáticos retiram apenas o excedente, limitados a 100.000.000 de unidades mínimas por execução. Se não houver excedente, o worker aguarda a próxima data. Uma configuração explícita no painel substitui a lista legada `SANDBOX_DAILY_PAYOUT_MERCHANTS` para aquele lojista, inclusive no modo manual.

As rotas de sessão `/dashboard/v1/sandbox-bank-accounts` e
`/dashboard/v1/sandbox-payout-schedule` são documentadas no OpenAPI; alterações
exigem proprietário e são auditadas. O SDK permite saques manuais com
`client.payouts.create(body, key)`; a resposta inclui o destino marcado em
`bank_account_id`, ou `null` se nenhum estiver configurado.

Em **Saldo e extrato → Relatórios por e-mail**, proprietários e administradores podem habilitar um resumo semanal (segunda-feira) ou mensal, à meia-noite UTC. O e-mail contém totais do extrato por tipo e receita líquida de reembolsos por método do período calendário encerrado, sem dados de pagadores. O destinatário é o e-mail do cadastro do lojista. O outbox recebe no máximo um relatório por lojista, frequência e período; após indisponibilidade o worker retoma períodos atrasados. É desativado por padrão e depende da configuração SMTP para entrega.

### Comparação de indicadores na visão geral

Por padrão, a visão geral compara os últimos 30 dias com os 30 dias
imediatamente anteriores. Selecione datas inicial e final em UTC para
comparar períodos consecutivos do mesmo tamanho (até 366 dias). Os dois
limites são inclusivos e o agrupamento usa a data de criação das cobranças
e dos links, com seus estados atuais. O volume é bruto em BRL e pagamentos
reembolsados ainda contam como aprovados; os gráficos de sete dias não
mudam com o filtro. A rota de painel `GET /dashboard/v1/overview-kpis`
aceita `from` e `to` juntos e o SDK exporta `Schemas['OverviewKpis']`.

### Reembolsos parciais com segunda aprovação

Informe um motivo opcional (`duplicate`, `requested_by_customer`,
`service_issue` ou `other`) na solicitação. A mesma chave de idempotência
deve manter o valor e o motivo originais.

Em **Configurações → Aprovação de reembolsos**, o proprietário pode ativar
um limite em centavos de BRL. Valores estritamente acima desse limite
reservam saldo reembolsável e retornam `202 awaiting_approval` sem acionar
o provedor. Outro proprietário ou administrador aprova ou rejeita nos
detalhes da cobrança. As chaves de API podem solicitar, mas não decidir.
Rejeitar libera a reserva, e a decisão fica na auditoria. Desativar o limite
não aprova solicitações já pendentes.

### Histórico e preferências no portal do cliente

Com um link ativo do portal, o cliente pode baixar os PDFs das suas faturas
sandbox emitidas e trocar um cartão de teste salvo entre Visa (4242) e
Mastercard (4444). A troca revoga o token antigo, gera um novo e registra os
eventos de criação e revogação. Não são solicitados números de cartões reais.
O nome e o endereço de cobrança são preferências separadas do cadastro e não
alteram faturas já emitidas. O titular pode informar dados fictícios; as
preferências são incluídas na exportação LGPD e excluídas na anonimização.
A revogação do link também revoga o acesso aos PDFs pelo portal.

### Console de testes de webhook

Proprietários e administradores podem enviar um evento de exemplo assinado
para um endpoint ativo em **Webhooks → Testar webhook**. Informe qualquer tipo
de evento com segmentos separados por pontos, como `charge.approved`.
O teste ignora o filtro de eventos, leva `X-Payment-Test: true`, usa apenas
IDs fictícios e não cria cobranças, notificações ou entregas reais.

O console mostra o status HTTP e até 2 KiB do corpo como texto, ou uma indicação
de falha de conexão. O transporte usa as mesmas restrições de HTTPS público e
não segue redirecionamentos. Há até cinco envios por minuto por loja. A rota
de painel `POST /dashboard/v1/webhook-endpoints/{id}/test` exige
`Idempotency-Key`; repetir a chave e o mesmo pedido retorna o resultado
registrado sem reenviar. O resultado (incluindo a prévia) fica armazenado
para essa repetição. A auditoria registra `webhook.test_sent`, e o SDK
expõe o tipo `Schemas['WebhookTestResult']`.

### Redes permitidas para chaves de API

Em **Chaves de API**, configure ou edite até 20 redes IPv4 ou IPv6 no formato
CIDR. A lista vazia mantém o acesso sem restrição de rede. Máscaras `/0` não
são aceitas; informe redes IPv4 com a notação IPv4, não IPv6 mapeado. As redes
são armazenadas em forma canônica. Endereços fora da lista recebem
`403 ip_not_allowed`, mesmo com chave e escopo válidos.

O endereço vem da conexão e, quando configurado, da cadeia de proxies confiáveis
em `TRUST_PROXY`; cabeçalhos de clientes diretos não substituem o endereço.
Proprietários e administradores editam a lista, e as alterações geram
`key.ip_allowlist_updated` na auditoria. O SDK exporta o tipo
`Schemas['ApiKeyIpAllowlist']`; o gerenciamento exige sessão do painel.

### Lembrete de checkout não concluído

No checkout de catálogo associado a um cliente fictício, o comprador pode
solicitar um e-mail de lembrete. O envio só ocorre se o pagamento ainda estiver
pendente após uma hora e dentro de 24 horas após a criação do checkout, com
SMTP sandbox configurado. Não há envio automático sem consentimento, nem
lembretes para links com estoque reservado.

Há no máximo um lembrete por checkout e um agendamento por cliente e loja a
cada 24 horas. O e-mail contém o link assinado para retomar o checkout e um
link separado para cancelar futuros lembretes da loja. Abrir o link de
cancelamento não altera a preferência até confirmar. O agendamento fica
visível em `recovery_opted_in_at` no objeto `CheckoutSession` da API e do SDK.

### 3-D Secure no checkout sandbox

Em um checkout hospedado de cartão, clique em **Usar cartão de teste com 3-D Secure**
para simular a autenticação com o emissor. Não informe números de cartão nem
códigos reais. Concluir o desafio aprova o pagamento; reprovar ou abandonar
recusa o pagamento. O desafio permanece ativo se a página for fechada sem
escolher um resultado, até ser concluído ou o checkout expirar. As opções
diretas de aprovação e recusa continuam disponíveis para simulações sem desafio.

O campo opcional `checkout_challenge` no objeto `Charge` (API e SDK) indica
`pending`, `succeeded`, `failed` ou `abandoned`. A transição aparece nos
eventos da cobrança; os webhooks `charge.updated` incluem o estado.

### Visualizações pessoais do painel

Em **Cobranças** ou **Clientes**, escolha os filtros, dê um nome e salve.
Selecione uma visualização para reaplicar ou excluir. Cada membro, inclusive
quem tem acesso somente de leitura, tem até 20 visualizações privadas por
tela e por lojista. Elas não incluem resultados, páginas ou registros abertos;
use termos de busca fictícios no sandbox. A filtragem mantém o limite do
painel de 1.000 registros recentes.

`GET /dashboard/v1/saved-views` lista as visualizações da sessão;
`POST /dashboard/v1/saved-views` cria com `screen`, `name` e `filters`.
Repetir a mesma criação retorna a visualização existente; reutilizar o nome
com filtros diferentes retorna 409. `DELETE /dashboard/v1/saved-views/{id}`
exclui de forma idempotente. Chaves de API não têm acesso a esses endpoints;
o SDK exporta o tipo `Schemas['SavedDashboardView']`.

### Reconhecimento de receita sandbox

Em **Receita**, consulte o valor reconhecido e diferido no relógio de
faturamento do lojista. O relatório distribui faturas pagas de assinaturas
fixas e ajustes de plano pelo tempo decorrido no período de serviço.
Faturas por consumo são reconhecidas no fim do período e faturas avulsas
pagas, integralmente. Faturas pendentes não entram. O valor faturado em BRL
inclui créditos aplicados e impostos cobrados, desconta reembolsos e não usa a
moeda de liquidação. Valores negativos podem aparecer em ajustes de plano.

O CSV exporta os mesmos totais por origem em centavos. A API exige escopo
`read`: `GET /api/v1/revenue-recognition` e
`GET /api/v1/revenue-recognition.csv` (SDK:
`client.revenueRecognition.get()` e `client.revenueRecognition.csv()`).
O painel permite a leitura por qualquer membro do lojista. É uma visão
operacional do estado atual, não um demonstrativo fiscal ou contábil.

### Verificação de lojista no sandbox

Em **Configurações → Verificação sandbox**, o proprietário pode salvar três
confirmações sobre perfil, identidade fictícia e termos de teste. Após concluir
a lista, confirme a verificação. Não são solicitados nem armazenados documentos
de identidade, números de conta ou dados reais da empresa.

Os limites de saque (na menor unidade da moeda de liquidação) são 100.000 por
operação e 250.000 por dia UTC antes da verificação, e 100.000.000 por operação
e 200.000.000 por dia após a verificação. Saques manuais e automáticos compartilham
os limites; a configuração do saldo mínimo continua valendo. Saques manuais acima
do limite retornam `409 sandbox_payout_limit`.

`GET /api/v1/sandbox-onboarding` (`read`) e
`client.sandboxOnboarding.get()` consultam o estado e os limites do lojista.
As alterações exigem sessão de proprietário e são auditadas. A confirmação
emite `sandbox.onboarding_verified`. Trata-se de uma simulação, não de KYC real.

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
- Em **Clientes → Ver histórico**, proprietários e administradores podem gerar, listar e revogar links assinados, válidos por uma hora. O portal pagina cobranças e assinaturas separadamente, com dez itens por página, e permite agendar cancelamento. O link é uma credencial de acesso: compartilhe em privado e exclua a rota `/portal/` de logs de acesso do proxy. Na atualização, gere novos links para substituir os links anteriores sem suporte a revogação.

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

#### Privacidade do cliente (LGPD)

Em **Clientes → Ver histórico → Privacidade do cliente**, o proprietário pode
baixar um JSON com o cadastro e os pagamentos, assinaturas, orçamentos, créditos,
cartões fictícios e disputas vinculados. O arquivo contém dados pessoais:
armazene e compartilhe apenas por canais autorizados.

Após confirmação, a anonimização substitui nome e e-mail, limpa documento, e-mail
do pagador, descrições de créditos/orçamentos e evidências de disputas vinculadas,
remove sinais de risco vinculados e revoga os links do portal e os cartões salvos.
Os registros financeiros, UUIDs e assinaturas existentes são mantidos; use o
cancelamento de assinatura separadamente para encerrar faturamento. A operação
não recupera e-mails já enviados ou em envio, entregas externas, arquivos
baixados ou backups. Não é uma política completa de retenção ou conformidade.

As rotas de sessão `GET /dashboard/v1/customers/{id}/data-export` e
`PUT /dashboard/v1/customers/{id}/anonymize` exigem `X-Merchant-Id` e a função
de proprietário; chaves de API não têm acesso. O OpenAPI e o SDK descrevem
`CustomerDataExport` e `CustomerAnonymization`. A auditoria grava
`customer.data_exported` e `customer.anonymized` sem incluir o conteúdo do
cadastro. Repetir a anonimização devolve a data original.

```sh
curl --fail-with-body "$BASE_URL/api/v1/charges/$CHARGE_ID/refunds" \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: reembolso-42' \
  -d '{"amount_cents":500}'
```

Envie `{}` para reembolsar todo o saldo disponível. Reembolsos aprovados mudam o status da cobrança para `partially_refunded` ou `refunded` e emitem `charge.refunded`. Reembolsos que excedam o saldo disponível ou tentativas sobre cobranças não aprovadas retornam `409`. O mesmo pedido com a mesma chave retorna o reembolso já registrado. A resposta inclui o status do reembolso: `approved`, `failed` ou `pending`. Se o Mercado Pago não confirmar o resultado, a API retorna `202` com `pending` e reserva o valor. O worker consulta o reembolso no Mercado Pago; se ainda não recebeu o ID do provedor, repete a solicitação com a mesma chave de idempotência. Um resultado confirmado atualiza a cobrança ou libera a reserva se o reembolso for recusado. Reenvie o pedido original com a mesma chave da API para consultar o estado; não use uma chave nova para a mesma operação. O painel permite iniciar o reembolso e consultar os 100 eventos mais recentes nos detalhes da cobrança.

### Reenvio de webhook e início rápido

No **Explorador de eventos**, filtre as entregas por tipo de evento e status,
inspecione o payload e agende reenvios preservando o histórico original. O
**Registro de requisições da API**, disponível para proprietários e
administradores, mostra requisições de rotas reconhecidas e autenticadas
por chave nos últimos 30 dias. O registro inclui o ID de `X-Request-Id`,
o método, o modelo da rota, o status e a duração; não inclui chaves, IDs de
recursos, parâmetros de consulta ou corpos. A gravação é assíncrona.

Em **Notificações**, cada usuário pode escolher quais novos eventos de
pagamentos, assinaturas e catálogo quer receber. As preferências e a
marcação de leitura são pessoais e separadas por lojista. Alterar a
preferência não remove notificações já recebidas.

Em **Exportações CSV agendadas**, proprietários e administradores podem
salvar um filtro pelo método de pagamento. A primeira execução é à meia-noite
UTC seguinte; as demais são diárias ou semanais. Cada arquivo cobre as 24 ou
168 horas anteriores, inclui apenas cobranças sandbox e tem limite de 10.000
linhas. Desativar o agendamento preserva os arquivos já gerados.

Na tela **Entregas**, **Reenviar** agenda uma nova entrega para um endpoint ativo, sem alterar a original. O evento mantém o ID e o corpo e recebe uma nova assinatura no envio. A rota `POST /dashboard/v1/webhook-deliveries/:id/resend` exige sessão do painel (não aceita chave de API) e permite até 10 novos reenvios por minuto por lojista. Se já houver um reenvio pendente para o mesmo evento e endpoint, a rota retorna esse reenvio com `200` em vez de criar outro com `201`.

Em **Webhooks → Configurações do webhook**, administradores e proprietários
podem ajustar o limite por endpoint (1–100; padrão: 10). Cada tentativa de
entrega sem resposta 2xx conta como falha, incluindo novas tentativas do
mesmo evento. Uma resposta 2xx zera a contagem; amostras do console não
contam. Ao atingir o limite, o endpoint para de receber eventos e
tentativas. O painel registra `webhook.auto_disabled` na auditoria e
exibe um alerta no Centro de notificações para administradores e
proprietários.

Após corrigir o destino, use **Reativar endpoint** para zerar a contagem
e retomar as entregas pendentes ainda elegíveis. Eventos gerados enquanto
o endpoint estava desativado não são enfileirados para ele. Endpoints
desativados manualmente não podem ser reativados por esse controle.
O SDK expõe o limite, a contagem e o indicador de desativação automática
em `webhookEndpoints.list()`. As alterações são exclusivas da sessão do
painel: `PUT /dashboard/v1/webhook-endpoints/:id/failure-limit` e
`POST /dashboard/v1/webhook-endpoints/:id/re-enable`.

Em **Comece aqui**, copie exemplos de criação de cobrança com curl, Node.js e Python e de verificação de HMAC sobre o corpo bruto. Os exemplos usam `sk_test_...`, nunca uma chave real.

### Ações em lote na lista de cobranças

Selecione até 20 cobranças, inclusive em páginas diferentes. Use **Exportar
selecionadas** para baixar somente os registros marcados. Administradores e
proprietários também podem adicionar uma etiqueta ou confirmar o reembolso
do saldo restante de cada cobrança. Aprovação por segundo operador, disputas
e saldos reservados seguem as mesmas regras dos reembolsos individuais.

Os endpoints `POST /api/v1/charge-batch-tags` e
`POST /api/v1/charge-batch-refunds` recebem `charge_ids` sem duplicatas.
Etiquetas usam até 32 caracteres ASCII (letras, números, `_` e `-`).
Reembolsos requerem `confirm: true` e `Idempotency-Key`; a resposta mostra
um resultado por ID. Consulte o detalhe de cada cobrança para acompanhar
aprovações e processamento. Chaves precisam de `charges:write` para etiquetas
ou `refunds:write` para reembolsos.

### Etiquetas e metadados internos

No detalhe de uma cobrança ou de um cliente, salve até 20 etiquetas e 20
pares de chave e valor. As etiquetas são normalizadas para minúsculas e
as chaves usam o mesmo alfabeto das etiquetas. Cada valor é texto de até
256 caracteres. Não use os campos para dados pessoais ou de pagamento;
eles não aparecem no checkout, nas faturas ou nos webhooks de pagamento.

Use `tag:seguimento` nas buscas do painel ou `?tag=seguimento` nas listas
paginadas `/api/v1/charges` e `/api/v1/customers`. A busca é exata e
restrita ao lojista ativo. O `PUT /api/v1/{charges|customers}/:id/metadata`
substitui o conjunto inteiro com `{"tags":["seguimento"],"metadata":{"canal":"loja"}}`;
envie conjuntos vazios para limpar. O SDK disponibiliza `setMetadata` e
filtro `tag`. O histórico de auditoria registra quem alterou o registro,
sem copiar valores. Exportação e anonimização LGPD incluem esses campos.

### CPF/CNPJ nas faturas

No cadastro, use `tax_id` para CPF ou CNPJ (inclusive CNPJ alfanumérico).
A API valida os dois dígitos verificadores e normaliza a pontuação.
O campo legado `document` continua livre e não é impresso nas faturas.
Para alterar ou remover o identificador, use o detalhe do cliente no painel
ou `PUT /api/v1/customers/:id/tax-id` com `{"tax_id": "…"}` ou
`{"tax_id": null}`; a operação requer `customers:write` e registra a mudança
sem incluir o valor no log de auditoria.

Faturas assinadas e PDFs usam o identificador atual do cliente, não uma
cópia histórica. A anonimização LGPD remove o identificador também das
faturas geradas novamente. Compartilhe links de fatura apenas com o cliente.

### Planos e assinaturas

| Endpoint | Uso |
|---|---|
| `POST /api/v1/plans` | Cria um plano com `name`, `amount_cents`, `interval` (`month` ou `year`), `trial_days` opcional (0–365) e `trial_reminder_days` opcional (1–duração do teste, ou `null` para desativar). |
| `GET /api/v1/plans` / `GET /api/v1/plans/:id` | Lista ou consulta planos. |
| `POST /api/v1/subscriptions` | Cria uma assinatura com `plan_id` e `customer_id` do mesmo lojista. |
| `GET /api/v1/subscriptions` / `GET /api/v1/subscriptions/:id` | Consulta assinaturas, próxima data e ID da cobrança do período atual. |
| `POST /api/v1/subscriptions/:id/cancel` | Agenda cancelamento ao fim do período ou da avaliação; não requer corpo. Períodos já iniciados continuam elegíveis para faturamento mesmo se o worker estiver atrasado. Sem avaliação, o primeiro período é sempre faturado. |
| `POST /api/v1/subscriptions/:id/pause` | Pausa uma assinatura ativa sem cobrança em aberto ou vencida. Aceita `resume_at` opcional (UTC ISO 8601 com milissegundos, até 366 dias no futuro). |
| `POST /api/v1/subscriptions/:id/resume` | Retoma uma assinatura pausada; não requer corpo. |
| `GET /api/v1/openapi.json` | Retorna a especificação OpenAPI 3.1 sem autenticação. A tela **Documentação da API** exibe o mesmo documento. |

O worker gera uma cobrança Pix no sandbox no início de cada período, após a avaliação quando configurada. Use `GET /api/v1/charges/:id` para obter o checkout hospedado e simular o pagamento. Não há débito automático ou cartão armazenado. Se a cobrança do período atual for recusada, ou ficar em aberto até o próximo período, a assinatura passa de `active` para `past_due`; pagar a cobrança atual reativa a assinatura. O cancelamento programado impede novas cobranças a partir do próximo vencimento e muda o estado para `canceled`. Cada período, cobrança e avanço do calendário são registrados na mesma transação, com unicidade por assinatura e número do período. As datas mensais e anuais usam o calendário UTC ancorado no primeiro vencimento.

Eventos disponíveis: `subscription.created`, `subscription.billed`, `subscription.past_due`, `subscription.active`, `subscription.cancel_scheduled` e `subscription.canceled`. O evento de faturamento inclui a cobrança gerada.

Durante a pausa não há geração de novas cobranças nem registro de consumo; cobranças e
consumo já registrados são preservados. A retomada desloca o calendário pelo tempo da
pausa, sem cobrar períodos retroativos. Informar uma data faz o worker retomar
automaticamente pelo relógio sandbox; sem data, use **Retomar cobrança** no painel
ou no SDK. O cancelamento agendado encerra a pausa e mantém a espera pelo fim do
período. As duas operações exigem `Idempotency-Key` e emitem os eventos
`subscription.paused` e `subscription.resumed`.

Planos fixos e por consumo podem oferecer teste gratuito. O painel e o SDK
mostram `trial_ends_at`. O primeiro período pago começa após o teste:
planos fixos geram o checkout no início e planos por consumo só faturam ao
fechar o primeiro período pago. Com SMTP configurado, o worker envia no
máximo um lembrete por assinatura, por padrão três dias antes do fim (ou
no início de um teste mais curto), usando o relógio sandbox e a fila
criptografada. Cancelamentos, pausas e anonimização impedem o envio
enquanto o lembrete não está elegível. Quando o lembrete entra na fila,
é emitido `subscription.trial_ending`.

Em **Configurações → Novas tentativas de cobrança de assinaturas**, o
proprietário define até dez tentativas e o intervalo em horas de cada
uma (1–720). A configuração padrão é uma tentativa após 24 horas, mais
duas a cada 48 horas e cancelamento 48 horas após a última tentativa.
Com zero tentativas, o prazo de cancelamento começa na recusa. O worker
usa o relógio sandbox e preserva a programação iniciada na primeira
recusa, mesmo que o lojista salve outra configuração. O
`GET /api/v1/dunning-settings` usa o escopo `read`; o `PUT` usa
`billing:write` e aceita `{"retry_hours":[24,48,48],"grace_hours":48}`.
O SDK expõe `dunningSettings.get()` e `dunningSettings.update(input)`.

Em **Configurações → Modelos de e-mail de cobrança**, o proprietário
personaliza assunto, introdução e rodapé do comprovante e do lembrete de
fatura em atraso. A prévia usa dados fictícios e mostra o resultado
enquanto você edita; ela não envia e-mails. Use `{{amount}}` para o
valor da cobrança em BRL e `{{charge_id}}` para o ID. As variáveis são
substituídas uma única vez. Não há suporte a HTML: a mensagem é enviada
em texto simples, a prévia não interpreta marcação e o link assinado e
o aviso sandbox continuam no corpo. O botão de restauração altera só o
rascunho; salve para aplicar aos próximos e-mails.

`GET /api/v1/billing-email-templates` requer `read` e devolve ambos os
modelos; `PUT` requer `billing:write` e grava um modelo com
`{"kind":"receipt","subject":"Pagamento {{charge_id}}","intro":"Valor: {{amount}}","footer":"Obrigado!"}`.
Use `"kind":"invoice"` para lembretes de atraso. O SDK expõe
`billingEmailTemplates.list()` e `billingEmailTemplates.update(input)`.

#### Relógio de teste

Em **Configurações**, o proprietário pode congelar e avançar o tempo de
faturamento sandbox de todo o lojista. Pela API, consulte
`GET /api/v1/sandbox-test-clock` com escopo `read` e use
`PUT /api/v1/sandbox-test-clock` com `billing:write` e
`{ "frozen_at": "2030-01-01T12:00:00.000Z" }` (ajuste a data à janela
permitida). O SDK oferece `sandboxTestClock.get()` e
`sandboxTestClock.advance(body)`.

Avance até 366 dias por chamada, sem retroceder nem voltar ao relógio
real; reaplicar o mesmo instante não cria outro evento. Use um lojista
dedicado a testes. O worker processa períodos e lembretes em segundo
plano; o avanço não simula a aprovação dos pagamentos. Sessões de login,
links assinados, vencimento de boleto, liquidação e envio efetivo de
e-mail continuam seguindo o tempo real.

#### Faturamento por consumo

#### Alteração proporcional de plano

No painel **Assinaturas**, selecione **Alterar plano** e confira a prévia
antes de confirmar. Pela API, envie `plan_id` para
`POST /api/v1/subscriptions/{id}/plan-change-preview`, depois o mesmo
`plan_id` com o `preview_token` para `POST /api/v1/subscriptions/{id}/plan-changes`
com `Idempotency-Key`. Ambos exigem `billing:write`. No SDK, use
`subscriptions.previewPlanChange` e `subscriptions.changePlan`.

A mudança entra em vigor na confirmação e mantém a data da próxima
cobrança. O ajuste em BRL é a diferença entre os preços multiplicada
pela fração restante do período na prévia, arredondada ao centavo mais
próximo (meios centavos para longe de zero). Uma diferença positiva gera
uma cobrança sandbox separada, sem débito automático; uma negativa emite
uma nota de crédito para o cliente. A prévia vale por até dez minutos,
sem ultrapassar o período atual. Apenas planos fixos com o mesmo intervalo
são elegíveis: o período atual deve estar pago sem cupom, créditos ou
reembolso e não pode ter outra mudança registrada nem cancelamento agendado.

#### Faturamento por consumo

Use `billing_mode: "metered"` em um plano ou selecione **Faturamento por consumo**
no painel. `amount_cents` passa a ser o preço unitário em BRL. O período de consumo
começa após a avaliação e a primeira cobrança só é criada no fim do período.
Envie `POST /api/v1/subscriptions/:id/usage-records` com `{"quantity":3}`,
`Idempotency-Key` e escopo `billing:write`. O registro entra no período aberto
no momento da gravação, sem data retroativa; o limite de cobrança por período é
100 milhões de centavos. Consulte o histórico com `GET` no mesmo caminho e
escopo `read`, ou em **Assinaturas → Registros de consumo**.

O worker fecha o período uma vez, multiplica as unidades pelo preço e aplica
o cupom e o crédito configurados. A fatura hospedada e o PDF preservam a
quantidade, o preço unitário e as datas UTC. Um período sem consumo não exige
pagamento. O cancelamento no fim do período ainda fatura o consumo já registrado.
As assinaturas por consumo não entram na projeção de MRR fixo.

## Equipes e auditoria

- **Proprietário:** tem as permissões de administrador e pode convidar, alterar funções e remover membros. Sempre deve restar pelo menos um proprietário.
- **Administrador:** gerencia cobranças, reembolsos, clientes, planos, assinaturas, chaves e webhooks e pode consultar a auditoria.
- **Leitor:** consulta dados no painel, sem acesso à auditoria nem a operações de escrita do lojista.

Em **Equipe**, gere um link para o e-mail do convidado e compartilhe-o por um canal privado. Ele aparece uma vez, expira em 24 horas e pode ser usado uma vez. O convidado pode criar sua conta ou aceitar com a conta existente desse e-mail. Quem criou a conta por convite pode usar o cadastro com o mesmo e-mail e senha para abrir seu próprio lojista, sem perder os acessos existentes. O seletor **Lojista** alterna entre os espaços da conta. As migrações preservam as credenciais e sessões existentes e atribuem a cada conta anterior a função de proprietário do respectivo lojista.

Em **Auditoria**, filtre por ação e/ou UUID do ator. O registro inclui ator (usuário ou chave de API), IP da conexão, data e alvo. São registradas alterações efetivas de equipe, chaves e webhooks, novas solicitações de reembolso, novos reenvios e geração de links do portal. Não são armazenados segredos no histórico. Em ambientes com proxy, a auditoria registra o IP da conexão direta, mesmo quando o limitador usa `TRUST_PROXY`. As assinaturas só geram cobranças sandbox e não fazem cobrança recorrente real.

## Arquitetura

- **React + esbuild:** painel de mesma origem com cadastro, login, métricas, criação e consulta de cobranças e links, chaves, endpoints e histórico de entregas.
- **Node.js + TypeScript:** API HTTP com chave Bearer e API do painel com cookie de sessão. Senhas usam scrypt com salt; sessões e chaves de API ficam armazenadas como hashes. As consultas autenticadas são escopadas pelo ID do lojista.
- **PostgreSQL:** migrações versionadas, cobranças e idempotência persistente. A cobrança e a primeira notificação são gravadas antes de chamar o provedor; a transação protege chaves idempotentes concorrentes.
- **Provedores:** sandbox local e Mercado Pago opcional. Para Mercado Pago use `provider: "mercado_pago"`; Pix exige `payer_email` de teste e usa Payments API, e cartão usa Checkout Pro hospedado. No Mercado Pago configure notificações de pagamentos para `/webhooks/mercado-pago` na sua origem HTTPS. A API verifica a assinatura e consulta o pagamento no provedor antes de atualizar a cobrança. Um timeout deixa o status `unknown`; o worker consulta o mesmo provedor pela referência externa, sem reenviar a cobrança a outro provedor.
- **Webhooks do lojista:** o worker entrega `charge.created`, `charge.updated` e `charge.refunded` a destinos HTTPS públicos. O header `X-Payment-Signature: t=<segundos Unix>,v1=<hex>` contém HMAC-SHA256 de `timestamp.corpo_bruto`. Verifique o timestamp e compare a assinatura em tempo constante; use o ID do evento para deduplicar. Entrega é pelo menos uma vez, sem garantia de ordem; tentativas não-2xx ou falhas são reagendadas com backoff de 15 segundos, dobrando a cada falha, até seis tentativas no total.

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

Com o app local em execução, instale o Chromium com
`npx playwright install chromium` e rode `npm run test:e2e`. Se o servidor
não estiver na porta 3000, defina `E2E_BASE_URL` com a origem correta.
A suíte cria contas descartáveis no sandbox.
