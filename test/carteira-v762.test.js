'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createSignalingServer } = require('../server');
const { MemoryStore } = require('../memory-store');
const { ROSTER762, ACCOUNT_GRANDFATHER_CUTOFF762 } = require('../accounts');

let app, base, store;
before(async () => {
  store = new MemoryStore();
  app = createSignalingServer({ port: 0, accountsStore: store });
  const a = await app.listen();
  base = `http://127.0.0.1:${a.port}`;
});
after(async () => { await app.close(); });

const post = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'https://muse.ai', ...headers },
  body: JSON.stringify(body),
});
const auth = (token) => ({ authorization: `Bearer ${token}` });
async function register(username) {
  const r = await post('/auth/register', { username, password: 'senha-bem-forte' });
  assert.equal(r.status, 201);
  return r.json();
}
async function seedUser({ id, username, password, createdAt, xp = 0, elo = 1000, points = 0 }) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('base64url')}`;
  await store.createUser({ id, username, usernameLower: username.toLowerCase(),
    displayName: username, passwordHash: hash, xp, elo, points,
    wins: 0, losses: 0, draws: 0, createdAt });
}
async function login(username, password) {
  const r = await post('/auth/login', { username, password });
  assert.equal(r.status, 200);
  return r.json();
}
async function seedWallet(userId, balances) {
  const settings = await store.getSettings(userId);
  settings.carteira762 = { ...settings.carteira762, ...balances };
  await store.saveSettings(userId, settings);
}

test('v762 conta antiga no corte: grandfather 8, saldo/ranking/insignia intactos', async () => {
  await seedUser({ id: 'usr_old762', username: 'Antigo762', password: 'segredo-teste',
    createdAt: ACCOUNT_GRANDFATHER_CUTOFF762, xp: 337, elo: 1010, points: 133 });
  await store.grantItem('usr_old762', { itemId: 'ach:primeiro-duelo', source: 'insignia', grantedAt: 1 });
  const j = await login('Antigo762', 'segredo-teste');
  assert.equal(j.profile.access.grandfathered, true);
  assert.deepEqual(j.profile.access.characters, ROSTER762);
  assert.equal(j.profile.access.rosterVersion, 762);
  assert.equal(j.profile.onboarding.required, false);
  assert.equal(j.profile.onboarding.stage, 'done');
  assert.deepEqual(j.profile.wallet,
    { gold: 0, event: 0, pass: 0, points: 133, xp: 337, elo: 1010 });
  const me = await (await fetch(base + '/auth/me', { headers: auth(j.token) })).json();
  assert.ok(me.inventory.some((x) => x.itemId === 'ach:primeiro-duelo'));
  assert.equal(me.inventory.filter((x) => x.itemId.startsWith('char:')).length, 8);
  // Starter nao exigido e nao trava nem da bonus para grandfather.
  const out = await (await post('/profile/onboarding', { starter: 'rei' }, auth(j.token))).json();
  assert.deepEqual(out.profile.access.characters, ROSTER762);
  assert.equal(out.profile.access.starter, null);
  assert.equal(out.profile.wallet.gold, 0);
});

test('v762 GM: previa uma vez, 8 intactos, starter nao trava', async () => {
  await seedUser({ id: 'usr_gm762', username: 'GM', password: 'segredo-gm',
    createdAt: ACCOUNT_GRANDFATHER_CUTOFF762 - 1000, xp: 337, elo: 1010, points: 133 });
  await store.saveSettings('usr_gm762', { passe754: { season: '2026-12', coins: 90 } });
  const j = await login('GM', 'segredo-gm');
  assert.equal(j.profile.access.gm, true);
  assert.equal(j.profile.access.grandfathered, true);
  assert.deepEqual(j.profile.access.characters, ROSTER762);
  assert.equal(j.profile.onboarding.gmPreview, true);
  assert.equal(j.profile.onboarding.stage, 'username');
  assert.equal(j.profile.wallet.gold, 90); // coins migradas
  assert.equal(j.profile.points, 133);
  const done = await (await post('/profile/onboarding',
    { username: 'GM', tutorialDone: true, starter: 'rei' }, auth(j.token))).json();
  assert.equal(done.profile.onboarding.required, false);
  assert.equal(done.profile.access.starter, null);
  assert.deepEqual(done.profile.access.characters, ROSTER762);
  assert.equal(done.profile.wallet.gold, 90); // sem bonus de starter
  const again = await post('/profile/onboarding', { starter: 'yuki' }, auth(j.token));
  assert.equal(again.status, 200); // nao trava
});

test('v762 nova: sem personagens, starter antes do tutorial recusa, escolha trava com bonus', async () => {
  const j = await register('Novo762');
  assert.deepEqual(j.profile.access.characters, []);
  assert.equal(j.profile.access.grandfathered, false);
  assert.equal(j.profile.access.starter, null);
  assert.equal(j.profile.onboarding.stage, 'username');
  assert.deepEqual(j.profile.wallet,
    { gold: 0, event: 0, pass: 0, points: 0, xp: 0, elo: 1000 });

  const early = await post('/profile/onboarding',
    { username: 'NovoFinal762', starter: 'rei' }, auth(j.token));
  assert.equal(early.status, 409);
  assert.equal((await early.json()).error, 'tutorial_required');

  const invalid = await post('/profile/onboarding',
    { tutorialDone: true, starter: 'desconhecido' }, auth(j.token));
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'invalid_starter');

  // Tutorial + starter na mesma chamada vale; concede so ele + bonus.
  const picked = await (await post('/profile/onboarding',
    { username: 'NovoFinal762', tutorialDone: true, starter: 'yuki' }, auth(j.token))).json();
  assert.deepEqual(picked.profile.access.characters, ['yuki']);
  assert.equal(picked.profile.access.starter, 'yuki');
  assert.equal(picked.profile.onboarding.starterChosen, true);
  assert.equal(picked.profile.onboarding.stage, 'done');
  assert.deepEqual(
    { gold: picked.wallet.gold, event: picked.wallet.event, pass: picked.wallet.pass },
    { gold: 150, event: 30, pass: 50 });

  const same = await (await post('/profile/onboarding',
    { starter: 'yuki' }, auth(j.token))).json();
  assert.equal(same.wallet.gold, 150); // bonus nao repete

  const locked = await post('/profile/onboarding', { starter: 'rei' }, auth(j.token));
  assert.equal(locked.status, 409);
  assert.equal((await locked.json()).error, 'starter_locked');

  const me = await (await fetch(base + '/auth/me', { headers: auth(j.token) })).json();
  assert.deepEqual(me.inventory.filter((x) => x.itemId.startsWith('char:'))
    .map((x) => x.itemId), ['char:yuki']);
  assert.ok(me.settings.carteira762.ledger.some((e) => e.type === 'starter'));
});

test('v762 loja: personagem nas 3 moedas, insuficiente, ja possui, cosmetico', async () => {
  assert.equal((await post('/profile/shop', { itemId: 'char:rei', currency: 'gold' })).status, 401);

  const a = await register('LojaOuro762');
  await seedWallet(a.profile.id, { gold: 1000, event: 30, pass: 50 });
  const poor = await post('/profile/shop', { itemId: 'char:yuki', currency: 'event' }, auth(a.token));
  assert.equal(poor.status, 402);
  assert.equal((await poor.json()).error, 'insufficient_funds');
  assert.equal((await post('/profile/shop',
    { itemId: 'char:ninguem', currency: 'gold' }, auth(a.token))).status, 400);
  assert.equal((await post('/profile/shop',
    { itemId: 'char:rei', currency: 'real' }, auth(a.token))).status, 400);

  const bought = await (await post('/profile/shop',
    { itemId: 'char:rei', currency: 'gold' }, auth(a.token))).json();
  assert.equal(bought.item, 'char:rei');
  assert.equal(bought.cost, 600);
  assert.equal(bought.currency, 'gold');
  assert.equal(bought.wallet.gold, 400);
  assert.deepEqual(bought.profile.access.characters, ['rei']);

  const again = await post('/profile/shop', { itemId: 'char:rei', currency: 'gold' }, auth(a.token));
  assert.equal(again.status, 409);
  assert.equal((await again.json()).error, 'already_owned');

  const cos = await (await post('/profile/shop',
    { itemId: 'cos:frame_bronze', currency: 'gold' }, auth(a.token))).json();
  assert.equal(cos.cost, 120);
  assert.equal(cos.wallet.gold, 280);
  const me = await (await fetch(base + '/auth/me', { headers: auth(a.token) })).json();
  assert.equal(me.settings.passe754.owned.frame_bronze, 1);
  assert.ok(me.inventory.some((x) => x.itemId === 'char:rei'));
  assert.ok(me.settings.carteira762.ledger.some((e) => e.type === 'shop' && e.gold === -120));
  assert.equal((await post('/profile/shop',
    { itemId: 'cos:frame_bronze', currency: 'event' }, auth(a.token))).status, 409);

  const b = await register('LojaEvento762');
  await seedWallet(b.profile.id, { gold: 0, event: 300, pass: 0 });
  const byEvent = await (await post('/profile/shop',
    { itemId: 'char:aoi', currency: 'event' }, auth(b.token))).json();
  assert.equal(byEvent.cost, 300);
  assert.equal(byEvent.wallet.event, 0);
  assert.deepEqual(byEvent.profile.access.characters, ['aoi']);

  const c = await register('LojaPasse762');
  await seedWallet(c.profile.id, { gold: 0, event: 0, pass: 500 });
  const byPass = await (await post('/profile/shop',
    { itemId: 'char:tetsu', currency: 'pass' }, auth(c.token))).json();
  assert.equal(byPass.cost, 500);
  assert.equal(byPass.wallet.pass, 0);
  assert.deepEqual(byPass.profile.access.characters, ['tetsu']);

  // Cosmetico em event (metade) e pass (faixa).
  await seedWallet(c.profile.id, { gold: 0, event: 90, pass: 270 });
  const cosEvent = await (await post('/profile/shop',
    { itemId: 'cos:entry_petalas', currency: 'event' }, auth(c.token))).json();
  assert.equal(cosEvent.cost, 90);
  const cosPass = await (await post('/profile/shop',
    { itemId: 'cos:name_azul', currency: 'pass' }, auth(c.token))).json();
  assert.equal(cosPass.cost, 270);
});

test('v762 partida real: carteira win/loss, anti-farm, curta zerada, idempotente', async () => {
  const a = await register('MatchA762');
  const b = await register('MatchB762');
  const report = (who, body) => post('/match/result', body, auth(who.token))
    .then(async (r) => ({ status: r.status, j: await r.json() }));

  await report(a, { matchId: 'm762_1', opponentId: b.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120 });
  const r1 = await report(b, { matchId: 'm762_1', opponentId: a.profile.id,
    winner: 'opponent', roundsMe: 1, roundsOpponent: 3, durationSec: 118 });
  assert.equal(r1.j.status, 'applied');
  assert.deepEqual(
    { gold: r1.j.reward.gold, event: r1.j.reward.event, pass: r1.j.reward.pass },
    { gold: 15, event: 8, pass: 6 }); // derrota
  const meA = await (await fetch(base + '/auth/me', { headers: auth(a.token) })).json();
  assert.deepEqual(
    { gold: meA.profile.wallet.gold, event: meA.profile.wallet.event, pass: meA.profile.wallet.pass },
    { gold: 40, event: 20, pass: 15 }); // vitoria

  const again = await report(a, { matchId: 'm762_1', opponentId: b.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120 });
  assert.equal(again.j.appliedNow, false);
  assert.equal(again.j.profile.wallet.gold, 40); // nao recredita

  // Repeticao contra o mesmo adversario: factor 0.5 tambem na carteira.
  await report(a, { matchId: 'm762_2', opponentId: b.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120 });
  const r2 = await report(b, { matchId: 'm762_2', opponentId: a.profile.id,
    winner: 'opponent', roundsMe: 1, roundsOpponent: 3, durationSec: 120 });
  assert.equal(r2.j.reward.gold, 8); // 15 * 0.5 arredondado
  assert.equal(r2.j.profile.wallet.gold, 23);

  // Partida curta demais: carteira zerada junto com XP/pontos.
  await report(a, { matchId: 'm762_3', opponentId: b.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 0, durationSec: 10 });
  const short = await report(b, { matchId: 'm762_3', opponentId: a.profile.id,
    winner: 'opponent', roundsMe: 0, roundsOpponent: 3, durationSec: 12 });
  assert.equal(short.j.reward.gold, 0);
  assert.equal(short.j.profile.wallet.gold, 23);

  // Empate entre contas novas: 25/12/10 para os dois.
  const c = await register('MatchC762');
  const d = await register('MatchD762');
  await report(c, { matchId: 'm762_draw', opponentId: d.profile.id,
    winner: 'draw', roundsMe: 2, roundsOpponent: 2, durationSec: 120 });
  const draw = await report(d, { matchId: 'm762_draw', opponentId: c.profile.id,
    winner: 'draw', roundsMe: 2, roundsOpponent: 2, durationSec: 120 });
  assert.deepEqual(
    { gold: draw.j.reward.gold, event: draw.j.reward.event, pass: draw.j.reward.pass },
    { gold: 25, event: 12, pass: 10 });
});

test('v762 passe: claim novo credita uma vez, premium previa nao credita, teto diario', async () => {
  const j = await register('Passe762');
  const baseState = { season: '2026-12', week: '2026-12-28', day: '2026-12-31',
    passXp: 0, coins: 0, frag: 0, claimedFree: [], claimedPremium: [],
    premiumPreview: true, owned: {}, equipped: {}, daily: [], weekly: [], monthly: [] };
  const s0 = await (await post('/profile/pass', { state: baseState }, auth(j.token))).json();
  assert.equal(s0.wallet.gold, 0);

  const s1 = { ...baseState, passXp: 250, coins: 50, claimedFree: [1], claimedPremium: [1],
    daily: [{ uid: 'daily:vencer', progress: 2, target: 2, claimed: true, coins: 30, xp: 20 }] };
  const r1 = await (await post('/profile/pass', { state: s1 }, auth(j.token))).json();
  // free nivel 1: gold 20/event 5/pass 10; missao diaria: gold 30/event 5/pass 20.
  // Premium em previa: nada.
  assert.deepEqual(
    { gold: r1.wallet.gold, event: r1.wallet.event, pass: r1.wallet.pass },
    { gold: 50, event: 10, pass: 30 });
  assert.equal(r1.profile.wallet.gold, 50);
  assert.equal(r1.profile.xp, 0); // pass nao vira XP de conta

  const r2 = await (await post('/profile/pass', { state: s1 }, auth(j.token))).json();
  assert.equal(r2.wallet.gold, 50); // uma vez so
  assert.equal(r2.credits.length, 0);

  const s2 = { ...s1, claimedPremium: [1, 2] };
  const r3 = await (await post('/profile/pass', { state: s2 }, auth(j.token))).json();
  assert.equal(r3.wallet.gold, 50); // premium previa nao credita
  assert.equal(r3.wallet.pass, 30);

  // Teto de contagem diaria: ja creditou 1, so mais 5 das 7 novas.
  const many = Array.from({ length: 7 }, (_, i) => ({
    uid: `daily:extra${i}`, progress: 1, target: 1, claimed: true, coins: 10, xp: 0 }));
  const s3 = { ...s2, daily: [...s1.daily, ...many] };
  const r4 = await (await post('/profile/pass', { state: s3 }, auth(j.token))).json();
  assert.equal(r4.wallet.gold, 100);
  assert.equal(r4.state.daily.find((m) => m.uid === 'daily:vencer').claimed, true);

  // Semanal (evento 20) e mensal (evento 50): gold=coins, pass=xp.
  const s4 = { ...s3,
    weekly: [{ uid: 'weekly:duelos', progress: 5, target: 5, claimed: true, coins: 150, xp: 80 }],
    monthly: [{ uid: 'monthly:mestre', progress: 9, target: 9, claimed: true, coins: 400, xp: 300 }] };
  const r5 = await (await post('/profile/pass', { state: s4 }, auth(j.token))).json();
  assert.deepEqual(
    { gold: r5.wallet.gold, event: r5.wallet.event, pass: r5.wallet.pass },
    { gold: 650, event: 105, pass: 410 });

  // Sync velho nao regride temporada/passXp nem credita claim passado.
  const stale = await (await post('/profile/pass', { state: {
    ...baseState, season: '2026-11', passXp: 999, claimedFree: [5] } }, auth(j.token))).json();
  assert.equal(stale.state.season, '2026-12');
  assert.equal(stale.state.passXp, 250);
  assert.equal(stale.wallet.gold, 650);
});

test('v762 migracao: coins do passe viram gold uma vez, historico baseline, owned intacto', async () => {
  await seedUser({ id: 'usr_migra762', username: 'Migra762', password: 'segredo-teste',
    createdAt: ACCOUNT_GRANDFATHER_CUTOFF762 - 5000, points: 40 });
  await store.saveSettings('usr_migra762', { passe754: {
    season: '2026-12', week: '2026-12-28', day: '2026-12-31', passXp: 250,
    coins: 275, frag: 3, claimedFree: [1, 2], claimedPremium: [1],
    premiumPreview: true, owned: { frame_ouro: 1 }, equipped: { frame: 'frame_ouro' },
    daily: [{ uid: 'daily:velha', progress: 2, target: 2, claimed: true, coins: 30, xp: 20 }],
    weekly: [], monthly: [] } });
  const j = await login('Migra762', 'segredo-teste');
  assert.equal(j.profile.wallet.gold, 275); // sem perder
  assert.equal(j.profile.wallet.points, 40);

  const same = await (await post('/profile/pass', { state: {
    season: '2026-12', week: '2026-12-28', day: '2026-12-31', passXp: 250,
    coins: 275, frag: 3, claimedFree: [1, 2], claimedPremium: [1],
    premiumPreview: true, owned: { frame_ouro: 1 }, equipped: { frame: 'frame_ouro' },
    daily: [{ uid: 'daily:velha', progress: 2, target: 2, claimed: true, coins: 30, xp: 20 }],
    weekly: [], monthly: [] } }, auth(j.token))).json();
  assert.equal(same.wallet.gold, 275); // baseline: sem credito duplo
  assert.equal(same.state.owned.frame_ouro, 1);
  assert.equal(same.state.coins, 275);

  const novo = await (await post('/profile/pass', { state: {
    season: '2026-12', week: '2026-12-28', day: '2026-12-31', passXp: 350,
    coins: 305, frag: 3, claimedFree: [1, 2, 3], claimedPremium: [1],
    premiumPreview: true, owned: {}, equipped: {},
    daily: [], weekly: [], monthly: [] } }, auth(j.token))).json();
  // So o nivel 3 novo credita: gold 30, event 5, pass 30.
  assert.equal(novo.wallet.gold, 305);
  assert.equal(novo.wallet.event, 5);
  assert.equal(novo.wallet.pass, 30);
  assert.equal(novo.state.owned.frame_ouro, 1); // owned nao regride
  assert.equal(novo.state.passXp, 350);
});
