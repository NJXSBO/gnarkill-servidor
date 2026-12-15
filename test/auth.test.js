'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createSignalingServer } = require('../server');
const { MemoryStore } = require('../memory-store');

let app, base, store;

before(async () => {
  store = new MemoryStore();
  app = createSignalingServer({ port: 0, accountsStore: store });
  const addr = await app.listen();
  base = `http://127.0.0.1:${addr.port}`;
});
after(async () => { await app.close(); });

const post = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://muse.ai', ...headers },
  body: JSON.stringify(body),
});

test('health indica accounts true com store injetado', async () => {
  const r = await fetch(base + '/health');
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.accounts, true);
});

test('registro cria conta, devolve token e perfil; duplicado dá 409', async () => {
  const r = await post('/auth/register', { username: 'Testador', password: 'senha-bem-forte' });
  assert.equal(r.status, 201);
  const j = await r.json();
  assert.equal(j.profile.username, 'Testador');
  assert.equal(j.profile.elo, 1000);
  assert.ok(j.token);
  const dup = await post('/auth/register', { username: 'testador', password: 'outra-senha-forte' });
  assert.equal(dup.status, 409);
});

test('login aceita username de 2 letras (conta GM) e rejeita senha errada sem revelar usuário', async () => {
  // Conta curta criada direto no store, como a GM já existe no Neon.
  const { AccountsService } = require('../accounts');
  const svc = new AccountsService(store);
  // register exige 3-20; então semeia via store com hash do serviço de teste:
  const crypto = require('crypto');
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = `scrypt$${salt}$${crypto.scryptSync('segredo-teste', salt, 64).toString('base64url')}`;
  await store.createUser({ id: 'usr_gm', username: 'GM', usernameLower: 'gm', displayName: 'GM',
    passwordHash: hash, xp: 0, elo: 1000, points: 0, wins: 0, losses: 0, draws: 0, createdAt: Date.now() });
  void svc;
  const ok = await post('/auth/login', { username: 'gm', password: 'segredo-teste' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).profile.username, 'GM');
  const wrong = await post('/auth/login', { username: 'GM', password: 'errada-errada' });
  const ghost = await post('/auth/login', { username: 'NaoExiste', password: 'errada-errada' });
  assert.equal(wrong.status, 401);
  assert.equal(ghost.status, 401);
  assert.equal((await wrong.json()).message, (await ghost.json()).message);
});

test('me com Bearer devolve perfil+inventário; sem token dá 401; logout invalida', async () => {
  const login = await (await post('/auth/login', { username: 'Testador', password: 'senha-bem-forte' })).json();
  const me = await fetch(base + '/auth/me', { headers: { authorization: `Bearer ${login.token}` } });
  assert.equal(me.status, 200);
  const mj = await me.json();
  assert.equal(mj.profile.username, 'Testador');
  assert.equal(mj.inventory.length, 4);
  assert.equal((await fetch(base + '/auth/me')).status, 401);
  await post('/auth/logout', {}, { authorization: `Bearer ${login.token}` });
  const after = await fetch(base + '/auth/me', { headers: { authorization: `Bearer ${login.token}` } });
  assert.equal(after.status, 401);
});

test('ranking lista contas e CORS responde para muse.ai', async () => {
  const r = await fetch(base + '/ranking', { headers: { origin: 'https://muse.ai' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), 'https://muse.ai');
  const j = await r.json();
  assert.ok(j.ranking.length >= 2);
  const pre = await fetch(base + '/auth/login', { method: 'OPTIONS',
    headers: { origin: 'https://muse.ai', 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
});

test('sem DATABASE_URL nem store: health accounts false e login 503 claro', async () => {
  const bare = createSignalingServer({ port: 0 });
  const addr = await bare.listen();
  try {
    const h = await (await fetch(`http://127.0.0.1:${addr.port}/health`)).json();
    assert.equal(h.accounts, false);
    const r = await fetch(`http://127.0.0.1:${addr.port}/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'GM', password: 'x' }),
    });
    assert.equal(r.status, 503);
    assert.match((await r.json()).message, /DATABASE_URL/);
  } finally { await bare.close(); }
});
