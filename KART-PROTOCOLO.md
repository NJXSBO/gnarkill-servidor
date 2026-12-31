# Drift Selvagem — protocolo online (v1)

Rota: `wss://duelo-gnarkill-sinalizacao.onrender.com/kart`
(mesmo serviço gratuito do duelo; `/ws` continua sendo o duelo).
JSON texto, toda mensagem com `t` (tipo) e `v:1`. Servidor
autoritativo: cliente envia só input, nunca posição; física, itens,
eventos, ranking e chegada são do servidor (simulação 60 Hz passo
fixo, snapshots 20 Hz).

## Posicionamento: prog + lat (a verdade)

O servidor simula em progresso + lateral; o cliente posiciona cada
kart na spline real do mapa a partir destes dois campos do snapshot:

- **`prog`**: progresso total da corrida em **milésimos de volta**,
  inteiro. `1000` = 1 volta completa, `2000` = 2 voltas,
  `3000` = fim das 3 voltas. Na grade, atrás da linha, `prog` é
  negativo pequeno (ex.: `-35`). Fração da volta atual:
  `frac = ((prog / 1000) % 1 + 1) % 1`; volta atual (1-based):
  `floor(prog / 1000) + 1` para `prog >= 0`.
- **`lat`**: deslocamento lateral em **centímetros** a partir da
  linha central da pista, **positivo para a esquerda do sentido da
  corrida**, negativo para a direita. Grade de largada: `±320`.
  Para posicionar: ponto da spline em `frac` + normal esquerda ×
  `lat / 100` metros.

`x`/`z` (cm) e `y` (cm, hoje sempre 0) são o modelo interno do
servidor e **não** precisam casar com a geometria do cliente;
ignore-os para posicionar. `h` = rumo do kart e `va` = ângulo da
velocidade, ambos em milirradianos normalizados `0..6282`.

## Cliente → servidor

| t | campos | notas |
|---|---|---|
| `hello` | `guestId, nick` (3 letras/números), `charIdx` (0..7), `parts{body,engine,tire,weapon}` | primeira mensagem |
| `queue` | `guestId, nick, charIdx` | logo depois do hello; entra na fila/sala aberta |
| `input` | `seq, tick, steerQ` (-127..127), `slideQ` (-127..127), `zone` (0 centro, 1 slide pequeno só vira, 2 slide médio/grande drifta), `brake` (bool), `events` (bitmask 1=ITEM, 2=TIRO/ESPECIAL), `baselineTick`, `redundant` (últimos 8 inputs como `[seq,steerQ,slideQ,zone,brake0/1,events]`) | 60 Hz; seq monotônico, duplicado/atrasado ignorado, valores clampados |
| `ping` | `id, t0` | a cada 2 s |
| `event` | `kind:"keyframe"` | delta chegou com baseline desconhecida |
| `leave` | `slot` | sai de vez (bot assume, sem volta) |
| `rejoin` | `roomId, token` | reconecta no mesmo lugar (janela de 30 s) |

## Servidor → cliente

| t | campos |
|---|---|
| `welcome` | `guestId, serverTime` (ms) |
| `queue` | `humans, slots:8` |
| `room` / `start` | `roomId, mapId, seed` (uint32), `localSlot, token, slots[8]{charIdx, kind:"human"\|"remote"\|"bot", nick, guestId, parts{body,engine,tire,weapon}}` — `room` atualiza a fila, `start` larga (contagem de 3 s; física libera no fim dela). `kind` é relativo a quem recebe: o próprio lugar é `human`, outro humano é `remote`. Lugares vagos na fila vêm como `kind:"bot", nick:"---"`. Bot corre com o kit assinatura (parts = charIdx em cada categoria). |
| `snapshot` | `tick, ack` (último `seq` aplicado do seu kart), `serverTime, base` (tick da baseline, `0` = keyframe), `racers[8]` em delta contra a baseline |
| `event` | `kind:"join"\|"leave"\|"drop", slot, nick, guestId` ou `kind:"toast", text` (`drop` = caiu, bot assumiu e pode reconectar; `leave` = saiu de vez) |
| `result` | `order[{slot, nick, finishOrder, finishTimeMs}]` ordenado; `finishTimeMs:null` = não cruzou dentro da janela |
| `pong` | `id, t0, serverTime` |
| `error` | `code, message` |

### Snapshot / delta
`base:0` é keyframe: os 8 racers completos. Com `baselineTick`
confirmado pelo cliente, os seguintes trazem `base:<tick>` e só os
campos que mudaram de cada racer (sempre com `slot`). Baseline
desconhecida ou `event keyframe` ⇒ próximo snapshot é keyframe.
Campos do racer (inteiros quantizados): `slot, x, z, y` (cm),
`h, va` (milirrad 0..6282), `sp` (cm/s), `prog` (milésimos de
volta), `lat` (cm, + esquerda), `lap, pos` (1..8),
`flags` (1 drift, 2 boost — inclui a acelerada da alma —, 4 escudo, 8 estrela, 16 spin,
32 terminou, 64 no ar — estrela/no ar ainda não existem no
servidor), `item` (0 nenhum, 1 turbo, 2 mega, 3 shield, 4 star,
5 oil, 6 orb, 7 triple, 8 pulse — servidor hoje sorteia
1/3/5/6), `souls`, `spec` (0..100, carga de drift/especial),
`fin` (0/1), `finT` (ms da chegada, 0 se não terminou).

