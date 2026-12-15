'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createSignalingServer } = require('../server');

let app, httpBase, wsBase;
const sockets = [];

before(async () => {
  app = createSignalingServer({
    port: 0, host: '127.0.0.1',
    roomIdleTtlMs: 10_000, reconnectGraceMs: 2_000, cleanupIntervalMs: 50,
    httpClientStaleMs: 600, httpPollWaitMs: 5_000,
    rateLimitMax: 500, rateLimitWindowMs: 10_000,
  });
  const addr = await app.listen();
  httpBase = `http://127.0.0.1:${addr.port}`;
  wsBase = `ws://127.0.0.1:${addr.port}/ws`;
});
after(async () => {
  for (const ws of sockets) { try { ws.terminate(); } catch {} }
  await app.close();
});

// Cliente só-HTTP: manda mensagem e faz long-poll, como o jogo fará
// quando o WebSocket não abrir. Corpo text/plain = requisição simples,
// sem preflight CORS (o caminho frágil no notebook).
function httpClient() {
  const c = { token: null, inbox: [], waiters: [] };
  const deliver = (messages) => {
    for (const m of messages) {
      const i = c.waiters.findIndex(w => w.type === m.type);
      if (i >= 0) c.waiters.splice(i, 1)[0].resolve(m);
      else c.inbox.push(m);
    }
  };
  const post = async (path, body) => {
    const res = await fetch(httpBase + path, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://muse.ai' },
      body: JSON.stringify({ clientToken: c.token, ...body }),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    if (data.clientToken) c.token = data.clientToken;
    deliver(data.messages || []);
    return data;
  };
  c.send = (msg) => post('/http/message', { msg });
  c.pollOnce = () => post('/http/poll', { waitMs: 3000 });
  c.next = async (type, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = c.inbox.findIndex(m => m.type === type);
      if (i >= 0) return c.inbox.splice(i, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout esperando "${type}" via HTTP`);
      await Promise.race([
        c.pollOnce(),
        new Promise(r => setTimeout(r, Math.min(left, 3500))),
      ]);
    }
  };
  return c;
}

test('dois clientes só-HTTP pareiam na fila, trocam signal e ficam prontos', async () => {
  const a = httpClient();
  await a.send({ type: 'queue-join', character: 'gnarkill', name: 'GM' });
  const waiting = await a.next('queue-waiting');
  assert.equal(waiting.position, 1);

  const b = httpClient();
  await b.send({ type: 'queue-join', character: 'momo', name: 'ADM' });
  const matchedB = await b.next('matched');
  assert.equal(matchedB.role, 'guest');
  const matchedA = await a.next('matched');
  assert.equal(matchedA.role, 'host');
  assert.equal(matchedA.code, matchedB.code);
  assert.equal(matchedA.room.guest.name, 'ADM');

  await a.send({ type: 'signal', kind: 'offer', payload: { sdp: 'OFERTA-HTTP' } });
  const offer = await b.next('signal');
  assert.equal(offer.from, 'host');
  assert.equal(offer.payload.sdp, 'OFERTA-HTTP');

  await b.send({ type: 'signal', kind: 'answer', payload: { sdp: 'RESPOSTA-HTTP' } });
  const answer = await a.next('signal');
  assert.equal(answer.payload.sdp, 'RESPOSTA-HTTP');

  await a.send({ type: 'ready', ready: true, character: 'gnarkill' });
  await a.next('ready-state'); // eco do próprio pronto
  await b.next('ready-state');
  await b.send({ type: 'ready', ready: true, character: 'momo' });
  const both = await a.next('ready-state');
  assert.equal(both.bothReady, true);
});

test('cliente HTTP pareia com cliente WebSocket (celular x notebook)', async () => {
  const ws = new WebSocket(wsBase);
  sockets.push(ws);
  const wsInbox = [];
  const wsWaiters = [];
  ws.on('message', (data) => {
    const m = JSON.parse(data.toString());
    const i = wsWaiters.findIndex(w => w.type === m.type);
    if (i >= 0) wsWaiters.splice(i, 1)[0].resolve(m);
    else wsInbox.push(m);
  });
  const wsNext = (type) => {
    const i = wsInbox.findIndex(m => m.type === type);
    if (i >= 0) return Promise.resolve(wsInbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      wsWaiters.push({ type, resolve });
      setTimeout(() => reject(new Error(`timeout WS "${type}"`)), 4000);
    });
  };
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  await wsNext('welcome');
  ws.send(JSON.stringify({ type: 'queue-join', character: 'gnarkill', name: 'GM' }));
  await wsNext('queue-waiting');

  const http = httpClient();
  await http.send({ type: 'queue-join', character: 'yuki', name: 'ADM' });
  const matchedHttp = await http.next('matched');
  const matchedWs = await wsNext('matched');
  assert.equal(matchedHttp.code, matchedWs.code);
  assert.equal(matchedWs.role, 'host');
  assert.equal(matchedHttp.role, 'guest');

  ws.send(JSON.stringify({ type: 'signal', kind: 'offer', payload: { sdp: 'WS-PARA-HTTP' } }));
  const offer = await http.next('signal');
  assert.equal(offer.payload.sdp, 'WS-PARA-HTTP');
});

test('cancelar a fila via HTTP não pareia com fantasma', async () => {
  const a = httpClient();
  await a.send({ type: 'queue-join', character: 'rei' });
  await a.next('queue-waiting');
  await a.send({ type: 'queue-cancel' });
  await a.next('queue-cancelled');

  const b = httpClient();
  await b.send({ type: 'queue-join', character: 'momo' });
  const waiting = await b.next('queue-waiting');
  assert.equal(waiting.position, 1);
  await b.send({ type: 'queue-cancel' });
  await b.next('queue-cancelled');
});

test('cliente HTTP que some da fila expira e não pareia', async () => {
  const ghost = httpClient();
  await ghost.send({ type: 'queue-join', character: 'rei' });
  await ghost.next('queue-waiting');
  // Sem poll por mais que httpClientStaleMs (600ms) + cleanup.
  await new Promise(r => setTimeout(r, 900));
  const b = httpClient();
  await b.send({ type: 'queue-join', character: 'momo' });
  const waiting = await b.next('queue-waiting');
  assert.equal(waiting.position, 1);
  await b.send({ type: 'queue-cancel' });
});

test('token HTTP desconhecido responde 410 session_expired', async () => {
  const res = await fetch(httpBase + '/http/poll', {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ clientToken: 'token-que-nao-existe', waitMs: 0 }),
  });
  assert.equal(res.status, 410);
  const data = await res.json();
  assert.equal(data.error, 'session_expired');
});

test('sala por código também funciona via HTTP (create/join/presence)', async () => {
  const host = httpClient();
  await host.send({ type: 'create', character: 'gnarkill' });
  const created = await host.next('created');
  assert.match(created.code, /^[A-Z2-9]{6}$/);

  const guest = httpClient();
  await guest.send({ type: 'join', code: created.code, character: 'yuki' });
  const joined = await guest.next('joined');
  assert.equal(joined.role, 'guest');
  const peerJoined = await host.next('peer-joined');
  assert.equal(peerJoined.room.guest.character, 'yuki');
});

test('rota GET (proxy) pareia e remonta mensagem fatiada', async () => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const getClient = () => {
    const c = { token: null, inbox: [] };
    const call = async (path, body) => {
      const res = await fetch(`${httpBase}${path}?d=${enc({ clientToken: c.token, ...body })}&r=${Math.random()}`);
      const data = await res.json();
      assert.equal(res.status, 200, JSON.stringify(data));
      if (data.clientToken) c.token = data.clientToken;
      c.inbox.push(...(data.messages || []));
      return data;
    };
    c.send = (msg) => call('/http/get', { msg });
    c.poll = () => call('/http/pollget', { waitMs: 0 });
    c.next = async (type) => {
      for (let i = 0; i < 40; i++) {
        const j = c.inbox.findIndex(m => m.type === type);
        if (j >= 0) return c.inbox.splice(j, 1)[0];
        await c.poll();
      }
      throw new Error(`timeout GET esperando "${type}"`);
    };
    return c;
  };
  const a = getClient();
  await a.send({ type: 'queue-join', character: 'gnarkill', name: 'GM' });
  assert.equal((await a.next('queue-waiting')).position, 1);
  const b = getClient();
  await b.send({ type: 'queue-join', character: 'momo', name: 'ADM' });
  const matchedB = await b.next('matched');
  const matchedA = await a.next('matched');
  assert.equal(matchedA.code, matchedB.code);
  // Offer grande fatiada em pedaços de ~40 chars, fora de ordem.
  const whole = JSON.stringify({ type: 'signal', kind: 'offer',
    payload: { sdp: 'SDP-' + 'x'.repeat(300) } });
  const parts = [];
  for (let i = 0; i < whole.length; i += 40) parts.push(whole.slice(i, i + 40));
  const order = parts.map((_, i) => i).reverse();
  for (const i of order)
    await a.send({ type: '__chunk', id: 'c1', i, n: parts.length, data: parts[i] });
  const offer = await b.next('signal');
  assert.equal(offer.payload.sdp.length, 304);
});
