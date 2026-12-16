# Servidor próprio de sinalização — Duelo do Gnarkill Samurai

Decisão do Umbra (15/12/2026): servidor próprio primeiro, para deixar o online
estável; PlayDrop depois. Este pacote é a preparação completa **antes** de
qualquer conta ou gasto: código testado, protocolo, integração e comparação
de hospedagem verificada.

## Por que isto resolve o problema

A luta online já funciona: pelo código manual, dois aparelhos reais
conectaram e jogaram (112 ms). O que falha é o **carteiro**: as rotas
públicas gratuitas entregam a presença (mensagem pequena), mas a oferta
WebRTC (mensagem grande) não atravessa. As rotas aparecerem com ✓ só quer
dizer que o serviço respondeu, não que a mensagem chegou ao outro aparelho;
a rota C com ✗ é só um carteiro fora do ar e não explica sozinha a falha.

Este servidor é o carteiro nosso: um WebSocket simples e confiável por onde
os dois navegadores trocam offer/answer/ICE. Depois da troca, a luta continua
direto entre os aparelhos via WebRTC, exatamente como no código manual —
que permanece no jogo como fallback.

```
Jogador A ──WebSocket──► [servidor de sinalização] ◄──WebSocket── Jogador B
     │            troca offer/answer/ICE (segundos)            │
     └────────────── luta WebRTC direta (a partida) ───────────┘
```

## O que tem aqui

| Arquivo | O que é |
|---|---|
| `server.js` | Servidor Node (única dependência: `ws`). Salas em memória, sem banco. |
| `test/` | 10 testes automatizados (`npm test`), todos passando. |
| `cliente-integracao.js` | Trecho de referência para plugar no cliente do jogo. |
| `Dockerfile` | Imagem pronta para Fly.io/VPS/qualquer PaaS com Docker. |
| `deploy/fly.toml` | Config Fly.io, região São Paulo (`gru`). |
| `deploy/render.yaml` | Config Render (Blueprint). |
| `deploy/coturn.conf.example` | Exemplo de TURN próprio em VPS (segunda camada). |

Rodar local: `npm install && npm start` (porta 8080, health em `/health`).
Testes: `npm test`.

## Protocolo (JSON sobre WebSocket em `/ws`)

Cliente → servidor:

| Mensagem | Campos | Efeito |
|---|---|---|
| `create` | `character?`, `name?` | Cria sala, vira host, recebe código de 6 caracteres |
| `join` | `code`, `character?`, `name?` | Entra como guest |
| `resume` | `code`, `token` | Retoma o lugar após queda (token guardado no aparelho) |
| `signal` | `kind`: `offer`/`answer`/`ice`/`renegotiate`, `payload` opaco | Repassa ao rival sem interpretar |
| `ready` | `ready`, `character?` | Marca pronto; servidor avisa os dois |
| `presence` | `character?`, `name?` | Atualiza presença/personagem |
| `ping` | `ts?` | Responde `pong` (medir latência do carteiro) |
| `leave` | — | Sai de vez e libera o lugar |

Servidor → cliente: `welcome`, `created`/`joined`/`resumed` (com `code`,
`role`, `token` e estado da sala), `peer-joined`, `peer-left`,
`peer-disconnected`, `peer-reconnected`, `signal` (com `from`), `ready-state`
(com `bothReady`), `presence`, `pong`, `error` (com `code` legível:
`room_not_found`, `room_full`, `bad_token`, `rate_limited`, etc.).

Regras e limites já implementados e testados:

- Sala de 6 caracteres sem letras ambíguas (sem 0/O/1/I/L), máximo 2 jogadores.
- Reconexão: quem cai tem o lugar segurado por 90 s e retoma com token;
  o rival é avisado da queda e da volta. Token errado é recusado.
- Expiração: sala parada por 30 min é limpa; lugar de quem não voltou é liberado.
- Anti-abuso: mensagem máxima de 64 KB (SDP cabe folgado), rate limit por
  conexão, teto de salas e de conexões por IP, lista de origens permitidas
  (`ALLOWED_ORIGINS`, em produção só o domínio do jogo), heartbeat para
  derrubar conexão morta.
- Sem banco de dados: se o processo reiniciar, as salas somem e cria-se
  outra. A luta em andamento não depende do servidor.

## Como o cliente do jogo integra

1. Trocar o bloco das rotas públicas (direta/A/B/C/D/E) por uma conexão
   `wss://SEU-SERVIDOR/ws` usando `cliente-integracao.js` como base.
2. "Criar sala online" → `criarSala(personagem)` → mostra o código de 6
   caracteres (mesma UX de hoje). "Entrar com código" → `entrarSala(codigo)`.
