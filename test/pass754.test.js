'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { createSignalingServer } = require('../server');
const { MemoryStore } = require('../memory-store');
let app, base;
before(async () => { app = createSignalingServer({ port: 0, accountsStore: new MemoryStore() }); const a = await app.listen(); base = `http://127.0.0.1:${a.port}`; });
after(async () => { await app.close(); });
const post = (path, body, headers = {}) => fetch(base + path, { method:'POST', headers:{'content-type':'application/json',origin:'https://muse.ai',...headers}, body:JSON.stringify(body) });
test('passe v754: sincroniza união cosmética sem pontuar', async () => {
  const reg = await post('/auth/register', { username:'Passista', password:'senha-bem-forte' });
  const { token, profile } = await reg.json(); const auth = { authorization:`Bearer ${token}` };
  const s1 = { season:'2026-12', week:'2026-12-28', day:'2026-12-31', passXp:250, coins:80, frag:2,
    claimedFree:[1,2], claimedPremium:[], premiumPreview:true, owned:{frame_ouro:1}, equipped:{frame:'frame_ouro'},
    daily:[{uid:'daily:x',progress:2,target:2,claimed:true,set:{}}], weekly:[], monthly:[] };
  const r1 = await post('/profile/pass', { state:s1 }, auth); assert.equal(r1.status,200);
  const j1 = await r1.json(); assert.equal(j1.state.coins,80); assert.equal(j1.state.passXp,250);
  const s2 = { ...s1, passXp:100, coins:10, frag:5, claimedFree:[3], owned:{trail_azul:1},
    daily:[{uid:'daily:x',progress:1,target:2,claimed:false,set:{}}] };
  const j2 = await (await post('/profile/pass', { state:s2 }, auth)).json();
  assert.equal(j2.state.coins,80); assert.equal(j2.state.frag,5); assert.equal(j2.state.passXp,250);
  assert.deepEqual(j2.state.claimedFree.sort(),[1,2,3]);
  assert.ok(j2.state.owned.frame_ouro && j2.state.owned.trail_azul);
  assert.equal(j2.state.daily[0].progress,2); assert.equal(j2.state.daily[0].claimed,true);
  const me = await (await fetch(base+'/auth/me',{headers:auth})).json();
  assert.equal(me.profile.points,profile.points); assert.equal(me.profile.xp,profile.xp); assert.equal(me.profile.elo,profile.elo);
  assert.equal(me.settings.passe754.coins,80);
});
test('passe v754: sem sessão é 401', async () => {
  const r = await post('/profile/pass', { state:{} }); assert.equal(r.status,401);
});
