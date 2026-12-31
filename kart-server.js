'use strict';
/**
 * Servidor autoritativo do Drift Selvagem (kart) — rota /kart.
 *
 * Módulo isolado: monta no mesmo processo/serviço do duelo sem tocar
 * nas rotas dele. O servidor é a única verdade da corrida:
 *  - cliente envia SÓ input sequenciado (direção quantizada, item, tiro);
 *  - simulação em passo fixo (60 Hz) aqui dentro: karts, bots, itens,
 *    pads, eventos, ranking e chegada;
 *  - snapshots ~20 Hz com delta contra a última baseline confirmada
 *    pelo cliente (ack), campos quantizados;
 *  - sala aberta de 8: larga com bots nos lugares vagos e jogador que
 *    entra depois substitui um bot assumindo o kart no estado atual;
 *  - quem cai vira bot na hora e pode reconectar com token no mesmo
 *    lugar dentro da janela de graça.
 *
 * A pista/física aqui é um modelo simplificado e coerente (progresso
 * ao longo do traçado + deslocamento lateral). O posicionamento que
 * vale no snapshot é prog+lat: prog = progresso total em milésimos
 * de volta (1000 = 1 volta, 3000 = fim das 3), lat = deslocamento
 * lateral em cm da linha central, positivo para a esquerda do
 * sentido da corrida. O cliente posiciona na spline real do mapa na
 * fração (prog/1000 mod 1) com esse deslocamento. x/z são só o
 * modelo interno do servidor. Ver KART-PROTOCOLO.md.
 */
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PROTOCOL = 1;
const CHARACTERS = ['nilo', 'bruma', 'teco', 'lume', 'coral', 'zefir', 'petra', 'mare'];
const BOT_NICKS = { nilo: 'NIL', bruma: 'BRU', teco: 'TEC', lume: 'LUM',
  coral: 'COR', zefir: 'ZEF', petra: 'PET', mare: 'MAR' };

const ROUTE_VERSION = 'rotas-v2-2026-12-30';
// Mesmos pontos de controle, largura e comprimento do cliente
// (TRACK_DEFS em jogo-de-corrida-kart/index.html). Silhuetas v2:
// rim, oval alongado, retângulo, triângulo, amendoim, serpentina,
// chave e crescente — curvatura do servidor lê a rota real.
const TRACKS = {
  floresta: { lengthM: 1527, widthM: 14.5, grip: 1.00, boostMul: 1.0, pts: [[0,-220],[100,-215],[182,-163],[196,-67],[115,-33],[144,43],[91,100],[144,182],[62,234],[-43,206],[-53,120],[-139,91],[-100,14],[-182,-24],[-158,-120],[-72,-177]] },
  gelo:     { lengthM: 1725, widthM: 18,   grip: 0.72, boostMul: 1.0, pts: [[-300,-92],[-138,-173],[92,-202],[282,-138],[346,-12],[265,109],[81,167],[-127,173],[-294,92],[-346,-6]] },
  deserto:  { lengthM: 1845, widthM: 16,   grip: 0.95, boostMul: 1.0, pts: [[-338,-127],[-127,-143],[137,-137],[338,-111],[365,0],[317,111],[95,137],[-158,132],[-338,100],[-370,-11]] },
  espaco:   { lengthM: 1510, widthM: 14,   grip: 0.90, boostMul: 1.3, pts: [[36,-155],[73,-111],[187,-115],[156,-11],[218,80],[92,95],[57,198],[-53,137],[-187,156],[-145,34],[-218,-53],[-92,-80],[0,-198]] },
  praia:    { lengthM: 1566, widthM: 15,   grip: 0.97, boostMul: 1.0, pts: [[-44,-232],[94,-212],[183,-133],[143,-35],[202,54],[148,173],[35,232],[-35,148],[-148,188],[-212,74],[-143,-15],[-202,-123],[-133,-202]] },
  ceu:      { lengthM: 1369, widthM: 11,   grip: 0.95, boostMul: 1.0, pts: [[0,-173],[77,-149],[36,-85],[109,-44],[56,12],[125,60],[60,117],[93,181],[0,153],[-69,189],[-56,109],[-125,69],[-60,4],[-129,-52],[-69,-109],[-101,-165]] },
  vulcao:   { lengthM: 1305, widthM: 13,   grip: 1.00, boostMul: 1.0, pts: [[0,-182],[93,-155],[128,-66],[49,-40],[84,31],[31,80],[102,137],[40,204],[-66,168],[-49,84],[-133,58],[-93,-22],[-155,-84],[-84,-155]] },
  fundo:    { lengthM: 1628, widthM: 15.5, grip: 0.92, boostMul: 1.0, pts: [[-222,-140],[-53,-197],[140,-178],[246,-72],[183,24],[250,130],[120,217],[-34,169],[-63,72],[-169,91],[-236,0],[-178,-91]] },
};
const MAP_IDS = Object.keys(TRACKS);

// Física (unidades SI). Cliente deve espelhar para predição local.
const PHYS = {
  vmax: 38, vmaxBoost: 48, vmaxOffroad: 22,
  accel: 14, accelBoost: 22, brakeScrub: 10,
  turnLatAccel: 18, driftLatAccel: 30, latDamping: 4.5,
  driftEnter: 0.40, driftExit: 0.32, // zonas do analógico (cliente)
  spinMs: 1200, fireCooldownMs: 800, fireRangeM: 35,
};

// Turbo devolve a velocidade máxima (regra do Umbra, 2026-12-31,
// espelho do cliente): ao disparar impulso de velocidade — pad de
// turbo, item de turbo, turbo de drift (e especial que acelera, se
// um dia existir no servidor; hoje o TIRO/ESPECIAL é só tiro) — se
// o kart estiver abaixo da máxima base (parado, girando, lento),
// a velocidade sobe instantaneamente até pelo menos essa máxima no
// mesmo passo. Bônus/teto/duração do impulso seguem por cima como
// já eram; já na máxima ou acima, nada muda (sem salto extra).
// Não encurta giro/parada: spinUntil fica intacto e a velocidade
// volta a decair enquanto gira. Almas e vácuo NÃO usam isto —
// seguem acumulativos. Vale igual para jogador e bot.
// extendOnly=true preserva um boostUntil mais longo já ativo
// (pad/drift); item de turbo sobrescreve a duração como antes.
function applySpeedBoost(k, until, extendOnly = false) {
  k.boostUntil = extendOnly ? Math.max(k.boostUntil, until) : until;
  if (k.speed < PHYS.vmax) k.speed = PHYS.vmax;
  return k.speed;
}

// Almas (espelho do cliente, virada 2026-12-31): cerca do dobro por
// mapa (210–279), fileiras retas de 6 na mesma faixa lateral,
// acelerada imediata e acumulativa ao coletar para quem vem atrás
// alcançar o líder, respawn imediato (alma nunca some; outro kart
// coleta a mesma no passo seguinte) e cooldown de 1 s só para o
// mesmo kart recoletar a mesma alma. Almas guardadas seguem
// fortalecendo o item; Coral ganha em dobro e guarda até 12.
const SOULS = {
  perRow: 6, rowSpacingM: 5, lanes: [-3.4, 0, 3.4, 0],
  collectLongM: 1.7, collectLatM: 1.9, recollectMs: 1000,
  chainMax: 8, boostCap: 3.6, // teto abaixo do turbo de drift (+10)
  incLeader: 0.75, incFar: 1.80, farGapM: 120,
  pushLeader: 0.29, pushFar: 0.59,
  chainDecay: 0.69, // cada alma da cadeia soma menos que a anterior
  decayGraceMs: 250, decayMs: 800, chainWindowMs: 1100,
  cap: 10, capCoral: 12, coralCharIdx: 4,
};
// Fileiras retas: 6 almas espaçadas ao longo da pista, todas na
// mesma faixa lateral da fileira, acompanhando o traçado (prog+lat).
// Contagem por mapa: 210–279, igual à faixa do cliente.
function buildSoulLayout(def) {
  const rows = Math.min(46, Math.max(35, Math.round(def.lengthM / 42)));
  const souls = [];
  for (let r = 0; r < rows; r++) {
    const center = ((r + 0.5) / rows) * def.lengthM;
    const lat = SOULS.lanes[r % SOULS.lanes.length];
    for (let i = 0; i < SOULS.perRow; i++) {
      const at = center + (i - (SOULS.perRow - 1) / 2) * SOULS.rowSpacingM;
      souls.push({ s: ((at % def.lengthM) + def.lengthM) % def.lengthM,
        lat, row: r, indexInRow: i });
    }
  }
  return souls;
}
const SOUL_LAYOUTS = Object.fromEntries(
  MAP_IDS.map(id => [id, buildSoulLayout(TRACKS[id])]));
