'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const { createSignalingServer } = require('../server');

let app, base;
before(async () => {
  app = createSignalingServer({
    port: 0, host: '127.0.0.1',
    allowedOrigins: ['https://muse.ai'],
  });
  const addr = await app.listen();
  base = `ws://127.0.0.1:${addr.port}/ws`;
});
after(async () => { await app.close(); });

test('origem fora da lista é recusada com 403', async () => {
  const status = await new Promise((resolve) => {
    const ws = new WebSocket(base, { origin: 'https://site-malicioso.example' });
    ws.on('error', (err) => resolve(err.message));
    ws.on('open', () => resolve('abriu'));
  });
  assert.match(String(status), /403/);
});

test('origem do jogo é aceita', async () => {
  const ws = new WebSocket(base, { origin: 'https://muse.ai' });
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  ws.terminate();
});