## Regras da sala e anti-lag
- Fila junta até 8; espera curta (6 s) e larga com bots nos vagos.
  8 humanos largam na hora.
- Sala aberta: quem entra correndo substitui o bot mais atrás,
  assumindo o kart no estado atual (sem reset), até completar 8
  humanos. Quem cai vira bot na hora; `token` retoma o mesmo lugar
  por 30 s.
- Mapa sorteado e `seed` do servidor; itens/eventos da corrida usam
  mulberry32 com `seed ^ 0x9e3779b9`, igual ao cliente.
- Cliente nunca envia posição. Input sequenciado com redundância;
  `ack` do snapshot permite predição + reconciliação (rollback e
  re-simulação) do kart local no cliente; remotos interpolam.
- Compensação de lag em tiro/item: servidor avalia posições de até
  150 ms atrás (9 ticks), pelo `tick` do input vs tick do servidor.
- Anti-abuso: seq monotônico (salto > 600 ignorado), clamp de
  steerQ/zone/events, token bucket de mensagens por conexão,
  teto de conexões por IP e de payload.
- Chegada pela ordem do servidor, travada no cruzamento
  (`prog >= 3000`); resultado após todos cruzarem ou janela de
  45 s do primeiro.

## Mapas (mapId)
`floresta` (Nilo), `gelo` (Bruma), `deserto` (Teco), `espaco`
(Lume), `praia` (Coral), `ceu` (Zéfir), `vulcao` (Petra),
`fundo` (Maré). charIdx segue a mesma ordem do elenco:
0 Nilo, 1 Bruma, 2 Teco, 3 Lume, 4 Coral, 5 Zéfir, 6 Petra, 7 Maré.

## Turbo devolve a velocidade máxima
Ao disparar impulso de velocidade — pad de turbo no chão, item de
turbo ou turbo de drift (o servidor hoje não tem especial que
acelera separado; TIRO/ESPECIAL é só tiro) — se o kart estiver
abaixo da velocidade máxima base (38 m/s: parado, girando ou
lento), a velocidade sobe instantaneamente até pelo menos essa
máxima no mesmo passo da simulação. O bônus do impulso segue por
cima como já era (teto de boost 48 m/s e durações atuais: pad
900 ms, item 1200 ms × força das almas, drift 600/1100/1700 ms,
tudo × boostMul do mapa); já na máxima ou acima, nada muda, sem
salto extra além do bônus. Não encurta giro nem parada: quem está
rodando continua rodando pelo tempo normal (e a velocidade volta a
decair enquanto gira). Vale igual para jogador e bot, para a
reconciliação do cliente não puxar a velocidade de volta. Almas e
vácuo não usam esta regra: seguem acumulativos (abaixo).
Protocolo inalterado: aparece em `sp`/`prog` e no bit de boost.

## Almas
Cerca do dobro por mapa (210–279), em fileiras retas de 6 na mesma
faixa lateral acompanhando o traçado. Coletar dá acelerada imediata
e acumulativa: cadeia até 8, teto de +3,6 no topo de velocidade
(abaixo do turbo de drift), decaimento zerando em ~0,8 s ao parar
de coletar. Quem está longe do líder ganha mais por alma (1 alma:
+0,75 de teto para o líder, +1,80 a 120 m+ atrás; empurrão
imediato 0,29–0,59; fileira de 6: ~+2,17 para o líder, teto a
~60 m atrás). Respawn imediato: a alma nunca some e outro kart
coleta a mesma no passo seguinte; o mesmo kart espera 1 s para
recoletar a mesma alma. Almas guardadas fortalecem o item; Coral
ganha em dobro e guarda até 12 (demais até 10). Protocolo
prog+lat inalterado; o impulso reusa o bit de boost do snapshot.

## Vácuo (slipstream)
Vir atrás de outro kart, alinhado na esteira dele, enche uma carga
0..1 que ajuda a alcançar quem disparou. Mesma fórmula do cliente,
só prog+lat: esteira com gap de 3–26 m atrás (força cheia de 6 a
15 m, 0,7 a 3 m, zero a 26 m) e alinhamento cheio até 1,2 m de
diferença lateral, zero aos 3,0 m; força = longitudinal × lateral
e só a melhor esteira conta. A carga sobe 0,55/s×força (só com
força > 0,08) e decai 0,45/s fora da esteira (×2,4 rodando).
Exige perseguidor a ≥10 e kart da frente a ≥14 de velocidade,
nenhum rodando/terminado. Efeito: teto de velocidade +3,0×carga
(abaixo do turbo de drift) e multiplicador de aceleração até
1+0,45×carga — vale o maior entre vácuo, alma e turbo, sem
empilhar multiplicador. Vale igual para jogador e bot. O cliente
também exige |Δy| ≤ 1,7 m; o servidor não modela altura (y sempre
0), então Δy é aproximado como 0 — o gap em progresso já impede
vácuo entre trechos diferentes da pista (ponte sobre o próprio
traçado tem prog bem distante). Protocolo inalterado: a carga não
viaja no snapshot, o efeito aparece em `sp`/`prog`.