3. Host, ao ver `peer-joined`, cria a oferta WebRTC e manda via
   `sinal('offer', ...)`; guest responde `sinal('answer', ...)`; candidatos
   ICE vão e voltam via `sinal('ice', ...)` — sem chunking, sem republicação,
   sem depender de relógio: o WebSocket entrega inteiro e em ordem.
4. Pronto/personagem/presença usam `ready`/`presence` do protocolo.
5. Se o WebSocket falhar (servidor fora, rede bloqueando), o jogo cai para o
   **código manual atual**, que já provou funcionar. Nada se perde.
6. Diagnóstico do jogo passa a mostrar uma linha só: "carteiro: conectado /
   reconectando / manual", em vez das seis rotas.

## TURN: a segunda camada (redes fechadas)

Sinalização resolve a troca do cartão. Se os dois jogadores estiverem atrás
de redes muito fechadas (NAT simétrico dos dois lados), a conexão direta pode
não abrir e entra o TURN, que retransmite a luta. Hoje o jogo depende de
relays públicos que já retornaram erro 701. Opções, em ordem de esforço:

1. **Cloudflare Realtime TURN (managed):** US$ 0,05/GB com **1.000 GB/mês
   grátis** — para o tráfego de um duelo 1v1 (KB/s), isso é efetivamente
   grátis por muito tempo. Credenciais temporárias geradas via API, chamadas
   pelo nosso servidor de sinalização. Fonte oficial abaixo.
2. **coturn próprio em VPS:** controle total, mas exige VPS com IP público,
   firewall UDP aberto e manutenção. Exemplo de config em `deploy/`.
   Faz sentido se um dia quisermos tudo numa máquina só.

Recomendação: sinalização primeiro (resolve o problema provado), TURN
managed da Cloudflare como segunda camada quando o teste real mostrar
necessidade — ou já junto, se a conta for a mesma.

## Comparação de hospedagem (verificada em 15/12/2026)

### A. Cloudflare Workers + Durable Objects — grátis, exige adaptação

- **Custo:** plano Free com 100.000 requests/dia e 13.000 GB-s/dia de
  duração; mensagens WebSocket recebidas contam 20:1. Para salas de duelo,
  sobra folga enorme: custo realista **US$ 0/mês**. Plano pago tem mínimo de
  US$ 5/mês se um dia precisar.
- **WebSocket:** sim, com Hibernation API (não cobra duração com socket
  aberto e parado — importante: sem hibernação, socket aberto cobra).
- **Região/latência:** rede global da Cloudflare, presença forte no Brasil;
  o objeto da sala roda perto de quem criou.
- **Esforço:** conta Cloudflare gratuita (sem cartão no Free). **Porém** o
  código Node daqui não roda lá direto: é preciso portar o protocolo para
  um Durable Object por sala (mesmas mensagens, outra casca). É trabalho
  pequeno e eu faço, mas é uma segunda implementação para manter/testar.
- **Bônus:** TURN managed na mesma conta (1.000 GB/mês grátis).
- **Só o Umbra faz:** criar a conta Cloudflare.
- Fonte: https://developers.cloudflare.com/durable-objects/platform/pricing
  e TURN: https://developers.cloudflare.com/realtime/turn/faq

### B. Fly.io (São Paulo) — roda este código como está

- **Custo:** máquina `shared-cpu-1x` 256 MB sempre ligada em São Paulo
  (`gru`, multiplicador regional ~1,615×): cerca de **US$ 3,54/mês** de
  compute + egress de sinalização desprezível (centavos). Sem plano grátis
  para contas novas; pay-as-you-go por segundo.
- **WebSocket:** sim, nativo. Região `gru` = São Paulo, a menor latência
  possível para jogadores no Brasil.
- **Esforço:** conta + cartão + `fly deploy` com o `Dockerfile`/`fly.toml`
  daqui. TLS automático. É o caminho mais rápido até o teste das 18h porque
  o código testado sobe sem adaptação.
- **Limites:** 256 MB é folgado para sinalização; uma máquina só (se ela
  reiniciar, salas somem — aceitável, ver acima). TURN não roda bem aqui
  (UDP/relay pede VPS ou managed).
- **Só o Umbra faz:** criar a conta, cadastrar cartão e aprovar ~US$ 4/mês.
- Fontes: regiões oficiais https://docs.fly.io/reference/regions ;
  preço da máquina em `gru` conferido em páginas que leem a tabela oficial
  da Fly (confirmar o valor exato na tela de criação, pois a página de
  preços é interativa): shared-cpu-1x 256 MB = US$ 2,19/mês na região base
  × 1,615 em São Paulo ≈ US$ 3,54/mês.

### C. Render — PaaS simples, grátis dormindo ou US$ 7 acordado