// Coleta: impulso acumulativo. 1 alma: +0,75 de teto para o líder,
// +1,80 para quem está 120 m+ atrás (empurrão imediato 0,29–0,59);
// fileira de 6: +2,17 para o líder, teto +3,6 a ~60 m atrás.
function applySoulCollect(k, gapM, t, charIdx = -1) {
  if (t - k.soulLastAt > SOULS.chainWindowMs) k.soulChain = 0;
  k.soulChain = Math.min(SOULS.chainMax, k.soulChain + 1);
  const g = clamp(gapM / SOULS.farGapM, 0, 1);
  const dim = Math.pow(SOULS.chainDecay, k.soulChain - 1);
  const inc = (SOULS.incLeader + (SOULS.incFar - SOULS.incLeader) * g) * dim;
  const push = (SOULS.pushLeader + (SOULS.pushFar - SOULS.pushLeader) * g) *
    Math.pow(0.85, k.soulChain - 1);
  k.soulBoost = Math.min(SOULS.boostCap, k.soulBoost + inc);
  k.soulDecayRate = k.soulBoost / (SOULS.decayMs / 1000);
  k.soulLastAt = t;
  k.speed = Math.min(PHYS.vmaxBoost, k.speed + push);
  const coral = charIdx === SOULS.coralCharIdx;
  const gain = coral ? 2 : 1;
  k.souls = Math.min(coral ? SOULS.capCoral : SOULS.cap, k.souls + gain);
  return { chain: k.soulChain, inc, push, gain, boost: k.soulBoost };
}
// Decaimento: após parar de coletar, o impulso zera em ~0,8 s
// (folga curta para atravessar a fileira sem perder o embalo).
function decaySoulBoost(k, t, dt) {
  if (k.soulBoost <= 0 || t - k.soulLastAt <= SOULS.decayGraceMs) return;
  k.soulBoost = Math.max(0, k.soulBoost - k.soulDecayRate * dt);
  if (k.soulBoost === 0) k.soulChain = 0;
}
// Respawn imediato: não há estado global de alma coletada. O único
// bloqueio é o cooldown do próprio kart naquela alma (1 s); outro
// kart coleta a mesma alma no passo seguinte.
function soulReady(k, soulIdx, t) {
  const at = k.soulCooldowns.get(soulIdx);
  return at === undefined || t - at >= SOULS.recollectMs;
}
function markSoulCollected(k, soulIdx, t) {
  k.soulCooldowns.set(soulIdx, t);
  if (k.soulCooldowns.size > 320) {
    for (const [idx, at] of k.soulCooldowns) {
      if (t - at >= SOULS.recollectMs) k.soulCooldowns.delete(idx);
    }
  }
}

// Vácuo / slipstream (espelho do cliente, mesma fórmula em prog+lat):
// vir atrás de outro kart, alinhado na esteira dele, enche uma carga
// 0..1 que sobe o teto de velocidade e a aceleração — outro caminho
// para alcançar quem disparou, além das almas. Só a melhor esteira
// conta. Efeito não empilha com alma/turbo: vale o maior dos três.
const VACUUM = {
  gapMinM: 3, gapFullStartM: 6, gapFullEndM: 15, gapMaxM: 26,
  gapNearForce: 0.7, // força longitudinal a 3 m (cheia de 6 a 15 m)
  latFullM: 1.2, latZeroM: 3.0,
  forceMin: 0.08, chargeRate: 0.55, decayRate: 0.45, spinDecayMul: 2.4,
  capBoost: 3.0, // teto +3,0×carga, abaixo do turbo de drift (+10)
  accelBonus: 0.45, // multiplicador de aceleração até 1+0,45×carga
  minSpeed: 10, minAheadSpeed: 14,
};
// Força da esteira de `ahead` sobre `me` (0..1), só prog+lat:
// gap = diferença de progresso em metros, alinhamento = diferença
// lateral. O cliente também exige |Δy| ≤ 1,7 m; o servidor não
// modela altura (y é sempre 0, sem relevo/pontes), então Δy é
// aproximado como 0 — na prática o gap em progresso já impede
// vácuo entre trechos diferentes da pista (ex.: ponte sobre o
// próprio traçado tem prog bem distante), e em ladeira os dois
// karts a 6–15 m um do outro raramente passam de 1,7 m de desnível.
function vacuumForce(me, ahead, t) {
  if (me.finished || ahead.finished) return 0;
  if (t < me.spinUntil || t < ahead.spinUntil) return 0;
  if (me.speed < VACUUM.minSpeed || ahead.speed < VACUUM.minAheadSpeed) return 0;
  const gap = ahead.s - me.s;
  if (gap < VACUUM.gapMinM || gap > VACUUM.gapMaxM) return 0;
  let longitudinal;
  if (gap < VACUUM.gapFullStartM) {
    longitudinal = VACUUM.gapNearForce + (1 - VACUUM.gapNearForce) *
      (gap - VACUUM.gapMinM) / (VACUUM.gapFullStartM - VACUUM.gapMinM);
  } else if (gap <= VACUUM.gapFullEndM) {
    longitudinal = 1;
  } else {
    longitudinal = 1 - (gap - VACUUM.gapFullEndM) /
      (VACUUM.gapMaxM - VACUUM.gapFullEndM);
  }
  const dLat = Math.abs(ahead.lat - me.lat);
  if (dLat >= VACUUM.latZeroM) return 0;
  const lateral = dLat <= VACUUM.latFullM ? 1 :
    1 - (dLat - VACUUM.latFullM) / (VACUUM.latZeroM - VACUUM.latFullM);
  return longitudinal * lateral;
}
// Carga 0..1: sobe 0,55/s×força dentro da esteira (força > 0,08),
// decai 0,45/s fora dela (×2,4 rodando). Vale para jogador e bot.
function updateVacuum(k, others, t, dt) {
  let force = 0;
  for (const other of others) {
    if (!other || other === k) continue;
    const f = vacuumForce(k, other, t);
    if (f > force) force = f;
  }
  if (force > VACUUM.forceMin) {
    k.vacuumCharge = Math.min(1, k.vacuumCharge + VACUUM.chargeRate * force * dt);
  } else {
    const decay = VACUUM.decayRate * (t < k.spinUntil ? VACUUM.spinDecayMul : 1);
    k.vacuumCharge = Math.max(0, k.vacuumCharge - decay * dt);
  }
  k.vacuumForce = force;
  return force;
}
const vacuumBoost = (k) => VACUUM.capBoost * k.vacuumCharge;
const vacuumAccelMul = (k) => 1 + VACUUM.accelBonus * k.vacuumCharge;

