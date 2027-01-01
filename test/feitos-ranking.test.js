'use strict';
// v763: rankings por categoria de feito. Feitos so creditam em
// partida aplicada (dois relatos iguais) com duracao >=20s, com
// tetos por partida/dia/mesmo rival; rounds/vitorias derivam do
// resultado aplicado; marco cruza para o inventario sem moeda.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createSignalingServer } = require('../server');
const { MemoryStore } = require('../memory-store');
const { PgStore } = require('../pg-store');
const { AccountsService, FEITOS763, feitosDayKey763,
  FEITOS_PATENTES764, FEITOS_MESTRE764, patenteFeitos764 } = require('../accounts');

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
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
const auth = (token) => ({ authorization: `Bearer ${token}` });
async function register(username) {
  const r = await post('/auth/register', { username, password: 'senha-bem-forte' });
  assert.equal(r.status, 201);
  return r.json();
}
const report = (who, body) => post('/match/result', body, auth(who.token))
  .then(async (r) => ({ status: r.status, j: await r.json() }));
const me = async (who) =>
  (await fetch(base + '/auth/me', { headers: auth(who.token) })).json();
// Partida aplicada: A vence 3x1 (ou placar dado), os dois relatam.
async function appliedMatch(matchId, a, b, {
  roundsA = 3, roundsB = 1, durationSec = 120, feitosA, feitosB } = {}) {
  const winnerA = roundsA > roundsB, draw = roundsA === roundsB;
  const r1 = await report(a, { matchId, opponentId: b.profile.id,
    winner: draw ? 'draw' : winnerA ? 'me' : 'opponent',
    roundsMe: roundsA, roundsOpponent: roundsB, durationSec,
    ...(feitosA ? { feitos: { me: feitosA } } : {}) });
  assert.equal(r1.j.status, 'pending');
  const r2 = await report(b, { matchId, opponentId: a.profile.id,
    winner: draw ? 'draw' : winnerA ? 'opponent' : 'me',
    roundsMe: roundsB, roundsOpponent: roundsA, durationSec,
    ...(feitosB ? { feitos: { me: feitosB } } : {}) });
  assert.equal(r2.j.status, 'applied');
  assert.equal(r2.j.appliedNow, true);
  return { r1, r2 };
}
async function seedFeitos(userId, feitos763) {
  const settings = await store.getSettings(userId) || {};
  settings.feitos763 = feitos763;
  await store.saveSettings(userId, settings);
}
const hoje = () => feitosDayKey763();

test('v763 register nasce zerado; pending nao conta; applied credita sanitizado com teto da partida', async () => {
  const a = await register('FeitosA763');
  const b = await register('FeitosB763');
  assert.equal(a.profile.feitos.parry, 0);
  assert.deepEqual(Object.keys(a.profile.feitos).sort(),
    Object.keys(FEITOS763).sort());
  const settingsA = await store.getSettings(a.profile.id);
  assert.equal(settingsA.feitos763.v, 1);
  assert.equal(settingsA.feitos763.day.key, hoje());
  assert.deepEqual(settingsA.feitos763.appliedKeys, []);

  // Relato unico: pending, nada conta, relato guardado sanitizado
  // (desconhecida ignora, terra clampa em matchCap*3=18, fracao
  // vira inteiro, negativo some) e canonicalizado feitosA/feitosB.
  const r1 = await report(a, { matchId: 'm763_pending', opponentId: b.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120,
    feitos: { me: { parry: 5, terra: 100, desvio: 2.7, fraco: -3,
      categoria_inventada: 99 } } });
  assert.equal(r1.j.status, 'pending');
  assert.equal(r1.j.reward, null);
  assert.equal(r1.j.profile.feitos.parry, 0);
  const stored = await store.getMatch('m763_pending');
  const ladoA = stored.playerA === a.profile.id;
  assert.deepEqual(stored.reports[a.profile.id][ladoA ? 'feitosA' : 'feitosB'],
    { parry: 5, terra: 18, desvio: 2 });
  assert.deepEqual(stored.reports[a.profile.id][ladoA ? 'feitosB' : 'feitosA'], {});

  const r2 = await report(b, { matchId: 'm763_pending', opponentId: a.profile.id,
    winner: 'opponent', roundsMe: 1, roundsOpponent: 3, durationSec: 118,
    feitos: { me: { parry: 3 } } });
  assert.equal(r2.j.status, 'applied');
  // Cada um pelo proprio relato; terra corta no matchCap (6).
  assert.equal(r2.j.reward.feitos.parry, 3);
  assert.equal(r2.j.reward.feitos.rounds, 1);
  assert.equal(r2.j.reward.feitos.vitorias, 0);
  assert.equal(r2.j.profile.feitos.parry, 3);
  const meA = await me(a);
  assert.equal(meA.profile.feitos.parry, 5);
  assert.equal(meA.profile.feitos.terra, 6);
  assert.equal(meA.profile.feitos.desvio, 2);
  assert.equal(meA.profile.feitos.rounds, 3);
  assert.equal(meA.profile.feitos.vitorias, 1);
  assert.ok(meA.settings.feitos763.appliedKeys.includes('feitos:m763_pending'));
});

