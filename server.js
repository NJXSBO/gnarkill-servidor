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
    rateLimitMax: options.rateLimitMax ?? 240,             // msgs por janela
    rateLimitWindowMs: options.rateLimitWindowMs ?? 10_000,
    maxRooms: options.maxRooms ?? 500,
    maxConnectionsPerIp: options.maxConnectionsPerIp ?? 20,
    roomIdleTtlMs: options.roomIdleTtlMs ?? 30 * 60_000,   // sala vazia/parada expira
    reconnectGraceMs: options.reconnectGraceMs ?? 90_000,  // segura o lugar ao cair
    cleanupIntervalMs: options.cleanupIntervalMs ?? 15_000,
    heartbeatMs: options.heartbeatMs ?? 30_000,
  };

  const rooms = new Map();       // code -> room
  const queue = [];              // matchmaking: quem espera partida
  const ipConnections = new Map();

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
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-max-age': '86400',
      'vary': 'Origin',
    };
  }
  function json(res, status, obj, req) {
    res.writeHead(status, { 'content-type': 'application/json', ...corsHeaders(req) });
    res.end(JSON.stringify(obj));
  }
  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0; const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > 16 * 1024) { reject(new Error('body_too_large')); req.destroy(); return; }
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
  };

  async function handleHttp(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req)); return res.end();
    }
    if (path === '/health' || path === '/') {
      const out = { ok: true, service: 'duelo-sinalizacao',
        rooms: rooms.size, queue: queue.length, accounts: !!accounts };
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
    const isAuthRoute = path.startsWith('/auth/') || path === '/ranking';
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
      if (req.method === 'GET' && path === '/ranking') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        return json(res, 200, { ok: true, ranking: await accounts.ranking(limit) }, req);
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
    server: httpServer,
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

  function send(ws, obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }
  function fail(ws, code, message) { send(ws, { type: 'error', code, message }); }

  function publicPeer(slot) {
    if (!slot) return null;
    return { role: slot.role, name: slot.name || null, character: slot.character || null,
             ready: !!slot.ready, connected: !!slot.ws };
  }
  function roomState(room) {
    return { code: room.code, host: publicPeer(room.host), guest: publicPeer(room.guest) };
  }
  function peerOf(room, slot) { return slot.role === 'host' ? room.guest : room.host; }
  function touch(room) { room.lastActivityAt = now(); }

  function makeRoom() {
    let code;
    do { code = randomCode(6); } while (rooms.has(code));
    const room = { code, host: null, guest: null, createdAt: now(), lastActivityAt: now() };
    rooms.set(code, room);
    return room;
  }

  function attach(ws, room, role, meta = {}) {
    const slot = { role, ws, token: randomToken(), name: meta.name || null,
                   character: meta.character || null, ready: false, disconnectedAt: null };
    room[role] = slot;
    ws.session = { room, slot };
    touch(room);
    return slot;
  }

  function detach(ws, { permanent = false } = {}) {
    const s = ws.session;
    if (!s) return;
    ws.session = null;
    const { room, slot } = s;
    if (room[slot.role] !== slot) return; // já substituído numa reconexão
    slot.ws = null;
    slot.ready = false;
    slot.disconnectedAt = now();
    touch(room);
    const peer = peerOf(room, slot);
    if (peer && peer.ws) send(peer.ws, { type: 'peer-disconnected', role: slot.role, room: roomState(room) });
    if (permanent) room[slot.role] = null;
  }

  function handleCreate(ws, msg) {
    if (ws.session) return fail(ws, 'already_in_room', 'Você já está numa sala.');
    if (rooms.size >= cfg.maxRooms) return fail(ws, 'server_full', 'Servidor lotado, tenta de novo já já.');
    const room = makeRoom();
    const slot = attach(ws, room, 'host', msg);
    send(ws, { type: 'created', code: room.code, role: 'host', token: slot.token, room: roomState(room) });
  }

  function handleJoin(ws, msg) {
    if (ws.session) return fail(ws, 'already_in_room', 'Você já está numa sala.');
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail(ws, 'room_not_found', 'Sala não encontrada. Confere o código.');
    if (room.guest && (room.guest.ws || now() - (room.guest.disconnectedAt || 0) < cfg.reconnectGraceMs)) {
      return fail(ws, 'room_full', 'Essa sala já tem dois jogadores.');
    }
    const slot = attach(ws, room, 'guest', msg);
    send(ws, { type: 'joined', code: room.code, role: 'guest', token: slot.token, room: roomState(room) });
    if (room.host && room.host.ws) {
      send(room.host.ws, { type: 'peer-joined', role: 'guest', room: roomState(room) });
    }
  }

  function handleResume(ws, msg) {
    if (ws.session) return fail(ws, 'already_in_room', 'Você já está numa sala.');
    const code = String(msg.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    if (!room) return fail(ws, 'room_not_found', 'Sala não encontrada. Confere o código.');
    const slot = [room.host, room.guest].find(s => s && s.token === msg.token);
    if (!slot) return fail(ws, 'bad_token', 'Reconecção não reconhecida. Entra de novo com o código.');
    if (slot.ws && slot.ws !== ws) { try { slot.ws.terminate(); } catch {} }
    slot.ws = ws;
    slot.disconnectedAt = null;
    if (msg.character) slot.character = msg.character;
    ws.session = { room, slot };
    touch(room);
    send(ws, { type: 'resumed', code: room.code, role: slot.role, token: slot.token, room: roomState(room) });
    const peer = peerOf(room, slot);
    if (peer && peer.ws) send(peer.ws, { type: 'peer-reconnected', role: slot.role, room: roomState(room) });
  }


  function removeFromQueue(ws) {
    const i = queue.findIndex(e => e.ws === ws);
    if (i >= 0) queue.splice(i, 1);
    ws.queueEntry = null;
  }

  function handleQueueJoin(ws, msg) {
    if (ws.session) return fail(ws, 'already_in_room', 'Você já está numa sala.');
    if (ws.queueEntry) return send(ws, { type: 'queue-waiting', position: queue.findIndex(e => e.ws === ws) + 1 });
    // Pareia com o primeiro da fila que ainda está conectado.
    let rival = null;
    while (queue.length) {
      const cand = queue.shift();
      if (cand.ws.readyState === WebSocket.OPEN && !cand.ws.session) { rival = cand; break; }
      cand.ws.queueEntry = null;
    }
    if (!rival) {
      const entry = { ws, character: msg.character || null, name: msg.name || null, since: now() };
      queue.push(entry);
      ws.queueEntry = entry;
      return send(ws, { type: 'queue-waiting', position: queue.length });
    }
    if (rooms.size >= cfg.maxRooms) {
      queue.unshift(rival); rival.ws.queueEntry = rival;
      return fail(ws, 'server_full', 'Servidor lotado, tenta de novo já já.');
    }
    rival.ws.queueEntry = null;
    const room = makeRoom();
    const hostSlot = attach(rival.ws, room, 'host', rival);
    const guestSlot = attach(ws, room, 'guest', msg);
    send(rival.ws, { type: 'matched', code: room.code, role: 'host', token: hostSlot.token, room: roomState(room) });
    send(ws, { type: 'matched', code: room.code, role: 'guest', token: guestSlot.token, room: roomState(room) });
  }

  function handleQueueCancel(ws) {
    removeFromQueue(ws);
    send(ws, { type: 'queue-cancelled' });
  }

  function handleSignal(ws, msg) {
    const s = ws.session;
    if (!s) return fail(ws, 'not_in_room', 'Entra numa sala antes de sinalizar.');
    if (!SIGNAL_KINDS.has(msg.kind)) return fail(ws, 'bad_signal', 'Tipo de sinal inválido.');
    const peer = peerOf(s.room, s.slot);
    if (!peer || !peer.ws) return fail(ws, 'peer_absent', 'O rival ainda não entrou (ou caiu).');
    touch(s.room);
    // payload é opaco: SDP/ICE do WebRTC, repassado sem interpretação.
    send(peer.ws, { type: 'signal', from: s.slot.role, kind: msg.kind, payload: msg.payload ?? null });
  }

  function handleReady(ws, msg) {
    const s = ws.session;
    if (!s) return fail(ws, 'not_in_room', 'Entra numa sala antes de marcar pronto.');
    s.slot.ready = !!msg.ready;
    if (msg.character) s.slot.character = msg.character;
    touch(s.room);
    const state = { type: 'ready-state', room: roomState(s.room),
                    bothReady: !!(s.room.host?.ready && s.room.guest?.ready) };
    send(ws, state);
    const peer = peerOf(s.room, s.slot);
    if (peer && peer.ws) send(peer.ws, state);
  }

  function handlePresence(ws, msg) {
    const s = ws.session;
    if (!s) return fail(ws, 'not_in_room', 'Entra numa sala antes.');
    if (msg.character) s.slot.character = msg.character;
    if (msg.name) s.slot.name = String(msg.name).slice(0, 40);
    touch(s.room);
    const peer = peerOf(s.room, s.slot);
    if (peer && peer.ws) send(peer.ws, { type: 'presence', from: s.slot.role, room: roomState(s.room) });
    send(ws, { type: 'presence', from: s.slot.role, room: roomState(s.room) });
  }

  wss.on('connection', (ws, req) => {
    const ip = req.socket.remoteAddress || 'unknown';
    const count = (ipConnections.get(ip) || 0) + 1;
    if (count > cfg.maxConnectionsPerIp) { ws.close(1013, 'too_many_connections'); return; }
    ipConnections.set(ip, count);
    ws.isAlive = true;
    ws.rate = { windowStart: now(), count: 0 };
    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (data) => {
      // Rate limit simples por conexão.
      const t = now();
      if (t - ws.rate.windowStart >= cfg.rateLimitWindowMs) ws.rate = { windowStart: t, count: 0 };
      if (++ws.rate.count > cfg.rateLimitMax) {
        fail(ws, 'rate_limited', 'Mensagens demais. Respira e tenta de novo.');
        ws.close(1008, 'rate_limited');
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString()); }
      catch { return fail(ws, 'bad_json', 'Mensagem inválida.'); }
      if (!msg || typeof msg.type !== 'string') return fail(ws, 'bad_message', 'Mensagem sem tipo.');

      switch (msg.type) {
        case 'create': return handleCreate(ws, msg);
        case 'join': return handleJoin(ws, msg);
        case 'resume': return handleResume(ws, msg);
        case 'signal': return handleSignal(ws, msg);
        case 'ready': return handleReady(ws, msg);
        case 'presence': return handlePresence(ws, msg);
        case 'queue-join': return handleQueueJoin(ws, msg);
        case 'queue-cancel': return handleQueueCancel(ws);
        case 'ping': return send(ws, { type: 'pong', ts: msg.ts ?? null, serverTs: now() });
        case 'leave': {
          const s = ws.session;
          detach(ws, { permanent: true });
          if (s) {
            const peer = peerOf(s.room, s.slot);
            if (peer && peer.ws) send(peer.ws, { type: 'peer-left', role: s.slot.role, room: roomState(s.room) });
          }
          return send(ws, { type: 'left' });
        }
        default: return fail(ws, 'unknown_type', `Tipo desconhecido: ${msg.type}`);
      }
    });

    ws.on('close', () => {
      ipConnections.set(ip, Math.max(0, (ipConnections.get(ip) || 1) - 1));
      removeFromQueue(ws);
      detach(ws); // segura o lugar pelo grace period para reconexão
    });
    ws.on('error', () => { /* close trata a limpeza */ });

    send(ws, { type: 'welcome', service: 'duelo-sinalizacao', version: 1 });
  });

  // Limpeza: salas paradas e lugares de quem caiu e não voltou.
  const cleanup = setInterval(() => {
    const t = now();
    for (const [code, room] of rooms) {
      for (const role of ['host', 'guest']) {
        const slot = room[role];
        if (slot && !slot.ws && slot.disconnectedAt && t - slot.disconnectedAt > cfg.reconnectGraceMs) {
          room[role] = null;
          const peer = peerOf(room, slot);
          if (peer && peer.ws) send(peer.ws, { type: 'peer-left', role, room: roomState(room) });
        }
      }
      const empty = !room.host && !room.guest;
      if (empty || t - room.lastActivityAt > cfg.roomIdleTtlMs) {
        for (const role of ['host', 'guest']) {
          const slot = room[role];
          if (slot && slot.ws) { slot.ws.session = null; try { slot.ws.close(1001, 'room_expired'); } catch {} }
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
    httpServer,
    wss,
    listen: () => new Promise(resolve => httpServer.listen(cfg.port, cfg.host, () => resolve(httpServer.address()))),
    close: () => new Promise(resolve => {
      clearInterval(cleanup); clearInterval(heartbeat);
      for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
      wss.close(() => httpServer.close(() => resolve()));
    }),
  };
}

if (require.main === module) {
  const app = createSignalingServer();
  app.listen().then(addr => {
    console.log(`[sinalização] ouvindo em ws://${addr.address}:${addr.port}/ws (health em /health)`);
    console.log(`[sinalização] origens permitidas: ${app.config.allowedOrigins.join(', ')}`);
    console.log(`[contas] ${process.env.DATABASE_URL ? 'ligadas (DATABASE_URL presente)' : 'desligadas (sem DATABASE_URL)'}`);
  });
}

module.exports = { createSignalingServer };
