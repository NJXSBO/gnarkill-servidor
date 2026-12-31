'use strict';
const crypto = require('crypto');

const ROSTER760 = ['gnarkill','momo','rei','yuki','kuro','aoi','ren','tetsu'];
const STARTER_ITEMS = ROSTER760.map((c) => `char:${c}`);
// v760: ordem de Umbra 2026-12-31 17:33 America/Sao_Paulo.
const ACCOUNT_CONTROL_CUTOFF760 = Date.UTC(2026, 11, 31, 20, 33, 0);
// v761: conta GM de Umbra (ja existia, grandfather) ve o primeiro
// acesso uma vez, sem perder personagens/pontos/ranking/passe.
// Flag so marca a conta; nao da poder de gameplay nenhum.
const GM_USERNAME761 = 'gm';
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
function publicProfile(u, control760) {
  if (!u) return null;
  const level = levelFromXp(u.xp);
  const out = {
    id: u.id, username: u.username, displayName: u.displayName,
    level, xp: u.xp, xpNextLevel: xpForLevel(level + 1),
    elo: u.elo, points: u.points, wins: u.wins, losses: u.losses, draws: u.draws,
    guest: false, createdAt: u.createdAt,
  };
  if (control760) {
    out.access = { characters:[...control760.characters],
      grandfathered:!!control760.grandfathered, gm:!!control760.gm,
      rosterVersion:760 };
    out.onboarding = { usernameChosen:!!control760.usernameChosen,
      tutorialDone:!!control760.tutorialDone,
      gmPreview:control760.gmPreview === 'armed',
      required:!control760.usernameChosen || !control760.tutorialDone };
  }
  return out;
}
function fail(code, message) { const e = new Error(message); e.code = code; return e; }

class AccountsService {
  constructor(store, options = {}) {
    this.store = store;
    this.sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
    this.antiFarmWindowMs = options.antiFarmWindowMs ?? 24 * 60 * 60 * 1000; // mesmo dia
  }

