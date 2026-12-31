'use strict';
/**
 * Armazenamento em memória para testes e desenvolvimento.
 * Em produção, o mesmo contrato é implementado por um adaptador de banco
 * externo (ver db/schema-postgres.sql e README). Nada aqui persiste:
 * se o processo reiniciar, contas somem — por isso NÃO usar no Render.
 */
class MemoryStore {
  constructor() {
    this.users = new Map();       // id -> user
    this.byUsername = new Map();  // usernameLower -> id
    this.sessions = new Map();    // tokenHash -> session
    this.inventory = new Map();   // userId -> Map(itemId -> grant)
    this.settings = new Map();    // userId -> settings
    this.matches = new Map();     // matchId -> match record
  }
  async createUser(user) {
    if (this.byUsername.has(user.usernameLower)) {
      const e = new Error('username_taken'); e.code = 'username_taken'; throw e;
    }
    this.users.set(user.id, structuredClone(user));
    this.byUsername.set(user.usernameLower, user.id);
    return structuredClone(user);
  }
  async getUserById(id) { const u = this.users.get(id); return u ? structuredClone(u) : null; }
  async getUserByUsername(usernameLower) {
    const id = this.byUsername.get(usernameLower);
    return id ? this.getUserById(id) : null;
  }
  async updateUser(id, patch) {
    const u = this.users.get(id); if (!u) return null;
    if (patch.usernameLower && patch.usernameLower !== u.usernameLower) {
      const owner = this.byUsername.get(patch.usernameLower);
      if (owner && owner !== id) { const e=new Error('username_taken'); e.code='username_taken'; throw e; }
      this.byUsername.delete(u.usernameLower); this.byUsername.set(patch.usernameLower,id);
    }
    Object.assign(u, patch); return structuredClone(u);
  }
  async listUsers() { return [...this.users.values()].map(u => structuredClone(u)); }
  async createSession(session) { this.sessions.set(session.tokenHash, structuredClone(session)); }
  async getSession(tokenHash) { const s = this.sessions.get(tokenHash); return s ? structuredClone(s) : null; }
  async deleteSession(tokenHash) { this.sessions.delete(tokenHash); }
  async grantItem(userId, grant) {
    if (!this.inventory.has(userId)) this.inventory.set(userId, new Map());
    const inv = this.inventory.get(userId);
    if (!inv.has(grant.itemId)) inv.set(grant.itemId, structuredClone(grant));
    return structuredClone(inv.get(grant.itemId));
  }
  async listInventory(userId) {
    const inv = this.inventory.get(userId);
    return inv ? [...inv.values()].map(g => structuredClone(g)) : [];
  }
  async getSettings(userId) { const s = this.settings.get(userId); return s ? structuredClone(s) : null; }
  async saveSettings(userId, settings) { this.settings.set(userId, structuredClone(settings)); return structuredClone(settings); }
  async getMatch(matchId) { const m = this.matches.get(matchId); return m ? structuredClone(m) : null; }
  async saveMatch(match) { this.matches.set(match.id, structuredClone(match)); return structuredClone(match); }
  async listMatches() { return [...this.matches.values()].map(m => structuredClone(m)); }
}
module.exports = { MemoryStore };
