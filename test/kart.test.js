'use strict';
// Testes do /kart falando EXATAMENTE o protocolo do cliente:
// JSON com {t, v:1}, input quantizado, snapshot delta por tick,
// prog em milésimos de volta e lat em cm (+ esquerda).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createSignalingServer } = require('../server');
const { SOULS, SOUL_LAYOUTS, MAP_IDS, applySoulCollect, decaySoulBoost,
  soulReady, markSoulCollected, VACUUM, vacuumForce, updateVacuum,
  vacuumBoost, vacuumAccelMul, PHYS, TRACKS,
  applySpeedBoost } = require('../kart-server');

let app, port;
const clients = [];

function connect(path = '/kart') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    const inbox = [], waiters = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      inbox.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) waiters.splice(i, 1)[0].resolve(msg);
      }
    });
    ws.inbox = inbox;
    ws.waitFor = (pred, timeoutMs = 6000) => {
      const found = inbox.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((res, rej) => {
        const w = { pred, resolve: res };
        waiters.push(w);
        setTimeout(() => rej(new Error('timeout esperando mensagem')), timeoutMs);
      });
    };
    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    clients.push(ws);
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function guest(nick, charIdx = 0) {
  const ws = await connect();
  ws.sendJson({ t: 'hello', v: 1, guestId: 'g-' + nick, nick, charIdx,
    parts: { body: charIdx, engine: 1, tire: 2, weapon: 3 } });
  const welcome = await ws.waitFor(m => m.t === 'welcome');
  assert.equal(welcome.v, 1);
  assert.equal(welcome.guestId, 'g-' + nick);
  assert.ok(Number.isFinite(welcome.serverTime));
  ws._nick = nick; ws._charIdx = charIdx;
  return ws;
}
const queue = (ws) => ws.sendJson({ t: 'queue', v: 1,
  guestId: 'g-' + ws._nick, nick: ws._nick, charIdx: ws._charIdx });

before(async () => {
  app = createSignalingServer({
    port: 0, host: '127.0.0.1',
    kart: { waitMs: 300, countdownMs: 200, laps: 0.03, // volta curta p/ teste
      mapFn: () => 'ceu', graceMs: 4000, finishWindowMs: 1500 },
  });
  const addr = await app.listen();
  port = addr.port;
});
after(async () => {
  for (const ws of clients) { try { ws.terminate(); } catch {} }
  await app.close();
});

test('duelo continua respondendo em /ws', async () => {
  const ws = await connect('/ws');
  const welcome = await ws.waitFor(m => m.type === 'welcome');
  assert.equal(welcome.service, 'duelo-sinalizacao');
  ws.close();
});

test('apelido fora de 3 dígitos é rejeitado; válido recebe welcome', async () => {
  const ws = await connect();
  ws.sendJson({ t: 'hello', v: 1, guestId: 'g1', nick: 'AB', charIdx: 0,
    parts: { body: 0, engine: 0, tire: 0, weapon: 0 } });
  const err = await ws.waitFor(m => m.t === 'error');
  assert.equal(err.code, 'bad_nick');
  ws.sendJson({ t: 'hello', v: 1, guestId: 'g1', nick: 'xyz', charIdx: 1,
    parts: { body: 1, engine: 1, tire: 1, weapon: 1 } });
  const welcome = await ws.waitFor(m => m.t === 'welcome');
  assert.equal(welcome.guestId, 'g1');
  ws.close();
});

test('ping vira pong com id/t0/serverTime', async () => {
  const ws = await guest('PNG', 0);
  ws.sendJson({ t: 'ping', v: 1, id: 7, t0: 12345 });
  const pong = await ws.waitFor(m => m.t === 'pong');
  assert.equal(pong.id, 7);
  assert.equal(pong.t0, 12345);
  assert.ok(Number.isFinite(pong.serverTime));
  ws.close();
});

