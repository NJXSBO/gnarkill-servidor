'use strict';
/**
 * Adaptador Postgres (Neon) do contrato de armazenamento das contas.
 * Usa o driver HTTP oficial do Neon: sem pool TCP segurando o processo,
 * ideal para o Render free (dorme e acorda sem conexão pendurada).
 * A connection string vem SÓ de process.env.DATABASE_URL (configurada
 * no painel do Render pelo Umbra) — nunca em arquivo nem em log.
 */
const { neon } = require('@neondatabase/serverless');

const num = (v) => (v === null || v === undefined ? v : Number(v));

function rowToUser(r) {
  if (!r) return null;
  return {
    id: r.id, username: r.username, usernameLower: r.username_lower,
    displayName: r.display_name, passwordHash: r.password_hash,
    xp: num(r.xp), elo: num(r.elo), points: num(r.points),
    wins: num(r.wins), losses: num(r.losses), draws: num(r.draws),
    createdAt: num(r.created_at),
  };
}
function rowToMatch(r) {
  if (!r) return null;
  return {
    id: r.id, playerA: r.player_a, playerB: r.player_b, winnerId: r.winner_id,
    roundsA: num(r.rounds_a), roundsB: num(r.rounds_b), durationSec: num(r.duration_sec),
    status: r.status, reports: r.reports || {}, rewards: r.rewards || null,
    createdAt: num(r.created_at), appliedAt: num(r.applied_at),
  };
}

