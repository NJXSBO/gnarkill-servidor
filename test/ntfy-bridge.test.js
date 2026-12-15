'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSignalingServer } = require('../server');

// ntfy simulado: stream de entrada controlado pelo teste e publicações
// de saída capturadas por tópico.
function fakeNtfy() {
  const published = new Map(); // topic -> [body]
  let controller;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  const fetchImpl = async (url, init = {}) => {
    if (!init.method || init.method === 'GET')
      return { ok: true, status: 200, body: stream };
    const topic = String(url).split('/').pop();
    if (!published.has(topic)) published.set(topic, []);
    published.get(topic).push(init.body);
    return { ok: true, status: 200 };
  };
  const inbound = (cid, msg) => {
    const line = JSON.stringify({ event: 'message',
      message: JSON.stringify({ cid, msg }) }) + '\n';
    controller.enqueue(new TextEncoder().encode(line));
  };
  const replies = (cid) => (published.get(`duelo-teste-r-${cid}`) || [])
    .map(b => { try { return JSON.parse(b); } catch { return null; } })
    .filter(Boolean);
  return { fetchImpl, inbound, replies };
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, what) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(20); }
  throw new Error('timeout: ' + what);
}

test('ponte ntfy: dois clientes pareiam e trocam signal fatiado', async () => {
  const fake = fakeNtfy();
  const app = createSignalingServer({
    port: 0, host: '127.0.0.1', cleanupIntervalMs: 50,
    ntfy: { base: 'https://ntfy.invalid', topic: 'duelo-teste',
            fetchImpl: fake.fetchImpl },
  });
  await app.listen();
  try {
    fake.inbound('cliente-a1', { type: 'queue-join', character: 'gnarkill', name: 'GM' });
    await until(() => fake.replies('cliente-a1')
      .some(m => m.type === 'queue-waiting'), 'A na fila');
    fake.inbound('cliente-b2', { type: 'queue-join', character: 'momo', name: 'ADM' });
    await until(() => fake.replies('cliente-b2')
      .some(m => m.type === 'matched'), 'B pareado');
    await until(() => fake.replies('cliente-a1')
      .some(m => m.type === 'matched'), 'A pareado');
    const ma = fake.replies('cliente-a1').find(m => m.type === 'matched');
    const mb = fake.replies('cliente-b2').find(m => m.type === 'matched');
    assert.equal(ma.code, mb.code);
    // Offer grande do A fatiada em envelopes __chunk.
    const whole = JSON.stringify({ type: 'signal', kind: 'offer',
      payload: { sdp: 'SDP-' + 'y'.repeat(500) } });
    const parts = [];
    for (let i = 0; i < whole.length; i += 60) parts.push(whole.slice(i, i + 60));
    parts.forEach((data, i) => fake.inbound('cliente-a1',
      { type: '__chunk', id: 'o1', i, n: parts.length, data }));
    await until(() => fake.replies('cliente-b2')
      .some(m => m.type === 'signal'), 'offer no B');
    const offer = fake.replies('cliente-b2').find(m => m.type === 'signal');
    assert.equal(offer.payload.sdp.length, 504);
  } finally {
    await app.close();
  }
});