test('fila junta humanos, larga com bots, snapshot delta por tick', async () => {
  const a = await guest('AAA', 0);
  const b = await guest('BBB', 1);
  queue(a);
  const roomA = await a.waitFor(m => m.t === 'room');
  assert.equal(roomA.mapId, 'ceu');
  assert.ok(Number.isInteger(roomA.seed) && roomA.seed >= 0);
  assert.equal(roomA.slots.length, 8);
  assert.equal(roomA.slots[roomA.localSlot].kind, 'human');
  assert.equal(roomA.slots[roomA.localSlot].nick, 'AAA');
  assert.deepEqual(roomA.slots[roomA.localSlot].parts,
    { body: 0, engine: 1, tire: 2, weapon: 3 });
  assert.ok(roomA.token);
  queue(b);
  const q = await a.waitFor(m => m.t === 'queue' && m.humans === 2);
  assert.equal(q.slots, 8);
  // Espera curta estoura: start com 8 lugares, 6 bots, kind relativo.
  const start = await a.waitFor(m => m.t === 'start');
  assert.equal(start.slots.filter(s => s.kind === 'bot').length, 6);
  assert.equal(start.slots.filter(s => s.kind === 'remote').length, 1);
  assert.equal(start.slots[start.localSlot].kind, 'human');
  // Keyframe inicial: base 0, 8 racers completos, prog/lat inteiros.
  const key = await a.waitFor(m => m.t === 'snapshot' && m.base === 0);
  assert.equal(key.racers.length, 8);
  for (const r of key.racers) {
    assert.ok(Number.isInteger(r.prog), 'prog inteiro (milésimos de volta)');
    assert.ok(Number.isInteger(r.lat), 'lat inteiro (cm)');
    assert.ok(r.h >= 0 && r.h <= 6283 && r.va >= 0 && r.va <= 6283);
    assert.ok(r.pos >= 1 && r.pos <= 8);
    assert.ok(r.item >= 0 && r.item <= 8);
    assert.ok(r.spec >= 0 && r.spec <= 100);
  }
  // Grade atrás da linha: prog negativo pequeno; lat ±320 cm.
  const mine0 = key.racers.find(r => r.slot === start.localSlot);
  assert.ok(mine0.prog <= 0 && mine0.prog > -100);
  assert.equal(Math.abs(mine0.lat), 320);
  // Input 60 Hz quantizado com redundância; ack confirma o seq.
  a.sendJson({ t: 'input', v: 1, seq: 3, tick: 0, steerQ: 76, slideQ: 76,
    zone: 2, brake: false, events: 0, baselineTick: 0,
    redundant: [[1, 0, 0, 0, 0, 0], [2, 76, 76, 2, 0, 0]] });
  const snap = await a.waitFor(m => m.t === 'snapshot' && m.ack >= 3 && m.tick > 0);
  // Baseline confirmada no próximo input: snapshot vira delta dela.
  a.sendJson({ t: 'input', v: 1, seq: 4, tick: snap.tick, steerQ: 76,
    slideQ: 76, zone: 2, brake: false, events: 0, baselineTick: snap.tick,
    redundant: [[3, 76, 76, 2, 0, 0]] });
  const delta = await a.waitFor(m =>
    m.t === 'snapshot' && m.tick > snap.tick && m.base === snap.tick);
  assert.ok(delta.racers.every(r => Number.isInteger(r.slot)));
  // Baseline desconhecida: cliente pede keyframe, servidor manda base 0.
  a.sendJson({ t: 'event', v: 1, kind: 'keyframe' });
  const key2 = await a.waitFor(m =>
    m.t === 'snapshot' && m.tick > delta.tick && m.base === 0);
  assert.equal(key2.racers.length, 8);
  a._roomId = start.roomId; a._slot = start.localSlot; a._token = start.token;
  globalThis._a = a;
});

test('zona 2 drifta (flag 1) e zona 1 só vira, sem drift', async () => {
  const a = globalThis._a;
  const room = app.kart.rooms.get(a._roomId);
  const kart = room.slots[a._slot].kart;
  a.sendJson({ t: 'input', v: 1, seq: 10, tick: room.tick, steerQ: 100,
    slideQ: 100, zone: 2, brake: false, events: 0, baselineTick: 0,
    redundant: [] });
  await sleep(150);
  assert.equal(kart.drifting, true);
  a.sendJson({ t: 'input', v: 1, seq: 11, tick: room.tick, steerQ: 25,
    slideQ: 25, zone: 1, brake: false, events: 0, baselineTick: 0,
    redundant: [] });
  await sleep(150);
  assert.equal(kart.drifting, false, 'slide pequeno encerra o drift');
});

