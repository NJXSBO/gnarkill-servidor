'use strict';
/**
 * Servidor de sinalização do Duelo do Gnarkill Samurai.
 *
 * Papel dele: ser o "carteiro" confiável. Ele NÃO carrega a luta.
 * Os dois navegadores trocam offer/answer/ICE por aqui e depois lutam
 * direto um com o outro via WebRTC (como já provou o código manual).
 *
 * Sem banco de dados: salas vivem em memória e expiram sozinhas.
 * Se o processo reiniciar, as salas somem e os jogadores criam outra —
 * aceitável para sinalização; a luta em andamento não depende daqui.
 */
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');
const { AccountsService } = require('./accounts');
const { createKartServer } = require('./kart-server'); // Drift Selvagem: /kart autoritativo

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sem 0/O/1/I/L
const SIGNAL_KINDS = new Set(['offer', 'answer', 'ice', 'renegotiate']);

function randomCode(len = 6) {
  let out = '';
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}
const randomToken = () => crypto.randomBytes(18).toString('base64url');
const now = () => Date.now();

function createSignalingServer(options = {}) {
  const cfg = {
    port: options.port ?? Number(process.env.PORT || 8080),
    host: options.host ?? '0.0.0.0',
    // Origens permitidas (o domínio onde o jogo roda). '*' só para dev/teste.
    allowedOrigins: options.allowedOrigins ??
      (process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()) : ['*']),
    maxPayloadBytes: options.maxPayloadBytes ?? 64 * 1024, // SDP cabe folgado
    rateLimitMax: options.rateLimitMax ?? 1200,            // msgs por janela (v518: estado direcionado 5x12Hz+hunt+pong do anfitriao de 6 ~= 68/s; 600/10s matava em ~9s)
    rateLimitWindowMs: options.rateLimitWindowMs ?? 10_000,
    maxRooms: options.maxRooms ?? 500,
    maxRooms6: options.maxRooms6 ?? 500,       // v440: sala de 6 tambem tem teto
    maxQueue6: options.maxQueue6 ?? 600,       // v440: fila de 6 idem
    um6FillMinMs: options.um6FillMinMs ?? 25_000, // v567: fechar com bots so depois da espera (cliente: 30s)
    room6IdleTtlMs: options.room6IdleTtlMs ?? 30 * 60_000, // v440
    maxConnectionsPerIp: options.maxConnectionsPerIp ?? 20,
    roomIdleTtlMs: options.roomIdleTtlMs ?? 30 * 60_000,   // sala vazia/parada expira
    reconnectGraceMs: options.reconnectGraceMs ?? 90_000,  // segura o lugar ao cair
    cleanupIntervalMs: options.cleanupIntervalMs ?? 15_000,
    heartbeatMs: options.heartbeatMs ?? 30_000,
    // Transporte HTTP de reserva (v48): para ambientes onde fetch simples
    // passa mas WebSocket não abre a partir da página do jogo.
    httpPollWaitMs: options.httpPollWaitMs ?? 20_000,   // teto do long-poll
    httpClientStaleMs: options.httpClientStaleMs ?? 25_000, // sem poll = caiu
    httpInboxMax: options.httpInboxMax ?? 200,
    // Ponte ntfy (v49, último fallback): a página pública pode não
    // alcançar onrender.com (CSP), mas alcança ntfy.sh (rota antiga).
    // Só fila/sinalização passa por aqui — nunca senha/login.
    ntfy: options.ntfy ?? null, // {base, topic, fetchImpl} | null=off
  };

  // v440: o que este servidor sabe fazer, anunciado no welcome e
  // no /health — o cliente mostra no diagnostico em vez de adivinhar
  // se fila/roster/volta existem (servidor antigo nao anuncia nada).
  const SERVER440 = 'v603';
  function caps440() {
    return { server: SERVER440,
      um6: { lobby416: true, resume: true,
        resumeReplace: true, // v473: token troca socket velho
        fog518: true, // v518: estado por destinatario (nevoa no fio)
        guard567: true, // v567: rele de convidado so p/ anfitriao, fila sem rebroadcast, fill com idade
        guard602: true, // v602: fill so os 6 primeiros, rele de anfitriao dirigido obrigatorio, broadcast da fila coalescido
        guard603: true, // v603: largada quando a fila vira 6 prontos por saida/resto do fill; fill limpa ponteiro de quem caiu
        fillMinMs: cfg.um6FillMinMs,
        relay: ['input', 'press', 'state', 'secret', 'end',
          'hunt', 'ping', 'pong'],
        graceMs: cfg.reconnectGraceMs,
        ratePerWindow: cfg.rateLimitMax,
        rateWindowMs: cfg.rateLimitWindowMs },
      origins: cfg.allowedOrigins.includes('*') ? 'aberta' : 'lista' };
  }

  const rooms = new Map();       // code -> room
  const queue = [];              // matchmaking: quem espera partida
  // v384 — Ultimo Mestre: fila de 6 + rele de estado (anfitriao simula).
  // Sem ponto de ranking aqui: o modo nao reporta resultado.
  const queue6 = [];             // quem espera partida de 6
  const rooms6 = new Map();      // id -> {slots:[client|null]}
  const ipConnections = new Map();
  const httpClients = new Map(); // token -> client (transporte HTTP)
  const ntfyClients = new Map(); // cid -> client (ponte ntfy v49)

  // ---- Contas (v46): login/perfil/ranking no mesmo servidor ----
  // Sem DATABASE_URL o servidor continua sinalizando normalmente e as
  // rotas de conta respondem 503 com erro claro (nada de segredo em log).
  let accounts = null;
  let accountsStore = null;
  if (options.accountsStore) {
    accountsStore = options.accountsStore;
    accounts = new AccountsService(accountsStore);
  } else if (process.env.DATABASE_URL) {
    try {
      const { PgStore } = require('./pg-store');
      accountsStore = new PgStore(process.env.DATABASE_URL);
      accounts = new AccountsService(accountsStore);
    } catch (e) {
      console.error('[contas] falha ao preparar o banco:', e.message);
    }
  }

  const authAttempts = new Map(); // ip+usuario -> {count, windowStart}
  function authRateLimited(key) {
    const t = now();
    const cur = authAttempts.get(key);
    if (!cur || t - cur.windowStart >= 5 * 60_000) {
      authAttempts.set(key, { count: 1, windowStart: t });
      return false;
    }
    cur.count++;
    return cur.count > 20; // 20 tentativas / 5 min por ip+usuario
  }

  function corsHeaders(req) {
    const origin = req.headers.origin || '';
    const allowed = cfg.allowedOrigins.includes('*')
      ? (origin || '*')
      : (cfg.allowedOrigins.includes(origin) ? origin : null);
    if (!allowed) return {};
    return {
      'access-control-allow-origin': allowed,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type, authorization, x-duelo-client',
      'access-control-max-age': '86400',
      'vary': 'Origin',
    };
  }
  function json(res, status, obj, req) {
    res.writeHead(status, { 'content-type': 'application/json', ...corsHeaders(req) });
    res.end(JSON.stringify(obj));
  }
  function readJsonBody(req, limitBytes = 16 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limitBytes) { reject(new Error('body_too_large')); req.destroy(); return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { reject(new Error('bad_json')); }
      });
      req.on('error', reject);
    });
  }
  const bearer = (req) => {
    const h = String(req.headers.authorization || '');
    return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
  };
  const AUTH_ERRORS = {
    invalid_credentials: [401, 'Usuário ou senha inválidos.'],
    invalid_username: [400, 'Usuário deve ter 3–20 letras, números ou _.'],
    weak_password: [400, 'Senha deve ter pelo menos 8 caracteres.'],
    username_taken: [409, 'Esse usuário já existe. Tenta entrar ou escolhe outro nome.'],
    user_not_found: [404, 'Conta não encontrada.'],
    invalid_match: [400, 'Partida inválida.'],
    invalid_reporter: [400, 'Quem relata precisa ser um dos jogadores.'],
    invalid_winner: [400, 'Vencedor inválido.'],
    match_mismatch: [409, 'Jogadores não batem com o registro da partida.'],
    guest_no_points: [400, 'Partida valendo exige duas contas. Convidado não pontua.'],
    invalid_settings: [400, 'Configuração inválida.'],
    invalid_starter: [400, 'Personagem inicial inválido.'],
    tutorial_required: [409, 'Vence o tutorial antes de escolher o personagem inicial.'],
    starter_locked: [409, 'Personagem inicial já escolhido e não pode ser trocado.'],
    invalid_item: [400, 'Item inválido ou fora da loja.'],
    invalid_currency: [400, 'Moeda inválida: usa gold, event ou pass.'],
    already_owned: [409, 'Você já tem esse item.'],
    insufficient_funds: [402, 'Saldo insuficiente nessa moeda.'],
    not_gm: [403, 'Só a conta GM tem prévia de primeiro acesso.'],
    invalid_category: [400, 'Categoria de feito inválida.'],
  };

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req)); return res.end();
    }
    if (path === '/health' || path === '/') {
      const out = { ok: true, service: 'duelo-sinalizacao',
        ...caps440(), // v440
        rooms: rooms.size, queue: queue.length, queue6: queue6.length, rooms6: rooms6.size, away6: [...rooms6.values()].reduce((n, r) => n + r.away.filter(a => a).length, 0), accounts: !!accounts, httpClients: httpClients.size, ntfyClients: ntfyClients.size,
        kart: kart.stats(),
        ntfyBridge: !!cfg.ntfy };
      if (url.searchParams.get('db') === '1' && accountsStore && accountsStore.ping) {
        try { out.db = (await accountsStore.ping()) ? 'ok' : 'sem-resposta'; }
        catch (e) {
          out.db = 'erro'; out.dbError = String(e.code || e.name || 'desconhecido');
          // Mensagem sanitizada: sem URL/credencial, só o motivo do banco.
          out.dbMessage = String(e.message || '').replace(/postgres(ql)?:\/\/\S+/gi, '[url]').slice(0, 300);
        }
      }
      return json(res, 200, out, req);
    }
    if (req.method === 'POST' && (path === '/http/message' || path === '/http/poll')) {
      return handleHttpTransport(req, res, path);
    }
    // v49: mesma conversa por GET (d=<base64url do JSON>). A página
    // pública do jogo pode não alcançar onrender.com direto (CSP),
    // mas alcança proxies CORS públicos que só repassam GET de forma
    // confiável. Só sinalização/fila passa por aqui — nunca senha.
    if (req.method === 'GET' && (path === '/http/get' || path === '/http/pollget')) {
      let body = {};
      try {
        const d = url.searchParams.get('d') || '';
        if (d.length > 8000) throw new Error('too_large');
        body = JSON.parse(Buffer.from(d, 'base64url').toString('utf8') || '{}');
      } catch (e) {
        return json(res, 400, { ok: false, error: 'bad_query' }, req);
      }
      return handleHttpTransport(req, res,
        path === '/http/get' ? '/http/message' : '/http/poll', body);
    }
    const isAuthRoute = path.startsWith('/auth/') || path === '/ranking' || path === '/match/result' || path === '/profile/achievements' || path === '/profile/pass' || path === '/profile/onboarding' || path === '/profile/shop';
    if (!isAuthRoute) return json(res, 404, { ok: false, error: 'not_found' }, req);
    if (!accounts) {
      return json(res, 503, { ok: false, error: 'accounts_unavailable',
        message: 'Contas ainda não ligadas neste servidor (falta DATABASE_URL). Dá para jogar como convidado.' }, req);
    }
    try {
      if (req.method === 'POST' && (path === '/auth/login' || path === '/auth/register')) {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const ip = req.socket.remoteAddress || 'unknown';
        if (authRateLimited(`${ip}:${username.toLowerCase()}`)) {
          return json(res, 429, { ok: false, error: 'rate_limited',
            message: 'Tentativas demais. Espera um pouco e tenta de novo.' }, req);
        }
        if (path === '/auth/login') {
          if (!username || !body.password) {
            return json(res, 400, { ok: false, error: 'missing_fields',
              message: 'Preenche usuário e senha.' }, req);
          }
          const out = await accounts.login({ username, password: String(body.password) });
          return json(res, 200, { ok: true, ...out }, req);
        }
        const out = await accounts.register({
          username, password: String(body.password || ''),
          displayName: body.displayName ? String(body.displayName) : undefined,
        });
        return json(res, 201, { ok: true, ...out }, req);
      }
      if (req.method === 'GET' && path === '/auth/me') {
        const profile = await accounts.authenticate(bearer(req));
        if (!profile) return json(res, 401, { ok: false, error: 'invalid_session',
          message: 'Sessão expirada. Entra de novo.' }, req);
        const [inventory, settings] = await Promise.all([
          accounts.listInventory(profile.id), accounts.getSettings(profile.id),
        ]);
        return json(res, 200, { ok: true, profile, inventory, settings }, req);
      }
      if (req.method === 'POST' && path === '/auth/logout') {
        await accounts.logout(bearer(req));
        return json(res, 200, { ok: true }, req);
      }

      if (req.method === 'POST' && path === '/match/result') {
        // Ranking/XP (v55): só partida online real entre duas contas,
        // confirmada pelos dois lados. IA/convidado nunca chegam aqui
        // pontuando: sem sessão não relata; rival sem conta é recusado.
        const profile = await accounts.authenticate(bearer(req));
        if (!profile) return json(res, 401, { ok: false, error: 'invalid_session',
          message: 'Sessão expirada. Entra de novo.' }, req);
        const body = await readJsonBody(req);
        const matchId = String(body.matchId || '').trim();
        const opponentId = String(body.opponentId || '').trim();
        const roundsMe = Number(body.roundsMe), roundsOpponent = Number(body.roundsOpponent);
        const durationSec = Math.floor(Number(body.durationSec) || 0);
        const winner = String(body.winner || ''); // 'me' | 'opponent' | 'draw'
        const validRounds = [roundsMe, roundsOpponent].every(
          n => Number.isInteger(n) && n >= 0 && n <= 3) && !(roundsMe === 3 && roundsOpponent === 3);
        const validWinner = (winner === 'me' && roundsMe > roundsOpponent) ||
          (winner === 'opponent' && roundsOpponent > roundsMe) ||
          (winner === 'draw' && roundsMe === roundsOpponent);
        if (!/^[A-Za-z0-9_-]{6,80}$/.test(matchId) || !opponentId || opponentId === profile.id ||
            !validRounds || !validWinner || durationSec < 0 || durationSec > 3600) {
          return json(res, 400, { ok: false, error: 'invalid_match',
            message: 'Relato de partida inválido.' }, req);
        }
        const opponent = accountsStore.getUserById
          ? await accountsStore.getUserById(opponentId) : null;
        if (!opponent) {
          return json(res, 400, { ok: false, error: 'guest_no_points',
            message: 'Partida valendo exige duas contas. Convidado não pontua.' }, req);
        }
        // Ordem canônica A/B para os dois relatos baterem independente
        // de quem relata primeiro.
        const meFirst = profile.id < opponentId;
        const playerA = meFirst ? profile.id : opponentId;
        const playerB = meFirst ? opponentId : profile.id;
        const winnerId = winner === 'draw' ? null : winner === 'me' ? profile.id : opponentId;
        const { match, appliedNow } = await accounts.recordMatch({
          matchId, playerA, playerB, winnerId,
          roundsA: meFirst ? roundsMe : roundsOpponent,
          roundsB: meFirst ? roundsOpponent : roundsMe,
          reportedBy: profile.id, durationSec,
          // v763: feitos:{me:{cat:n}} opcional; accounts sanitiza
          // (desconhecida ignora, clamp) e so credita no applied.
          feitos: body.feitos,
        });
        const fresh = await accounts.authenticate(bearer(req));
        const reward = match.status === 'applied' && match.rewards
          ? (match.rewards[profile.id] || null) : null;
        return json(res, 200, { ok: true, status: match.status, appliedNow,
          reward, profile: fresh }, req);
      }
      if (req.method === 'POST' && path === '/profile/achievements') {
        // v93: insígnias/título da conta (união, sem pontos/XP/Elo)
        const profile = await accounts.authenticate(bearer(req));
        if (!profile) return json(res, 401, { ok: false, error: 'invalid_session',
          message: 'Sessão expirada. Entra de novo.' }, req);
        const body = await readJsonBody(req);
        const out = await accounts.syncAchievements(profile.id, {
          ids: body.ids, title: body.title,
        });
        return json(res, 200, { ok: true, ...out }, req);
      }
      if (req.method === 'POST' && path === '/profile/pass') {
        // v754+v762: passe/missoes; claims novos creditam a carteira
        const profile = await accounts.authenticate(bearer(req));
        if (!profile) return json(res, 401, { ok: false, error: 'invalid_session',
          message: 'Sessão expirada. Entra de novo.' }, req);
        const body = await readJsonBody(req);
        const out = await accounts.syncPass754(profile.id, body.state || {});
        return json(res, 200, { ok: true, ...out }, req);
      }
      if (req.method === 'POST' && path === '/profile/onboarding') {
        const profile = await accounts.authenticate(bearer(req));
        if (!profile) return json(res, 401, { ok: false, error: 'invalid_session',
          message: 'Sessão expirada. Entra de novo.' }, req);
        const body = await readJsonBody(req);
        const out = await accounts.completeOnboarding762(profile.id, {
          username: body.username, tutorialDone: !!body.tutorialDone,
          starter: body.starter,
        });
        return json(res, 200, { ok: true, ...out }, req);
      }
      if (req.method === 'POST' && path === '/profile/shop') {
        // v762: loja de personagens/cosmeticos com carteira da conta;
        // sem poder e sem cobranca real.
        const profile = await accounts.authenticate(bearer(req));
        if (!profile) return json(res, 401, { ok: false, error: 'invalid_session',
          message: 'Sessão expirada. Entra de novo.' }, req);
        const body = await readJsonBody(req);
        const out = await accounts.buyShop762(profile.id, {
          itemId: body.itemId, currency: body.currency,
        });
        return json(res, 200, { ok: true, ...out }, req);
      }
      if (req.method === 'GET' && path === '/ranking') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        const categoria = url.searchParams.get('categoria');
        if (!categoria) {
          // Sem categoria: ranking geral intacto.
          return json(res, 200, { ok: true, ranking: await accounts.ranking(limit) }, req);
        }
        // v763: ranking da categoria; Bearer opcional devolve
        // me:{position,total,categoria} mesmo fora do top.
        // Categoria invalida cai no invalid_category (AUTH_ERRORS).
        let meId = null;
        const token = bearer(req);
        if (token) {
          const profile = await accounts.authenticate(token);
          if (profile) meId = profile.id;
        }
        const out = await accounts.rankingFeitos763(categoria, limit, meId);
        return json(res, 200, { ok: true, ...out }, req);
      }
      return json(res, 404, { ok: false, error: 'not_found' }, req);
    } catch (e) {
      const known = AUTH_ERRORS[e && e.code];
      if (known) return json(res, known[0], { ok: false, error: e.code, message: known[1] }, req);
      if (e && e.message === 'bad_json') {
        return json(res, 400, { ok: false, error: 'bad_json', message: 'Pedido inválido.' }, req);
      }
      console.error('[contas] erro:', e && (e.code || ''), e && e.message);
      return json(res, 500, { ok: false, error: 'server_error',
        message: 'O servidor tropeçou. Tenta de novo já já.' }, req);
    }
  }

  const httpServer = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      try { json(res, 500, { ok: false, error: 'server_error' }, req); } catch {}
    });
  });

  const wss = new WebSocketServer({
    noServer: true, // upgrade roteado abaixo: /ws duelo, /kart kart
    path: '/ws',
    maxPayload: cfg.maxPayloadBytes,
    verifyClient: ({ origin, req }, cb) => {
      if (cfg.allowedOrigins.includes('*') || (origin && cfg.allowedOrigins.includes(origin))) {
        return cb(true);
      }
      // Clientes sem Origin (testes, curl) só passam se '*' estiver liberado.
      cb(false, 403, 'origin_not_allowed');
    },
  });

  // Drift Selvagem: servidor autoritativo isolado na rota /kart.
  const kart = createKartServer({
    allowedOrigins: cfg.allowedOrigins,
    ...(options.kart || {}),
  });
  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } else if (pathname === '/kart') {
      kart.handleUpgrade(req, socket, head);
    } else {
      socket.destroy();
    }
  });

  // Um "client" é um jogador num transporte: WebSocket (principal) ou
  // HTTP long-polling (reserva). Salas/fila só conhecem clients.
  function clientConnected(client) {
    if (!client) return false;
    if (client.kind === 'ws') return client.ws.readyState === WebSocket.OPEN;
    if (client.kind === 'ntfy') return now() - client.lastSeen <= 60_000;
    return now() - client.lastSeen <= cfg.httpClientStaleMs;
  }
  function send(client, obj) {
    if (!client) return;
    if (client.kind === 'ws') {
      if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(obj));
      return;
    }
    if (client.kind === 'ntfy') { ntfyPublish(client, obj); return; }
    client.inbox.push(obj);
    if (client.inbox.length > cfg.httpInboxMax) client.inbox.splice(0, client.inbox.length - cfg.httpInboxMax);
    for (const wake of [...client.waiters]) wake();
  }
  function fail(client, code, message) { send(client, { type: 'error', code, message }); }
  function sendToSlot(slot, obj) { if (slot) send(slot.client, obj); }

  function publicPeer(slot) {
    if (!slot) return null;
    return { role: slot.role, name: slot.name || null, character: slot.character || null,
             accountId: slot.accountId || null,
             ready: !!slot.ready, connected: clientConnected(slot.client) };
  }
  function roomState(room) {
    return { code: room.code, matchId: room.matchId, host: publicPeer(room.host), guest: publicPeer(room.guest) };
  }
  function peerOf(room, slot) { return slot.role === 'host' ? room.guest : room.host; }
  function touch(room) { room.lastActivityAt = now(); }

  function makeRoom() {
    let code;
    do { code = randomCode(6); } while (rooms.has(code));
    const room = { code, matchId: 'm_' + randomToken(), host: null, guest: null, createdAt: now(), lastActivityAt: now() };
    rooms.set(code, room);
    return room;
  }

  function attach(client, room, role, meta = {}) {
    const slot = { role, client, token: randomToken(), name: meta.name || null,
                   accountId: meta.accountId ? String(meta.accountId).slice(0, 80) : null,
                   character: meta.character || null, ready: false, disconnectedAt: null };
    room[role] = slot;
    client.session = { room, slot };
    touch(room);
    return slot;
  }

  function detach(client, { permanent = false } = {}) {
    const s = client.session;
    if (!s) return;
    client.session = null;
    const { room, slot } = s;
    if (room[slot.role] !== slot) return; // já substituído numa reconexão
    if (slot.client === client) slot.client = null;
    slot.ready = false;
    slot.disconnectedAt = now();
    touch(room);
    const peer = peerOf(room, slot);
    if (peer) sendToSlot(peer, { type: 'peer-disconnected', role: slot.role, room: roomState(room) });
    if (permanent) room[slot.role] = null;
  }

  function handleCreate(client, msg) {
    if (client.session) return fail(client, 'already_in_room', 'Você já está numa sala.');
    if (rooms.size >= cfg.maxRooms) return fail(client, 'server_full', 'Servidor lotado, tenta de novo já já.');
    const room = makeRoom();
    const slot = attach(client, room, 'host', msg);
    send(client, { type: 'created', code: room.code, role: 'host', token: slot.token, room: roomState(room) });
  }

  function handleJoin(client, msg) {
    if (client.session) return fail(client, 'already_in_room', 'Você já está numa sala.');
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail(client, 'room_not_found', 'Sala não encontrada. Confere o código.');
    if (room.guest && (room.guest.client || now() - (room.guest.disconnectedAt || 0) < cfg.reconnectGraceMs)) {
      return fail(client, 'room_full', 'Essa sala já tem dois jogadores.');
    }
    const slot = attach(client, room, 'guest', msg);
    send(client, { type: 'joined', code: room.code, role: 'guest', token: slot.token, room: roomState(room) });
    if (room.host && room.host.client) {
      sendToSlot(room.host, { type: 'peer-joined', role: 'guest', room: roomState(room) });
    }
  }

  function handleResume(client, msg) {
    if (client.session) return fail(client, 'already_in_room', 'Você já está numa sala.');
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail(client, 'room_not_found', 'Sala não encontrada. Confere o código.');
    const slot = [room.host, room.guest].find(s => s && s.token === msg.token);
    if (!slot) return fail(client, 'bad_token', 'Reconecção não reconhecida. Entra de novo com o código.');
    if (slot.client && slot.client !== client && slot.client.kind === 'ws') {
      try { slot.client.ws.terminate(); } catch {}
    }
    slot.client = client;
    slot.disconnectedAt = null;
    if (msg.character) slot.character = msg.character;
    client.session = { room, slot };
    touch(room);
    send(client, { type: 'resumed', code: room.code, role: slot.role, token: slot.token, room: roomState(room) });
    const peer = peerOf(room, slot);
    if (peer && peer.client) sendToSlot(peer, { type: 'peer-reconnected', role: slot.role, room: roomState(room) });
  }


  function removeFromQueue(client) {
    const i = queue.findIndex(e => e.client === client);
    if (i >= 0) queue.splice(i, 1);
    client.queueEntry = null;
  }

  function handleQueueJoin(client, msg) {
    if (client.session) return fail(client, 'already_in_room', 'Você já está numa sala.');
    if (client.queueEntry) return send(client, { type: 'queue-waiting', position: queue.findIndex(e => e.client === client) + 1 });
    // Pareia com o primeiro da fila que ainda está conectado.
    let rival = null;
    while (queue.length) {
      const cand = queue.shift();
      if (clientConnected(cand.client) && !cand.client.session) { rival = cand; break; }
      cand.client.queueEntry = null;
    }
    if (!rival) {
      const entry = { client, character: msg.character || null, name: msg.name || null, accountId: msg.accountId || null, since: now() };
      queue.push(entry);
      client.queueEntry = entry;
      return send(client, { type: 'queue-waiting', position: queue.length });
    }
    if (rooms.size >= cfg.maxRooms) {
      queue.unshift(rival); rival.client.queueEntry = rival;
      return fail(client, 'server_full', 'Servidor lotado, tenta de novo já já.');
    }
    rival.client.queueEntry = null;
    const room = makeRoom();
    const hostSlot = attach(rival.client, room, 'host', rival);
    const guestSlot = attach(client, room, 'guest', msg);
    send(rival.client, { type: 'matched', code: room.code, role: 'host', token: hostSlot.token, room: roomState(room) });
    send(client, { type: 'matched', code: room.code, role: 'guest', token: guestSlot.token, room: roomState(room) });
  }

  function handleQueueCancel(client) {
    removeFromQueue(client);
    send(client, { type: 'queue-cancelled' });
  }

  function handleSignal(client, msg) {
    const s = client.session;
    if (!s) return fail(client, 'not_in_room', 'Entra numa sala antes de sinalizar.');
    if (!SIGNAL_KINDS.has(msg.kind)) return fail(client, 'bad_signal', 'Tipo de sinal inválido.');
    const peer = peerOf(s.room, s.slot);
    if (!peer || !peer.client) return fail(client, 'peer_absent', 'O rival ainda não entrou (ou caiu).');
    touch(s.room);
    // payload é opaco: SDP/ICE do WebRTC, repassado sem interpretação.
    sendToSlot(peer, { type: 'signal', from: s.slot.role, kind: msg.kind, payload: msg.payload ?? null });
  }

  function handleReady(client, msg) {
    const s = client.session;
    if (!s) return fail(client, 'not_in_room', 'Entra numa sala antes de marcar pronto.');
    s.slot.ready = !!msg.ready;
    if (msg.character) s.slot.character = msg.character;
    touch(s.room);
    const state = { type: 'ready-state', room: roomState(s.room),
                    bothReady: !!(s.room.host?.ready && s.room.guest?.ready) };
    send(client, state);
    const peer = peerOf(s.room, s.slot);
    if (peer && peer.client) sendToSlot(peer, state);
  }

  function handlePresence(client, msg) {
    const s = client.session;
    if (!s) return fail(client, 'not_in_room', 'Entra numa sala antes.');
    if (msg.character) s.slot.character = msg.character;
    if (msg.name) s.slot.name = String(msg.name).slice(0, 40);
    if (msg.accountId) s.slot.accountId = String(msg.accountId).slice(0, 80);
    touch(s.room);
    const peer = peerOf(s.room, s.slot);
    if (peer && peer.client) sendToSlot(peer, { type: 'presence', from: s.slot.role, room: roomState(s.room) });
    send(client, { type: 'presence', from: s.slot.role, room: roomState(s.room) });
  }


  // ---- Ultimo Mestre (6 jogadores) ----
  const UM6_CHARS416 = ['gnarkill', 'momo', 'rei', 'yuki',
    'kuro', 'aoi', 'ren', 'tetsu'];
  // v750: fila de 6 travada por versao do mapa — build antiga
  // (sem o campo) cai no grupo 'legacy' e nunca casa com mapa novo
  function um6Map750(msg) {
    const m = msg && typeof msg.map === 'string' ? msg.map : '';
    return /^[a-z0-9-]{1,40}$/.test(m) ? m : 'legacy';
  }
  function um6Group750(map) { return queue6.filter(e => e.map === map); }
  function um6Roster416(map) {
    return um6Group750(map).map(e => ({ name: e.name || null,
      character: e.character || null, ready: !!e.ready }));
  }
  function um6WaitMsg750(entry) {
    const g = um6Group750(entry.map);
    return { type: 'um6-wait', count: g.length, map: entry.map,
      players: um6Roster416(entry.map), you: g.indexOf(entry) };
  }
  function um6BroadcastWait() {
    // v416: roster p/ vagas/nomes/pronto; cliente antigo ignora
    // os campos novos e segue lendo count (do seu grupo, v750)
    queue6.forEach(e => send(e.client, um6WaitMsg750(e)));
  }
  // v602: broadcast da fila coalescido (pick/ready alternados
  // nao viram amplificacao; teto ~3,3 broadcasts/s da fila)
  let um6WaitTimer602 = null;
  function um6BroadcastWaitSoon602() {
    if (um6WaitTimer602) return;
    um6WaitTimer602 = setTimeout(() => {
      um6WaitTimer602 = null; um6BroadcastWait(); }, 300);
    if (um6WaitTimer602.unref) um6WaitTimer602.unref();
  }
  function um6MaybeStart416() {
    // v750: so larga grupo de 6 do MESMO mapa
    const maps = [...new Set(queue6.map(e => e.map))];
    for (const map of maps) {
      const six = um6Group750(map).slice(0, 6);
      if (six.length < 6) continue;
      // cliente antigo nunca manda pronto: nao trava a fila dele
      const legacy = six.some(e => !e.lobby416);
      if (!legacy && !six.every(e => e.ready)) continue;
      six.forEach(e => queue6.splice(queue6.indexOf(e), 1));
      um6StartMatch(six);
      return true;
    }
    return false;
  }
  function um6RemoveFromQueue(client) {
    const i = queue6.findIndex(e => e.client === client);
    if (i >= 0) { queue6.splice(i, 1);
      um6MaybeStart416(); // v603: 6 prontos largam na saida
      um6BroadcastWaitSoon602(); }
    client.queue6Entry = null;
  }
  function um6StartMatch(entries) {
    const id = 'um6_' + randomToken();
    // v416: sem repetir heroi — primeiro fica, duplicado troca
    // pelo primeiro livre (mesma regra deterministica do cliente)
    const used416 = new Set();
    const players = entries.map(e => {
      let ch = UM6_CHARS416.includes(e.character) &&
        !used416.has(e.character) ? e.character : null;
      if (!ch) ch = UM6_CHARS416.find(c => !used416.has(c));
      used416.add(ch);
      return { name: e.name || null, character: ch };
    });
    // v410: token por lugar p/ retomar apos queda (graca);
    // away[slot] = quando caiu (null = presente)
    const room = { id, slots: entries.map(e => e.client),
      tokens: entries.map(() => randomToken()),
      away: entries.map(() => null), players, createdAt: now(),
      lastActivityAt: now() }; // v440
    rooms6.set(id, room);
    entries.forEach((e, slot) => {
      e.client.queue6Entry = null;
      e.client.um6 = { room, slot };
      send(e.client, { type: 'um6-match', room: id, slot,
        host: slot === 0, players, token: room.tokens[slot] });
    });
  }
  function um6Broadcast(room, exceptSlot, msg) {
    room.slots.forEach((c, i) => { if (c && i !== exceptSlot) send(c, msg); });
  }
  // v410: retomar o lugar com token dentro da graca
  function handleUm6Resume(client, msg) {
    const room = rooms6.get(msg.room);
    const slot = msg.slot;
    if (!room || !Number.isInteger(slot) || slot < 0 ||
        slot >= room.slots.length || !room.tokens[slot] ||
        msg.token !== room.tokens[slot]) {
      return fail(client, 'bad_resume', 'Lugar nao retomavel.');
    }
    if (client.um6) return fail(client, 'already_in_room', 'Você já está numa partida de 6.');
    // v473: token valido retoma mesmo com o socket velho
    // meio-aberto (queda sem close): o velho perde o lugar
    // ANTES de fechar, p/ o fechamento dele nao emitir
    // peer-away depois do peer-back. Token errado ja foi
    // recusado acima e nao derruba quem esta jogando.
    const stale473 = room.slots[slot];
    if (stale473 && stale473 !== client) {
      stale473.um6 = null;
      room.slots[slot] = null;
      if (stale473.kind === 'ws') {
        try { stale473.ws.close(1000, 'resumed'); } catch {}
      }
    }
    um6RemoveFromQueue(client);
    room.lastActivityAt = now(); // v440
    room.slots[slot] = client;
    room.away[slot] = null;
    client.um6 = { room, slot };
    send(client, { type: 'um6-resumed', room: room.id, slot,
      host: slot === 0, players: room.players });
    um6Broadcast(room, slot, { type: 'um6-peer-back', slot });
  }
  function handleUm6Queue(client, msg) {
    if (client.um6) return fail(client, 'already_in_room', 'Você já está numa partida de 6.');
    // v440: fila/salas com teto — recusa clara, nunca fila infinita
    if (!client.queue6Entry && (queue6.length >= cfg.maxQueue6 ||
        rooms6.size >= cfg.maxRooms6)) {
      return fail(client, 'server_full', 'Servidor lotado, tenta de novo já já.');
    }
    if (client.queue6Entry) return send(client, um6WaitMsg750(client.queue6Entry));
    const entry = { client,
      character: UM6_CHARS416.includes(msg.character) ?
        msg.character : null, // v416: heroi so do elenco
      name: msg.name ? String(msg.name).slice(0, 40) : null,
      ready: !!msg.ready, lobby416: !!msg.lobby416,
      map: um6Map750(msg), since: now() }; // v750
    queue6.push(entry);
    client.queue6Entry = entry;
    // limpa quem caiu enquanto esperava
    for (let i = queue6.length - 1; i >= 0; i--) {
      if (!clientConnected(queue6[i].client)) {
        queue6[i].client.queue6Entry = null; queue6.splice(i, 1);
      }
    }
    if (!um6MaybeStart416()) { // v416 + v602: quem entrou
      // recebe a verdade na hora; a fila, coalescida
      send(client, um6WaitMsg750(entry));
      um6BroadcastWaitSoon602();
    }
  }
  function handleUm6Pick416(client, msg) {
    const e = client.queue6Entry;
    if (!e) return;
    // heroi ja escolhido por outro da fila: recusa e remanda a
    // verdade (o cliente volta o picker p/ o heroi que tem)
    let changed567 = false;
    if (UM6_CHARS416.includes(msg.character) &&
        e.character !== msg.character &&
        !queue6.some(o => o !== e && o.map === e.map &&
          o.character === msg.character)) { // v750: unicidade no grupo
      e.character = msg.character;
      changed567 = true;
    }
    // v567: pick repetido/recusado nao rebroadcast a fila
    // (amplificacao gratis p/ quem spamma pick); v568: a
    // recusa ainda corrige quem pediu, so p/ ele
    if (changed567) um6BroadcastWaitSoon602(); // v602
    else send(client, um6WaitMsg750(e));
  }
  function handleUm6Ready416(client, msg) {
    const e = client.queue6Entry;
    if (!e) return;
    // v567: ready repetido nao rebroadcast a fila inteira
    const changed567 = e.ready !== !!msg.ready || !e.lobby416;
    e.ready = !!msg.ready;
    e.lobby416 = true;
    if (!um6MaybeStart416() && changed567) um6BroadcastWaitSoon602();
  }
  function handleUm6Fill(client) {
    // 30s de espera no cliente: fecha com quem esta na fila (bots completam la)
    if (!client.queue6Entry) return;
    const map750 = client.queue6Entry.map; // v750
    const total568 = um6Group750(map750).length;
    const entries = um6Group750(map750)
      .map(e => queue6.splice(queue6.indexOf(e), 1)[0])
      .filter(e => { // v603: descartado perde o ponteiro
        if (clientConnected(e.client)) return true;
        e.client.queue6Entry = null; return false; });
    // v567: fill forjado nao fecha a partida antes da espera
    // (quem entrou ha pouco nao e jogado p/ bots por outro);
    // fila jovem volta inteira, na ordem, sem perder lugar
    const oldest567 = entries.length
      ? Math.min(...entries.map(e => e.since || 0)) : 0;
    if (entries.length >= 2 &&
        now() - oldest567 >= cfg.um6FillMinMs) {
      um6StartMatch(entries.slice(0, 6)); // v602: sala e de 6
      if (entries.length > 6) {
        queue6.push(...entries.slice(6)); // v750: resto do mesmo mapa
        um6MaybeStart416(); // v603: resto pronto larga
        um6BroadcastWaitSoon602();
      }
    } else if (entries.length >= 1) {
      queue6.push(...entries);
      // v568: fill jovem repetido nao rebroadcast a fila
      if (entries.length < total568) um6BroadcastWait();
      else send(client, um6WaitMsg750(client.queue6Entry));
    }
  }
  // v440: teto por tipo — o pacote legitimo maior (state ~443B,
  // hunt com rastros) cabe folgado em 8KiB; input/press/ping sao
  // dezenas de bytes. Sem teto, 64KiB x 60/s x 5 destinos era
  // amplificacao gratis. Recusa sem derrubar a conexao.
  const RELAY_MAX440 = { state: 8192, hunt: 8192, end: 8192,
    input: 1024, press: 1024, secret: 1024, ping: 1024, pong: 1024 };
  function handleUm6Relay(client, msg) {
    const s = client.um6;
    if (!s) return fail(client, 'not_in_room', 'Entra numa partida de 6 antes.');
    if (!Object.prototype.hasOwnProperty.call(RELAY_MAX440, msg.kind)) {
      return fail(client, 'bad_relay', 'Tipo de rele inválido.');
    }
    // v518: origem por tipo — state/secret/hunt/end/pong so
    // do anfitriao (slot 0); input/press/ping so de
    // convidado. Convidado forjando estado/fim p/ par (ou
    // amplificando 8KiB x destinos) e recusado sem derrubar.
    const HOST_KINDS518 = ['state', 'secret', 'hunt', 'end', 'pong'];
    if (HOST_KINDS518.includes(msg.kind) !== (s.slot === 0)) {
      return fail(client, 'bad_relay', 'Origem de rele inválida.');
    }
    const payload = msg.payload ?? null;
    let size = 0;
    try { size = Buffer.byteLength(JSON.stringify(payload) || ''); } catch { size = Infinity; } // v602: bytes
    if (size > RELAY_MAX440[msg.kind]) {
      return fail(client, 'relay_too_large', 'Pacote de rele grande demais.');
    }
    s.room.lastActivityAt = now(); // v440
    const out = { type: 'um6-relay', from: s.slot, kind: msg.kind, payload };
    // v567: input/press/ping de convidado so p/ o anfitriao
    // (slot 0), mesmo se vier broadcast ou destino torto —
    // cliente antigo manda sem destino e segue funcionando
    if (s.slot !== 0) {
      const host567 = s.room.slots[0];
      if (host567 && host567 !== client) send(host567, out);
      return;
    }
    if (msg.to != null) {
      // v440: destino so inteiro dentro da sala (antes qualquer
      // chave indexava o array de lugares)
      if (!Number.isInteger(msg.to) || msg.to < 0 ||
          msg.to >= s.room.slots.length) {
        return fail(client, 'bad_relay', 'Destino de rele inválido.');
      }
      const target = s.room.slots[msg.to];
      if (target && target !== client) send(target, out);
    } else if (msg.kind === 'end') {
      // v602: so o fim e publico; state/secret/hunt/pong sem
      // destino vazavam segredo/estado sem mascara p/ a sala
      s.room.slots.forEach(c => { if (c && c !== client) send(c, out); });
    } else {
      return fail(client, 'bad_relay', 'Rele de anfitriao exige destino.');
    }
  }
  // v410: saida explicita e definitiva (peer-left, token morre);
  // queda de conexao guarda o lugar pela graca (peer-away) e so
  // vira peer-left quando a graca vence (limpeza periodica).
  function um6Leave(client, permanent) {
    um6RemoveFromQueue(client);
    const s = client.um6;
    if (!s) return;
    client.um6 = null;
    if (s.room.slots[s.slot] === client) s.room.slots[s.slot] = null;
    if (permanent) {
      s.room.tokens[s.slot] = null;
      s.room.away[s.slot] = null;
      um6Broadcast(s.room, s.slot, { type: 'um6-peer-left', slot: s.slot });
    } else {
      s.room.away[s.slot] = now();
      um6Broadcast(s.room, s.slot, { type: 'um6-peer-away', slot: s.slot });
    }
    um6MaybeDeleteRoom(s.room);
  }
  function um6MaybeDeleteRoom(room) {
    const alive = room.slots.some(c => c) ||
      room.away.some((a, i) => a && room.tokens[i]);
    if (!alive) rooms6.delete(room.id);
  }
  function um6ExpireAway() {
    const t = now();
    for (const room of [...rooms6.values()]) {
      room.away.forEach((a, slot) => {
        if (a && room.tokens[slot] && t - a > cfg.reconnectGraceMs) {
          room.tokens[slot] = null;
          room.away[slot] = null;
          um6Broadcast(room, slot, { type: 'um6-peer-left', slot });
        }
      });
      um6MaybeDeleteRoom(room);
    }
  }

  function processMessage(client, msg) {
    if (!msg || typeof msg.type !== 'string') return fail(client, 'bad_message', 'Mensagem sem tipo.');
    switch (msg.type) {
      case 'create': return handleCreate(client, msg);
      case 'join': return handleJoin(client, msg);
      case 'resume': return handleResume(client, msg);
      case 'signal': return handleSignal(client, msg);
      case 'ready': return handleReady(client, msg);
      case 'presence': return handlePresence(client, msg);
      case 'queue-join': return handleQueueJoin(client, msg);
      case 'um6-queue': return handleUm6Queue(client, msg);
      case 'um6-cancel': um6RemoveFromQueue(client); return send(client, { type: 'um6-cancelled' });
      case 'um6-fill': return handleUm6Fill(client);
      case 'um6-pick': return handleUm6Pick416(client, msg); // v416
      case 'um6-ready': return handleUm6Ready416(client, msg); // v416
      case 'um6-relay': return handleUm6Relay(client, msg);
      case 'um6-leave': return um6Leave(client, true);
      case 'um6-resume': return handleUm6Resume(client, msg);
      case 'queue-cancel': return handleQueueCancel(client);
      case 'ping': return send(client, { type: 'pong', ts: msg.ts ?? null, serverTs: now() });
      case 'leave': {
        const s = client.session;
        detach(client, { permanent: true });
        if (s) {
          const peer = peerOf(s.room, s.slot);
          if (peer) sendToSlot(peer, { type: 'peer-left', role: s.slot.role, room: roomState(s.room) });
        }
        return send(client, { type: 'left' });
      }
      default: return fail(client, 'unknown_type', `Tipo desconhecido: ${msg.type}`);
    }
  }

  function rateLimited(client) {
    const t = now();
    if (t - client.rate.windowStart >= cfg.rateLimitWindowMs) client.rate = { windowStart: t, count: 0 };
    return ++client.rate.count > cfg.rateLimitMax;
  }

  // ---- Transporte HTTP (reserva): mesma lógica, sem WebSocket ----
  function newHttpClient(ip) {
    const token = randomToken() + randomToken();
    const client = { kind: 'http', token, ip, inbox: [], waiters: new Set(),
      lastSeen: now(), session: null, queueEntry: null,
      rate: { windowStart: now(), count: 0 } };
    httpClients.set(token, client);
    send(client, { type: 'welcome', service: 'duelo-sinalizacao', version: 1, transport: 'http', ...caps440() }); // v440
    return client;
  }
  function drainInbox(client) {
    const messages = client.inbox.splice(0, client.inbox.length);
    return messages;
  }
  async function handleHttpTransport(req, res, path, presetBody) {
    let body = presetBody;
    try { if (!body) body = await readJsonBody(req, cfg.maxPayloadBytes + 16 * 1024); }
    catch (e) {
      return json(res, e.message === 'body_too_large' ? 413 : 400,
        { ok: false, error: e.message === 'body_too_large' ? 'body_too_large' : 'bad_json' }, req);
    }
    const ip = req.socket.remoteAddress || 'unknown';
    let client = body.clientToken ? httpClients.get(String(body.clientToken)) : null;
    if (body.clientToken && !client) {
      return json(res, 410, { ok: false, error: 'session_expired',
        message: 'Sessão HTTP expirou. Reconecta.' }, req);
    }
    if (!client) {
      const sameIp = [...httpClients.values()].filter(c => c.ip === ip).length;
      if (sameIp >= cfg.maxConnectionsPerIp) {
        return json(res, 429, { ok: false, error: 'too_many_connections' }, req);
      }
      client = newHttpClient(ip);
    }
    client.lastSeen = now();
    if (path === '/http/message') {
      if (rateLimited(client)) {
        return json(res, 429, { ok: false, error: 'rate_limited',
          message: 'Mensagens demais. Respira e tenta de novo.' }, req);
      }
      processMaybeChunk(client, body.msg || {});
      client.lastSeen = now();
      return json(res, 200, { ok: true, clientToken: client.token, messages: drainInbox(client) }, req);
    }
    // /http/poll: long-poll até chegar mensagem ou vencer a espera.
    const waitMs = Math.max(0, Math.min(cfg.httpPollWaitMs, Number(body.waitMs) || 0));
    if (!client.inbox.length && waitMs > 0) {
      await new Promise(resolve => {
        const wake = () => { clearTimeout(timer); client.waiters.delete(wake); resolve(); };
        const timer = setTimeout(wake, waitMs);
        timer.unref?.();
        client.waiters.add(wake);
        req.on('close', wake);
      });
    }
    client.lastSeen = now();
    return json(res, 200, { ok: true, clientToken: client.token, messages: drainInbox(client) }, req);
  }


  // Mensagem fatiada (rota GET/proxy e ponte ntfy): remonta por id.
  function processMaybeChunk(client, msg) {
    if (!msg || msg.type !== '__chunk') return processMessage(client, msg || {});
    client.chunks = client.chunks || {};
    const key = String(msg.id || '');
    const slot = client.chunks[key] ||
      (client.chunks[key] = { n: Math.min(64, Number(msg.n) || 0), parts: {}, got: 0, at: now() });
    const idx = Number(msg.i);
    if (key && slot.n > 0 && idx >= 0 && idx < slot.n && !(idx in slot.parts)) {
      slot.parts[idx] = String(msg.data || '');
      slot.got++;
      if (slot.got === slot.n) {
        delete client.chunks[key];
        let whole = null;
        try { whole = JSON.parse(
          Array.from({ length: slot.n }, (_, i) => slot.parts[i]).join('')); }
        catch (e) { /* fatia corrompida: ignora */ }
        if (whole) processMessage(client, whole);
      }
    }
    for (const k of Object.keys(client.chunks))
      if (now() - client.chunks[k].at > 120000) delete client.chunks[k];
  }

  // ---- Ponte ntfy (v49): último fallback de sinalização ----
  // Cliente publica {cid,msg} no tópico de entrada e assina o tópico
  // de resposta dele. Servidor assina a entrada em stream e responde
  // publicando no tópico do cliente. Mensagens >1200 chars vão fatiadas.
  const ntfyFetch = cfg.ntfy && (cfg.ntfy.fetchImpl || fetch);
  let ntfyAbort = null;
  function ntfyPublish(client, obj) {
    if (!cfg.ntfy) return;
    const topic = `${cfg.ntfy.topic}-r-${client.cid}`;
    const whole = JSON.stringify(obj);
    const parts = [];
    for (let i = 0; i < whole.length; i += 1200) parts.push(whole.slice(i, i + 1200));
    const id = randomToken().slice(0, 10);
    parts.forEach((data, i) => {
      const body = parts.length === 1 ? whole
        : JSON.stringify({ type: '__chunk', id, i, n: parts.length, data });
      Promise.resolve(ntfyFetch(`${cfg.ntfy.base}/${topic}`, {
        method: 'POST', headers: { 'content-type': 'text/plain' }, body,
      })).catch(() => {});
    });
  }
  function ntfyInbound(text) {
    let env;
    try { env = JSON.parse(text); } catch { return; }
    const cid = String(env && env.cid || '');
    if (!/^[A-Za-z0-9_-]{8,40}$/.test(cid) || !env.msg) return;
    let client = ntfyClients.get(cid);
    if (!client) {
      if (ntfyClients.size >= 500) return;
      client = { kind: 'ntfy', cid, ip: 'ntfy', inbox: [], waiters: new Set(),
        lastSeen: now(), session: null, queueEntry: null,
        rate: { windowStart: now(), count: 0 } };
      ntfyClients.set(cid, client);
      send(client, { type: 'welcome', service: 'duelo-sinalizacao', version: 1, transport: 'ntfy', ...caps440() }); // v440
    }
    client.lastSeen = now();
    if (rateLimited(client)) return;
    processMaybeChunk(client, env.msg);
    client.lastSeen = now();
  }
  async function ntfyLoop() {
    let backoff = 1000;
    while (cfg.ntfy && !ntfyAbort.signal.aborted) {
      try {
        const res = await ntfyFetch(`${cfg.ntfy.base}/${cfg.ntfy.topic}/json`,
          { signal: ntfyAbort.signal });
        if (!res.ok || !res.body) throw new Error('ntfy ' + res.status);
        backoff = 1000;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.event === 'message' && ev.message) ntfyInbound(ev.message);
            } catch { /* keepalive/linha estranha */ }
          }
        }
      } catch (e) {
        if (ntfyAbort.signal.aborted) return;
      }
      await new Promise(r => setTimeout(r, backoff));
      backoff = Math.min(30000, backoff * 2);
    }
  }
  if (cfg.ntfy) {
    ntfyAbort = new AbortController();
    ntfyLoop().catch(() => {});
  }

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress || 'unknown';
    const count = (ipConnections.get(ip) || 0) + 1;
    if (count > cfg.maxConnectionsPerIp) { ws.close(1013, 'too_many_connections'); return; }
    ipConnections.set(ip, count);
    const client = { kind: 'ws', ws, ip, session: null, queueEntry: null,
      rate: { windowStart: now(), count: 0 } };
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (data) => {
      if (rateLimited(client)) {
        fail(client, 'rate_limited', 'Mensagens demais. Respira e tenta de novo.');
        ws.close(1008, 'rate_limited');
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString()); }
      catch { return fail(client, 'bad_json', 'Mensagem inválida.'); }
      processMessage(client, msg);
    });

    ws.on('close', () => {
      ipConnections.set(ip, Math.max(0, (ipConnections.get(ip) || 1) - 1));
      removeFromQueue(client);
      um6Leave(client);
      detach(client); // segura o lugar pelo grace period para reconexão
    });
    ws.on('error', () => { /* close trata a limpeza */ });

    send(client, { type: 'welcome', service: 'duelo-sinalizacao', version: 1, transport: 'ws', ...caps440() }); // v440
  });

  // Limpeza: salas paradas e lugares de quem caiu e não voltou.
  const cleanup = setInterval(() => {
    const t = now();
    um6ExpireAway(); // v410
    // Clientes HTTP que pararam de fazer poll: saem da fila e o lugar na
    // sala entra no grace period de reconexão, igual a um WS que caiu.
    for (const [token, client] of httpClients) {
      if (t - client.lastSeen > cfg.httpClientStaleMs) {
        httpClients.delete(token);
        for (const wake of [...client.waiters]) wake();
        removeFromQueue(client);
        um6Leave(client);
        detach(client);
      }
    }
    for (const [cid, client] of ntfyClients) {
      if (t - client.lastSeen > 60_000) {
        ntfyClients.delete(cid);
        removeFromQueue(client);
        um6Leave(client); // v440: faltava — lugar de 6 ficava preso
        detach(client);
      }
    }
    // v440: sala de 6 parada (ninguem releia ha 30 min) expira
    // como a do duelo; partida viva releia estado a 12Hz.
    for (const room of [...rooms6.values()]) {
      if (t - (room.lastActivityAt || room.createdAt) > cfg.room6IdleTtlMs) {
        room.slots.forEach(c => {
          if (c && c.um6 && c.um6.room === room) {
            c.um6 = null;
            fail(c, 'room_expired', 'Partida de 6 expirada por inatividade.');
          }
        });
        rooms6.delete(room.id);
      }
    }
    // v440: tentativas de login velhas nao acumulam p/ sempre
    for (const [k, v] of authAttempts) {
      if (t - v.windowStart >= 5 * 60_000) authAttempts.delete(k);
    }
    for (const [code, room] of rooms) {
      for (const role of ['host', 'guest']) {
        const slot = room[role];
        if (slot && !slot.client && slot.disconnectedAt && t - slot.disconnectedAt > cfg.reconnectGraceMs) {
          room[role] = null;
          const peer = peerOf(room, slot);
          if (peer) sendToSlot(peer, { type: 'peer-left', role, room: roomState(room) });
        }
      }
      const empty = !room.host && !room.guest;
      if (empty || t - room.lastActivityAt > cfg.roomIdleTtlMs) {
        for (const role of ['host', 'guest']) {
          const slot = room[role];
          if (slot && slot.client) {
            slot.client.session = null;
            if (slot.client.kind === 'ws') { try { slot.client.ws.close(1001, 'room_expired'); } catch {} }
          }
        }
        rooms.delete(code);
      }
    }
  }, cfg.cleanupIntervalMs);
  cleanup.unref?.();

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { try { ws.terminate(); } catch {} continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch {}
    }
  }, cfg.heartbeatMs);
  heartbeat.unref?.();

  return {
    config: cfg,
    rooms,
    queue,
    queue6,
    rooms6,
    httpServer,
    wss,
    kart,
    listen: () => new Promise(resolve => httpServer.listen(cfg.port, cfg.host, () => resolve(httpServer.address()))),
    close: () => new Promise(resolve => {
      clearInterval(cleanup); clearInterval(heartbeat);
      if (ntfyAbort) ntfyAbort.abort();
      for (const client of httpClients.values()) for (const wake of [...client.waiters]) wake();
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      kart.close().then(() =>
        wss.close(() => httpServer.close(() => resolve())));
    }),
  };
}

if (require.main === module) {
  const app = createSignalingServer({
    ntfy: process.env.NTFY_BRIDGE === '0' ? null : {
      base: process.env.NTFY_BASE || 'https://ntfy.sh',
      topic: process.env.NTFY_TOPIC || 'duelo-gnarkill-sinalizacao-v49',
    },
  });
  app.listen().then(addr => {
    console.log(`[sinalização] ouvindo em ws://${addr.address}:${addr.port}/ws (health em /health)`);
    console.log(`[sinalização] origens permitidas: ${app.config.allowedOrigins.join(', ')}`);
    console.log(`[contas] ${process.env.DATABASE_URL ? 'ligadas (DATABASE_URL presente)' : 'desligadas (sem DATABASE_URL)'}`);
  });
}

module.exports = { createSignalingServer };
