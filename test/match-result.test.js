'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createSignalingServer } = require('../server');
const { MemoryStore } = require('../memory-store');

let app, base, store, A, B;
before(async () => {
  store = new MemoryStore();
  app = createSignalingServer({ port: 0, accountsStore: store });
  const addr = await app.listen();
  base = `http://127.0.0.1:${addr.port}`;
  const reg = async (username) => (await (await fetch(base + '/auth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'senha-bem-forte' }),
  })).json());
  A = await reg('jogadorA'); B = await reg('jogadorB');
});
after(async () => { await app.close(); });

const report = (who, body) => fetch(base + '/match/result', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${who.token}` },
  body: JSON.stringify(body),
}).then(async r => ({ status: r.status, j: await r.json() }));

test('relato único fica pending e não pontua; confirmação dos dois pontua uma vez só', async () => {
  const r1 = await report(A, { matchId: 'm_teste_1', opponentId: B.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120 });
  assert.equal(r1.j.status, 'pending');
  assert.equal(r1.j.profile.points, 0);
  const r2 = await report(B, { matchId: 'm_teste_1', opponentId: A.profile.id,
    winner: 'opponent', roundsMe: 1, roundsOpponent: 3, durationSec: 118 });
  assert.equal(r2.j.status, 'applied');
  assert.equal(r2.j.appliedNow, true);
  // derrota: 5 pontos, 25 XP; Elo cai (iguais, K=32 -> -16)
  assert.equal(r2.j.reward.points, 5);
  assert.equal(r2.j.reward.xp, 25);
  assert.equal(r2.j.reward.elo, -16);
  assert.equal(r2.j.profile.elo, 984);
  const meA = await (await fetch(base + '/auth/me',
    { headers: { authorization: `Bearer ${A.token}` } })).json();
  // vitória 3x1: 25+2*5=35 pontos, 60+2*10=80 XP, Elo +16
  assert.equal(meA.profile.points, 35);
  assert.equal(meA.profile.xp, 80);
  assert.equal(meA.profile.elo, 1016);
  assert.equal(meA.profile.wins, 1);
  // idempotência: repetir não repontua
  const again = await report(A, { matchId: 'm_teste_1', opponentId: B.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120 });
  assert.equal(again.j.status, 'applied');
  assert.equal(again.j.appliedNow, false);
  assert.equal(again.j.profile.points, 35);
});

test('divergência vira disputed e não pontua', async () => {
  await report(A, { matchId: 'm_teste_2', opponentId: B.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 0, durationSec: 90 });
  const r = await report(B, { matchId: 'm_teste_2', opponentId: A.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 2, durationSec: 90 });
  assert.equal(r.j.status, 'disputed');
  assert.equal(r.j.reward, null);
  assert.equal(r.j.profile.points, 5); // só o da primeira partida
});

test('convidado/sem conta não pontua; sem sessão 401', async () => {
  const guest = await report(A, { matchId: 'm_teste_3', opponentId: 'guest_xyz',
    winner: 'me', roundsMe: 3, roundsOpponent: 0, durationSec: 90 });
  assert.equal(guest.status, 400);
  assert.equal(guest.j.error, 'guest_no_points');
  const noAuth = await fetch(base + '/match/result', { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ matchId: 'm_teste_4', opponentId: B.profile.id,
      winner: 'me', roundsMe: 3, roundsOpponent: 0, durationSec: 90 }) });
  assert.equal(noAuth.status, 401);
});

test('anti-farm: repetir adversário no mesmo dia rende metade; partida curta não rende', async () => {
  // 2ª partida aplicada A x B (a 1ª foi m_teste_1): fator 0.5
  await report(A, { matchId: 'm_teste_5', opponentId: B.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120 });
  const r = await report(B, { matchId: 'm_teste_5', opponentId: A.profile.id,
    winner: 'opponent', roundsMe: 1, roundsOpponent: 3, durationSec: 120 });
  assert.equal(r.j.reward.points, 3); // derrota 5 * 0.5 = 2.5 -> 3
  const meA = await (await fetch(base + '/auth/me',
    { headers: { authorization: `Bearer ${A.token}` } })).json();
  assert.equal(meA.profile.xp, 80 + 40); // 80 * 0.5
  assert.equal(meA.profile.level, 2);    // 120 XP >= 100: level up
  // partida <20s: aplicada mas sem recompensa nem V/D
  await report(A, { matchId: 'm_teste_6', opponentId: B.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 0, durationSec: 10 });
  const short = await report(B, { matchId: 'm_teste_6', opponentId: A.profile.id,
    winner: 'opponent', roundsMe: 0, roundsOpponent: 3, durationSec: 12 });
  assert.equal(short.j.status, 'applied');
  assert.equal(short.j.reward.xp, 0);
  assert.equal(short.j.reward.points, 0);
  const meA2 = await (await fetch(base + '/auth/me',
    { headers: { authorization: `Bearer ${A.token}` } })).json();
  assert.equal(meA2.profile.wins, 2); // curta não contou
});

test('ranking ordena Elo -> pontos -> vitórias com level e V/D', async () => {
  const j = await (await fetch(base + '/ranking')).json();
  assert.equal(j.ranking[0].username, 'jogadorA');
  assert.equal(j.ranking[0].position, 1);
  assert.ok(j.ranking[0].elo > j.ranking[1].elo);
  assert.equal(j.ranking[0].level, 2);
  assert.equal(j.ranking[1].losses, 2);
});