function normalizeDatabaseUrl(raw) {
  let url = String(raw || '').trim();
  // Tolerância a cópia do painel do Neon: o bloco colado pode vir com
  // comentário e "DATABASE_URL=" na frente. Extrai a primeira URL Postgres.
  const found = url.match(/postgres(?:ql)?:\/\/[^\s'"]+/i);
  if (found) url = found[0];
  url = url.replace(/^psql\s+/i, '').replace(/^['"]|['"]$/g, '').trim();
  try {
    const u = new URL(url);
    // channel_binding é parâmetro de driver TCP (libpq); o driver HTTP do
    // Neon não precisa dele e alguns endpoints rejeitam a string com ele.
    u.searchParams.delete('channel_binding');
    if (u.hostname.endsWith('.neon.tech') && !u.searchParams.get('sslmode')) {
      u.searchParams.set('sslmode', 'require');
    }
    return u.toString();
  } catch {
    return url; // deixa o driver reportar o erro real
  }
}

class PgStore {
  constructor(databaseUrl) {
    if (!databaseUrl) throw new Error('DATABASE_URL ausente');
    this.sql = neon(normalizeDatabaseUrl(databaseUrl));
  }
  async ping() {
    const rows = await this.sql`SELECT 1 AS ok`;
    return rows[0] && Number(rows[0].ok) === 1;
  }
  async createUser(user) {
    try {
      const rows = await this.sql`
        INSERT INTO users (id, username, username_lower, display_name, password_hash,
                           xp, elo, points, wins, losses, draws, created_at)
        VALUES (${user.id}, ${user.username}, ${user.usernameLower}, ${user.displayName},
                ${user.passwordHash}, ${user.xp}, ${user.elo}, ${user.points},
                ${user.wins}, ${user.losses}, ${user.draws}, ${user.createdAt})
        RETURNING *`;
      return rowToUser(rows[0]);
    } catch (e) {
      if (e && (e.code === '23505' || /duplicate|unique/i.test(String(e.message)))) {
        const err = new Error('username_taken'); err.code = 'username_taken'; throw err;
      }
      throw e;
    }
  }
  async getUserById(id) {
    const rows = await this.sql`SELECT * FROM users WHERE id = ${id}`;
    return rowToUser(rows[0]);
  }
  async getUserByUsername(usernameLower) {
    const rows = await this.sql`SELECT * FROM users WHERE username_lower = ${usernameLower}`;
    return rowToUser(rows[0]);
  }
  async updateUser(id, patch) {
    const cur = await this.getUserById(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    try {
      const rows = await this.sql`
        UPDATE users SET xp = ${next.xp}, elo = ${next.elo}, points = ${next.points},
          wins = ${next.wins}, losses = ${next.losses}, draws = ${next.draws},
          display_name = ${next.displayName}, username = ${next.username},
          username_lower = ${next.usernameLower}
        WHERE id = ${id} RETURNING *`;
      return rowToUser(rows[0]);
    } catch (e) {
      if (e && (e.code === '23505' || /duplicate|unique/i.test(String(e.message)))) {
        const err = new Error('username_taken'); err.code = 'username_taken'; throw err;
      }
      throw e;
    }
  }
  async listUsers() {
    const rows = await this.sql`SELECT * FROM users ORDER BY elo DESC, points DESC, wins DESC LIMIT 200`;
    return rows.map(rowToUser);
  }
  async createSession(s) {
    await this.sql`
      INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
      VALUES (${s.tokenHash}, ${s.userId}, ${s.createdAt}, ${s.expiresAt})
      ON CONFLICT (token_hash) DO NOTHING`;
  }
  async getSession(tokenHash) {
    const rows = await this.sql`SELECT * FROM sessions WHERE token_hash = ${tokenHash}`;
    const r = rows[0];
    return r ? { tokenHash: r.token_hash, userId: r.user_id,
                 createdAt: num(r.created_at), expiresAt: num(r.expires_at) } : null;
  }
  async deleteSession(tokenHash) {
    await this.sql`DELETE FROM sessions WHERE token_hash = ${tokenHash}`;
  }
  async grantItem(userId, grant) {
    const rows = await this.sql`
      INSERT INTO inventory (user_id, item_id, source, granted_at)
      VALUES (${userId}, ${grant.itemId}, ${grant.source}, ${grant.grantedAt})
      ON CONFLICT (user_id, item_id) DO UPDATE SET source = inventory.source
      RETURNING *`;
    const r = rows[0];
    return { itemId: r.item_id, source: r.source, grantedAt: num(r.granted_at) };
  }
  async listInventory(userId) {
    const rows = await this.sql`SELECT * FROM inventory WHERE user_id = ${userId} ORDER BY granted_at`;
    return rows.map(r => ({ itemId: r.item_id, source: r.source, grantedAt: num(r.granted_at) }));
  }
  async getSettings(userId) {
    const rows = await this.sql`SELECT data FROM settings WHERE user_id = ${userId}`;
    return rows[0] ? rows[0].data : null;
  }
  async saveSettings(userId, settings) {
    await this.sql`
      INSERT INTO settings (user_id, data) VALUES (${userId}, ${JSON.stringify(settings)}::jsonb)
      ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data`;
    return settings;
  }
  async getMatch(matchId) {
    const rows = await this.sql`SELECT * FROM matches WHERE id = ${matchId}`;
    return rowToMatch(rows[0]);
  }
  async saveMatch(m) {
    const rows = await this.sql`
      INSERT INTO matches (id, player_a, player_b, winner_id, rounds_a, rounds_b,
                           duration_sec, status, reports, rewards, created_at, applied_at)
      VALUES (${m.id}, ${m.playerA}, ${m.playerB}, ${m.winnerId ?? null},
              ${m.roundsA ?? null}, ${m.roundsB ?? null}, ${m.durationSec || 0},
              ${m.status}, ${JSON.stringify(m.reports || {})}::jsonb,
              ${m.rewards ? JSON.stringify(m.rewards) : null}::jsonb,
              ${m.createdAt}, ${m.appliedAt ?? null})
      ON CONFLICT (id) DO UPDATE SET
        winner_id = EXCLUDED.winner_id, rounds_a = EXCLUDED.rounds_a,
        rounds_b = EXCLUDED.rounds_b, status = EXCLUDED.status,
        reports = EXCLUDED.reports, rewards = EXCLUDED.rewards,
        applied_at = EXCLUDED.applied_at
      RETURNING *`;
    return rowToMatch(rows[0]);
  }
  async listMatches() {
    const rows = await this.sql`SELECT * FROM matches ORDER BY created_at DESC LIMIT 500`;
    return rows.map(rowToMatch);
  }
}

module.exports = { PgStore, normalizeDatabaseUrl };
