'use strict';
const {test,before,after}=require('node:test');const assert=require('node:assert');
const {createSignalingServer}=require('../server');const {MemoryStore}=require('../memory-store');
const {ACCOUNT_CONTROL_CUTOFF760,ROSTER760}=require('../accounts');
let app,base,store;
before(async()=>{store=new MemoryStore();app=createSignalingServer({port:0,accountsStore:store});const a=await app.listen();base=`http://127.0.0.1:${a.port}`;});
after(async()=>await app.close());
const post=(p,b,h={})=>fetch(base+p,{method:'POST',headers:{'content-type':'application/json',origin:'https://muse.ai',...h},body:JSON.stringify(b)});
test('v760 conta nova: oito, escolhe nome unico, tutorial nao repete',async()=>{
 const r=await post('/auth/register',{username:'Novo760',password:'senha-bem-forte'});assert.equal(r.status,201);const j=await r.json();
 assert.deepEqual(j.profile.access.characters,ROSTER760);assert.equal(j.profile.onboarding.required,true);
 const auth={authorization:`Bearer ${j.token}`};
 const dup=await post('/auth/register',{username:'Ocupado760',password:'senha-bem-forte'});assert.equal(dup.status,201);
 const taken=await post('/profile/onboarding',{username:'ocupado760'},auth);assert.equal(taken.status,409);
 const named=await post('/profile/onboarding',{username:'NomeFinal760'},auth);assert.equal(named.status,200);
 let p=(await named.json()).profile;assert.equal(p.username,'NomeFinal760');assert.equal(p.onboarding.usernameChosen,true);assert.equal(p.onboarding.tutorialDone,false);
 const done=await post('/profile/onboarding',{tutorialDone:true},auth);p=(await done.json()).profile;
 assert.equal(p.onboarding.required,false);
 const login=await (await post('/auth/login',{username:'nomefinal760',password:'senha-bem-forte'})).json();
 assert.equal(login.profile.onboarding.required,false);assert.equal(login.profile.access.characters.length,8);
 const me=await (await fetch(base+'/auth/me',{headers:auth})).json();
 assert.equal(me.inventory.filter(x=>x.itemId.startsWith('char:')).length,8);
});
test('v760 conta antiga grandfather: oito sem tutorial',async()=>{
 const crypto=require('crypto');const salt=crypto.randomBytes(16).toString('base64url');
 const hash=`scrypt$${salt}$${crypto.scryptSync('segredo-teste',salt,64).toString('base64url')}`;
 await store.createUser({id:'usr_old760',username:'Antigo760',usernameLower:'antigo760',displayName:'Antigo760',passwordHash:hash,xp:0,elo:1000,points:0,wins:0,losses:0,draws:0,createdAt:ACCOUNT_CONTROL_CUTOFF760-1000});
 await store.grantItem('usr_old760',{itemId:'char:gnarkill',source:'starter',grantedAt:1});
 const j=await (await post('/auth/login',{username:'Antigo760',password:'segredo-teste'})).json();
 assert.equal(j.profile.access.grandfathered,true);assert.deepEqual(j.profile.access.characters,ROSTER760);
 assert.equal(j.profile.onboarding.required,false);
 const inv=await store.listInventory('usr_old760');assert.equal(inv.filter(x=>x.itemId.startsWith('char:')).length,8);
});
test('v760 onboarding sem sessao 401 e nome invalido 400',async()=>{
 assert.equal((await post('/profile/onboarding',{tutorialDone:true})).status,401);
 const j=await (await post('/auth/register',{username:'Valida760',password:'senha-bem-forte'})).json();
 const bad=await post('/profile/onboarding',{username:'x!'}, {authorization:`Bearer ${j.token}`});assert.equal(bad.status,400);
});
test('v761 GM antigo: primeiro acesso uma vez, oito e pontos intactos',async()=>{
 const crypto=require('crypto');const salt=crypto.randomBytes(16).toString('base64url');
 const hash=`scrypt$${salt}$${crypto.scryptSync('segredo-gm',salt,64).toString('base64url')}`;
 await store.createUser({id:'usr_gm_teste',username:'GM',usernameLower:'gm',displayName:'GM',passwordHash:hash,xp:337,elo:1010,points:133,wins:5,losses:4,draws:0,createdAt:ACCOUNT_CONTROL_CUTOFF760-1000});
 const j=await (await post('/auth/login',{username:'GM',password:'segredo-gm'})).json();
 assert.equal(j.profile.access.gm,true);assert.equal(j.profile.access.grandfathered,true);
 assert.deepEqual(j.profile.access.characters,ROSTER760);
 assert.equal(j.profile.onboarding.gmPreview,true);assert.equal(j.profile.onboarding.required,true);
 assert.equal(j.profile.points,133);assert.equal(j.profile.wins,5);
 const auth={authorization:`Bearer ${j.token}`};
 // manter o nome GM (2 letras) vale; nome novo curto nao
 assert.equal((await post('/profile/onboarding',{username:'xy'},auth)).status,400);
 const named=await post('/profile/onboarding',{username:'GM'},auth);assert.equal(named.status,200);
 let p=(await named.json()).profile;assert.equal(p.username,'GM');
 assert.equal(p.onboarding.usernameChosen,true);assert.equal(p.onboarding.tutorialDone,false);
 assert.equal(p.onboarding.gmPreview,true);
 const done=await post('/profile/onboarding',{tutorialDone:true},auth);p=(await done.json()).profile;
 assert.equal(p.onboarding.required,false);assert.equal(p.onboarding.gmPreview,false);
 const again=await (await post('/auth/login',{username:'gm',password:'segredo-gm'})).json();
 assert.equal(again.profile.onboarding.required,false); // nao repete
 assert.equal(again.profile.access.characters.length,8);assert.equal(again.profile.points,133);
 const inv=await store.listInventory('usr_gm_teste');
 assert.equal(inv.filter(x=>x.itemId.startsWith('char:')).length,8);
});