test('entrada tardia substitui bot sem resetar o kart', async () => {
  await sleep(700); // corrida andando, bots já avançaram
  const room = [...app.kart.rooms.values()].find(r => r.state === 'racing');
  assert.ok(room, 'sala correndo existe');
  const botBefore = room.slots
    .map((s, i) => ({ s, i })).filter(x => x.s.bot)
    .sort((x, y) => x.s.kart.s - y.s.kart.s)[0];
  const sBefore = botBefore.s.kart.s;
  assert.ok(sBefore > -botBefore.i * 7, 'bot já saiu da posição de grade');
  const late = await guest('CCC', 2);
  queue(late);
  const start = await late.waitFor(m => m.t === 'start');
  assert.equal(start.roomId, room.id);
  assert.equal(start.localSlot, botBefore.i);
  const slot = room.slots[botBefore.i];
  assert.equal(slot.bot, false);
  assert.equal(slot.nick, 'CCC');
  assert.ok(slot.kart.s >= sBefore, 'kart assumido sem reset de progresso');
  const snap = await late.waitFor(m => m.t === 'snapshot' && m.base === 0);
  const mine = snap.racers.find(r => r.slot === botBefore.i);
  // prog em milésimos de volta: s/lengthM*1000.
  const expected = Math.round((sBefore / 1390) * 1000);
  assert.ok(mine.prog >= expected - 1, `prog ${mine.prog} >= ${expected}`);
  late._token = start.token; late._slot = botBefore.i; late._roomId = room.id;
  globalThis._late = late;
});

test('cair vira bot (drop) e rejoin com token retoma o mesmo lugar', async () => {
  const late = globalThis._late;
  const room = [...app.kart.rooms.values()].find(r => r.state === 'racing');
  late.terminate(); // caiu sem avisar
  await sleep(250);
  const slot = room.slots[late._slot];
  assert.equal(slot.bot, true, 'bot assumiu ao cair');
  const back = await connect();
  back.sendJson({ t: 'hello', v: 1, guestId: 'g-CCC', nick: 'CCC', charIdx: 2,
    parts: { body: 2, engine: 2, tire: 2, weapon: 2 } });
  await back.waitFor(m => m.t === 'welcome');
  back.sendJson({ t: 'rejoin', v: 1, roomId: late._roomId, token: late._token });
  const start = await back.waitFor(m => m.t === 'start');
  assert.equal(start.localSlot, late._slot);
  assert.equal(room.slots[late._slot].bot, false);
  assert.equal(room.slots[late._slot].nick, 'CCC');
});

test('inputs inválidos são clampados/ignorados, lixo não derruba', async () => {
  const ws = await guest('DDD', 3);
  ws.send('isso não é json');
  const err = await ws.waitFor(m => m.t === 'error' && m.code === 'bad_json');
  assert.ok(err);
  ws.sendJson({ t: 'voar', v: 1 });
  await ws.waitFor(m => m.t === 'error' && m.code === 'unknown_type');
  queue(ws); // entra na sala aberta substituindo bot
  const start = await ws.waitFor(m => m.t === 'start');
  ws.sendJson({ t: 'input', v: 1, seq: 10, tick: 0, steerQ: 99999,
    slideQ: 99999, zone: 9, brake: false, events: 1, baselineTick: 0,
    redundant: [] });
  ws.sendJson({ t: 'input', v: 1, seq: 10, tick: 0, steerQ: -99999,
    slideQ: -99999, zone: 0, brake: true, events: 0, baselineTick: 0,
    redundant: [] }); // duplicado: ignora
  ws.sendJson({ t: 'input', v: 1, seq: 'x', steerQ: 'muito' }); // inválido
  await sleep(200);
  const room = app.kart.rooms.get(start.roomId);
  const kart = room.slots[start.localSlot].kart;
  assert.equal(kart.steer, 1, 'steerQ clampado em +1 e duplicado ignorado');
  assert.equal(kart.zone, 2, 'zona clampada em 2');
  assert.equal(kart.lastSeq, 10);
});