test('v763 tetos de dia e de mesmo rival cortam o credito', async () => {
  const c = await register('FeitosC763');
  const d = await register('FeitosD763');
  // parry: dia 58/60 e rival 23/24 -> credita 1 (rival manda).
  // desvio: dia 59/60 -> credita 1 (dia manda).
  // fraco: rival 23/24 -> credita 1 (rival manda).
  await seedFeitos(c.profile.id, { v: 1,
    totals: { parry: 50, desvio: 10, fraco: 10 },
    day: { key: hoje(), counts: { parry: 58, desvio: 59, fraco: 0 },
      opp: { [d.profile.id]: { parry: 23, fraco: 23 } } },
    appliedKeys: [], updatedAt: 1 });
  const { r2 } = await appliedMatch('m763_tetos', c, d, {
    roundsA: 3, roundsB: 0,
    feitosA: { parry: 12, desvio: 12, fraco: 8 }, feitosB: { parry: 1 } });
  const meC = await me(c);
  assert.equal(meC.profile.feitos.parry, 51);
  assert.equal(meC.profile.feitos.desvio, 11);
  assert.equal(meC.profile.feitos.fraco, 11);
  assert.equal(meC.settings.feitos763.day.counts.parry, 59);
  assert.equal(meC.settings.feitos763.day.counts.desvio, 60);
  assert.equal(meC.settings.feitos763.day.opp[d.profile.id].parry, 24);
  assert.equal(meC.settings.feitos763.day.opp[d.profile.id].fraco, 24);
  assert.equal(r2.j.reward.feitos.parry, 1); // relato do D, sem teto
});

test('v763 partida curta credita zero (inclusive rounds/vitorias)', async () => {
  const e = await register('FeitosE763');
  const f = await register('FeitosF763');
  const { r2 } = await appliedMatch('m763_curta', e, f, {
    roundsA: 3, roundsB: 0, durationSec: 10,
    feitosA: { parry: 10 }, feitosB: { parry: 10 } });
  assert.equal(r2.j.reward.feitos.parry, 0);
  assert.equal(r2.j.reward.feitos.rounds, 0);
  const meE = await me(e);
  assert.equal(meE.profile.feitos.parry, 0);
  assert.equal(meE.profile.feitos.rounds, 0);
  assert.equal(meE.profile.feitos.vitorias, 0);
  assert.equal(meE.profile.wins, 0);
});

test('v763 guest nao pontua nem feito; sem sessao 401', async () => {
  const a = await register('FeitosGuest763');
  const guest = await report(a, { matchId: 'm763_guest', opponentId: 'guest_xyz',
    winner: 'me', roundsMe: 3, roundsOpponent: 0, durationSec: 90,
    feitos: { me: { parry: 12 } } });
  assert.equal(guest.status, 400);
  assert.equal(guest.j.error, 'guest_no_points');
  assert.equal((await me(a)).profile.feitos.parry, 0);
  const noAuth = await post('/match/result',
    { matchId: 'm763_guest2', opponentId: a.profile.id, winner: 'me',
      roundsMe: 3, roundsOpponent: 0, durationSec: 90,
      feitos: { me: { parry: 12 } } });
  assert.equal(noAuth.status, 401);
});