const now = () => Date.now();
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const randomToken = () => crypto.randomBytes(18).toString('base64url');
// RNG determinístico por seed (mulberry32): itens/eventos iguais p/ todos.
function rngFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Traçado fechado amostrado: Catmull-Rom tensão 0,55, igual ao
// THREE.CatmullRomCurve3 do cliente, reamostrado por arco.
function buildTrack(def) {
  const ctrl = def.pts, M = ctrl.length, TENSION = 0.55;
  const raw = [];
  for (let i = 0; i < M; i++) {
    const p0 = ctrl[(i - 1 + M) % M], p1 = ctrl[i];
    const p2 = ctrl[(i + 1) % M], p3 = ctrl[(i + 2) % M];
    const m1 = [(p2[0] - p0[0]) * TENSION, (p2[1] - p0[1]) * TENSION];
    const m2 = [(p3[0] - p1[0]) * TENSION, (p3[1] - p1[1]) * TENSION];
    for (let j = 0; j < 160; j++) {
      const t = j / 160, t2 = t * t, t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
      raw.push([
        h00 * p1[0] + h10 * m1[0] + h01 * p2[0] + h11 * m2[0],
        h00 * p1[1] + h10 * m1[1] + h01 * p2[1] + h11 * m2[1],
      ]);
    }
  }
  let len = 0; const cum = [0];
  for (let i = 1; i <= raw.length; i++) {
    const [x0, y0] = raw[i - 1], [x1, y1] = raw[i % raw.length];
    len += Math.hypot(x1 - x0, y1 - y0); cum.push(len);
  }
  // Reamostra em N pontos igualmente espaçados por arco, como
  // getSpacedPoints no cliente: prog fracionário cai no mesmo lugar.
  const N = 1024, pts = [], dist = [];
  let seg = 0;
  for (let i = 0; i < N; i++) {
    const target = (i / N) * len;
    while (seg < raw.length - 1 && cum[seg + 1] < target) seg++;
    const a = raw[seg % raw.length], b = raw[(seg + 1) % raw.length];
    const span = Math.max(0.001, cum[seg + 1] - cum[seg]);
    const f = clamp((target - cum[seg]) / span, 0, 1);
    pts.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
    dist.push(target);
  }
  dist.push(len);
  const curv = new Array(N);
  const cw = Math.max(2, Math.round(9 / (len / N))); // ±9 m, igual ao cliente
  for (let i = 0; i < N; i++) {
    const p = pts[(i - cw + N) % N], c = pts[i], q = pts[(i + cw) % N];
    const a = Math.atan2(c[1] - p[1], c[0] - p[0]);
    const b = Math.atan2(q[1] - c[1], q[0] - c[0]);
    let d = b - a;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    curv[i] = Math.abs(d) / 18; // rad/m, unidade dos coeficientes de pilotagem
  }
  function sample(s) {
    let x = ((s % def.lengthM) + def.lengthM) % def.lengthM;
    x = x / def.lengthM * len; // lengthM arredondado -> arco real
    let lo = 0, hi = N;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (dist[mid + 1] < x) lo = mid + 1; else hi = mid; }
    const i = lo % N, j = (i + 1) % N;
    const span = Math.max(0.001, dist[i + 1] - dist[i]);
    const f = clamp((x - dist[i]) / span, 0, 1);
    const px = pts[i][0] + (pts[j][0] - pts[i][0]) * f;
    const py = pts[i][1] + (pts[j][1] - pts[i][1]) * f;
    let tx = pts[j][0] - pts[i][0], ty = pts[j][1] - pts[i][1];
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    return { x: px, y: py, tx, ty, curv: curv[i] };
  }
  return { def, sample, lengthM: len };
}
const TRACK_GEOM = Object.fromEntries(MAP_IDS.map(id => [id, buildTrack(TRACKS[id])]));