test('chegada ordenada pelo servidor com finishOrder 1..8', async () => {
  const anyClient = clients.find(ws => ws.readyState === WebSocket.OPEN &&
    ws.inbox.some(m => m.t === 'start'));
  const result = await anyClient.waitFor(m => m.t === 'result', 15000);
  assert.equal(result.order.length, 8);
  assert.deepEqual(result.order.map(p => p.finishOrder), [1, 2, 3, 4, 5, 6, 7, 8]);
  const finished = result.order.filter(p => p.finishTimeMs !== null);
  assert.ok(finished.length >= 1, 'ao menos o vencedor cruzou');
  const times = finished.map(p => p.finishTimeMs);
  assert.deepEqual(times, [...times].sort((x, y) => x - y), 'tempos em ordem');
});

test('8 humanos na fila largam na hora, sem bot', async () => {
  const nicks = ['H01', 'H02', 'H03', 'H04', 'H05', 'H06', 'H07', 'H08'];
  const party = [];
  for (const nick of nicks) party.push(await guest(nick, 0));
  const t0 = Date.now();
  for (const ws of party) queue(ws);
  const start = await party[0].waitFor(m => m.t === 'start');
  assert.ok(Date.now() - t0 < 300, 'não esperou o waitMs da fila');
  assert.equal(start.slots.filter(s => s.kind !== 'bot').length, 8);
  assert.equal(start.slots.filter(s => s.kind === 'bot').length, 0);
  for (const ws of party) ws.close();
});

// ---- almas novas: layout, acelerada acumulativa, respawn ----
const soulKart = () => ({ speed: 30, souls: 0, soulBoost: 0, soulChain: 0,
  soulLastAt: 0, soulDecayRate: 0, soulCooldowns: new Map() });

test('layout de almas: 210–279 por mapa, fileiras retas de 6', () => {
  for (const id of MAP_IDS) {
    const layout = SOUL_LAYOUTS[id];
    assert.ok(layout.length >= 210 && layout.length <= 279,
      `${id}: ${layout.length} almas`);
    assert.equal(layout.length % SOULS.perRow, 0);
    const rows = new Map();
    for (const soul of layout) {
      if (!rows.has(soul.row)) rows.set(soul.row, []);
      rows.get(soul.row).push(soul);
    }
    for (const row of rows.values()) {
      assert.equal(row.length, 6);
      assert.ok(row.every(x => x.lat === row[0].lat),
        'fileira reta na mesma faixa lateral');
    }
  }
});

test('alma dá acelerada acumulativa com catch-up e teto', () => {
  const leader = soulKart();
  const one = applySoulCollect(leader, 0, 10_000, 0);
  assert.equal(one.inc, 0.75);
  assert.equal(one.push, 0.29);
  const far = soulKart();
  const oneFar = applySoulCollect(far, 120, 10_000, 0);
  assert.equal(oneFar.inc, 1.80);
  assert.equal(oneFar.push, 0.59);
  // Fileira de 6: líder ~+2,17 de teto; 60 m atrás bate o teto 3,6.
  const rowLeader = soulKart();
  for (let i = 0; i < 6; i++) applySoulCollect(rowLeader, 0, 10_000 + i * 132, 0);
  assert.ok(Math.abs(rowLeader.soulBoost - 2.17) < 0.05,
    `líder fileira 6: ${rowLeader.soulBoost}`);
  assert.equal(rowLeader.soulChain, 6);
  const rowBehind = soulKart();
  for (let i = 0; i < 6; i++) applySoulCollect(rowBehind, 60, 10_000 + i * 132, 0);
  assert.equal(rowBehind.soulBoost, SOULS.boostCap);
  // Cadeia trava em 8 e o teto nunca passa de 3,6.
  for (let i = 0; i < 6; i++) applySoulCollect(rowBehind, 300, 11_000 + i * 132, 0);
  assert.equal(rowBehind.soulChain, 8);
  assert.ok(rowBehind.soulBoost <= SOULS.boostCap);
});

