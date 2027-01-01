'use strict';
const crypto = require('crypto');

const ROSTER760 = ['gnarkill','momo','rei','yuki','kuro','aoi','ren','tetsu'];
const ROSTER762 = ROSTER760;
const STARTER_ITEMS = ROSTER760.map((c) => `char:${c}`);
// v760: ordem de Umbra 2026-12-31 17:33 America/Sao_Paulo.
const ACCOUNT_CONTROL_CUTOFF760 = Date.UTC(2026, 11, 31, 20, 33, 0);
// v761: conta GM de Umbra (ja existia, grandfather) ve o primeiro
// acesso uma vez, sem perder personagens/pontos/ranking/passe.
// Flag so marca a conta; nao da poder de gameplay nenhum.
const GM_USERNAME761 = 'gm';
// v762: ordem de Umbra 2026-12-31 20:12 America/Sao_Paulo.
// Contas criadas ate o corte (inclusive) mantem os 8 personagens;
// contas novas vencem o tutorial (Rei), escolhem 1 inicial entre
// os 8 e acumulam ouro/evento/passe separados para a loja futura
// de personagens/cosmeticos. Nada disso da poder de gameplay.
const ACCOUNT_GRANDFATHER_CUTOFF762 = Date.UTC(2026, 11, 31, 23, 12, 0);
const STARTER_BONUS762 = Object.freeze({ gold: 150, event: 30, pass: 50 });
// Partida real aplicada (mesmo factor anti-farm/tooShort do XP).
const MATCH_WALLET762 = Object.freeze({
  win: Object.freeze({ gold: 40, event: 20, pass: 15 }),
  draw: Object.freeze({ gold: 25, event: 12, pass: 10 }),
  loss: Object.freeze({ gold: 15, event: 8, pass: 6 }),
});
// Tabelas do servidor para validar claims do passe v754: missao
// gold=coins e pass=xp da missao, com teto por periodo; evento fixo.
const MISSION_WALLET762 = Object.freeze({
  daily: Object.freeze({ event: 5, maxGold: 60, maxPass: 60, maxClaims: 6 }),
  weekly: Object.freeze({ event: 20, maxGold: 200, maxPass: 200, maxClaims: 8 }),
  monthly: Object.freeze({ event: 50, maxGold: 500, maxPass: 500, maxClaims: 8 }),
});
// Passe gratuito por nivel (1..20): gold=coins da tabela,
// pass=10*nivel, event=5. Premium em previa nao credita carteira.
const PASS_FREE_COINS762 = Object.freeze(
  [20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100, 110, 120, 150]);