- **Custo:** web service Free = **US$ 0**, mas dorme após 15 min sem tráfego
  e leva ~1 min para acordar (750 h grátis/mês por workspace). Starter
  sempre acordado: **US$ 7/mês** (0,5 CPU / 512 MB).
- **WebSocket:** sim; mensagens WebSocket contam como tráfego e mantêm o
  serviço Free acordado enquanto houver jogador conectado.
- **Região/latência:** sem região no Brasil (mais perto: EUA). Para
  sinalização, latência de ~100–150 ms na troca inicial é irrelevante —
  quem manda na sensação da luta é o WebRTC direto.
- **Esforço:** conta gratuita, deploy pelo `render.yaml` daqui, TLS incluso.
  O Free serve para o teste de hoje se acordarmos o serviço antes (um acesso
  ao `/health` minutos antes das 18h); para jogadores de verdade, o sono de
  15 min vira "primeira conexão do dia demora 1 min" — chato, mas o manual
  cobre.
- **Só o Umbra faz:** criar a conta (Free não pede cartão; Starter pede).
- Fonte oficial: https://render.com/articles/do-render-apps-sleep-or-have-cold-starts
  (sono, 750 h, ~1 min) e preços Starter US$ 7/mês nas páginas oficiais da
  Render conferidas na busca de hoje.

### D. VPS Hetzner + coturn — tudo nosso, mais manutenção

- **Custo:** entrada CX23 (2 vCPU / 4 GB / 40 GB, 20 TB de tráfego) listada
  a **€ 5,99/mês** (sem VAT, IPv4 incluso) em fontes que leem a página
  oficial — **mas a página oficial hoje marca a linha Cost-Optimized como
  indisponível para novos pedidos**, e os preços não renderizaram na leitura
  automática. Tratar como "a confirmar na criação".
- **WebSocket/TURN:** tudo: sinalização Node + coturn na mesma máquina, com
  IP público e UDP aberto. É a única opção que resolve sinalização **e**
  relay próprios de uma vez.
- **Região/latência:** Europa (Alemanha/Finlândia) ou EUA — sem Brasil.
  Sinalização ok; se a luta cair no TURN europeu, a latência da partida
  sobe bastante. Para TURN, região perto dos jogadores importa.
- **Esforço:** o maior: conta, cartão, Linux, firewall, TLS (Caddy/Let's
  Encrypt), atualizações de segurança, monitoramento. Eu configuro, mas a
  máquina passa a ser nossa para sempre.
- **Só o Umbra faz:** criar a conta, cartão e aprovar ~€ 6/mês.
- Fonte oficial (disponibilidade/regiões): https://www.hetzner.com/cloud/cost-optimized/

## Recomendação única

**Fly.io em São Paulo (opção B) para a sinalização agora**, rodando exatamente
este código testado, por ~US$ 3,54/mês, e **Cloudflare TURN managed depois**
como segunda camada se o teste real pedir relay. Motivos: menor latência,
zero adaptação de código (o que foi testado é o que sobe), sempre acordado,
e o custo é menor que um lanche. A Cloudflare (A) é atraente por ser grátis
e já ter TURN, mas exige portar e manter uma segunda implementação — fica
como evolução natural se o custo ou a escala um dia importarem. Render Free
(C) é o plano B imediato se não houver cartão hoje. VPS (D) só quando
quisermos TURN próprio e aceitarmos cuidar de uma máquina.

## Plano até o teste real das 18h de hoje

Pronto **antes** de qualquer conta (feito neste pacote):

1. ✅ Servidor de sinalização completo, 10/10 testes locais passando.
2. ✅ Protocolo, integração do cliente e configs de deploy (Fly/Render/Docker).
3. ✅ Comparação de hospedagem verificada e recomendação.

Depende do Umbra (minutos):

4. Escolher a opção e criar a conta (Fly: conta + cartão, aprovar ~US$ 4/mês;
   ou Render Free: só conta).
5. Me passar o acesso pelo fluxo seguro (nunca senha no chat) ou rodar o
   comando de deploy que eu preparar.

Depois da conta (eu faço):

6. Deploy do servidor, `ALLOWED_ORIGINS` só com o domínio do jogo, teste de
   fumaça no `/health` e troca offer/answer entre dois clientes reais de rede.
7. Integrar o cliente do jogo (v45): carteiro próprio como rota principal,
   código manual como fallback, diagnóstico simplificado. Publicar no link
   público **só com aprovação do Umbra**, como sempre.
8. 17:30: preparar o reteste. 18:00: os dois na v45, criar sala, entrar com
   código e medir: conectou sozinho? em quantos segundos? latência exibida
   vs. sensação? Se travar, diagnóstico dos dois lados — agora com uma
   camada a menos para culpar.