test('v763 idempotencia: re-relato nao recredita', async () => {
  const g = await register('FeitosG763');
  const h = await register('FeitosH763');
  await appliedMatch('m763_idem', g, h, {
    feitosA: { parry: 4 }, feitosB: { parry: 2 } });
  assert.equal((await me(g)).profile.feitos.parry, 4);
  const againA = await report(g, { matchId: 'm763_idem', opponentId: h.profile.id,
    winner: 'me', roundsMe: 3, roundsOpponent: 1, durationSec: 120,
    feitos: { me: { parry: 12 } } });
  assert.equal(againA.j.status, 'applied');
  assert.equal(againA.j.appliedNow, false);
  assert.equal(againA.j.profile.feitos.parry, 4);
  const againB = await report(h, { matchId: 'm763_idem', opponentId: g.profile.id,
    winner: 'opponent', roundsMe: 1, roundsOpponent: 3, durationSec: 120,
    feitos: { me: { parry: 12 } } });
  assert.equal(againB.j.appliedNow, false);
  assert.equal(againB.j.profile.feitos.parry, 2);
  const settingsG = await store.getSettings(g.profile.id);
  assert.equal(settingsG.feitos763.appliedKeys
    .filter((k) => k === 'feitos:m763_idem').length, 1);
});

test('v763 rounds/vitorias derivam do resultado, nao do relato', async () => {
  const i = await register('FeitosI763');
  const j = await register('FeitosJ763');
  // I vence 3x2 relatando rounds/vitorias 0; J relata 99/99.
  const { r2 } = await appliedMatch('m763_derivados', i, j, {
    roundsA: 3, roundsB: 2,
    feitosA: { parry: 1, rounds: 0, vitorias: 0 },
    feitosB: { rounds: 99, vitorias: 99 } });
  assert.equal(r2.j.reward.feitos.rounds, 2);
  assert.equal(r2.j.reward.feitos.vitorias, 0);
  const meI = await me(i);
  assert.equal(meI.profile.feitos.rounds, 3);
  assert.equal(meI.profile.feitos.vitorias, 1);
  // Nem guardam no relato: so o servidor deriva.
  const stored = await store.getMatch('m763_derivados');
  const ladoI = stored.playerA === i.profile.id ? 'feitosA' : 'feitosB';
  const ladoJ = stored.playerA === j.profile.id ? 'feitosA' : 'feitosB';
  assert.equal(stored.reports[i.profile.id][ladoI].rounds, undefined);
  assert.equal(stored.reports[j.profile.id][ladoJ].vitorias, undefined);
});

test('v763 ranking por categoria: top, desempate, me fora do top, invalida 400, sem categoria intacto', async () => {
  const seedRank = async (id, username, total, wins, elo) => {
    await store.createUser({ id, username, usernameLower: username.toLowerCase(),
      displayName: username, passwordHash: 'x', xp: 0, elo, points: 0,
      wins, losses: 0, draws: 0, createdAt: 1 });
    await store.saveSettings(id, { feitos763: { v: 1,
      totals: { especial: total },
      day: { key: hoje(), counts: {}, opp: {} },
      appliedKeys: [], updatedAt: 1 } });
  };
  await seedRank('usr_rank763_1', 'RankUm763', 100, 0, 1000);
  await seedRank('usr_rank763_2', 'RankDois763', 90, 5, 900);
  await seedRank('usr_rank763_3', 'RankTres763', 90, 5, 1100);
  await seedRank('usr_rank763_4', 'RankQuatro763', 80, 9, 2000);
  await seedRank('usr_rank763_5', 'RankCinco763', 1, 0, 1000);
  const low = await register('FeitosLow763');
  await seedFeitos(low.profile.id, { v: 1, totals: { especial: 1 },
    day: { key: hoje(), counts: {}, opp: {} }, appliedKeys: [], updatedAt: 1 });

  const r = await fetch(base + '/ranking?categoria=especial&limit=2',
    { headers: auth(low.token) });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.categoria, 'especial');
  assert.equal(j.ranking.length, 2);
  assert.equal(j.ranking[0].username, 'RankUm763');
  assert.equal(j.ranking[0].feitos, 100);
  assert.equal(j.ranking[0].categoria, 'especial');
  assert.equal(j.ranking[0].position, 1);
  // Empate em 90: vitorias iguais, Elo decide (Tres antes de Dois).
  assert.equal(j.ranking[1].username, 'RankTres763');
  // me fora do top: 4 totais maiores que 1 -> posicao 5 (o outro
  // total 1 empata e nao empurra a posicao).
  assert.equal(j.me.position, 5);
  assert.equal(j.me.total, 1);
  assert.equal(j.me.patente.id, 'madeira'); // 1/10
  assert.equal(j.ranking[0].patente.id, 'ferro'); // 100 = Ferro 10/80

  const anon = await (await fetch(base + '/ranking?categoria=especial&limit=2')).json();
  assert.equal(anon.me, null);
  assert.equal(anon.ranking[0].username, 'RankUm763');

  const invalid = await fetch(base + '/ranking?categoria=inventada');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error, 'invalid_category');

  const geral = await (await fetch(base + '/ranking?limit=3')).json();
  assert.equal(geral.categoria, undefined);
  assert.equal(geral.me, undefined);
  assert.ok(geral.ranking.length >= 1);
  assert.equal(geral.ranking[0].position, 1);
  assert.ok('elo' in geral.ranking[0]);
});