const passFreeReward762 = (level) => ({
  gold: PASS_FREE_COINS762[level - 1] || 0, event: 5, pass: 10 * level,
});
// Loja v762: personagem ou cosmetico, uma moeda por compra, sem
// poder e sem cobranca real. Cosmetico: event=metade do gold,
// pass conforme a faixa (100/150/220/270).
const SHOP762 = Object.freeze(Object.fromEntries([
  ...ROSTER762.map((c) => [`char:${c}`, Object.freeze({ gold: 600, event: 300, pass: 500 })]),
  ...[['frame_bronze', 120, 100], ['trail_azul', 120, 100],
      ['entry_petalas', 180, 150], ['sound_claro', 180, 150],
      ['frame_prata', 260, 220], ['trail_violeta', 260, 220],
      ['pose_altar', 320, 270], ['name_azul', 320, 270]]
    .map(([cos, gold, pass]) => [`cos:${cos}`,
      Object.freeze({ gold, event: gold / 2, pass })]),
]));
const WALLET_CURRENCIES762 = ['gold', 'event', 'pass'];
// v763: rankings por categoria de feito (settings.feitos763).
// Tetos por partida / por dia / por dia contra o mesmo rival:
// sao a trava anti-farm dos feitos (alem da confirmacao dos dois
// lados e da duracao minima da partida aplicada). Feito nao da
// pontos, XP, Elo nem carteira — so total, ranking e marco.
const FEITOS763 = Object.freeze({
  parry:    Object.freeze({ matchCap: 12, dayCap: 60, oppDayCap: 24 }),
  desvio:   Object.freeze({ matchCap: 12, dayCap: 60, oppDayCap: 24 }),
  terra:    Object.freeze({ matchCap: 6,  dayCap: 30, oppDayCap: 12 }),
  desarme:  Object.freeze({ matchCap: 4,  dayCap: 20, oppDayCap: 8 }),
  cabeca:   Object.freeze({ matchCap: 5,  dayCap: 40, oppDayCap: 15 }),
  tronco:   Object.freeze({ matchCap: 5,  dayCap: 40, oppDayCap: 15 }),
  fraco:    Object.freeze({ matchCap: 8,  dayCap: 60, oppDayCap: 24 }),
  forte:    Object.freeze({ matchCap: 5,  dayCap: 40, oppDayCap: 15 }),
  especial: Object.freeze({ matchCap: 3,  dayCap: 24, oppDayCap: 9 }),
  guarda:   Object.freeze({ matchCap: 3,  dayCap: 20, oppDayCap: 8 }),
  rounds:   Object.freeze({ matchCap: 3,  dayCap: 30, oppDayCap: 12 }),
  vitorias: Object.freeze({ matchCap: 1,  dayCap: 20, oppDayCap: 6 }),
});
const FEITOS_CATS763 = Object.keys(FEITOS763);
// v764: patentes por categoria de feito. Progresso dentro da
// patente reinicia a cada promocao (Madeira 0/10, Pedra 0/30,
// Bronze 0/50, Ferro 0/80, Prata 0/130, Ouro 0/210, Platina
// 0/340, Diamante 0/550); Mestre e a maxima aos 1400 no total e
// depois o contador segue como prestigio (Mestre +N), sem teto.
// Promocao concede ach:feito-<cat>-patente-<id> no inventario,
// sem pontos/XP/Elo/carteira.
const FEITOS_PATENTES764 = Object.freeze([
  Object.freeze({ id: 'madeira', icone: '🪵', nome: 'Madeira', meta: 10, cor: '#b07a45' }),
  Object.freeze({ id: 'pedra', icone: '🪨', nome: 'Pedra', meta: 30, cor: '#9aa3ad' }),
  Object.freeze({ id: 'bronze', icone: '🥉', nome: 'Bronze', meta: 50, cor: '#c47b4a' }),
  Object.freeze({ id: 'ferro', icone: '⚙', nome: 'Ferro', meta: 80, cor: '#7d8aa0' }),
  Object.freeze({ id: 'prata', icone: '🥈', nome: 'Prata', meta: 130, cor: '#cfd6de' }),
  Object.freeze({ id: 'ouro', icone: '🥇', nome: 'Ouro', meta: 210, cor: '#ffd75e' }),
  Object.freeze({ id: 'platina', icone: '💠', nome: 'Platina', meta: 340, cor: '#7fe3d0' }),
  Object.freeze({ id: 'diamante', icone: '💎', nome: 'Diamante', meta: 550, cor: '#8fd0ff' }),
  Object.freeze({ id: 'mestre', icone: '☸', nome: 'Mestre', meta: 0, cor: '#ff5e7a' }),
]);
const FEITOS_MESTRE764 = FEITOS_PATENTES764.reduce((t, x) => t + x.meta, 0);
function patenteFeitos764(total) {
  const n = Math.max(0, Math.floor(Number(total) || 0));
  let acc = 0;
  for (let i = 0; i < FEITOS_PATENTES764.length - 1; i++) {
    const pat = FEITOS_PATENTES764[i];
    if (n < acc + pat.meta) {
      return { id: pat.id, icone: pat.icone, nome: pat.nome, cor: pat.cor,
        atual: n - acc, meta: pat.meta, total: n, prestigio: 0,
        proxima: FEITOS_PATENTES764[i + 1].nome };
    }
    acc += pat.meta;
  }
  const m = FEITOS_PATENTES764[FEITOS_PATENTES764.length - 1];
  return { id: m.id, icone: m.icone, nome: m.nome, cor: m.cor,
    atual: n - acc, meta: 0, total: n, prestigio: n - acc, proxima: null };
}
const DEFAULT_SETTINGS = Object.freeze({
  som: 80, musica: 60, vibracao: true, qualidade: 'auto', mostrarPing: true,
});
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const now = () => Date.now();
const id = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('base64url')}`;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('base64url');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const expected = Buffer.from(parts[2], 'base64url');
  const actual = crypto.scryptSync(String(password), parts[1], 64);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}
// XP acumulado para alcançar o level: L2=100, L3=300, L4=600, L5=1000...
const xpForLevel = (level) => 50 * level * (level - 1);
function levelFromXp(xp) {
  let level = 1;
  while (xpForLevel(level + 1) <= xp) level++;
  return level;
}
const int762 = (v, cap = 1000000000) =>
  Math.max(0, Math.min(cap, Math.floor(Number(v) || 0)));
function onboardingStage762(c) {
  if (!c.usernameChosen) return 'username';
  if (!c.tutorialDone) return 'tutorial';
  if (!c.grandfathered && !c.starter) return 'starter';
  return 'done';
}
function walletView762(u, w) {
  return { gold: int762(w && w.gold), event: int762(w && w.event),
    pass: int762(w && w.pass), points: u.points, xp: u.xp, elo: u.elo };
}
function publicProfile(u, control762, wallet762, feitos763) {
  if (!u) return null;
  const level = levelFromXp(u.xp);
  const out = {
    id: u.id, username: u.username, displayName: u.displayName,
    level, xp: u.xp, xpNextLevel: xpForLevel(level + 1),
    elo: u.elo, points: u.points, wins: u.wins, losses: u.losses, draws: u.draws,
    guest: false, createdAt: u.createdAt,
  };
  if (control762) {
    const stage = onboardingStage762(control762);
    out.access = { characters:[...control762.characters],
      grandfathered:!!control762.grandfathered, gm:!!control762.gm,
      starter:control762.starter || null, rosterVersion:762 };
    out.onboarding = { usernameChosen:!!control762.usernameChosen,
      tutorialDone:!!control762.tutorialDone,
      starterChosen:!!control762.starter || !!control762.grandfathered,
      gmPreview:control762.gmPreview === 'armed',
      required:stage !== 'done', stage };
    out.wallet = walletView762(u, wallet762);
    // v763: perfil autenticado expoe os totais de feitos por
    // categoria (todas as categorias, zeradas quando novas).
    if (feitos763) {
      out.feitos = Object.fromEntries(FEITOS_CATS763.map(
        (cat) => [cat, int762(feitos763.totals && feitos763.totals[cat])]));
    }
  }
  return out;
}
function fail(code, message) { const e = new Error(message); e.code = code; return e; }

// --- carteira v762 (settings.carteira762) ---
// {gold,event,pass,ledger (ultimos 100),creditKeys (ultimas 600),
//  baseline:{at,coins754,claims[]}} — creditKeys/baseline sao a
// trava idempotente de cada credito (match, claim, bonus, migracao).
function emptyWallet762() {
  return { gold: 0, event: 0, pass: 0, ledger: [], creditKeys: [],
    baseline: { at: now(), coins754: 0, claims: [] } };
}
function normalizeWallet762(raw) {
  const w = emptyWallet762();
  w.gold = int762(raw.gold); w.event = int762(raw.event); w.pass = int762(raw.pass);
  w.ledger = (Array.isArray(raw.ledger) ? raw.ledger : [])
    .filter((e) => e && typeof e === 'object').slice(-100);
  w.creditKeys = [...new Set((Array.isArray(raw.creditKeys) ? raw.creditKeys : [])
    .map(String))].slice(-600);
  const b = (raw.baseline && typeof raw.baseline === 'object') ? raw.baseline : {};
  w.baseline = { at: int762(b.at), coins754: int762(b.coins754),
    claims: [...new Set((Array.isArray(b.claims) ? b.claims : []).map(String))].slice(0, 200) };
  return w;
}
const walletHasKey762 = (w, key) =>
  w.creditKeys.includes(key) || w.baseline.claims.includes(key);
// Credita uma vez por key. Retorna true se creditou agora.
function creditWallet762(w, key, type, amounts, ref) {
  if (walletHasKey762(w, key)) return false;
  const gold = int762(amounts.gold), event = int762(amounts.event), pass = int762(amounts.pass);
  w.gold += gold; w.event += event; w.pass += pass;
  w.creditKeys.push(key);
  if (w.creditKeys.length > 600) w.creditKeys = w.creditKeys.slice(-600);
  if (gold || event || pass) {
    w.ledger.push({ key, type, gold, event, pass, ref: ref || null, at: now() });
    if (w.ledger.length > 100) w.ledger = w.ledger.slice(-100);
  }
  return true;
}
// --- feitos v763 (settings.feitos763) ---
// {v:1, totals:{cat:int}, day:{key,counts:{cat:int},
//  opp:{oppId:{cat:int}}}, appliedKeys:[<=600], updatedAt}
// Dia e America/Sao_Paulo; virar o dia zera counts/opp e mantem
// totals/appliedKeys. Normalize preguicoso no _ensure762.
function feitosDayKey763(at = now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(at));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
const zeroFeitos763 = () =>
  Object.fromEntries(FEITOS_CATS763.map((cat) => [cat, 0]));
function emptyFeitos763(dayKey = feitosDayKey763()) {
  return { v: 1, totals: zeroFeitos763(),
    day: { key: dayKey, counts: zeroFeitos763(), opp: {} },
    appliedKeys: [], updatedAt: now() };
}
// O teto da whitelist e 30KB: appliedKeys cheio (600) + opp de um
// dia movimentado nao pode estourar a escrita. Poda as chaves
// mais antigas (o match aplicado ja barra re-relato; a chave e a
// segunda trava) e, se ainda nao couber, os rivais mais antigos
// do dia — nunca o rival da partida que esta creditando.
function pruneFeitos763(f, keepOppId = null) {
  while (JSON.stringify(f).length > 29000 && f.appliedKeys.length > 1) {
    f.appliedKeys.shift();
  }
  if (JSON.stringify(f).length > 29000) {
    for (const oppId of Object.keys(f.day.opp)) {
      if (oppId === keepOppId) continue;
      delete f.day.opp[oppId];
      if (JSON.stringify(f).length <= 29000) break;
    }
  }
  return f;
}
function normalizeFeitos763(raw, dayKey = feitosDayKey763()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyFeitos763(dayKey);
  }
  const totals = zeroFeitos763();
  const rawTotals = (raw.totals && typeof raw.totals === 'object')
    ? raw.totals : {};
  for (const cat of FEITOS_CATS763) totals[cat] = int762(rawTotals[cat]);
  let day;
  let rolled = false;
  if (raw.day && typeof raw.day === 'object' && raw.day.key === dayKey) {
    const counts = zeroFeitos763();
    const rawCounts = (raw.day.counts && typeof raw.day.counts === 'object')
      ? raw.day.counts : {};
    for (const cat of FEITOS_CATS763) {
      counts[cat] = int762(rawCounts[cat], FEITOS763[cat].dayCap);
    }
    const opp = {};
    const rawOpp = (raw.day.opp && typeof raw.day.opp === 'object'
      && !Array.isArray(raw.day.opp)) ? raw.day.opp : {};
    for (const [oppId, rawCats] of Object.entries(rawOpp)) {
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(oppId)) continue;
      if (!rawCats || typeof rawCats !== 'object') continue;
      const sparse = {};
      for (const cat of FEITOS_CATS763) {
        const n = int762(rawCats[cat], FEITOS763[cat].oppDayCap);
        if (n > 0) sparse[cat] = n;
      }
      if (Object.keys(sparse).length) opp[oppId] = sparse;
    }
    day = { key: dayKey, counts, opp };
  } else {
    // Rollover (ou dia invalido): counts/opp zeram, totals ficam.
    rolled = true;
    day = { key: dayKey, counts: zeroFeitos763(), opp: {} };
  }
  const appliedKeys = [...new Set((Array.isArray(raw.appliedKeys)
    ? raw.appliedKeys : []).map(String)
    .filter((k) => k.length <= 120))].slice(-600);
  const rawUpdatedAt = Math.floor(Number(raw.updatedAt) || 0);
  const updatedAt = rolled || rawUpdatedAt <= 0 ? now() : rawUpdatedAt;
  return pruneFeitos763(
    { v: 1, totals, day, appliedKeys, updatedAt });
}
// Relato do cliente (feitos.me): categoria desconhecida ignora,
// inteiro com clamp 0..matchCap*3 (o teto da partida corta no
// credito). rounds/vitorias NAO vem do relato: o servidor deriva
// dos rounds/vencedor aplicados, entao nem guardam no relato.
function sanitizeFeitosReport763(rawMe) {
  const out = {};
  if (!rawMe || typeof rawMe !== 'object' || Array.isArray(rawMe)) return out;
  for (const cat of FEITOS_CATS763) {
    if (cat === 'rounds' || cat === 'vitorias') continue;
    const n = Math.floor(Number(rawMe[cat]) || 0);
    if (n > 0) out[cat] = Math.min(n, FEITOS763[cat].matchCap * 3);
  }
  return out;
}
// Credita os feitos de UMA partida aplicada para um jogador, uma
// vez por matchId. credito = min(bruto, matchCap,
// dayCap-counts, oppDayCap-opp[rival]) por categoria.
// Devolve {creditado:{cat:int}, marcos:[itemId]} e muta f.
function creditFeitos763(f, matchId, oppId, bruto, derived) {
  const creditado = zeroFeitos763();
  const key = `feitos:${matchId}`;
  if (f.appliedKeys.includes(key)) return { creditado, marcos: [] };
  f.appliedKeys.push(key);
  if (f.appliedKeys.length > 600) f.appliedKeys = f.appliedKeys.slice(-600);
  const marcos = [];
  for (const cat of FEITOS_CATS763) {
    const caps = FEITOS763[cat];
    const raw = (cat === 'rounds' || cat === 'vitorias')
      ? Math.max(0, Math.floor(Number(derived && derived[cat]) || 0))
      : Math.max(0, Math.floor(Number(bruto && bruto[cat]) || 0));
    const oppCounts = f.day.opp[oppId] || {};
    const credit = Math.max(0, Math.min(raw, caps.matchCap,
      caps.dayCap - (f.day.counts[cat] || 0),
      caps.oppDayCap - (oppCounts[cat] || 0)));
    if (!credit) continue;
    const before = f.totals[cat] || 0;
    f.totals[cat] = before + credit;
    f.day.counts[cat] = (f.day.counts[cat] || 0) + credit;
    if (!f.day.opp[oppId]) f.day.opp[oppId] = {};
    f.day.opp[oppId][cat] = (f.day.opp[oppId][cat] || 0) + credit;
    creditado[cat] = credit;
    // Promocao de patente cruzada nesta partida (pode pular mais
    // de uma de uma vez nos tetos altos): uma insignia por patente
    // nova, idempotente no inventario.
    const idxAntes = FEITOS_PATENTES764
      .findIndex((x) => x.id === patenteFeitos764(before).id);
    const idxDepois = FEITOS_PATENTES764
      .findIndex((x) => x.id === patenteFeitos764(f.totals[cat]).id);
    for (let i = idxAntes + 1; i <= idxDepois; i++) {
      marcos.push(`ach:feito-${cat}-patente-${FEITOS_PATENTES764[i].id}`);
    }
  }
  f.updatedAt = now();
  pruneFeitos763(f, oppId);
  return { creditado, marcos };
}
// Estado do passe v754 limpo (mesmos limites da v754).
function cleanPass754State(x) {
  x = (x && typeof x === 'object' && !Array.isArray(x)) ? x : {};
  const num = (v) => Math.max(0, Math.min(1000000, Math.floor(Number(v) || 0)));
  const arr = (v, n) => Array.isArray(v) ? v.slice(0, n) : [];
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  return { v:1, season:String(x.season || '').slice(0,7), week:String(x.week || '').slice(0,10),
    day:String(x.day || '').slice(0,10), passXp:num(x.passXp), coins:num(x.coins), frag:num(x.frag),
    claimedFree:arr(x.claimedFree,20).map(Number).filter(n=>n>=1&&n<=20),
    claimedPremium:arr(x.claimedPremium,20).map(Number).filter(n=>n>=1&&n<=20),
    premiumPreview:!!x.premiumPreview, owned:obj(x.owned), equipped:obj(x.equipped),
    daily:arr(x.daily,9), weekly:arr(x.weekly,12), monthly:arr(x.monthly,12),
    caps:obj(x.caps), oppDay:obj(x.oppDay), archive:arr(x.archive,6), updatedAt:num(x.updatedAt) };
}
const passPeriodKey762 = (period, state) =>
  period === 'daily' ? state.day : period === 'weekly' ? state.week : state.season;
const missionCreditKey762 = (period, state, uid) =>
  `mission:${period}:${passPeriodKey762(period, state)}:${uid}`;
// Claims ja existentes no passe guardado viram baseline: historico
// nao credita de novo (as coins dele ja migram para gold).
function baselineClaimKeys762(state) {
  const s = cleanPass754State(state);
  const keys = [];
  for (const level of s.claimedFree) keys.push(`pass:free:${s.season}:${level}`);
  for (const level of s.claimedPremium) keys.push(`pass:premium-preview:${s.season}:${level}`);
  for (const period of ['daily', 'weekly', 'monthly']) {
    for (const m of s[period]) {
      if (m && typeof m === 'object' && m.uid && m.claimed) {
        keys.push(missionCreditKey762(period, s, String(m.uid).slice(0, 80)));
      }
    }
  }
  return [...new Set(keys)];
}

class AccountsService {
  constructor(store, options = {}) {
    this.store = store;
    this.sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
    this.antiFarmWindowMs = options.antiFarmWindowMs ?? 24 * 60 * 60 * 1000; // mesmo dia
  }

  // v762: garante controle762 + carteira762 da conta, migrando o
  // controle760 e as coins do passe754 uma unica vez. Contas ate o
  // corte e o GM mantem os 8; conta nova fica sem personagem ate o
  // starter. Saldo/ranking/insignias/passe nao sao tocados.
  async _ensure762(user, forceNew = false) {
    const settings = await this.getSettings(user.id);
    const isGm = String(user.usernameLower || '').toLowerCase() === GM_USERNAME761;
    const byDate = !forceNew &&
      Number(user.createdAt || 0) <= ACCOUNT_GRANDFATHER_CUTOFF762;
    const raw762 = (settings.controle762 && typeof settings.controle762 === 'object')
      ? settings.controle762 : null;
    const raw760 = (settings.controle760 && typeof settings.controle760 === 'object')
      ? settings.controle760 : null;
    const raw = raw762 || raw760;
    const grandfathered = !forceNew &&
      (!!byDate || isGm || !!(raw && raw.grandfathered));
    let c;
    if (raw762) {
      c = { characters: Array.isArray(raw762.characters)
          ? [...new Set(raw762.characters.filter((x) => ROSTER762.includes(x)))] : [],
        grandfathered, gm: !!raw762.gm || isGm,
        starter: ROSTER762.includes(raw762.starter) ? raw762.starter : null,
        usernameChosen: !!raw762.usernameChosen,
        tutorialDone: !!raw762.tutorialDone,
        gmPreview: ['armed', 'done'].includes(raw762.gmPreview) ? raw762.gmPreview : undefined,
        rosterVersion: 762, migratedAt: raw762.migratedAt || now() };
    } else if (raw760) {
      // Legado v760/v761: grandfather mantem os 8; conta criada apos
      // o corte v762 (janela pre-deploy) entra no fluxo do starter.
      c = { characters: grandfathered ? [...ROSTER762] : [],
        grandfathered, gm: !!raw760.gm || isGm, starter: null,
        usernameChosen: !!raw760.usernameChosen,
        tutorialDone: !!raw760.tutorialDone,
        gmPreview: ['armed', 'done'].includes(raw760.gmPreview) ? raw760.gmPreview : undefined,
        rosterVersion: 762, migratedAt: now() };
    } else {
      const old760 = byDate &&
        Number(user.createdAt || 0) <= ACCOUNT_CONTROL_CUTOFF760;
      c = { characters: grandfathered ? [...ROSTER762] : [],
        grandfathered, gm: isGm, starter: null,
        usernameChosen: !!old760, tutorialDone: !!old760,
        gmPreview: undefined, rosterVersion: 762, migratedAt: now() };
    }
    if (c.grandfathered) c.characters = [...ROSTER762];
    else if (c.starter && !c.characters.includes(c.starter)) {
      c.characters.unshift(c.starter);
    }
    if (isGm && c.gmPreview === undefined) {
      // Primeira entrada do GM pos-v761: nome + tutorial uma vez.
      // Personagens, pontos, ranking, insignias e passe intactos;
      // starter nao e exigido do GM nem trava nada.
      c.gm = true; c.gmPreview = 'armed';
      c.usernameChosen = false; c.tutorialDone = false;
    }
    // Grandfather nao cai no onboarding (starter nem nome/tutorial),
    // exceto a previa do GM armada, que manda nas flags.
    if (c.grandfathered && c.gmPreview !== 'armed') {
      c.usernameChosen = true; c.tutorialDone = true;
    }
    let w;
    if (settings.carteira762 && typeof settings.carteira762 === 'object') {
      w = normalizeWallet762(settings.carteira762);
    } else {
      // Migracao unica: coins existentes do passe754 viram gold sem
      // perder; claims historicos viram baseline (sem credito duplo)
      // e cosmeticos owned do passe ficam intactos.
      w = emptyWallet762();
      const passe = cleanPass754State(settings.passe754);
      w.baseline = { at: now(), coins754: passe.coins,
        claims: baselineClaimKeys762(settings.passe754) };
      w.creditKeys = [...w.baseline.claims];
      if (passe.coins > 0) {
        creditWallet762(w, 'migrate:coins754', 'migration',
          { gold: passe.coins, event: 0, pass: 0 }, 'passe754');
      }
    }
    for (const ch of c.characters) {
      await this.store.grantItem(user.id, { itemId: `char:${ch}`,
        source: c.grandfathered ? 'grandfather762'
          : ch === c.starter ? 'starter762' : 'access762', grantedAt: now() });
    }
    // v763: feitos normalizam junto (preguicoso/idempotente):
    // conta sem feitos763 nasce zerada aqui, dia virado zera
    // counts/opp mantendo totals. Segunda passada nao escreve.
    const feitos = normalizeFeitos763(settings.feitos763);
    if (JSON.stringify(settings.controle762 || null) !== JSON.stringify(c) ||
        JSON.stringify(settings.carteira762 || null) !== JSON.stringify(w) ||
        JSON.stringify(settings.feitos763 || null) !== JSON.stringify(feitos)) {
      await this.saveSettings(user.id,
        { controle762: c, carteira762: w, feitos763: feitos });
    }
    return { control: c, wallet: w, feitos, settings };
  }
  // Compatibilidade v760/v761: mesmo ensure, devolve so o controle.
  async _ensureControl760(user, forceNew = false) {
    return (await this._ensure762(user, forceNew)).control;
  }
  async _profile762(user, forceNew = false) {
    const { control, wallet, feitos } = await this._ensure762(user, forceNew);
    return publicProfile(user, control, wallet, feitos);
  }
  async _profile760(user, forceNew = false) { return this._profile762(user, forceNew); }

  // Onboarding v762: username -> tutorial (vencendo Rei) -> starter.
  // Starter so apos tutorialDone (pode vir na mesma chamada), valido
  // no elenco e irreversivel; concede so ele + bonus unico.
  // Grandfather/GM: starter nao exigido, nao trava e nao da bonus.
  async completeOnboarding762(userId, { username, tutorialDone, starter } = {}) {
    let user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    const { control: c, wallet: w, feitos } = await this._ensure762(user);
    // Valida o starter antes de qualquer mutacao (erro nao aplica metade).
    if (starter !== undefined && starter !== null && starter !== '') {
      if (!ROSTER762.includes(String(starter))) {
        throw fail('invalid_starter', 'Personagem inicial inválido.');
      }
      if (!c.grandfathered && !c.gm) {
        if (c.starter && c.starter !== String(starter)) {
          throw fail('starter_locked',
            'Personagem inicial já escolhido e não pode ser trocado.');
        }
        if (!c.starter && !c.tutorialDone && !tutorialDone) {
          throw fail('tutorial_required',
            'Vence o tutorial antes de escolher o personagem inicial.');
        }
      }
    }
    if (username !== undefined && !c.usernameChosen) {
      const name = String(username || '').trim();
      // Manter o nome atual sempre vale (GM tem 2 letras, conta antiga);
      // nome novo segue a regra de 3-20.
      const keeping = name.toLowerCase() ===
        String(user.usernameLower || '').toLowerCase();
      if (!keeping && !/^[A-Za-z0-9_]{3,20}$/.test(name)) {
        throw fail('invalid_username', 'Usuário deve ter 3–20 letras, números ou _.');
      }
      if (name.toLowerCase() !== String(user.usernameLower || '').toLowerCase()) {
        const taken = await this.store.getUserByUsername(name.toLowerCase());
        if (taken && taken.id !== user.id) throw fail('username_taken', 'Esse usuário já existe.');
        user = await this.store.updateUser(user.id, { username:name,
          usernameLower:name.toLowerCase(), displayName:name });
      } else if (name !== user.username) {
        user = await this.store.updateUser(user.id, { username:name, displayName:name });
      }
      c.usernameChosen = true;
    }
    if (tutorialDone) c.tutorialDone = true;
    if (starter !== undefined && starter !== null && starter !== '') {
      const pick = String(starter);
      if (!ROSTER762.includes(pick)) {
        throw fail('invalid_starter', 'Personagem inicial inválido.');
      }
      if (!c.grandfathered && !c.gm) {
        if (c.starter && c.starter !== pick) {
          throw fail('starter_locked',
            'Personagem inicial já escolhido e não pode ser trocado.');
        }
        if (!c.starter) {
          if (!c.tutorialDone) {
            throw fail('tutorial_required',
              'Vence o tutorial antes de escolher o personagem inicial.');
          }
          c.starter = pick;
          if (!c.characters.includes(pick)) c.characters.push(pick);
          creditWallet762(w, 'starter:bonus762', 'starter',
            STARTER_BONUS762, `char:${pick}`);
          await this.store.grantItem(user.id, { itemId: `char:${pick}`,
            source: 'starter762', grantedAt: now() });
        }
      }
    }
    if (c.gmPreview === 'armed' && c.usernameChosen && c.tutorialDone) {
      c.gmPreview = 'done'; // nao repete nos proximos logins
    }
    await this.saveSettings(user.id, { controle762: c, carteira762: w });
    return { profile: publicProfile(user, c, w, feitos), wallet: walletView762(user, w) };
  }
  async completeOnboarding760(userId, opts = {}) {
    return this.completeOnboarding762(userId, opts);
  }
  // v761: rearma a previa de primeiro acesso so do GM (reversivel,
  // sem rota HTTP: uso interno/teste). Nao mexe em mais nada.
  async armGmPreview761(userId) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    if (String(user.usernameLower || '').toLowerCase() !== GM_USERNAME761) {
      throw fail('not_gm', 'Só a conta GM tem prévia de primeiro acesso.');
    }
    const { control: c, wallet: w, feitos } = await this._ensure762(user);
    c.gm = true; c.gmPreview = 'armed';
    c.usernameChosen = false; c.tutorialDone = false;
    await this.saveSettings(user.id, { controle762: c, carteira762: w });
    return { profile: publicProfile(user, c, w, feitos), wallet: walletView762(user, w) };
  }

  async register({ username, password, displayName } = {}) {
    const name = String(username || '').trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) {
      throw fail('invalid_username', 'Usuário deve ter 3–20 letras, números ou _.');
    }
    if (String(password || '').length < 8) {
      throw fail('weak_password', 'Senha deve ter pelo menos 8 caracteres.');
    }
    const user = {
      id: id('usr'), username: name, usernameLower: name.toLowerCase(),
      displayName: String(displayName || name).trim().slice(0, 32) || name,
      passwordHash: hashPassword(password),
      xp: 0, elo: 1000, points: 0, wins: 0, losses: 0, draws: 0,
      createdAt: now(),
    };
    await this.store.createUser(user); // lança username_taken
    // v762: conta nova nasce sem personagem; acesso vem do starter
    // apos o tutorial (e depois da loja). Carteira zerada.
    await this.store.saveSettings(user.id, { ...DEFAULT_SETTINGS,
      controle762:{ characters:[], grandfathered:false, gm:false,
        starter:null, usernameChosen:false, tutorialDone:false,
        rosterVersion:762, migratedAt:now() },
      carteira762: emptyWallet762(),
      feitos763: emptyFeitos763() }); // v763: nasce zerado
    const profile = await this._profile760(user, true);
    const session = await this._createSession(user.id);
    return { profile, token: session.token };
  }

  async login({ username, password } = {}) {
    const user = await this.store.getUserByUsername(String(username || '').trim().toLowerCase());
    // Mesma resposta para usuário inexistente e senha errada.
    if (!user || !verifyPassword(password, user.passwordHash)) {
      throw fail('invalid_credentials', 'Usuário ou senha inválidos.');
    }
    const session = await this._createSession(user.id);
    return { profile: await this._profile760(user), token: session.token };
  }

  async _createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    await this.store.createSession({
      tokenHash: sha256(token), userId, createdAt: now(), expiresAt: now() + this.sessionTtlMs,
    });
    return { token };
  }

  async authenticate(token) {
    if (!token) return null;
    const session = await this.store.getSession(sha256(token));
    if (!session || session.expiresAt <= now()) return null;
    const user = await this.store.getUserById(session.userId);
    return user ? this._profile760(user) : null;
  }

  async logout(token) { if (token) await this.store.deleteSession(sha256(token)); }

  /** Convidado: joga sem conta, sem ranking/XP persistentes. */
  createGuest(displayName) {
    return {
      id: id('guest'), username: null,
      displayName: String(displayName || 'Convidado').trim().slice(0, 32) || 'Convidado',
      level: 1, xp: 0, elo: 1000, points: 0, wins: 0, losses: 0, draws: 0, guest: true,
    };
  }

  async grantXp(userId, amount) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    const before = levelFromXp(user.xp);
    const updated = await this.store.updateUser(userId, { xp: user.xp + Math.max(0, Math.floor(amount)) });
    const profile = publicProfile(updated);
    return { profile, leveledUp: profile.level > before, previousLevel: before };
  }

  async grantItem(userId, itemId, source = 'reward') {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    if (!/^(char|skin|title|ach):[a-z0-9-]+$/.test(String(itemId))) {
      throw fail('invalid_item', 'Item inválido.');
    }
    return this.store.grantItem(userId, { itemId, source, grantedAt: now() });
  }
  async listInventory(userId) { return this.store.listInventory(userId); }

  async getSettings(userId) {
    return { ...DEFAULT_SETTINGS, ...(await this.store.getSettings(userId) || {}) };
  }
  async saveSettings(userId, patch = {}) {
    const current = await this.getSettings(userId);
    const next = { ...current };
    for (const key of ['som', 'musica']) {
      if (patch[key] !== undefined) next[key] = Math.min(100, Math.max(0, Math.round(Number(patch[key]) || 0)));
    }
    for (const key of ['vibracao', 'mostrarPing']) {
      if (patch[key] !== undefined) next[key] = !!patch[key];
    }
    if (patch.titulo !== undefined) {
      // v93: título de insígnia exibido junto do nome (id da conquista ou null)
      if (patch.titulo !== null && !/^[a-z0-9-]{2,40}$/.test(String(patch.titulo))) {
        throw fail('invalid_settings', 'Título inválido.');
      }
      next.titulo = patch.titulo;
    }
    if (patch.controle760 !== undefined) {
      const raw = JSON.stringify(patch.controle760 || {});
      if (raw.length > 4000) throw fail('invalid_settings', 'Controle grande demais.');
      next.controle760 = JSON.parse(raw);
    }
    if (patch.controle762 !== undefined) {
      const raw = JSON.stringify(patch.controle762 || {});
      if (raw.length > 4000) throw fail('invalid_settings', 'Controle grande demais.');
      next.controle762 = JSON.parse(raw);
    }
    if (patch.carteira762 !== undefined) {
      // Ledger/creditKeys sao limitados na escrita da carteira;
      // o teto aqui so barra payload abusivo.
      const raw = JSON.stringify(patch.carteira762 || {});
      if (raw.length > 60000) throw fail('invalid_settings', 'Carteira grande demais.');
      next.carteira762 = JSON.parse(raw);
    }
    if (patch.feitos763 !== undefined) {
      // totals/day/appliedKeys sao limitados no normalize/credito;
      // o teto aqui so barra payload abusivo.
      const raw = JSON.stringify(patch.feitos763 || {});
      if (raw.length > 30000) throw fail('invalid_settings', 'Feitos grande demais.');
      next.feitos763 = JSON.parse(raw);
    }
    if (patch.passe754 !== undefined) {
      const raw = JSON.stringify(patch.passe754 || {});
      if (raw.length > 30000) throw fail('invalid_settings', 'Passe grande demais.');
      next.passe754 = JSON.parse(raw);
    }
    if (patch.qualidade !== undefined) {
      if (!['auto', 'alta', 'media', 'baixa'].includes(patch.qualidade)) {
        throw fail('invalid_settings', 'Qualidade inválida.');
      }
      next.qualidade = patch.qualidade;
    }
    return this.store.saveSettings(userId, next);
  }

  /**
   * Registra resultado com confirmação dos dois lados e idempotência.
   * - 1º relato: fica "pending", nada é pontuado.
   * - 2º relato igual: aplica XP/pontos/Elo uma única vez ("applied").
   * - Relato divergente: "disputed", nada é pontuado (revisar depois).
   * - Repetir o mesmo matchId depois de aplicado: devolve o registro, sem repontuar.
   * Anti-farm: repetir o mesmo adversário em 1h rende cada vez menos.
   */
  async recordMatch({ matchId, playerA, playerB, winnerId = null, roundsA = 0, roundsB = 0, reportedBy, durationSec = 0, feitos = null } = {}) {
    if (!matchId || !playerA || !playerB || playerA === playerB) {
      throw fail('invalid_match', 'Partida inválida.');
    }
    if (![playerA, playerB].includes(reportedBy)) {
      throw fail('invalid_reporter', 'Quem relata precisa ser um dos jogadores.');
    }
    if (winnerId !== null && ![playerA, playerB].includes(winnerId)) {
      throw fail('invalid_winner', 'Vencedor precisa ser um dos jogadores ou empate.');
    }
    let match = await this.store.getMatch(matchId);
    if (match && match.status === 'applied') return { match, appliedNow: false };
    // v763: feitos.me e so do relator; guarda canonicalizado
    // feitosA/feitosB no relato dele (o outro lado fica vazio
    // neste relato). Credito so no _applyRewards, pelo relato
    // do proprio jogador — pending/disputed nao conta nada.
    const feitosMe = sanitizeFeitosReport763(
      feitos && typeof feitos === 'object' ? feitos.me : null);
    const report = { winnerId, roundsA, roundsB, durationSec,
      feitosA: reportedBy === playerA ? feitosMe : {},
      feitosB: reportedBy === playerB ? feitosMe : {} };
    if (!match) {
      match = {
        id: matchId, playerA, playerB, durationSec,
        reports: { [reportedBy]: report }, status: 'pending', createdAt: now(),
      };
      await this.store.saveMatch(match);
      return { match, appliedNow: false };
    }
    if (match.playerA !== playerA || match.playerB !== playerB) {
      throw fail('match_mismatch', 'Jogadores não batem com o registro da partida.');
    }
    match.reports[reportedBy] = report;
    const reports = Object.values(match.reports);
    if (reports.length < 2) { await this.store.saveMatch(match); return { match, appliedNow: false }; }
    const [r1, r2] = reports;
    if (r1.winnerId !== r2.winnerId || r1.roundsA !== r2.roundsA || r1.roundsB !== r2.roundsB) {
      match.status = 'disputed';
      await this.store.saveMatch(match);
      return { match, appliedNow: false };
    }
    match.status = 'applied';
    match.winnerId = winnerId; match.roundsA = roundsA; match.roundsB = roundsB;
    match.durationSec = Math.min(...reports.map(r => Number(r.durationSec) || 0));
    match.appliedAt = now();
    match.rewards = await this._applyRewards(match);
    await this.store.saveMatch(match);
    return { match, appliedNow: true };
  }

  async _applyRewards(match) {
    const [a, b] = await Promise.all([
      this.store.getUserById(match.playerA), this.store.getUserById(match.playerB),
    ]);
    if (!a || !b) return null; // convidado ou conta removida: sem pontuação
    // Anti-farm: quantas partidas aplicadas contra o mesmo adversário na janela?
    const past = (await this.store.listMatches()).filter(m =>
      m.id !== match.id && m.status === 'applied' &&
      ((m.playerA === a.id && m.playerB === b.id) || (m.playerA === b.id && m.playerB === a.id)) &&
      now() - (m.appliedAt || 0) < this.antiFarmWindowMs);
    const farmFactor = [1, 0.5, 0.25][Math.min(past.length, 2)]; // 1ª cheia, repetição metade, depois um quarto
    const tooShort = !(match.durationSec >= 20); // sem duração comprovada >=20s não rende
    const factor = tooShort ? 0 : farmFactor;

    const scoreA = match.winnerId === a.id ? 1 : match.winnerId === b.id ? 0 : 0.5;
    const expectedA = 1 / (1 + 10 ** ((b.elo - a.elo) / 400));
    const eloDelta = Math.round(32 * factor * (scoreA - expectedA));
    const roundDiff = Math.abs(match.roundsA - match.roundsB);
    const rewardFor = (user, won, draw) => {
      const base = MATCH_WALLET762[draw ? 'draw' : won ? 'win' : 'loss'];
      return {
        xp: Math.round((draw ? 30 : won ? 60 + roundDiff * 10 : 25) * factor),
        points: Math.round((draw ? 10 : won ? 25 + roundDiff * 5 : 5) * factor),
        // v762: ouro/evento/passe com o mesmo factor anti-farm/tooShort.
        gold: Math.round(base.gold * factor),
        event: Math.round(base.event * factor),
        pass: Math.round(base.pass * factor),
      };
    };
    const ra = rewardFor(a, match.winnerId === a.id, !match.winnerId);
    const rb = rewardFor(b, match.winnerId === b.id, !match.winnerId);
    await this.store.updateUser(a.id, {
      xp: a.xp + ra.xp, points: a.points + ra.points, elo: a.elo + eloDelta,
      wins: a.wins + (!tooShort && match.winnerId === a.id ? 1 : 0),
      losses: a.losses + (!tooShort && match.winnerId === b.id ? 1 : 0),
      draws: a.draws + (!tooShort && !match.winnerId ? 1 : 0),
    });
    await this.store.updateUser(b.id, {
      xp: b.xp + rb.xp, points: b.points + rb.points, elo: b.elo - eloDelta,
      wins: b.wins + (!tooShort && match.winnerId === b.id ? 1 : 0),
      losses: b.losses + (!tooShort && match.winnerId === a.id ? 1 : 0),
      draws: b.draws + (!tooShort && !match.winnerId ? 1 : 0),
    });
    // Carteira idempotente por match/user: reaplicar nao recredita.
    // v763: feitos creditam aqui e so aqui (applied + duracao
    // >=20; curta zera), cada jogador pelo proprio relato
    // canonicalizado, com tetos partida/dia/mesmo rival e chave
    // idempotente feitos:<matchId>. rounds/vitorias derivam dos
    // rounds/vencedor aplicados, nunca do relato. Marco cruzado
    // concede insignia no inventario, sem moeda nenhuma.
    const reports = match.reports || {};
    const brutoA = (reports[a.id] && reports[a.id].feitosA) || {};
    const brutoB = (reports[b.id] && reports[b.id].feitosB) || {};
    const creditMatch = async (u, r, bruto, derived, oppId) => {
      const { control, wallet, feitos } = await this._ensure762(u);
      creditWallet762(wallet, `match:${match.id}:${u.id}`, 'match',
        { gold: r.gold, event: r.event, pass: r.pass }, match.id);
      let creditado = zeroFeitos763();
      let marcos = [];
      if (!tooShort) {
        ({ creditado, marcos } =
          creditFeitos763(feitos, match.id, oppId, bruto, derived));
      }
      // Marco antes de gravar os feitos: grant e idempotente, e
      // se a escrita falhar o cruzamento nao se perde.
      for (const itemId of marcos) {
        await this.store.grantItem(u.id,
          { itemId, source: 'feito763', grantedAt: now() });
      }
      await this.saveSettings(u.id, { controle762: control,
        carteira762: wallet, feitos763: feitos });
      return { wallet: walletView762(
          { ...u, points: u.points + r.points, xp: u.xp + r.xp,
            elo: u.elo + (u.id === a.id ? eloDelta : -eloDelta) }, wallet),
        feitos: creditado, feitosMarcos: marcos };
    };
    const outA = await creditMatch(a, ra, brutoA,
      { rounds: match.roundsA, vitorias: match.winnerId === a.id ? 1 : 0 }, b.id);
    const outB = await creditMatch(b, rb, brutoB,
      { rounds: match.roundsB, vitorias: match.winnerId === b.id ? 1 : 0 }, a.id);
    const lvl = (u, r) => ({ previousLevel: levelFromXp(u.xp),
      level: levelFromXp(u.xp + r.xp), leveledUp: levelFromXp(u.xp + r.xp) > levelFromXp(u.xp) });
    return { factor, eloDelta,
      [a.id]: { ...ra, elo: eloDelta, wallet: outA.wallet,
        feitos: outA.feitos, feitosMarcos: outA.feitosMarcos, ...lvl(a, ra) },
      [b.id]: { ...rb, elo: -eloDelta, wallet: outB.wallet,
        feitos: outB.feitos, feitosMarcos: outB.feitosMarcos, ...lvl(b, rb) } };
  }

  /**
   * v93: insígnias e título por feito. União aparelho+conta:
   * concede os ids que faltam (inventário ach:<id>, idempotente)
   * e guarda o título escolhido nas configurações. Não dá
   * pontos, XP nem Elo — feito de habilidade, não moeda.
   */
  async syncAchievements(userId, { ids = [], title = undefined } = {}) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    const clean = [...new Set((Array.isArray(ids) ? ids : [])
      .map((x) => String(x || '').trim())
      .filter((x) => /^[a-z0-9-]{2,40}$/.test(x)))].slice(0, 128);
    for (const achId of clean) {
      await this.store.grantItem(userId,
        { itemId: `ach:${achId}`, source: 'insignia', grantedAt: now() });
    }
    let settings = await this.getSettings(userId);
    if (title !== undefined) {
      settings = await this.saveSettings(userId, { titulo: title || null });
    }
    const inventory = await this.store.listInventory(userId);
    return { inventory, settings };
  }

  // v754+v762: passe/missoes cosmeticos na conta. Uniao monotona
  // de moedas/fragmentos/cosmeticos/resgates; progresso de missao
  // nunca regride. Claims novos creditam a carteira v762 uma vez
  // (creditKeys), validados pelas tabelas do servidor e por tetos
  // por uid/nivel/temporada e contagem por periodo. Historico ja
  // guardado virou baseline na migracao da carteira (sem duplo).
  // premiumPreview e so previa visual: nao credita carteira, nao
  // concede pontos, XP de conta, Elo nem poder.
  async syncPass754(userId, incoming = {}) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    const { control, wallet, feitos } = await this._ensure762(user);
    const settings = await this.getSettings(userId);
    const old = cleanPass754State(settings.passe754);
    const inc = cleanPass754State(incoming);
    const merged = { ...old, ...inc };
    // Estado velho (temporada/dia anteriores) nao regride progresso
    // nem credita claim de periodo passado.
    const staleSeason = !!(inc.season && old.season && inc.season < old.season);
    if (!inc.season || staleSeason) merged.season = old.season;
    merged.week = [old.week, inc.week].sort().pop() || '';
    merged.day = [old.day, inc.day].sort().pop() || '';
    merged.coins = Math.max(old.coins, inc.coins);
    merged.frag = Math.max(old.frag, inc.frag);
    merged.owned = { ...old.owned, ...inc.owned };
    merged.equipped = { ...old.equipped, ...inc.equipped };
    if (staleSeason) {
      merged.passXp = old.passXp;
      merged.claimedFree = [...old.claimedFree];
      merged.claimedPremium = [...old.claimedPremium];
    } else if (!old.season || old.season === merged.season) {
      merged.passXp = Math.max(old.passXp, inc.passXp);
      merged.claimedFree = [...new Set([...old.claimedFree, ...inc.claimedFree])];
      merged.claimedPremium = [...new Set([...old.claimedPremium, ...inc.claimedPremium])];
    }
    for (const k of ['daily','weekly','monthly']) {
      const byUid = new Map();
      for (const m of [...(old[k] || []), ...(inc[k] || [])]) {
        if (!m || typeof m !== 'object' || !m.uid) continue;
        const prev = byUid.get(m.uid);
        if (!prev) byUid.set(m.uid, m);
        else byUid.set(m.uid, { ...prev, ...m,
          progress:Math.max(Number(prev.progress)||0, Number(m.progress)||0),
          claimed:!!prev.claimed || !!m.claimed,
          set:{ ...(prev.set||{}), ...(m.set||{}) } });
      }
      merged[k] = [...byUid.values()].slice(0, 12);
    }
    // --- creditos v762 dos claims novos ---
    const credits = [];
    const seasonOk = !staleSeason && /^\d{4}-\d{2}$/.test(merged.season);
    if (seasonOk) {
      for (const level of [...new Set(inc.claimedFree)].sort((x, y) => x - y)) {
        const key = `pass:free:${merged.season}:${level}`;
        const amounts = passFreeReward762(level);
        if (creditWallet762(wallet, key, 'pass-free', amounts, `nivel ${level}`)) {
          credits.push({ key, ...amounts });
        }
      }
      // Previa premium: marca processado, sem creditar carteira.
      for (const level of [...new Set(inc.claimedPremium)]) {
        creditWallet762(wallet, `pass:premium-preview:${merged.season}:${level}`,
          'pass-premium-preview', { gold: 0, event: 0, pass: 0 }, `nivel ${level}`);
      }
    }
    for (const period of ['daily', 'weekly', 'monthly']) {
      const table = MISSION_WALLET762[period];
      const periodKey = passPeriodKey762(period, merged);
      if (!/^[0-9A-Za-z-]{4,10}$/.test(String(periodKey || ''))) continue;
      const incPeriodKey = passPeriodKey762(period, inc);
      const oldPeriodKey = passPeriodKey762(period, old);
      if (incPeriodKey && oldPeriodKey && incPeriodKey < oldPeriodKey) continue;
      const prefix = `mission:${period}:${periodKey}:`;
      let creditedInPeriod = wallet.creditKeys
        .filter((k) => k.startsWith(prefix)).length;
      for (const m of inc[period]) {
        if (!m || typeof m !== 'object' || !m.claimed) continue;
        const uid = String(m.uid || '');
        if (!/^[A-Za-z0-9:_-]{1,80}$/.test(uid)) continue;
        const target = Number(m.target) || 0;
        if (target > 0 && (Number(m.progress) || 0) < target) continue;
        const key = missionCreditKey762(period, merged, uid);
        if (walletHasKey762(wallet, key)) continue;
        if (creditedInPeriod >= table.maxClaims) continue; // anti-farm
        const amounts = {
          gold: Math.min(table.maxGold,
            int762(m.coins ?? m.rewardCoins ?? m.gold, table.maxGold)),
          event: table.event,
          pass: Math.min(table.maxPass,
            int762(m.xp ?? m.passXp ?? m.rewardXp, table.maxPass)),
        };
        if (creditWallet762(wallet, key, `mission-${period}`, amounts, uid)) {
          creditedInPeriod++;
          credits.push({ key, ...amounts });
        }
      }
    }
    const saved = await this.saveSettings(userId,
      { passe754: merged, controle762: control, carteira762: wallet });
    return { state: saved.passe754, wallet: walletView762(user, wallet),
      profile: publicProfile(user, control, wallet, feitos), credits };
  }

  // Loja v762: personagem (access/inventario) ou cosmetico (owned
  // do passe), deduzindo uma moeda da carteira com ledger. Sem
  // poder, sem cobranca real. Erros claros por codigo.
  async buyShop762(userId, { itemId, currency } = {}) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    let item = String(itemId || '').trim();
    if (SHOP762[`cos:${item}`]) item = `cos:${item}`; // id cosmetico puro
    const price = SHOP762[item];
    if (!price) throw fail('invalid_item', 'Item inválido ou fora da loja.');
    if (!WALLET_CURRENCIES762.includes(currency)) {
      throw fail('invalid_currency', 'Moeda inválida: usa gold, event ou pass.');
    }
    const { control, wallet, feitos } = await this._ensure762(user);
    const settings = await this.getSettings(userId);
    const passe = cleanPass754State(settings.passe754);
    const isChar = item.startsWith('char:');
    const charId = isChar ? item.slice(5) : null;
    const cosId = isChar ? null : item.slice(4);
    if ((isChar && control.characters.includes(charId)) ||
        (!isChar && passe.owned[cosId])) {
      throw fail('already_owned', 'Você já tem esse item.');
    }
    const cost = price[currency];
    if (wallet[currency] < cost) {
      throw fail('insufficient_funds', 'Saldo insuficiente nessa moeda.');
    }
    wallet[currency] -= cost;
    const amounts = { gold: 0, event: 0, pass: 0 };
    amounts[currency] = -cost;
    wallet.ledger.push({ key: `shop:${item}:${now()}:${wallet.ledger.length}`,
      type: 'shop', ...amounts, ref: item, at: now() });
    if (wallet.ledger.length > 100) wallet.ledger = wallet.ledger.slice(-100);
    const patch = { controle762: control, carteira762: wallet };
    if (isChar) {
      control.characters.push(charId);
      await this.store.grantItem(userId,
        { itemId: item, source: 'shop762', grantedAt: now() });
    } else {
      passe.owned = { ...passe.owned, [cosId]: 1 };
      patch.passe754 = passe;
    }
    await this.saveSettings(userId, patch);
    return { profile: publicProfile(user, control, wallet, feitos),
      wallet: walletView762(user, wallet), item, itemId: item, cost, currency };
  }

  async ranking(limit = 50) {
    const users = await this.store.listUsers();
    return users
      .sort((x, y) => y.elo - x.elo || y.points - x.points || y.wins - x.wins)
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map((u, i) => ({ position: i + 1, ...publicProfile(u) }));
  }

  // v763: ranking de uma categoria de feito. Top por
  // totals[categoria] desc, desempate vitorias e Elo. Entrada e
  // publicProfile + {categoria, feitos:<total da categoria>}.
  // me (quando ha conta) vem mesmo fora do top, com
  // position = 1 + quantos tem total maior que o meu.
  async rankingFeitos763(categoria, limit = 50, meId = null) {
    if (!Object.prototype.hasOwnProperty.call(FEITOS763, categoria)) {
      throw fail('invalid_category', 'Categoria de feito inválida.');
    }
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    let result;
    if (typeof this.store.listFeitosRanking === 'function') {
      result = await this.store.listFeitosRanking(categoria, lim, meId);
    } else {
      // Store antigo sem o metodo: mesmo contrato, na mao.
      const users = await this.store.listUsers();
      const rows = [];
      for (const user of users) {
        const settings = await this.store.getSettings(user.id);
        const totals = settings && settings.feitos763
          && settings.feitos763.totals;
        rows.push({ user, total: int762(totals && totals[categoria]) });
      }
      rows.sort((x, y) => y.total - x.total || y.user.wins - x.user.wins
        || y.user.elo - x.user.elo
        || (x.user.id < y.user.id ? -1 : x.user.id > y.user.id ? 1 : 0));
      const mine = meId ? rows.find((r) => r.user.id === meId) : null;
      result = { entries: rows.slice(0, lim),
        me: mine ? { position: 1 + rows.filter((r) => r.total > mine.total).length,
          total: mine.total } : null };
    }
    return { categoria,
      ranking: (result.entries || []).map((e, i) => ({
        position: i + 1, ...publicProfile(e.user),
        categoria, feitos: int762(e.total),
        patente: patenteFeitos764(e.total) })),
      me: result.me ? { position: result.me.position,
        total: int762(result.me.total), categoria,
        patente: patenteFeitos764(result.me.total) } : null };
  }
}

module.exports = { AccountsService, DEFAULT_SETTINGS, STARTER_ITEMS, ROSTER760, ROSTER762,
  ACCOUNT_CONTROL_CUTOFF760, ACCOUNT_GRANDFATHER_CUTOFF762, GM_USERNAME761,
  STARTER_BONUS762, MATCH_WALLET762, MISSION_WALLET762, PASS_FREE_COINS762,
  passFreeReward762, SHOP762, levelFromXp, xpForLevel,
  FEITOS763, FEITOS_CATS763, FEITOS_PATENTES764, FEITOS_MESTRE764,
  patenteFeitos764, feitosDayKey763,
  emptyFeitos763, normalizeFeitos763, sanitizeFeitosReport763,
  creditFeitos763 };
