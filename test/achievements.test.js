'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createSignalingServer } = require('../server');
const { MemoryStore } = require('../memory-store');

let app, base;

before(async () => {
  app = createSignalingServer({ port: 0, accountsStore: new MemoryStore() });
  const addr = await app.listen();
  base = `http://127.0.0.1:${addr.port}`;
});
after(async () => { await app.close(); });

const post = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'https://muse.ai', ...headers },
  body: JSON.stringify(body),
});

test('insígnias: sincroniza união, guarda título e não pontua', async () => {
  const reg = await post('/auth/register',
    { username: 'Cacador', password: 'senha-bem-forte' });
  assert.equal(reg.status, 201);
  const { token, profile } = await reg.json();
  const auth = { authorization: `Bearer ${token}` };

  const r1 = await post('/profile/achievements',
    { ids: ['primeiro-aparo', 'desarmar', 'id-invalido!!', 'primeiro-aparo'],
      title: 'primeiro-aparo' }, auth);
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  const ach = j1.inventory.filter((i) => i.itemId.startsWith('ach:'))
    .map((i) => i.itemId).sort();
  assert.deepEqual(ach, ['ach:desarmar', 'ach:primeiro-aparo']);
  assert.equal(j1.settings.titulo, 'primeiro-aparo');

  // segunda sincronização (outro aparelho) soma sem apagar
  const r2 = await post('/profile/achievements',
    { ids: ['cabeca'], title: 'cabeca' }, auth);
  const j2 = await r2.json();
  assert.equal(j2.inventory.filter((i) => i.itemId.startsWith('ach:')).length, 3);
  assert.equal(j2.settings.titulo, 'cabeca');

  // /auth/me devolve inventário e título pra coleção do cliente
  const me = await fetch(base + '/auth/me', { headers: auth });
  const jm = await me.json();
  assert.equal(jm.settings.titulo, 'cabeca');
  assert.ok(jm.inventory.some((i) => i.itemId === 'ach:cabeca'));
  // insígnia não vira ponto/XP/Elo
  assert.equal(jm.profile.points, profile.points);
  assert.equal(jm.profile.xp, profile.xp);
  assert.equal(jm.profile.elo, profile.elo);
});

test('insígnias: sem sessão é 401 e título inválido é 400', async () => {
  const noAuth = await post('/profile/achievements', { ids: ['cabeca'] });
  assert.equal(noAuth.status, 401);

  const reg = await post('/auth/register',
    { username: 'Ronin', password: 'senha-bem-forte' });
  const { token } = await reg.json();
  const bad = await post('/profile/achievements',
    { ids: [], title: 'Título Com Espaço' },
    { authorization: `Bearer ${token}` });
  assert.equal(bad.status, 400);
});