test('impulso da alma decai a zero em ~0,8 s ao parar', () => {
  const k = soulKart();
  for (let i = 0; i < 6; i++) applySoulCollect(k, 120, 10_000 + i * 132, 0);
  assert.equal(k.soulBoost, SOULS.boostCap);
  let t = k.soulLastAt + SOULS.decayGraceMs;
  for (let i = 0; i < 24; i++) { t += 1000 / 60; decaySoulBoost(k, t, 1 / 60); }
  assert.ok(k.soulBoost > 1 && k.soulBoost < SOULS.boostCap, 'decaindo');
  for (let i = 0; i < 24; i++) { t += 1000 / 60; decaySoulBoost(k, t, 1 / 60); }
  assert.equal(k.soulBoost, 0);
  assert.equal(k.soulChain, 0);
});

test('respawn imediato: outro kart pega a mesma alma, mesmo kart espera 1 s', () => {
  const a = soulKart(), b = soulKart();
  assert.ok(soulReady(a, 42, 10_000));
  markSoulCollected(a, 42, 10_000);
  assert.ok(soulReady(b, 42, 10_001), 'alma volta na hora para quem vem atrás');
  assert.ok(!soulReady(a, 42, 10_500), 'mesmo kart em cooldown');
  assert.ok(soulReady(a, 42, 11_000), 'cooldown de 1 s vencido');
  assert.ok(soulReady(a, 43, 10_100), 'outra alma da fileira livre');
});

test('Coral ganha alma em dobro e guarda até 12; demais até 10', () => {
  const coral = soulKart();
  const got = applySoulCollect(coral, 0, 10_000, 4);
  assert.equal(got.gain, 2);
  coral.souls = 11;
  applySoulCollect(coral, 0, 10_132, 4);
  assert.equal(coral.souls, 12);
  const other = soulKart();
  other.souls = 10;
  applySoulCollect(other, 0, 10_000, 0);
  assert.equal(other.souls, 10);
});

// ---- vácuo / slipstream: esteira alinhada enche carga ----
const vacKart = (over = {}) => ({ s: 100, lat: 0, speed: 30,
  spinUntil: 0, finished: false, vacuumCharge: 0, vacuumForce: 0, ...over });

test('vácuo: força da esteira por gap e alinhamento', () => {
  const me = vacKart();
  const at = (gap, dLat = 0, over = {}) =>
    vacuumForce(me, vacKart({ s: me.s + gap, lat: dLat, ...over }), 10_000);
  assert.equal(at(10), 1, 'gap 10 m alinhado = força cheia');
  assert.equal(at(6), 1);
  assert.equal(at(15), 1);
  assert.ok(Math.abs(at(3) - 0.7) < 1e-9, 'a 3 m força 0,7');
  assert.ok(Math.abs(at(4.5) - 0.85) < 1e-9);
  assert.ok(Math.abs(at(20.5) - 0.5) < 1e-9, 'decaindo até 26 m');
  assert.equal(at(26), 0);
  assert.equal(at(30), 0, 'longe demais');
  assert.equal(at(2), 0, 'perto demais');
  assert.equal(at(-10), 0, 'atrás não dá esteira');
  assert.equal(at(10, 1.2), 1, 'alinhamento cheio até 1,2 m');
  assert.ok(Math.abs(at(10, 2.1) - 0.5) < 1e-9);
  assert.equal(at(10, 3.0), 0, 'desalinhado aos 3,0 m');
  assert.equal(at(10, 4.5), 0);
  // Condições: velocidades mínimas, spin e chegada zeram a esteira.
  assert.equal(vacuumForce(vacKart({ speed: 9 }), vacKart({ s: 110 }), 10_000), 0);
  assert.equal(at(10, 0, { speed: 13 }), 0, 'kart da frente lento demais');
  assert.equal(at(10, 0, { spinUntil: 10_500 }), 0, 'da frente rodando');
  assert.equal(vacuumForce(vacKart({ spinUntil: 10_500 }), vacKart({ s: 110 }), 10_000), 0);
  assert.equal(at(10, 0, { finished: true }), 0);
});