test('v763 migracao: conta sem feitos763 nasce zerada no login; rollover zera o dia e mantem totals', async () => {
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = `scrypt$${salt}$${crypto.scryptSync('segredo-teste', salt, 64).toString('base64url')}`;
  await store.createUser({ id: 'usr_old763', username: 'Antigo763',
    usernameLower: 'antigo763', displayName: 'Antigo763', passwordHash: hash,
    xp: 0, elo: 1000, points: 0, wins: 0, losses: 0, draws: 0, createdAt: 1 });
  await store.saveSettings('usr_old763', { som: 10 }); // sem feitos763
  const login = await (await post('/auth/login',
    { username: 'Antigo763', password: 'segredo-teste' })).json();
  assert.equal(login.profile.feitos.parry, 0);
  assert.equal(login.profile.feitos.vitorias, 0);
  let settings = await store.getSettings('usr_old763');
  assert.equal(settings.feitos763.v, 1);
  assert.equal(settings.feitos763.day.key, hoje());
  assert.equal(settings.som, 10);

  // Dia velho com counts/opp cheios: rollover zera o dia, totals
  // e appliedKeys ficam. Segunda leitura nao muda (idempotente).
  settings.feitos763 = { v: 1, totals: { parry: 77 },
    day: { key: '2000-01-01', counts: { parry: 60 },
      opp: { usr_alguem: { parry: 24 } } },
    appliedKeys: ['feitos:m763_antiga'], updatedAt: 1 };
  await store.saveSettings('usr_old763', settings);
  const meOld = await (await fetch(base + '/auth/me',
    { headers: auth(login.token) })).json();
  assert.equal(meOld.profile.feitos.parry, 77);
  settings = await store.getSettings('usr_old763');
  assert.equal(settings.feitos763.day.key, hoje());
  assert.equal(settings.feitos763.day.counts.parry, 0);
  assert.deepEqual(settings.feitos763.day.opp, {});
  assert.deepEqual(settings.feitos763.appliedKeys, ['feitos:m763_antiga']);
  const updatedAt = settings.feitos763.updatedAt;
  await fetch(base + '/auth/me', { headers: auth(login.token) });
  assert.equal((await store.getSettings('usr_old763')).feitos763.updatedAt,
    updatedAt);
});

test('v764 escada de patentes: madeira 0/10, pedra 0/30, mestre e prestigio', () => {
  assert.deepEqual(FEITOS_PATENTES764.map((x) => [x.nome, x.meta]), [
    ['Madeira', 10], ['Pedra', 30], ['Bronze', 50], ['Ferro', 80],
    ['Prata', 130], ['Ouro', 210], ['Platina', 340], ['Diamante', 550],
    ['Mestre', 0]]);
  assert.equal(FEITOS_MESTRE764, 1400);
  const casos = [
    [0, 'madeira', 0, 10], [9, 'madeira', 9, 10],
    [10, 'pedra', 0, 30], [39, 'pedra', 29, 30],
    [40, 'bronze', 0, 50], [90, 'ferro', 0, 80],
    [170, 'prata', 0, 130], [300, 'ouro', 0, 210],
    [510, 'platina', 0, 340], [850, 'diamante', 0, 550],
    [1399, 'diamante', 549, 550]];
  for (const [total, id, atual, meta] of casos) {
    const pat = patenteFeitos764(total);
    assert.equal(pat.id, id, `total ${total}`);
    assert.equal(pat.atual, atual, `total ${total}`);
    assert.equal(pat.meta, meta, `total ${total}`);
    assert.equal(pat.prestigio, 0);
  }
  // Mestre e a maxima; depois o contador segue sem teto.
  const mestre = patenteFeitos764(1400);
  assert.equal(mestre.id, 'mestre');
  assert.equal(mestre.prestigio, 0);
  assert.equal(mestre.proxima, null);
  const alem = patenteFeitos764(1400 + 12345);
  assert.equal(alem.id, 'mestre');
  assert.equal(alem.prestigio, 12345);
  assert.equal(alem.total, 13745);
});

