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

// Mapas: comprimento/identidade espelham o cliente (medidos lá).
// grip < 1 desliza mais (gelo); boostMul = turbo rende mais (espaço).
const TRACKS = {
  floresta: { lengthM: 1530, widthM: 14,   grip: 1.00, boostMul: 1.0, shape: [0.16, 3, 0.7, 0.08, 5] },
  gelo:     { lengthM: 1690, widthM: 16,   grip: 0.72, boostMul: 1.0, shape: [0.12, 2, 0.2, 0.05, 4] },
  deserto:  { lengthM: 1790, widthM: 16,   grip: 0.95, boostMul: 1.0, shape: [0.20, 2, 1.4, 0.04, 3] },
  espaco:   { lengthM: 1550, widthM: 14,   grip: 0.90, boostMul: 1.3, shape: [0.14, 4, 0.0, 0.07, 6] },
  praia:    { lengthM: 1540, widthM: 15,   grip: 0.97, boostMul: 1.0, shape: [0.15, 3, 2.1, 0.06, 5] },
  ceu:      { lengthM: 1390, widthM: 11.5, grip: 0.95, boostMul: 1.0, shape: [0.18, 5, 0.9, 0.09, 7] },
  vulcao:   { lengthM: 1390, widthM: 12,   grip: 1.00, boostMul: 1.0, shape: [0.13, 6, 0.4, 0.10, 8] },
  fundo:    { lengthM: 1530, widthM: 14,   grip: 0.92, boostMul: 1.0, shape: [0.15, 3, 3.0, 0.06, 4] },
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

// Traçado fechado amostrado: ponto/tangente/curvatura por distância s.
function buildTrack(def) {
  const N = 256, [a1, k1, ph, a2, k2] = def.shape;
  const raw = [];
  for (let i = 0; i < N; i++) {
    const th = (i / N) * Math.PI * 2;
    const r = 1 + a1 * Math.sin(k1 * th + ph) + a2 * Math.sin(k2 * th);
    raw.push([Math.cos(th) * r, Math.sin(th) * r]);
  }
  let len = 0; const cum = [0];
  for (let i = 1; i <= N; i++) {
    const [x0, y0] = raw[i - 1], [x1, y1] = raw[i % N];
    len += Math.hypot(x1 - x0, y1 - y0); cum.push(len);
  }
  const scale = def.lengthM / len;
  const pts = raw.map(([x, y]) => [x * scale, y * scale]);
  const dist = cum.map(d => d * scale);
  const curv = new Array(N);
  for (let i = 0; i < N; i++) {
    const p = pts[(i - 1 + N) % N], c = pts[i], q = pts[(i + 1) % N];
    const a = Math.atan2(c[1] - p[1], c[0] - p[0]);
    const b = Math.atan2(q[1] - c[1], q[0] - c[0]);
    let d = b - a;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    curv[i] = Math.abs(d) / Math.max(1, dist[i + 1] - dist[i]);
  }
  function sample(s) {
    let x = ((s % def.lengthM) + def.lengthM) % def.lengthM;
    let lo = 0, hi = N;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (dist[mid + 1] < x) lo = mid + 1; else hi = mid; }
    const i = lo % N, j = (i + 1) % N;
    const seg = Math.max(0.001, dist[i + 1] - dist[i]);
    const f = clamp((x - dist[i]) / seg, 0, 1);
    const px = pts[i][0] + (pts[j][0] - pts[i][0]) * f;
    const py = pts[i][1] + (pts[j][1] - pts[i][1]) * f;
    let tx = pts[j][0] - pts[i][0], ty = pts[j][1] - pts[i][1];
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    return { x: px, y: py, tx, ty, curv: curv[i] };
  }
  return { def, sample };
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
      item: null, souls: 0, finished: false, finishMs: null, place: null,
      lastSeq: -1, lastEdgeSeq: -1, padMark: '', boxMark: '', soulMark: '',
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
    if (item === 'boost') k.boostUntil = now() + 1200 * power * TRACKS[room.mapId].boostMul;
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
    if (k.finished) { k.speed = Math.max(0, k.speed - 8 * dt); k.s += k.speed * dt; return; }
    const steer = slot.bot ? botInput(room, idx) : k.steer;
    const spinning = t < k.spinUntil;
    const boosting = t < k.boostUntil;
    const sample = geom.sample(k.s + 14);
    const safe = clamp(PHYS.vmax - sample.curv * 850, 19, PHYS.vmax);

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
        k.boostUntil = Math.max(k.boostUntil, t + dur);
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
    let vmax = boosting ? PHYS.vmaxBoost : PHYS.vmax;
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
    else if (k.speed < vmax) k.speed = Math.min(vmax, k.speed + (boosting ? PHYS.accelBoost : PHYS.accel) * dt);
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
        k.boostUntil = Math.max(k.boostUntil, t + 900 * def.boostMul);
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
      const sFrac = frac + 0.03;
      if (crossed(sFrac) && Math.abs(k.lat + boxLat) < 3.2 && k.soulMark !== mark) {
        k.soulMark = mark;
        k.souls = Math.min(10, k.souls + 1);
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
      flags: (k.drifting ? 1 : 0) | (t < k.boostUntil ? 2 : 0) |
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

module.exports = { createKartServer, TRACKS, MAP_IDS, CHARACTERS, PHYS, PROTOCOL };