function createKartServer(options = {}) {
  const cfg = {
    allowedOrigins: options.allowedOrigins ?? ['*'],
    waitMs: options.waitMs ?? 6_000,          // fila espera antes de largar com bots
    countdownMs: options.countdownMs ?? 3_000,
    laps: options.laps ?? 3,
    tickHz: options.tickHz ?? 60,
    snapHz: options.snapHz ?? 20,
    graceMs: options.graceMs ?? 30_000,       // reconexão no mesmo lugar
    maxRooms: options.maxRooms ?? 64,
    maxQueue: options.maxQueue ?? 256,
    maxPerIp: options.maxPerIp ?? 20,
    maxPayload: options.maxPayload ?? 8 * 1024,
    finishWindowMs: options.finishWindowMs ?? 45_000, // após o 1º chegar
    raceMaxMs: options.raceMaxMs ?? 12 * 60_000,
    roomLingerMs: options.roomLingerMs ?? 20_000,
    heartbeatMs: options.heartbeatMs ?? 30_000,
    seedFn: options.seedFn ?? (() => crypto.randomBytes(4).readUInt32LE(0)),
    mapFn: options.mapFn ?? null, // testes podem fixar o mapa
  };
  const dt = 1 / cfg.tickHz;
  const snapEvery = Math.max(1, Math.round(cfg.tickHz / cfg.snapHz));

  const rooms = new Map();       // roomId -> room
  const queue = [];              // clients esperando (ainda sem sala)
  const ipCount = new Map();
  let roomSeq = 0, waitingRoom = null;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: cfg.maxPayload,
    verifyClient: ({ origin }, cb) => {
      if (cfg.allowedOrigins.includes('*') ||
          (origin && cfg.allowedOrigins.includes(origin))) return cb(true);
      cb(false, 403, 'origin_not_allowed');
    },
  });

  function send(client, obj) {
    if (client && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(obj));
    }
  }
  function fail(client, code, message) {
    send(client, { t: 'error', v: PROTOCOL, code, message });
  }
  function broadcast(room, obj, except = null) {
    for (const slot of room.slots) {
      if (slot && slot.client && slot.client !== except) send(slot.client, obj);
    }
  }

  // ---------- sala / lugares ----------
  function newKartState(slotIdx) {
    return {
      s: -slotIdx * 7,               // grade de largada atrás da linha
      lat: (slotIdx % 2 ? 3.2 : -3.2), latVel: 0, speed: 0,
      steer: 0, zone: 0, brake: false, drifting: false, driftCharge: 0,
      boostUntil: 0, spinUntil: 0, shieldUntil: 0, fireReadyAt: 0,
      item: null, souls: 0, soulBoost: 0, soulChain: 0, soulLastAt: 0,
      soulDecayRate: 0, soulCooldowns: new Map(),
      vacuumCharge: 0, vacuumForce: 0,
      finished: false, finishMs: null, place: null,
      lastSeq: -1, lastEdgeSeq: -1, padMark: '', boxMark: '',
      botSkill: 0.92, botPhase: Math.random() * 10,
    };
  }
  function makeRoom() {
    const mapId = cfg.mapFn ? cfg.mapFn() : MAP_IDS[Math.floor(Math.random() * MAP_IDS.length)];
    const seed = cfg.seedFn() >>> 0;
    const room = {
      id: 'k' + (++roomSeq), mapId, seed, rng: rngFrom(seed),
      // Itens/eventos da corrida: mesma seed derivada do cliente.
      raceRng: rngFrom((seed ^ 0x9e3779b9) >>> 0),
      state: 'waiting', createdAt: now(), startsAt: null, raceStartAt: null,
      firstFinishAt: null, tick: 0, history: [],
      slots: new Array(8).fill(null), waitTimer: null, lingerTimer: null,
      event: null, nextEventAt: 0, pendingEvents: [],
    };
    rooms.set(room.id, room);
    return room;
  }
  function defaultParts(charIdx) {
    // Kit assinatura do personagem (índice dele em cada categoria).
    return { body: charIdx, engine: charIdx, tire: charIdx, weapon: charIdx };
  }
  // Slots no formato do cliente, sempre 8 objetos. kind é relativo a
  // quem recebe: o próprio lugar é "human", outro humano é "remote".
  function publicSlots(room, forIdx = -1) {
    return room.slots.map((slot, i) => {
      if (!slot) {
        return { charIdx: i, kind: 'bot', nick: '---', guestId: null,
          parts: defaultParts(i) };
      }
      return {
        charIdx: slot.charIdx,
        kind: slot.bot ? 'bot' : (i === forIdx ? 'human' : 'remote'),
        nick: slot.nick, guestId: slot.guestId,
        parts: slot.kartParts || defaultParts(slot.charIdx),
      };
    });
  }
  function roomMsg(room, youSlot, token, t = 'room') {
    return { t, v: PROTOCOL, roomId: room.id, mapId: room.mapId,
      seed: room.seed >>> 0, localSlot: youSlot, token: token || null,
      slots: publicSlots(room, youSlot) };
  }
  function humansIn(room) { return room.slots.filter(s => s && !s.bot).length; }
  function sendQueue(room) {
    broadcast(room, { t: 'queue', v: PROTOCOL, humans: humansIn(room), slots: 8 });
  }
  function sendRoomToAll(room, t = 'room') {
    room.slots.forEach((slot, i) => {
      if (slot && slot.client) send(slot.client, roomMsg(room, i, slot.token, t));
    });
  }

  function attachHuman(room, idx, client, { takeover = false } = {}) {
    let slot = room.slots[idx];
    if (!slot) {
      slot = { nick: client.nick, bot: false, charIdx: client.charIdx,
        kartParts: client.kartParts, client: null, token: randomToken(),
        guestId: client.guestId, disconnectedAt: null, kart: newKartState(idx) };
      room.slots[idx] = slot;
    } else {
      // Substituição: assume o kart exatamente como está (sem reset).
      slot.nick = client.nick; slot.bot = false;
      slot.charIdx = client.charIdx; slot.kartParts = client.kartParts;
      slot.token = randomToken(); slot.guestId = client.guestId;
      slot.kart.steer = 0; slot.kart.zone = 0; slot.kart.brake = false;
      slot.kart.lastSeq = -1; slot.kart.lastEdgeSeq = -1;
    }
    slot.client = client; slot.disconnectedAt = null;
    client.room = room; client.slotIdx = idx;
    client.baselineTick = 0; client.sentSnaps = new Map();
    client.forceKeyframe = true;
    // Correndo/contando, quem entra recebe "start" (entra na corrida);
    // esperando, recebe "room" (atualização da fila).
    const t = room.state === 'waiting' ? 'room' : 'start';
    send(client, roomMsg(room, idx, slot.token, t));
    broadcast(room, { t: 'event', v: PROTOCOL, kind: 'join',
      slot: idx, nick: slot.nick, guestId: slot.guestId }, client);
    return slot;
  }

  function fillBots(room) {
    const used = new Set(room.slots.filter(Boolean).map(s => s.charIdx));
    const free = CHARACTERS.map((_, i) => i).filter(i => !used.has(i));
    for (let i = 0; i < 8; i++) {
      if (room.slots[i]) continue;
      const charIdx = free.length ? free.shift() : i % 8;
      const slot = { nick: BOT_NICKS[CHARACTERS[charIdx]], bot: true, charIdx,
        kartParts: defaultParts(charIdx), client: null, token: null,
        guestId: null, disconnectedAt: null, kart: newKartState(i) };
      slot.kart.botSkill = 0.90 + room.rng() * 0.10;
      room.slots[i] = slot;
    }
  }

  function startCountdown(room) {
    if (room.state !== 'waiting') return;
    if (waitingRoom === room) waitingRoom = null;
    if (room.waitTimer) { clearTimeout(room.waitTimer); room.waitTimer = null; }
    fillBots(room);
    room.state = 'countdown';
    room.startsAt = now() + cfg.countdownMs;
    room.nextEventAt = room.startsAt + 12_000 + room.rng() * 10_000;
    // "start" larga: cliente carrega o mapa e conta a contagem; o
    // servidor só libera a física em startsAt (countdownMs depois).
    sendRoomToAll(room, 'start');
    for (const slot of room.slots) {
      if (slot && slot.client) sendSnapshot(room, slot.client, true);
    }
  }

  function openRoomWithBot() {
    // Sala aberta: correndo/contando com bot substituível, a mais antiga.
    let best = null;
    for (const room of rooms.values()) {
      if ((room.state === 'racing' || room.state === 'countdown') &&
          room.slots.some(s => s && s.bot && !s.kart.finished)) {
        if (!best || room.createdAt < best.createdAt) best = room;
      }
    }
    return best;
  }

  function joinQueue(client) {
    if (client.room) return fail(client, 'already_in_room', 'Você já está numa sala.');
    if (!client.nick) return fail(client, 'hello_required', 'Escolhe o apelido primeiro.');
    // 1) sala aberta correndo: substitui o bot mais atrás (justo p/ quem entra).
    const open = openRoomWithBot();
    if (open) {
      let idx = -1, worst = Infinity;
      open.slots.forEach((s, i) => {
        if (s && s.bot && !s.kart.finished && s.kart.s < worst) { worst = s.kart.s; idx = i; }
      });
      attachHuman(open, idx, client, { takeover: true });
      sendSnapshot(open, client, true);
      return;
    }
    // 2) sala esperando: entra; 8 humanos largam na hora.
    if (!waitingRoom || waitingRoom.state !== 'waiting') {
      if (rooms.size >= cfg.maxRooms) return fail(client, 'server_full', 'Servidor lotado, tenta já já.');
      waitingRoom = makeRoom();
    }
    const room = waitingRoom;
    const idx = room.slots.findIndex(s => !s);
    if (idx < 0) return fail(client, 'room_full', 'Sala cheia.');
    if (queue.length >= cfg.maxQueue) return fail(client, 'queue_full', 'Fila cheia.');
    attachHuman(room, idx, client);
    const humans = humansIn(room);
    if (humans >= 8) return startCountdown(room);
    if (!room.waitTimer) {
      room.waitTimer = setTimeout(() => startCountdown(room), cfg.waitMs);
      room.waitTimer.unref?.();
      room.waitEndsAt = now() + cfg.waitMs;
    }
    sendQueue(room);
    sendRoomToAll(room, 'room');
  }

  function leaveRoom(client, { permanent = true } = {}) {
    const room = client.room, idx = client.slotIdx;
    client.room = null; client.slotIdx = -1;
    if (!room || idx < 0) return;
    const slot = room.slots[idx];
    if (!slot || slot.client !== client) return;
    slot.client = null;
    if (room.state === 'waiting') {
      const nick = slot.nick, guestId = slot.guestId;
      room.slots[idx] = null;
      broadcast(room, { t: 'event', v: PROTOCOL, kind: 'leave',
        slot: idx, nick, guestId });
      sendQueue(room);
      sendRoomToAll(room, 'room');
      if (humansIn(room) === 0) {
        if (room.waitTimer) clearTimeout(room.waitTimer);
        if (waitingRoom === room) waitingRoom = null;
        rooms.delete(room.id);
      }
      return;
    }
    // Correndo: bot assume o kart na hora; token segura a volta.
    // kind "leave" = saiu de vez; "drop" = caiu (pode reconectar).
    slot.bot = true;
    slot.disconnectedAt = now();
    if (permanent) slot.token = null;
    broadcast(room, { t: 'event', v: PROTOCOL,
      kind: permanent ? 'leave' : 'drop',
      slot: idx, nick: slot.nick, guestId: slot.guestId });
  }

  function rejoin(client, msg) {
    const token = String(msg.token || '');
    if (!token) return fail(client, 'bad_token', 'Token inválido.');
    for (const room of rooms.values()) {
      if (msg.roomId && room.id !== msg.roomId) continue;
      const idx = room.slots.findIndex(s => s && s.token === token);
      if (idx < 0) continue;
      const slot = room.slots[idx];
      if (slot.client && slot.client !== client) {
        // Socket velho ainda aberto: o novo assume, o velho sai.
        const old = slot.client; old.room = null; old.slotIdx = -1;
        try { old.ws.close(4001, 'replaced'); } catch {}
      }
      slot.bot = false; slot.client = client; slot.disconnectedAt = null;
      slot.kart.steer = 0; slot.kart.zone = 0; slot.kart.brake = false;
      slot.kart.lastSeq = -1; slot.kart.lastEdgeSeq = -1;
      client.room = room; client.slotIdx = idx;
      client.nick = slot.nick; client.charIdx = slot.charIdx;
      client.guestId = slot.guestId; client.kartParts = slot.kartParts;
      client.baselineTick = 0; client.sentSnaps = new Map();
      client.forceKeyframe = true;
      const t = room.state === 'waiting' ? 'room' : 'start';
      send(client, roomMsg(room, idx, slot.token, t));
      sendSnapshot(room, client, true);
      broadcast(room, { t: 'event', v: PROTOCOL, kind: 'join', slot: idx,
        nick: slot.nick, guestId: slot.guestId }, client);
      return;
    }
    fail(client, 'resume_expired', 'A sala não segurou mais o lugar.');
  }

  // ---------- simulação autoritativa ----------
  const ITEMS_BY_PLACE = [
    ['shield', 'boost', 'shot'], ['boost', 'shot', 'shield'],
    ['boost', 'shot', 'bomb'], ['boost', 'bomb', 'shot'],
    ['bomb', 'boost', 'shot'], ['bomb', 'boost', 'boost'],
    ['boost', 'bomb', 'boost'], ['boost', 'boost', 'bomb'],
  ];
  function places(room) {
    return room.slots.map((slot, i) => ({ slot, i })).filter(x => x.slot)
      .sort((a, b) => {
        const ka = a.slot.kart, kb = b.slot.kart;
        if (ka.finished && kb.finished) return ka.finishMs - kb.finishMs;
        if (ka.finished) return -1;
        if (kb.finished) return 1;
        return kb.s - ka.s;
      });
  }
  function spinKart(room, target, ms, bySlot) {
    const k = target.kart;
    if (now() < k.shieldUntil) {
      room.pendingEvents.push({ kind: 'shield-block', slot: room.slots.indexOf(target) });
      return false;
    }
    k.spinUntil = now() + ms;
    k.drifting = false; k.driftCharge = 0;
    room.pendingEvents.push({ kind: 'hit', slot: room.slots.indexOf(target), by: bySlot });
    return true;
  }
  // Posição histórica p/ compensação de lag (até 150 ms = 9 ticks).
  function posAt(room, idx, lagTicks) {
    const k = room.slots[idx].kart;
    if (!lagTicks || !room.history.length) return { s: k.s, lat: k.lat };
    const h = room.history[Math.max(0, room.history.length - 1 - lagTicks)];
    return h && h[idx] ? h[idx] : { s: k.s, lat: k.lat };
  }
  function fireShot(room, idx, ms, rangeM, lagTicks = 0) {
    const me = posAt(room, idx, lagTicks);
    let best = null, bestGap = Infinity;
    room.slots.forEach((slot, i) => {
      if (!slot || i === idx || slot.kart.finished) return;
      const p = posAt(room, i, lagTicks);
      const gap = p.s - me.s;
      if (gap > 2 && gap < rangeM && Math.abs(p.lat - me.lat) < 4.5 && gap < bestGap) {
        best = slot; bestGap = gap;
      }
    });
    room.pendingEvents.push({ kind: 'fire', slot: idx, hit: best ? room.slots.indexOf(best) : -1 });
    if (best) spinKart(room, best, ms, idx);
  }
  function useItem(room, idx, lagTicks = 0) {
    const slot = room.slots[idx], k = slot.kart;
    if (!k.item || k.finished) return;
    const item = k.item; k.item = null;
    const power = k.souls >= 5 ? 1.4 : 1; // almas fortalecem o item
    room.pendingEvents.push({ kind: 'item', slot: idx, item });
    if (item === 'boost') applySpeedBoost(k, now() + 1200 * power * TRACKS[room.mapId].boostMul);
    else if (item === 'shield') k.shieldUntil = now() + 6000;
    else if (item === 'shot') fireShot(room, idx, PHYS.spinMs * power, 48, lagTicks);
    else if (item === 'bomb') {
      const me = posAt(room, idx, lagTicks);
      let behind = null, gap = Infinity;
      room.slots.forEach((s2, i) => {
        if (!s2 || i === idx || s2.kart.finished) return;
        const g = me.s - posAt(room, i, lagTicks).s;
        if (g > 0 && g < 30 && g < gap) { behind = s2; gap = g; }
      });
      if (behind) spinKart(room, behind, PHYS.spinMs * power, idx);
    }
  }

  function botInput(room, idx) {
    const slot = room.slots[idx], k = slot.kart;
    const geom = TRACK_GEOM[room.mapId];
    const ahead = geom.sample(k.s + 26 + k.speed * 0.5);
    const line = clamp(-ahead.curv * 260, -4.5, 4.5) +
      Math.sin(now() / 2600 + k.botPhase) * 1.6;
    const steer = clamp((line - k.lat) * 0.22 - k.latVel * 0.045, -1, 1);
    // Bot usa item/tiro de vez em quando, com o RNG da sala (seed).
    if (k.item && room.rng() < dt * 0.25) useItem(room, idx);
    else if (room.rng() < dt * 0.10 && now() >= k.fireReadyAt) {
      k.fireReadyAt = now() + PHYS.fireCooldownMs; fireShot(room, idx, 800, PHYS.fireRangeM);
    }
    return steer;
  }

  function stepKart(room, idx) {
    const slot = room.slots[idx], k = slot.kart;
    const def = TRACKS[room.mapId], geom = TRACK_GEOM[room.mapId];
    const t = now();
    if (k.finished) {
      k.vacuumCharge = Math.max(0, k.vacuumCharge - VACUUM.decayRate * dt);
      k.vacuumForce = 0;
      k.speed = Math.max(0, k.speed - 8 * dt); k.s += k.speed * dt; return;
    }
    const steer = slot.bot ? botInput(room, idx) : k.steer;
    const spinning = t < k.spinUntil;
    // let: turbo de drift disparado neste passo já vale neste passo
    // (sem o scrub de curva puxar a velocidade devolvida de volta).
    let boosting = t < k.boostUntil;
    decaySoulBoost(k, t, dt);
    // Vácuo: carga da melhor esteira (jogador e bot iguais).
    updateVacuum(k, room.slots.map(s2 => s2 && s2.kart), t, dt);
    // Teto extra vale o maior entre alma e vácuo, sem empilhar.
    const capExtra = Math.max(k.soulBoost, vacuumBoost(k));
    const sample = geom.sample(k.s + 14);
    const safe = clamp(PHYS.vmax - sample.curv * 850, 19, PHYS.vmax) + capExtra;

    // Zonas do analógico: 0 centro, 1 slide pequeno só vira,
    // 2 slide médio/grande drifta e carrega. Humano manda a zona no
    // input; bot deriva a zona da magnitude da direção dele.
    const a = Math.abs(steer);
    const zone = slot.bot
      ? (a >= (k.drifting ? PHYS.driftExit : PHYS.driftEnter) ? 2 : a >= 0.04 ? 1 : 0)
      : k.zone;
    if (!spinning && zone === 2) k.drifting = true;
    if (k.drifting && (zone < 2 || spinning)) {
      if (k.driftCharge > 0.35 && !spinning) {
        const dur = (k.driftCharge < 1 ? 600 : k.driftCharge < 2 ? 1100 : 1700) * def.boostMul;
        applySpeedBoost(k, t + dur, true);
        boosting = true;
        room.pendingEvents.push({ kind: 'drift-boost', slot: idx, charge: +k.driftCharge.toFixed(2) });
      }
      k.drifting = false; k.driftCharge = 0;
    }
    if (k.drifting) k.driftCharge = Math.min(3, k.driftCharge + dt * (0.7 + a));

    const latAccel = spinning ? 0 :
      steer * (k.drifting ? PHYS.driftLatAccel : PHYS.turnLatAccel) * def.grip;
    k.latVel += latAccel * dt;
    k.latVel *= Math.exp(-PHYS.latDamping * dt);
    k.lat += k.latVel * dt;
    const latLimit = def.widthM / 2 + 7;
    if (Math.abs(k.lat) > latLimit) { k.lat = Math.sign(k.lat) * latLimit; k.latVel *= -0.25; }

    const offroad = Math.abs(k.lat) > def.widthM / 2;
    let vmax = boosting ? PHYS.vmaxBoost : PHYS.vmax + capExtra;
    if (offroad && !boosting) vmax = Math.min(vmax, PHYS.vmaxOffroad);
    if (slot.bot) {
      // Ritmo do bot + elástico leve para o pelotão não desmanchar.
      const order = places(room);
      const median = order[Math.floor(order.length / 2)].slot.kart.s;
      const rubber = clamp((median - k.s) / 900, -0.04, 0.05);
      vmax *= k.botSkill + rubber;
    }
    if (spinning) k.speed = Math.max(0, k.speed - 26 * dt);
    else if (!slot.bot && k.brake) k.speed = Math.max(0, k.speed - 24 * dt);
    else if (k.speed < vmax) {
      // Aceleração: multiplicador vale o maior entre turbo, alma e
      // vácuo (1+0,45×carga), sem empilhar multiplicador.
      const accelMul = Math.max(
        boosting ? PHYS.accelBoost / PHYS.accel : 1,
        1 + Math.min(8, k.soulBoost * 2) / PHYS.accel,
        vacuumAccelMul(k));
      k.speed = Math.min(vmax, k.speed + PHYS.accel * accelMul * dt);
    }
    else k.speed = Math.max(vmax, k.speed - PHYS.brakeScrub * dt);
    if (!k.drifting && !boosting && k.speed > safe) {
      k.speed = Math.max(safe, k.speed - PHYS.brakeScrub * dt);
    }
    const prevS = k.s;
    k.s += k.speed * dt;

    // Pads de turbo, caixas de item e almas em frações fixas da volta.
    const lapPos = ((k.s % def.lengthM) + def.lengthM) % def.lengthM;
    const lapIdx = Math.floor(Math.max(0, k.s) / def.lengthM);
    const crossed = (frac) => {
      const at = frac * def.lengthM;
      const prev = ((prevS % def.lengthM) + def.lengthM) % def.lengthM;
      return prev < at && lapPos >= at && k.s > 0;
    };
    [0.18, 0.47, 0.76].forEach((frac, pi) => {
      const mark = lapIdx + ':' + pi;
      if (crossed(frac) && Math.abs(k.lat) < 3.4 && k.padMark !== mark) {
        k.padMark = mark;
        applySpeedBoost(k, t + 900 * def.boostMul, true);
        room.pendingEvents.push({ kind: 'pad', slot: idx });
      }
    });
    for (let bi = 0; bi < 8; bi++) {
      const frac = 0.0625 + bi * 0.125, boxLat = (bi % 2 ? 3.4 : -3.4);
      const mark = lapIdx + ':' + bi;
      if (crossed(frac) && Math.abs(k.lat - boxLat) < 3.2 && !k.item && k.boxMark !== mark) {
        k.boxMark = mark;
        const place = places(room).findIndex(x => x.i === idx);
        const pool = ITEMS_BY_PLACE[clamp(place, 0, 7)];
        k.item = pool[Math.floor(room.raceRng() * pool.length)];
        room.pendingEvents.push({ kind: 'item-box', slot: idx, item: k.item });
      }
    }
    // Almas: fileiras retas do layout do mapa. Coleta por
    // proximidade em prog+lat; respawn imediato para outro kart,
    // cooldown de 1 s só para o mesmo kart na mesma alma.
    if (k.s > 0) {
      const layout = SOUL_LAYOUTS[room.mapId];
      let leaderS = k.s;
      for (const other of room.slots) {
        if (other && other.kart.s > leaderS) leaderS = other.kart.s;
      }
      for (let si = 0; si < layout.length; si++) {
        const soul = layout[si];
        if (Math.abs(k.lat - soul.lat) >= SOULS.collectLatM) continue;
        let dS = lapPos - soul.s;
        dS -= def.lengthM * Math.round(dS / def.lengthM);
        if (Math.abs(dS) >= SOULS.collectLongM) continue;
        if (!soulReady(k, si, t)) continue;
        markSoulCollected(k, si, t);
        const got = applySoulCollect(k, leaderS - k.s, t, slot.charIdx);
        room.pendingEvents.push({ kind: 'soul', slot: idx,
          chain: got.chain, boost: +got.boost.toFixed(2) });
      }
    }
    // Evento do mapa: zona telegrafada que freia quem estiver nela.
    const ev = room.event;
    if (ev && ev.phase === 'active') {
      let d = Math.abs(lapPos - ev.atM);
      d = Math.min(d, def.lengthM - d);
      if (d < 16 && Math.abs(k.lat - ev.lat) < 5) k.speed = Math.max(9, k.speed - 30 * dt);
    }
    // Chegada: ordem do servidor, travada no cruzamento.
    if (k.s >= cfg.laps * def.lengthM && !k.finished) {
      k.finished = true;
      k.finishMs = t - room.raceStartAt;
      k.place = room.slots.filter(s2 => s2 && s2.kart.finished).length;
      if (!room.firstFinishAt) room.firstFinishAt = t;
      room.pendingEvents.push({ kind: 'finish', slot: idx, place: k.place, timeMs: k.finishMs });
    }
  }

  function stepRoom(room) {
    const t = now();
    if (room.state === 'countdown') {
      if (t >= room.startsAt) {
        room.state = 'racing';
        room.raceStartAt = room.startsAt;
      }
      return;
    }
    if (room.state !== 'racing') return;
    room.tick++;
    // Histórico curto p/ compensação de lag (150 ms = 9 ticks a 60 Hz).
    room.history.push(room.slots.map(s => s ? { s: s.kart.s, lat: s.kart.lat } : null));
    if (room.history.length > 12) room.history.shift();
    // Eventos do mapa com seed: aviso -> ativo -> fim.
    if (!room.event && t >= room.nextEventAt) {
      const def = TRACKS[room.mapId];
      room.event = { phase: 'warn', atM: room.raceRng() * def.lengthM,
        lat: (room.raceRng() * 2 - 1) * 3.5, until: t + 2000 };
      room.pendingEvents.push({ kind: 'event-warn', atM: Math.round(room.event.atM), lat: +room.event.lat.toFixed(1) });
    } else if (room.event && t >= room.event.until) {
      if (room.event.phase === 'warn') {
        room.event.phase = 'active'; room.event.until = t + 2500;
        room.pendingEvents.push({ kind: 'event-active', atM: Math.round(room.event.atM) });
      } else {
        room.event = null;
        room.nextEventAt = t + 14_000 + room.rng() * 12_000;
        room.pendingEvents.push({ kind: 'event-end' });
      }
    }
    for (let i = 0; i < 8; i++) if (room.slots[i]) stepKart(room, i);
    // Colisão simples: empurra lateral e troca um pouco de velocidade.
    for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) {
      const a = room.slots[i]?.kart, b = room.slots[j]?.kart;
      if (!a || !b || a.finished || b.finished) continue;
      if (Math.abs(a.s - b.s) < 3.4 && Math.abs(a.lat - b.lat) < 2.2) {
        const push = (2.2 - Math.abs(a.lat - b.lat)) / 2 * (a.lat <= b.lat ? 1 : -1);
        a.lat -= push; b.lat += push;
        const avg = (a.speed + b.speed) / 2;
        a.speed += (avg - a.speed) * 0.3; b.speed += (avg - b.speed) * 0.3;
      }
    }
    // Tokens de reconexão expiram; lugar segue como bot.
    for (const slot of room.slots) {
      if (slot && slot.token && !slot.client && slot.disconnectedAt &&
          t - slot.disconnectedAt > cfg.graceMs) slot.token = null;
    }
    const allFinished = room.slots.every(s => !s || s.kart.finished);
    if (allFinished ||
        (room.firstFinishAt && t - room.firstFinishAt > cfg.finishWindowMs) ||
        t - room.raceStartAt > cfg.raceMaxMs) {
      finishRace(room);
    }
  }

  function finishRace(room) {
    if (room.state === 'finished') return;
    room.state = 'finished';
    const order = places(room);
    let nextPlace = order.filter(x => x.slot.kart.finished).length;
    const result = order.map(({ slot, i }) => {
      const k = slot.kart;
      if (!k.finished) { k.place = ++nextPlace; }
      return { slot: i, nick: slot.nick, finishOrder: k.place,
        finishTimeMs: k.finishMs }; // null = não cruzou dentro da janela
    }).sort((a, b) => a.finishOrder - b.finishOrder);
    broadcast(room, { t: 'result', v: PROTOCOL, order: result });
    for (const slot of room.slots) {
      if (slot && slot.client) { slot.client.room = null; slot.client.slotIdx = -1; }
    }
    room.lingerTimer = setTimeout(() => rooms.delete(room.id), cfg.roomLingerMs);
    room.lingerTimer.unref?.();
  }

  // ---------- snapshots com delta ----------
  // Códigos de item do cliente: 0 nenhum, 1 turbo, 3 shield, 5 oil,
  // 6 orb (2 mega, 4 star, 7 triple, 8 pulse ainda não existem aqui).
  const ITEM_CODES = { boost: 1, shield: 3, bomb: 5, shot: 6 };
  const normMrad = (rad) => {
    let m = Math.round(rad * 1000) % 6283;
    if (m < 0) m += 6283;
    return m;
  };
  function kartFields(room, idx, pos) {
    const slot = room.slots[idx], k = slot.kart;
    const def = TRACKS[room.mapId], geom = TRACK_GEOM[room.mapId];
    const p = geom.sample(k.s);
    // lat positivo = esquerda do sentido da corrida: normal esquerda
    // da tangente (tx,ty) é (-ty,tx).
    const x = p.x - p.ty * k.lat, z = p.y + p.tx * k.lat;
    const heading = Math.atan2(p.ty, p.tx) + k.steer * (k.drifting ? 0.55 : 0.3);
    // va = ângulo da velocidade (tangente + deriva lateral).
    const velAngle = Math.atan2(p.ty * k.speed + p.tx * k.latVel,
      p.tx * k.speed - p.ty * k.latVel);
    const t = now();
    return {
      slot: idx,
      x: Math.round(x * 100), z: Math.round(z * 100), y: 0, // cm (modelo interno)
      h: normMrad(heading), va: normMrad(velAngle),         // milirrad 0..6282
      sp: Math.round(k.speed * 100),                        // cm/s
      // prog: progresso total em milésimos de volta (1000 = 1 volta,
      // 3000 = fim das 3). Negativo atrás da linha na grade.
      prog: Math.round((k.s / def.lengthM) * 1000),
      lat: Math.round(k.lat * 100),                         // cm, + esquerda
      lap: clamp(Math.floor(Math.max(0, k.s) / def.lengthM) + 1, 1, cfg.laps),
      pos,
      flags: (k.drifting ? 1 : 0) | ((t < k.boostUntil || k.soulBoost > 0.05) ? 2 : 0) |
        (t < k.shieldUntil ? 4 : 0) | (t < k.spinUntil ? 16 : 0) |
        (k.finished ? 32 : 0), // 8 estrela e 64 no ar: ainda não há
      item: k.item ? ITEM_CODES[k.item] : 0,
      souls: k.souls,
      spec: Math.round(clamp(k.driftCharge / 3, 0, 1) * 100),
      fin: k.finished ? 1 : 0,
      finT: k.finished ? Math.round(k.finishMs) : 0,
    };
  }
  function sendSnapshot(room, client, forceFull = false) {
    if (!client || client.room !== room) return;
    const order = places(room);
    const posOf = new Map(order.map((x, i) => [x.i, i + 1]));
    const state = room.slots.map((slot, i) =>
      slot ? kartFields(room, i, posOf.get(i)) : null);
    // Delta contra o tick que o cliente confirmou (baselineTick do
    // input). Baseline desconhecida ou pedido de keyframe = keyframe.
    let base = null;
    if (!forceFull && !client.forceKeyframe && client.baselineTick > 0 &&
        client.sentSnaps.has(client.baselineTick)) {
      base = { tick: client.baselineTick, state: client.sentSnaps.get(client.baselineTick) };
    }
    const racers = [];
    state.forEach((fields, i) => {
      if (!fields) return;
      if (!base || !base.state[i]) { racers.push(fields); return; }
      const delta = { slot: i };
      let changed = false;
      for (const key of Object.keys(fields)) {
        if (key !== 'slot' && fields[key] !== base.state[i][key]) {
          delta[key] = fields[key]; changed = true;
        }
      }
      if (changed) racers.push(delta);
    });
    client.sentSnaps.set(room.tick, state);
    if (client.sentSnaps.size > 60) {
      const oldest = client.sentSnaps.keys().next().value;
      client.sentSnaps.delete(oldest);
    }
    client.forceKeyframe = false;
    const me = room.slots[client.slotIdx];
    send(client, {
      t: 'snapshot', v: PROTOCOL, tick: room.tick,
      ack: me ? me.kart.lastSeq : -1, serverTime: now(),
      base: base ? base.tick : 0, racers,
    });
  }
  function broadcastSnapshots(room) {
    for (const slot of room.slots) {
      if (slot && slot.client) sendSnapshot(room, slot.client);
    }
    room.pendingEvents = [];
  }

  // Loop fixo com acumulador: simulação não depende do relógio do render.
  let lastLoopAt = Date.now(), accumulator = 0;
  const loop = setInterval(() => {
    const t = Date.now();
    accumulator += Math.min(250, t - lastLoopAt);
    lastLoopAt = t;
    const stepMs = 1000 / cfg.tickHz;
    while (accumulator >= stepMs) {
      accumulator -= stepMs;
      for (const room of rooms.values()) {
        stepRoom(room);
        if (room.state === 'racing' && room.tick % snapEvery === 0) broadcastSnapshots(room);
        else if (room.pendingEvents.length && room.state !== 'racing') room.pendingEvents = [];
      }
    }
  }, Math.max(4, Math.floor(500 / cfg.tickHz)));
  loop.unref?.();

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { try { ws.terminate(); } catch {} continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, cfg.heartbeatMs);
  heartbeat.unref?.();

  // ---------- entrada / protocolo ----------
  const NICK_RE = /^[A-Z0-9]{3}$/;
  function cleanParts(p, charIdx) {
    const out = defaultParts(charIdx);
    if (!p || typeof p !== 'object') return out;
    for (const key of ['body', 'engine', 'tire', 'weapon']) {
      if (Number.isInteger(p[key])) out[key] = clamp(p[key], 0, 63);
      else if (typeof p[key] === 'string' && p[key]) out[key] = p[key].slice(0, 40);
    }
    return out;
  }
  const cleanCharIdx = (v) =>
    Number.isInteger(v) ? clamp(v, 0, CHARACTERS.length - 1) : 0;
  function handleHello(client, msg) {
    const nick = String(msg.nick || '').trim().toUpperCase();
    if (!NICK_RE.test(nick)) {
      return fail(client, 'bad_nick', 'Apelido precisa ter 3 letras ou números.');
    }
    if (msg.v !== undefined && msg.v !== PROTOCOL) {
      return fail(client, 'bad_version', 'Versão do protocolo incompatível.');
    }
    client.nick = nick;
    client.guestId = typeof msg.guestId === 'string' && msg.guestId.length <= 64
      ? msg.guestId : 'g_' + randomToken();
    client.charIdx = cleanCharIdx(msg.charIdx);
    client.kartParts = cleanParts(msg.parts, client.charIdx);
    send(client, { t: 'welcome', v: PROTOCOL, guestId: client.guestId,
      serverTime: now() });
  }

  function handleInput(client, msg) {
    const room = client.room;
    if (!room || client.slotIdx < 0) return;
    const slot = room.slots[client.slotIdx];
    if (!slot || slot.bot) return;
    const k = slot.kart;
    if (Number.isInteger(msg.baselineTick)) client.baselineTick = msg.baselineTick;
    // Compensação de lag: tick do cliente vs tick do servidor,
    // limitada a 150 ms (9 ticks a 60 Hz).
    let lagTicks = 0;
    if (Number.isInteger(msg.tick) && msg.tick >= 0 && msg.tick <= room.tick) {
      lagTicks = clamp(room.tick - msg.tick, 0, 9);
    }
    // Input atual + redundância dos últimos 8 como
    // [seq, steerQ, slideQ, zone, brake0/1, events].
    const list = [];
    if (Array.isArray(msg.redundant)) {
      for (const r of msg.redundant.slice(0, 8)) {
        if (Array.isArray(r)) {
          list.push({ seq: r[0], steerQ: r[1], slideQ: r[2], zone: r[3],
            brake: !!r[4], events: r[5] });
        }
      }
    }
    list.push(msg);
    list.sort((a, b) => (a.seq | 0) - (b.seq | 0));
    for (const inp of list) {
      if (!inp || !Number.isInteger(inp.seq)) continue;
      if (inp.seq <= k.lastSeq) continue; // duplicado/atrasado: ignora
      if (inp.seq > k.lastSeq + 600) continue; // salto absurdo: ignora
      k.lastSeq = inp.seq;
      const steerQ = Number.isFinite(inp.steerQ) ? inp.steerQ : inp.slideQ;
      k.steer = Number.isFinite(steerQ) ? clamp(steerQ, -127, 127) / 127 : 0;
      k.zone = Number.isInteger(inp.zone) ? clamp(inp.zone, 0, 2) : 0;
      k.brake = !!inp.brake;
      const events = Number.isInteger(inp.events) ? inp.events & 3 : 0;
      if (events && inp.seq > k.lastEdgeSeq && room.state === 'racing') {
        k.lastEdgeSeq = inp.seq;
        if (events & 1) useItem(room, client.slotIdx, lagTicks);
        else if ((events & 2) && now() >= k.fireReadyAt) {
          k.fireReadyAt = now() + PHYS.fireCooldownMs;
          fireShot(room, client.slotIdx, 800, PHYS.fireRangeM, lagTicks);
        }
      }
    }
  }

  function processMessage(client, msg) {
    if (!msg || typeof msg.t !== 'string') {
      return fail(client, 'bad_message', 'Mensagem inválida.');
    }
    if (msg.v !== undefined && msg.v !== PROTOCOL) {
      return fail(client, 'bad_version', 'Versão do protocolo incompatível.');
    }
    switch (msg.t) {
      case 'hello': return handleHello(client, msg);
      case 'queue': {
        // queue repete identidade; atualiza o que vier válido.
        if (typeof msg.nick === 'string' && NICK_RE.test(msg.nick.trim().toUpperCase())) {
          client.nick = msg.nick.trim().toUpperCase();
        }
        if (typeof msg.guestId === 'string' && msg.guestId.length <= 64) {
          client.guestId = msg.guestId;
        }
        if (Number.isInteger(msg.charIdx)) client.charIdx = cleanCharIdx(msg.charIdx);
        return joinQueue(client);
      }
      case 'input': return handleInput(client, msg);
      case 'ping':
        return send(client, { t: 'pong', v: PROTOCOL, id: msg.id ?? null,
          t0: msg.t0 ?? null, serverTime: now() });
      case 'event':
        if (msg.kind === 'keyframe') client.forceKeyframe = true;
        return;
      case 'leave': return leaveRoom(client, { permanent: true });
      case 'rejoin': return rejoin(client, msg);
      default: return fail(client, 'unknown_type', 'Tipo de mensagem desconhecido.');
    }
  }

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress || 'unknown';
    const count = (ipCount.get(ip) || 0) + 1;
    if (count > cfg.maxPerIp) { ws.close(1013, 'too_many_connections'); return; }
    ipCount.set(ip, count);
    const client = { ws, ip, nick: null, guestId: null, charIdx: 0,
      kartParts: null, room: null, slotIdx: -1, baselineTick: 0,
      forceKeyframe: true,
      sentSnaps: new Map(), bucket: 120, bucketAt: now(), badCount: 0 };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('message', (data) => {
      // Token bucket: input a 60 Hz + redundância cabe; flood não.
      const t = now();
      client.bucket = Math.min(120, client.bucket + (t - client.bucketAt) * 0.09);
      client.bucketAt = t;
      if (client.bucket < 1) {
        if (++client.badCount > 30) ws.close(1008, 'rate_limited');
        return;
      }
      client.bucket -= 1;
      let msg;
      try { msg = JSON.parse(data.toString()); }
      catch {
        if (++client.badCount > 20) ws.close(1008, 'bad_json');
        return fail(client, 'bad_json', 'Mensagem inválida.');
      }
      try { processMessage(client, msg); }
      catch (e) { console.error('[kart] erro:', e && e.message); fail(client, 'server_error', 'O servidor tropeçou.'); }
    });
    ws.on('close', () => {
      ipCount.set(ip, Math.max(0, (ipCount.get(ip) || 1) - 1));
      // Caiu: bot assume, token segura o lugar pela janela de graça.
      leaveRoom(client, { permanent: false });
    });
    ws.on('error', () => {});
  });

  return {
    config: cfg, rooms, wss,
    handleUpgrade: (req, socket, head) =>
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)),
    stats: () => ({ rooms: rooms.size,
      racing: [...rooms.values()].filter(r => r.state === 'racing').length,
      humans: [...rooms.values()].reduce((n, r) => n + humansIn(r), 0) }),
    close: () => new Promise(resolve => {
      clearInterval(loop); clearInterval(heartbeat);
      for (const room of rooms.values()) {
        if (room.waitTimer) clearTimeout(room.waitTimer);
        if (room.lingerTimer) clearTimeout(room.lingerTimer);
      }
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      wss.close(() => resolve());
    }),
  };
}

module.exports = { createKartServer, TRACKS, TRACK_GEOM, MAP_IDS, CHARACTERS, PHYS, PROTOCOL, ROUTE_VERSION,
  applySpeedBoost,
  SOULS, SOUL_LAYOUTS, buildSoulLayout, applySoulCollect, decaySoulBoost,
  soulReady, markSoulCollected,
  VACUUM, vacuumForce, updateVacuum, vacuumBoost, vacuumAccelMul };