test('vácuo: alinhado acumula até carga 1 e teto +3,0', () => {
  const me = vacKart();
  const ahead = vacKart({ s: 110 });
  // 1 s na esteira cheia: carga 0,55.
  for (let i = 0; i < 60; i++) updateVacuum(me, [me, ahead], 10_000, 1 / 60);
  assert.ok(Math.abs(me.vacuumCharge - 0.55) < 0.01, `carga ${me.vacuumCharge}`);
  assert.ok(Math.abs(vacuumBoost(me) - 3.0 * 0.55) < 0.03);
  assert.ok(Math.abs(vacuumAccelMul(me) - (1 + 0.45 * 0.55)) < 0.01);
  // Segue na esteira: trava em 1, teto +3,0 e aceleração ×1,45.
  for (let i = 0; i < 240; i++) updateVacuum(me, [me, ahead], 10_000, 1 / 60);
  assert.equal(me.vacuumCharge, 1);
  assert.equal(vacuumBoost(me), VACUUM.capBoost);
  assert.equal(vacuumBoost(me), 3.0);
  assert.ok(Math.abs(vacuumAccelMul(me) - 1.45) < 1e-9);
  // Só a melhor esteira conta: duas fracas não somam.
  const me2 = vacKart();
  const weak1 = vacKart({ s: 120.5, lat: 2.1 }); // força 0,5×0,5=0,25
  const weak2 = vacKart({ s: 120.5, lat: -2.1 });
  const force = updateVacuum(me2, [me2, weak1, weak2], 10_000, 1 / 60);
  assert.ok(Math.abs(force - 0.25) < 1e-9, `melhor esteira ${force}`);
});

test('vácuo: desalinhado não acumula e carga decai fora da esteira', () => {
  const me = vacKart({ vacuumCharge: 0.8 });
  const side = vacKart({ s: 110, lat: 4.5 });
  for (let i = 0; i < 60; i++) updateVacuum(me, [me, side], 10_000, 1 / 60);
  assert.ok(Math.abs(me.vacuumCharge - 0.35) < 0.01,
    `desalinhado só decai: ${me.vacuumCharge}`);
  // Fora da esteira de vez: zera em carga/0,45 s.
  for (let i = 0; i < 60; i++) updateVacuum(me, [me], 10_000, 1 / 60);
  assert.equal(me.vacuumCharge, 0);
  // Rodando decai ×2,4.
  const spinning = vacKart({ vacuumCharge: 1, spinUntil: 99_000 });
  for (let i = 0; i < 30; i++) updateVacuum(spinning, [spinning], 10_000, 1 / 60);
  assert.ok(Math.abs(spinning.vacuumCharge - (1 - 0.45 * 2.4 * 0.5)) < 0.01,
    `spin decai rápido: ${spinning.vacuumCharge}`);
});

test('vácuo: bot atrás alinhado também ganha carga e velocidade', async () => {
  // Sala da corrida anterior (8 humanos que saíram = 8 bots).
  let room = [...app.kart.rooms.values()].find(r => r.state === 'racing');
  for (let i = 0; i < 20 && !room; i++) {
    await sleep(100);
    room = [...app.kart.rooms.values()].find(r => r.state === 'racing');
  }
  assert.ok(room, 'sala correndo existe');
  const ahead = room.slots[0], follower = room.slots[1];
  assert.ok(ahead.bot && follower.bot, 'os dois são bots');
  for (let i = 2; i < 8; i++) {
    Object.assign(room.slots[i].kart,
      { s: -200 - i * 10, lat: 6, speed: 0, vacuumCharge: 0 });
  }
  Object.assign(ahead.kart, { s: 20, lat: 0, latVel: 0, speed: 30,
    drifting: false, boostUntil: 0, spinUntil: 0, soulBoost: 0, vacuumCharge: 0 });
  Object.assign(follower.kart, { s: 10, lat: 0, latVel: 0, speed: 30,
    drifting: false, boostUntil: 0, spinUntil: 0, soulBoost: 0, vacuumCharge: 0 });
  await sleep(400);
  assert.ok(follower.kart.vacuumCharge > 0.05,
    `bot acumulou vácuo: ${follower.kart.vacuumCharge}`);
  assert.ok(follower.kart.speed > 30,
    `bot ganhou velocidade: ${follower.kart.speed}`);
});

