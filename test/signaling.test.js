'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createSignalingServer } = require('../server');

let app, base;
const clients = [];

function connect(origin) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base, origin ? { origin } : undefined);
    const queue = [];
    const waiters = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      const i = waiters.findIndex(w => w.type === msg.type);
      if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
      else queue.push(msg);
    });
    ws.next = (type, timeoutMs = 3000) => {
      const i = queue.findIndex(m => m.type === type);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((res, rej) => {
        const w = { type, resolve: res };
        waiters.push(w);
        setTimeout(() => rej(new Error(`timeout esperando "${type}"`)), timeoutMs);
      });
    };
    ws.sendJson = (obj) => ws.send(JSON.stringify(obj));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    clients.push(ws);
  });
}

before(async () => {
  app = createSignalingServer({
    port: 0, host: '127.0.0.1',
    roomIdleTtlMs: 400, reconnectGraceMs: 300, cleanupIntervalMs: 50,
    rateLimitMax: 30, rateLimitWindowMs: 1000,
  });
  const addr = await app.listen();
  base = `ws://127.0.0.1:${addr.port}/ws`;
});
after(async () => {
  for (const ws of clients) { try { ws.terminate(); } catch {} }
  await app.close();
});

test('criar sala gera código de 6 caracteres e papel host', async () => {
  const host = await connect();
  await host.next('welcome');
  host.sendJson({ type: 'create', character: 'gnarkill' });
  const created = await host.next('created');
  assert.match(created.code, /^[A-Z2-9]{6}$/);
  assert.equal(created.role, 'host');
  assert.ok(created.token.length >= 16);
  assert.equal(created.room.host.character, 'gnarkill');
});

test('entrar na sala, presença e troca offer/answer/ICE', async () => {
  const host = await connect(); await host.next('welcome');
  host.sendJson({ type: 'create', character: 'gnarkill' });
  const { code } = await host.next('created');

  const guest = await connect(); await guest.next('welcome');
  guest.sendJson({ type: 'join', code, character: 'yuki' });
  const joined = await guest.next('joined');
  assert.equal(joined.role, 'guest');
  assert.equal(joined.room.host.character, 'gnarkill');

  const peerJoined = await host.next('peer-joined');
  assert.equal(peerJoined.room.guest.character, 'yuki');

  host.sendJson({ type: 'signal', kind: 'offer', payload: { sdp: 'OFERTA-GRANDE' } });
  const offer = await guest.next('signal');
  assert.equal(offer.from, 'host'); assert.equal(offer.kind, 'offer');
  assert.equal(offer.payload.sdp, 'OFERTA-GRANDE');

  guest.sendJson({ type: 'signal', kind: 'answer', payload: { sdp: 'RESPOSTA' } });
  const answer = await host.next('signal');
  assert.equal(answer.kind, 'answer');

  guest.sendJson({ type: 'signal', kind: 'ice', payload: { candidate: 'candidate:1 ...' } });
  const ice = await host.next('signal');
  assert.equal(ice.kind, 'ice');

  host.sendJson({ type: 'ready', ready: true });
  await host.next('ready-state');
  await guest.next('ready-state'); // aviso do host pronto
  guest.sendJson({ type: 'ready', ready: true });
  const both = await guest.next('ready-state');
  assert.equal(both.bothReady, true);
});

test('sala cheia e sala inexistente são recusadas', async () => {
  const host = await connect(); await host.next('welcome');
  host.sendJson({ type: 'create' });
  const { code } = await host.next('created');
  const guest = await connect(); await guest.next('welcome');
  guest.sendJson({ type: 'join', code });
  await guest.next('joined');

  const third = await connect(); await third.next('welcome');
  third.sendJson({ type: 'join', code });
  const full = await third.next('error');
  assert.equal(full.code, 'room_full');

  third.sendJson({ type: 'join', code: 'ZZZZZZ' });
  const missing = await third.next('error');
  assert.equal(missing.code, 'room_not_found');
});