test('v764 promocao de patente cruza para o inventario sem moeda; nao repete', async () => {
  const k = await register('FeitosK763');
  const l = await register('FeitosL763');
  await seedFeitos(k.profile.id, { v: 1, totals: { parry: 9, fraco: 35 },
    day: { key: hoje(), counts: {}, opp: {} }, appliedKeys: [], updatedAt: 1 });
  const { r2 } = await appliedMatch('m763_marco', k, l, {
    feitosA: { parry: 5, fraco: 8 }, feitosB: {} });
  const meK = await me(k);
  assert.equal(meK.profile.feitos.parry, 14); // Madeira -> Pedra (10)
  assert.equal(meK.profile.feitos.fraco, 43); // Pedra -> Bronze (40)
  const items = meK.inventory.map((x) => x.itemId);
  assert.ok(items.includes('ach:feito-parry-patente-pedra'));
  assert.ok(items.includes('ach:feito-fraco-patente-bronze'));
  // Marco nao e moeda: pontos/XP sao so os da partida (vitoria 3x1).
  assert.equal(meK.profile.points, 35);
  assert.equal(meK.profile.xp, 80);
  assert.deepEqual(r2.j.reward.feitosMarcos, []); // marcos foram do K

  await appliedMatch('m763_marco2', k, l, {
    feitosA: { parry: 5 }, feitosB: {} });
  const meK2 = await me(k);
  assert.equal(meK2.profile.feitos.parry, 19);
  assert.equal(meK2.inventory
    .filter((x) => x.itemId === 'ach:feito-parry-patente-pedra').length, 1);
});

test('v763 whitelist saveSettings: feitos763 acima de 30KB recusa', async () => {
  const svc = new AccountsService(store);
  const u = await register('FeitosTeto763');
  await assert.rejects(
    svc.saveSettings(u.profile.id, { feitos763: { blob: 'x'.repeat(31000) } }),
    (e) => e.code === 'invalid_settings');
  const ok = await svc.saveSettings(u.profile.id, { feitos763: { v: 1,
    totals: { parry: 2 }, day: { key: hoje(), counts: {}, opp: {} },
    appliedKeys: [], updatedAt: 1 } });
  assert.equal(ok.feitos763.totals.parry, 2);
});

test('v763 PgStore.listFeitosRanking: LEFT JOIN/COALESCE parametrizado e mapeamento', async () => {
  const pg = new PgStore('postgres://u:p@localhost:5432/db');
  const queries = [];
  pg.sql = async (strings, ...values) => {
    const q = strings.join('?');
    queries.push({ q, values });
    if (q.includes('WITH totals')) {
      return [{ total: '7', position: '3' }];
    }
    return [{ id: 'usr_pg1', username: 'PgUm', username_lower: 'pgum',
      display_name: 'PgUm', password_hash: 'x', xp: 0, elo: 1000,
      points: 0, wins: 2, losses: 0, draws: 0, created_at: 1,
      feitos_total: '42' }];
  };
  const out = await pg.listFeitosRanking('parry', 10, 'usr_pg_me');
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].user.username, 'PgUm');
  assert.equal(out.entries[0].total, 42);
  assert.deepEqual(out.me, { position: 3, total: 7 });
  assert.ok(queries[0].q.includes('LEFT JOIN settings'));
  assert.ok(queries[0].q.includes('COALESCE'));
  assert.ok(queries[0].values.includes('parry')); // parametrizado
  assert.ok(queries[1].values.includes('usr_pg_me'));
});