Se a conta não sair hoje, o teste das 18h acontece na v44 mesmo
(automático público + manual), sem prejuízo: este pacote espera pronto.

## Contas, login e ranking (v46, 15/12/2026)

O mesmo servidor ganhou a API de contas do jogo, sobre Postgres no Neon
(driver HTTP oficial `@neondatabase/serverless`, sem pool TCP):

| Rota | O que faz |
|---|---|
| `POST /auth/login` | `{username, password}` → `{profile, token}` (aceita conta curta tipo GM) |
| `POST /auth/register` | Cria conta (usuário 3–20, senha 8+), nasce com os 4 lutadores |
| `GET /auth/me` | `Authorization: Bearer <token>` → perfil + inventário + configurações |
| `POST /auth/logout` | Invalida a sessão |
| `GET /ranking` | Ranking por Elo → pontos → vitórias |
| `GET /health` | Inclui `accounts: true/false` (sem vazar segredo) |

- Senha só como hash scrypt com salt; token de sessão só como SHA-256 no banco.
- Erro de login não revela se o usuário existe; rate limit de 20 tentativas/5min
  por IP+usuário; CORS para a origem do jogo.
- Regra do Umbra: pontos/Elo/XP de ranking só nascem de partida contra outro
  jogador real, com confirmação dos dois lados. Contra IA não pontua nada.
- A connection string vem **só** de `DATABASE_URL` no ambiente (painel do
  Render). Sem ela, a sinalização funciona normal e as rotas de conta
  respondem 503 com erro claro.
- Arquivos: `accounts.js` (lógica), `pg-store.js` (adaptador Neon),
  `memory-store.js` (testes), `test/auth.test.js`.

## Transporte HTTP de reserva (v48, 15/12/2026)

Motivo real: no notebook do Umbra (Windows, Edge/Chrome, mesmo Wi-Fi do
celular) o `/health` abria no navegador, mas o fetch de login e o WebSocket
a partir da página do jogo não conectavam — a partida rápida nunca entrava
na fila. No celular tudo funcionava. Em vez de caçar o ambiente dele, o
servidor ganhou uma segunda rota com a **mesma lógica** de salas/fila:

| Rota | O que faz |
|---|---|
| `POST /http/message` | `{clientToken, msg}` — `msg` é a mesma mensagem do WS (`queue-join`, `signal`, `ready`…); resposta traz `clientToken` e `messages` pendentes |
| `POST /http/poll` | `{clientToken, waitMs}` — long-poll (teto 20s) das mensagens recebidas; também é o heartbeat |

- Sem `clientToken`, o servidor cria um cliente HTTP e devolve o token;
  token desconhecido/expirado responde `410 session_expired`.
- Cliente HTTP sem poll por 25s é tratado como caído: sai da fila e o
  lugar na sala entra no grace de reconexão de 90s, igual a um WS que caiu.
- WS e HTTP pareiam entre si (celular no WS × notebook no HTTP).
- O cliente do jogo tenta WS primeiro e cai para HTTP sozinho se o WS não
  abrir em ~9s ou fechar antes de parear. Corpo `text/plain` com JSON
  dentro = requisição simples, sem preflight CORS.
- Testes: `test/http-transport.test.js` (dois clientes só-HTTP, HTTP×WS,
  cancelamento, expiração, sala por código).

## Ranking e XP por partida real (v55, 15/12/2026)

`POST /match/result` (Bearer da sessão) registra o relato de uma partida
online real: `{matchId, opponentId, winner: me|opponent|draw, roundsMe,
roundsOpponent, durationSec}`. Regras:

- **Só contra jogador real com conta**: sem sessão não relata; rival sem
  conta (convidado) é recusado com `guest_no_points`. IA/solo nunca pontua.
- **Confirmação dos dois lados**: 1º relato fica `pending`; 2º relato
  coincidente aplica uma única vez (`applied`, idempotente por `matchId`);
  divergência vira `disputed` e não pontua.
- Pontos: vitória 25 + 5/round de diferença, derrota 5, empate 10.
  XP: vitória 60 + 10/round, derrota 25, empate 30. Elo K=32, inicial 1000.
  Level pela curva `50·L·(L−1)`. Ranking: Elo → pontos → vitórias.
- Anti-farm: repetir o mesmo adversário no mesmo dia rende metade, depois
  um quarto; partida com menos de 20s não rende nada nem conta V/D.
- Salas/fila agora carregam `accountId` de cada jogador e `room.matchId`
  compartilhado, para o cliente relatar a partida certa.
- Limite honesto: sem servidor autoritativo da luta, dois clientes em
  conluio ainda podem forjar relatos coincidentes.