test('reconexão com token retoma o lugar e avisa o rival', async () => {
  const host = await connect(); await host.next('welcome');
  host.sendJson({ type: 'create', character: 'rei' });
  const { code, token } = await host.next('created');
  const guest = await connect(); await guest.next('welcome');
  guest.sendJson({ type: 'join', code, character: 'momo' });
  await guest.next('joined');
  await host.next('peer-joined');

  host.terminate(); // caiu sem avisar
  const dropped = await guest.next('peer-disconnected');
  assert.equal(dropped.role, 'host');

  const host2 = await connect(); await host2.next('welcome');
  host2.sendJson({ type: 'resume', code, token });
  const resumed = await host2.next('resumed');
  assert.equal(resumed.role, 'host');
  assert.equal(resumed.room.guest.character, 'momo');
  const back = await guest.next('peer-reconnected');
  assert.equal(back.role, 'host');

  // token errado não retoma lugar de ninguém
  const impostor = await connect(); await impostor.next('welcome');
  impostor.sendJson({ type: 'resume', code, token: 'token-errado' });
  const denied = await impostor.next('error');
  assert.equal(denied.code, 'bad_token');
});

test('sala parada expira e é limpa', async () => {
  const host = await connect(); await host.next('welcome');
  host.sendJson({ type: 'create' });
  const { code } = await host.next('created');
  assert.ok(app.rooms.has(code));
  await new Promise(r => setTimeout(r, 900)); // TTL 400ms + limpeza 50ms
  assert.equal(app.rooms.has(code), false);
});

test('rate limit corta conexão abusiva', async () => {
  const ws = await connect(); await ws.next('welcome');
  const closed = new Promise(res => ws.on('close', (code) => res(code)));
  for (let i = 0; i < 40; i++) ws.sendJson({ type: 'ping', ts: i });
  const err = await ws.next('error');
  assert.equal(err.code, 'rate_limited');
  assert.equal(await closed, 1008);
});

test('mensagem gigante é recusada pelo limite de payload', async () => {
  const ws = await connect(); await ws.next('welcome');
  const closed = new Promise(res => ws.on('close', (code) => res(code)));
  ws.send(JSON.stringify({ type: 'signal', kind: 'offer', payload: 'x'.repeat(200 * 1024) }));
  const code = await closed;
  assert.ok(code === 1009 || code === 1006, `close code ${code}`);
});

test('health responde ok', async () => {
  const addr = app.httpServer.address();
  const res = await fetch(`http://127.0.0.1:${addr.port}/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
});

test('matchmaking junta dois jogadores procurando partida', async () => {
  const a = await connect(); await a.next('welcome');
  a.sendJson({ type: 'queue-join', character: 'gnarkill' });
  const waiting = await a.next('queue-waiting');
  assert.equal(waiting.position, 1);

  const b = await connect(); await b.next('welcome');
  b.sendJson({ type: 'queue-join', character: 'momo' });
  const matchedB = await b.next('matched');
  const matchedA = await a.next('matched');
  assert.equal(matchedA.code, matchedB.code);
  assert.equal(matchedA.role, 'host');
  assert.equal(matchedB.role, 'guest');
  assert.equal(matchedA.room.guest.character, 'momo');
  assert.equal(matchedB.room.host.character, 'gnarkill');

  // Depois do pareamento, sinalização e pronto funcionam como numa sala normal.
  a.sendJson({ type: 'signal', kind: 'offer', payload: { sdp: 'OFERTA-MATCH' } });
  const offer = await b.next('signal');
  assert.equal(offer.payload.sdp, 'OFERTA-MATCH');
  a.sendJson({ type: 'ready', ready: true, character: 'gnarkill' });
  b.sendJson({ type: 'ready', ready: true, character: 'momo' });
  const ready1 = await a.next('ready-state');
  const ready = ready1.bothReady ? ready1 : await a.next('ready-state');
  assert.equal(ready.bothReady, true);
});

test('cancelar a fila e cair da fila não pareiam com fantasma', async () => {
  const a = await connect(); await a.next('welcome');
  a.sendJson({ type: 'queue-join', character: 'yuki' });
  await a.next('queue-waiting');
  a.sendJson({ type: 'queue-cancel' });
  await a.next('queue-cancelled');

  const b = await connect(); await b.next('welcome');
  b.sendJson({ type: 'queue-join', character: 'rei' });
  const waitingB = await b.next('queue-waiting');
  assert.equal(waitingB.position, 1);
  b.close();
  await new Promise(r => setTimeout(r, 150));

  const c = await connect(); await c.next('welcome');
  c.sendJson({ type: 'queue-join', character: 'gnarkill' });
  const waitingC = await c.next('queue-waiting');
  assert.equal(waitingC.position, 1);
  c.sendJson({ type: 'queue-cancel' });
  await c.next('queue-cancelled');
});