  async _ensureControl760(user, forceNew = false) {
    const settings = await this.getSettings(user.id);
    let c = settings.controle760;
    const grandfathered = !forceNew && Number(user.createdAt || 0) <= ACCOUNT_CONTROL_CUTOFF760;
    const isGm761 = String(user.usernameLower || '').toLowerCase() === GM_USERNAME761;
    if (!c || typeof c !== 'object') {
      c = { characters:[...ROSTER760], grandfathered,
        usernameChosen:grandfathered, tutorialDone:grandfathered,
        rosterVersion:760, migratedAt:now() };
    } else {
      const previewArmed = c.gmPreview === 'armed';
      c = { characters:Array.isArray(c.characters) ? [...new Set(c.characters.filter(x=>ROSTER760.includes(x)))] : [],
        grandfathered:!!c.grandfathered || grandfathered,
        // Previa do GM armada manda no onboarding: grandfather nao
        // volta a marcar nome/tutorial como feitos por cima dela.
        usernameChosen:previewArmed ? !!c.usernameChosen
          : (!!c.usernameChosen || grandfathered),
        tutorialDone:previewArmed ? !!c.tutorialDone
          : (!!c.tutorialDone || grandfathered),
        gm:!!c.gm || isGm761,
        gmPreview:['armed','done'].includes(c.gmPreview) ? c.gmPreview : undefined,
        rosterVersion:760, migratedAt:c.migratedAt || now() };
      // Elenco vigente na v760 entra permanente; futuro usa esta lista.
      for (const ch of ROSTER760) if (!c.characters.includes(ch)) c.characters.push(ch);
    }
    if (isGm761 && c.gmPreview === undefined) {
      // Primeira entrada do GM pos-v761: nome + tutorial uma vez.
      // Personagens, pontos, ranking, insignias e passe intactos.
      c.gm = true; c.gmPreview = 'armed';
      c.usernameChosen = false; c.tutorialDone = false;
    }
    for (const ch of c.characters) {
      await this.store.grantItem(user.id, { itemId:`char:${ch}`,
        source:c.grandfathered ? 'grandfather760' : 'roster760', grantedAt:now() });
    }
    if (JSON.stringify(settings.controle760 || null) !== JSON.stringify(c)) {
      await this.saveSettings(user.id, { controle760:c });
    }
    return c;
  }
  async _profile760(user, forceNew = false) {
    return publicProfile(user, await this._ensureControl760(user, forceNew));
  }
  async completeOnboarding760(userId, { username, tutorialDone } = {}) {
    let user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    const c = await this._ensureControl760(user);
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
    if (c.gmPreview === 'armed' && c.usernameChosen && c.tutorialDone) {
      c.gmPreview = 'done'; // nao repete nos proximos logins
    }
    await this.saveSettings(user.id, { controle760:c });
    return { profile:publicProfile(user, c) };
  }
  // v761: rearma a previa de primeiro acesso so do GM (reversivel,
  // sem rota HTTP: uso interno/teste). Nao mexe em mais nada.
  async armGmPreview761(userId) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    if (String(user.usernameLower || '').toLowerCase() !== GM_USERNAME761) {
      throw fail('not_gm', 'Só a conta GM tem prévia de primeiro acesso.');
    }
    const c = await this._ensureControl760(user);
    c.gm = true; c.gmPreview = 'armed';
    c.usernameChosen = false; c.tutorialDone = false;
    await this.saveSettings(user.id, { controle760:c });
    return { profile:publicProfile(user, c) };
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
    await this.store.saveSettings(user.id, { ...DEFAULT_SETTINGS,
      controle760:{ characters:[...ROSTER760], grandfathered:false,
        usernameChosen:false, tutorialDone:false, rosterVersion:760,
        migratedAt:now() } });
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
  async recordMatch({ matchId, playerA, playerB, winnerId = null, roundsA = 0, roundsB = 0, reportedBy, durationSec = 0 } = {}) {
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
    const report = { winnerId, roundsA, roundsB, durationSec };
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
    const rewardFor = (user, won, draw) => ({
      xp: Math.round((draw ? 30 : won ? 60 + roundDiff * 10 : 25) * factor),
      points: Math.round((draw ? 10 : won ? 25 + roundDiff * 5 : 5) * factor),
    });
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
    const lvl = (u, r) => ({ previousLevel: levelFromXp(u.xp),
      level: levelFromXp(u.xp + r.xp), leveledUp: levelFromXp(u.xp + r.xp) > levelFromXp(u.xp) });
    return { factor, eloDelta,
      [a.id]: { ...ra, elo: eloDelta, ...lvl(a, ra) },
      [b.id]: { ...rb, elo: -eloDelta, ...lvl(b, rb) } };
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

  // v754: passe/missoes cosmeticos na conta. Uniao monotona de
  // moedas/fragmentos/cosmeticos/resgates; progresso de missao
  // nunca regride. Nao concede pontos, XP de conta, Elo nem poder.
  // premiumPreview e so previa visual, nao e direito comprado.
  async syncPass754(userId, incoming = {}) {
    const user = await this.store.getUserById(userId);
    if (!user) throw fail('user_not_found', 'Conta não encontrada.');
    const cleanState = (x) => {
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
    };
    const settings = await this.getSettings(userId);
    const old = cleanState(settings.passe754);
    const inc = cleanState(incoming);
    const merged = { ...old, ...inc };
    merged.coins = Math.max(old.coins, inc.coins);
    merged.frag = Math.max(old.frag, inc.frag);
    merged.owned = { ...old.owned, ...inc.owned };
    merged.equipped = { ...old.equipped, ...inc.equipped };
    if (old.season && old.season === inc.season) {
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
    const saved = await this.saveSettings(userId, { passe754: merged });
    return { state: saved.passe754 };
  }

  async ranking(limit = 50) {
    const users = await this.store.listUsers();
    return users
      .sort((x, y) => y.elo - x.elo || y.points - x.points || y.wins - x.wins)
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map((u, i) => ({ position: i + 1, ...publicProfile(u) }));
  }
}

module.exports = { AccountsService, DEFAULT_SETTINGS, STARTER_ITEMS, ROSTER760, ACCOUNT_CONTROL_CUTOFF760, GM_USERNAME761, levelFromXp, xpForLevel };