// ---- turbo devolve a velocidade máxima (regra 2026-12-31) ----
test('turbo: parado/lento volta à máxima base na hora; na máxima, sem salto extra', () => {
  const stopped = { speed: 0, boostUntil: 0, spinUntil: 99_000 };
  applySpeedBoost(stopped, 5_000);
  assert.equal(stopped.speed, PHYS.vmax, 'parado volta à máxima base');
  assert.equal(stopped.boostUntil, 5_000, 'duração do impulso preservada');
  assert.equal(stopped.spinUntil, 99_000, 'giro não encurta');
  const slow = { speed: 12, boostUntil: 9_000 };
  applySpeedBoost(slow, 5_000, true);
  assert.equal(slow.speed, PHYS.vmax, 'lento volta à máxima base');
  assert.equal(slow.boostUntil, 9_000, 'pad/drift não encurtam boost ativo');
  const atMax = { speed: PHYS.vmax, boostUntil: 0 };
  applySpeedBoost(atMax, 5_000);
  assert.equal(atMax.speed, PHYS.vmax, 'já na máxima: nenhum salto extra');
  const above = { speed: 44, boostUntil: 0 };
  applySpeedBoost(above, 5_000, true);
  assert.equal(above.speed, 44, 'acima da máxima: bônus é só teto/duração');
});

test('turbo na sala: pad e item devolvem a máxima ao kart lento/parado', async () => {
  const ws = await guest('TUR', 0);
  queue(ws);
  const start = await ws.waitFor(m => m.t === 'start');
  const room = app.kart.rooms.get(start.roomId);
  for (let i = 0; i < 40 && room.state !== 'racing'; i++) await sleep(100);
  assert.equal(room.state, 'racing');
  room.event = null;
  room.nextEventAt = Date.now() + 60_000;
  room.firstFinishAt = 0;
  room.slots.forEach((slot, i) => Object.assign(slot.kart, {
    s: -200 - i * 10, lat: 6, latVel: 0, speed: 0, finished: false,
    place: null, boostUntil: 0, spinUntil: 0, item: null,
    drifting: false, driftCharge: 0, soulBoost: 0, vacuumCharge: 0 }));
  const mine = room.slots[start.localSlot].kart;
  // Lento (3 m/s) cruzando o pad de 0,18 da volta: volta à máxima.
  const padAt = 0.18 * TRACKS[room.mapId].lengthM;
  Object.assign(mine, { s: padAt - 0.1, lat: 0, latVel: 0, speed: 3,
    padMark: '', steer: 0, zone: 0, brake: false });
  // A volta de teste é curta (chegada em ~41 m) e o pad fica depois
  // dela: segura o finished até cruzar o pad, senão o passo seguinte
  // nem avalia o pad.
  for (let i = 0; i < 50 && mine.boostUntil <= Date.now(); i++) {
    mine.finished = false; room.firstFinishAt = 0;
    await sleep(10);
  }
  assert.ok(mine.boostUntil > Date.now(),
    `pad disparou o turbo (state=${room.state} s=${mine.s} speed=${mine.speed} ` +
    `finished=${mine.finished} padMark=${mine.padMark} boostUntil=${mine.boostUntil})`);
  assert.ok(mine.speed >= PHYS.vmax - 1,
    `pad devolveu a máxima: ${mine.speed} (sem a regra seria ~5)`);
  // Parado usando item de turbo: idem, pelo input do cliente.
  Object.assign(mine, { s: 10, lat: 0, latVel: 0, speed: 0,
    finished: false, place: null, boostUntil: 0, item: 'boost' });
  room.firstFinishAt = 0;
  ws.sendJson({ t: 'input', v: 1, seq: mine.lastSeq + 1, tick: room.tick,
    steerQ: 0, slideQ: 0, zone: 0, brake: false, events: 1,
    baselineTick: 0, redundant: [] });
  await sleep(120);
  assert.equal(mine.item, null, 'item consumido');
  assert.ok(mine.boostUntil > Date.now(), 'item disparou o turbo');
  assert.ok(mine.speed >= PHYS.vmax,
    `item devolveu a máxima: ${mine.speed} (sem a regra seria ~3)`);
  ws.close();
});
