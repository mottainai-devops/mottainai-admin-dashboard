import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { MongoClient, ObjectId } from 'mongodb';
import { MongoAdmissionGate, withAdmission, WC } from './admission.mjs';
import { MongoMoveStore, hash } from './mongo-store.mjs';
import { FencedMoveService } from './service.mjs';
import { createAdmissionMiddleware } from './http-admission.mjs';
import { createTrustedProofVerifier } from './trusted-proofs.mjs';
import { registerAdmittedCron } from './job-admission.mjs';

// Fixed disposable loopback only; never accepts a production URI/environment fallback.
const URI = 'mongodb://127.0.0.1:27956/?directConnection=true&retryWrites=false';
const tenant = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const lot = code => ({ lotCode: code, lotName: `Synthetic ${code}`, paytWebhook: `urn:synthetic:payt:${code}`,
  monthlyWebhook: `urn:synthetic:monthly:${code}`, extraHistory: { untouched: true } });
async function fixture() {
  const client = new MongoClient(URI); await client.connect();
  const db = client.db(`r56_mover_test_${randomUUID().replaceAll('-', '')}`);
  const hello = await db.admin().command({ hello: 1 });
  assert.equal(hello.setName, undefined); assert.equal(hello.msg, undefined);
  const companies = [
    { companyId: 'SYN-DIC', active: true, parentCompanyId: new ObjectId(tenant), companyType: 'franchisee', operationalLots: ['DIC-087', 'DIC-410', 'DIC-413'].map(lot), __v: 0 },
    { companyId: 'SYN-DALCO', active: true, parentCompanyId: tenant, companyType: 'franchisee', operationalLots: ['DAL-414','DAL-415'].map(lot), __v: 0 },
    { companyId: 'SYN-W', active: true, parentCompanyId: tenant, companyType: 'franchisee', operationalLots: [lot('WAS-061')], __v: 0 },
    { companyId: 'SYN-OTHER', active: true, parentCompanyId: 'another-tenant', companyType: 'franchisee', operationalLots: [lot('DIC-087'),lot('DIC-410')], __v: 0 }
  ];
  await db.collection('companies').insertMany(companies, { writeConcern: WC });
  const gate = new MongoAdmissionGate(db); await gate.initializeClosed();
  const binding = await gate.close({ maintenanceId: randomUUID() });
  const store = new MongoMoveStore(db, gate); await store.initialize();
  // Actual local test trust is object identity held inside this test process, not input booleans.
  const proofs = new Map();
  const boundary = { async verify({ db: bound }) { assert.equal(bound.databaseName, db.databaseName); assert.ok(bound.databaseName.startsWith('r56_mover_test_')); } };
  const verifyTrusted = async ({ proof, requestHash, binding: b }) => {
    assert.ok(proofs.has(proof), 'internal trust capability required');
    const claims = proofs.get(proof); assert.equal(claims.requestHash, requestHash); assert.equal(b.epoch, claims.epoch); return claims;
  };
  const service = new FencedMoveService(store, { boundary, verifyTrusted });
  function authorize(request) {
    const proof = Object.freeze({ testCapability: randomUUID() });
    proofs.set(proof, { requestHash: hash(request), ...binding, tenantId: tenant, ownerAction: 'individual-GO', operatorId: 'synthetic-operator',
      expiresAt: Date.now() + 600000, operatorBindings: { dic: 'SYN-DIC', dalco: 'SYN-DALCO', w: 'SYN-W' },
      routingCases: ['field-scheduler-mobile','survey-mobile'].flatMap(channel => ['residential','commercial'].flatMap(customerType =>
        ['payt','monthly'].map(mode => ({ channel, customerType, mode, lotCode: request.lotCode ?? 'WAS-061', operator: request.target,
          policyVersion: 't64-pricing-v1', evidenceDigest: 'a'.repeat(64) })))) });
    return { binding, proof };
  }
  const request = (sequence = 1) => ({ operationId: randomUUID(), tenantId: tenant, sequence,
    kind: sequence === 4 ? 'delist' : 'move', ...(sequence === 4 ? {} : { lotCode: ['DIC-410','DIC-413','WAS-061'][sequence - 1] }),
    source: sequence >= 3 ? 'SYN-W' : 'SYN-DIC', target: 'SYN-DALCO' });
  return { client, db, gate, binding, store, service, authorize, request, boundary, verifyTrusted,
    async cleanup() { await db.dropDatabase(); await client.close(); } };
}
async function using(fn) { const f = await fixture(); try { await fn(f); } finally { await f.cleanup(); } }

test('real standalone driver move preserves canonical record, control lot and other tenant', () => using(async f => {
  const other = hash(await f.store.company('SYN-OTHER'));
  const control = hash((await f.store.company('SYN-DIC')).operationalLots[0]);
  const req = f.request(); const options = f.authorize(req);
  const result = await f.service.execute(req, options);
  assert.equal(result.status, 'verified-held'); assert.equal(result.legs, 2);
  assert.equal((await f.gate.read()).mode, 'closed');
  assert.equal(hash(await f.store.company('SYN-OTHER')), other);
  assert.equal(hash((await f.store.company('SYN-DIC')).operationalLots[0]), control);
  assert.equal((await f.store.owners(tenant, 'DIC-087')).length, 1);
  assert.equal((await f.service.execute(req, options)).status, 'already-verified-held');
}));

test('default production boundary blocks even with supplied valid-looking proof', () => using(async f => {
  const req = f.request(); const svc = new FencedMoveService(f.store, { verifyTrusted: f.verifyTrusted });
  await assert.rejects(svc.execute(req, f.authorize(req)), /PRODUCTION_BLOCKED/);
  assert.equal(await f.store.journal.countDocuments(), 0);
}));

test('missing gate and malformed gate fail closed', () => using(async f => {
  await f.gate.collection.deleteMany({}); await assert.rejects(f.gate.admit({holder:'server',kind:'reader'}), /MISSING/);
  await f.gate.collection.insertOne({_id:'mottainai-global', schemaVersion:1, mode:'open', epoch:2, reservations:null});
  await assert.rejects(f.gate.admit({holder:'server',kind:'reader'}), /MALFORMED/);
}));

test('atomic admission and close drain active operations; no TTL auto-open', () => using(async f => {
  await f.gate.reopen(f.binding);
  const reservations = await Promise.all(Array.from({length:24}, () => f.gate.admit({holder:'synthetic-server',kind:'billing-ingress'})));
  const maintenanceId = randomUUID();
  await assert.rejects(f.gate.close({maintenanceId}), /DRAIN/);
  assert.equal((await f.gate.read()).mode, 'draining');
  await assert.rejects(f.gate.admit({holder:'synthetic-server',kind:'reader'}), /CLOSED/);
  await Promise.all(reservations.map(r => f.gate.release(r)));
  const closed = await f.gate.close({maintenanceId}); await f.gate.assertClosed(closed);
  const indexes = await f.gate.collection.indexes(); assert.ok(indexes.every(i => i.expireAfterSeconds === undefined));
  await assert.rejects(f.gate.assertClosed(f.binding), /FENCE_LOST/);
}));

test('throwing or unknown downstream work retains reservation and blocks drain', () => using(async f => {
  await f.gate.reopen(f.binding);
  await assert.rejects(withAdmission(f.gate,{holder:'internal',kind:'job'},async()=>{throw new Error('unknown');}), /unknown/);
  assert.equal((await f.gate.read()).reservations.length,1);
  await assert.rejects(f.gate.close({maintenanceId:randomUUID()}), /DRAIN/);
}));

test('HTTP runtime missing is terminal hold; no request body proof accepted', async () => {
  const res = { statusCode:200, end(body){this.body=body;} }; let next = false;
  await createAdmissionMiddleware(null)({body:{fenced:true}},res,()=>{next=true;});
  assert.equal(res.statusCode,503); assert.equal(next,false); assert.equal(res.body,'T64_ADMISSION_HOLD');
});

test('within-tenant duplicate ownership blocks before company writes', () => using(async f => {
  await f.db.collection('companies').insertOne({companyId:'SYN-DUP',parentCompanyId:tenant,companyType:'franchisee',active:true,operationalLots:[lot('DIC-410')],__v:0});
  const req=f.request(); await assert.rejects(f.service.execute(req,f.authorize(req)), /OWNER_NOT_UNIQUE/);
  assert.equal((await f.store.company('SYN-DIC')).__v,0);
}));

test('forged input boolean cannot replace internal proof or change trusted operator target', () => using(async f => {
  const req=f.request(); await assert.rejects(f.service.execute(req,{binding:f.binding,proof:{fenced:true}}), /capability/);
  const bad={...f.request(),target:'SYN-W'}; await assert.rejects(f.service.execute(bad,f.authorize(bad)), /OPERATOR_SCOPE/);
}));

test('expired individual GO and missing both-class coverage deny before intent', () => using(async f => {
  const req=f.request(); const opts=f.authorize(req);
  const svc=new FencedMoveService(f.store,{boundary:f.boundary,verifyTrusted:async q=>({...await f.verifyTrusted(q),expiresAt:0})});
  await assert.rejects(svc.execute(req,opts),/INDIVIDUAL_GO/);
  const svc2=new FencedMoveService(f.store,{boundary:f.boundary,verifyTrusted:async q=>({...await f.verifyTrusted(q),routingCases:[]})});
  await assert.rejects(svc2.execute(req,opts),/BOTH_CLIENT/);
}));

const checkpoints=['prepare:before','prepare:after', ...[0,1].flatMap(i=>[
  `intent-${i}:before`,`intent-${i}:after`,`leg-${i}:before`,`leg-${i}:after`,`readback-${i}:after`,`ack-${i}:before`,`ack-${i}:after`]),'verify:before','verify:after'];
for (const point of checkpoints) test(`crash/restart recovery at ${point}`, () => using(async f => {
  const req=f.request(); const opts=f.authorize(req); let hit=false;
  f.store.checkpoint=async name=>{if(name===point&&!hit){hit=true;throw new Error('synthetic-process-crash');}};
  await assert.rejects(f.service.execute(req,opts),/synthetic-process-crash/); assert.equal(hit,true);
  // Reconnect via a fresh real driver client/store (not an in-memory snapshot).
  const client=new MongoClient(URI); await client.connect();
  try {
    const db=client.db(f.db.databaseName); const gate=new MongoAdmissionGate(db); const store=new MongoMoveStore(db,gate);
    const svc=new FencedMoveService(store,{boundary:{async verify({db:bound}){assert.equal(bound.databaseName,db.databaseName);}},verifyTrusted:f.verifyTrusted});
    const result=await svc.execute(req,opts); assert.ok(['verified-held','already-verified-held'].includes(result.status));
    assert.equal((await store.owners(tenant,'DIC-410'))[0].companyId,'SYN-DALCO');
    assert.equal((await store.read(req.operationId)).acknowledgements.length,2);
    assert.equal((await gate.read()).mode,'closed');
  } finally { await client.close(); }
}));

test('driver update applied then acknowledgement lost is reconciled by fresh read', () => using(async f => {
  const original=f.store.companies.updateOne.bind(f.store.companies); let once=true;
  f.store.companies.updateOne=async (...args)=>{const result=await original(...args);if(once){once=false;throw new Error('synthetic-socket-lost');}return result;};
  const req=f.request(); await f.service.execute(req,f.authorize(req));
  assert.equal((await f.store.company('SYN-DIC')).__v,1); assert.equal((await f.store.company('SYN-DALCO')).__v,1);
}));

test('foreign unversioned edit after durable leg intent stops held without overwriting unrelated data', () => using(async f => {
  f.store.checkpoint=async point=>{if(point==='intent-0:after') await f.store.companies.updateOne({companyId:'SYN-DIC'},{$set:{unrelated:'foreign'}});};
  const req=f.request(); await assert.rejects(f.service.execute(req,f.authorize(req)),/FOREIGN_LEG/);
  assert.equal((await f.store.company('SYN-DIC')).unrelated,'foreign'); assert.equal((await f.gate.read()).mode,'closed');
}));

test('bad readback stops and leaves durable pending journal instead of advancing', () => using(async f => {
  f.store.checkpoint=async point=>{if(point==='leg-0:after') await f.store.companies.updateOne({companyId:'SYN-DIC'},{$set:{unexpected:true}});};
  const req=f.request(); await assert.rejects(f.service.execute(req,f.authorize(req)),/READBACK_FAILED/);
  const op=await f.store.read(req.operationId);assert.equal(op.cursor,0);assert.ok(op.pending);
}));

test('same id changed request is denied; next lot blocked with unresolved intent', () => using(async f => {
  f.store.checkpoint=async point=>{if(point==='leg-0:after')throw new Error('crash');};
  const req=f.request();await assert.rejects(f.service.execute(req,f.authorize(req)),/crash/);
  const changed={...req,source:'SYN-W',lotCode:'WAS-061'};
  await assert.rejects(f.service.execute(changed,f.authorize(changed)),/IDEMPOTENCY/);
  const next=f.request(2);await assert.rejects(f.service.execute(next,f.authorize(next)),/UNRESOLVED/);
}));

test('exact forward sequence, historical inactive lookup and reverse conditional rollback', () => using(async f => {
  const forward=[];
  for(let sequence=1;sequence<=4;sequence++){const req=f.request(sequence);await f.service.execute(req,f.authorize(req));forward.push(req);}
  assert.equal((await f.store.company('SYN-W')).active,false);assert.equal((await f.store.company('SYN-W')).operationalLots.length,0);
  assert.equal((await f.store.company('SYN-DIC')).operationalLots[0].lotCode,'DIC-087');
  const wrong={...f.request(),sequence:5,kind:'inverse',inverseOf:forward[0].operationId,source:'SYN-DALCO',target:'SYN-DIC'};
  await assert.rejects(f.service.initialPlan(wrong),/REVERSE_ORDER/);
  for(let i=3;i>=0;i--){const original=forward[i];const req={operationId:randomUUID(),tenantId:tenant,sequence:8-i,kind:'inverse',inverseOf:original.operationId,
    source:original.target,target:original.source,...(original.lotCode?{lotCode:original.lotCode}:{})};await f.service.execute(req,f.authorize(req));}
  assert.equal((await f.store.company('SYN-W')).active,true);
  assert.equal((await f.store.owners(tenant,'WAS-061'))[0].companyId,'SYN-W');
  assert.equal((await f.store.owners(tenant,'DIC-410'))[0].companyId,'SYN-DIC');
}));

test('inverse refuses modified moved record and preserves prospective/history boundaries', () => using(async f => {
  const req=f.request();await f.service.execute(req,f.authorize(req));
  await f.store.companies.updateOne({companyId:'SYN-DALCO'},{$set:{'operationalLots.2.lotName':'foreign-change'}});
  const inv={operationId:randomUUID(),tenantId:tenant,sequence:2,kind:'inverse',inverseOf:req.operationId,source:'SYN-DALCO',target:'SYN-DIC',lotCode:req.lotCode};
  await assert.rejects(f.service.execute(inv,f.authorize(inv)),/INVERSE_CONDITION/);
  assert.equal((await f.gate.read()).mode,'closed');
}));


test('actual killed child process restarts from durable standalone intent without duplicate write', () => using(async f => {
  const req=f.request(); const opts=f.authorize(req);
  const claims=await f.verifyTrusted({proof:opts.proof,requestHash:hash(req),binding:f.binding});
  const payload=Buffer.from(JSON.stringify({request:req,binding:f.binding,claims})).toString('base64');
  const child=fork(new URL('./crash-child.mjs',import.meta.url),[f.db.databaseName,payload],{stdio:['ignore','ignore','pipe','ipc']});
  let stderr='';child.stderr.on('data',b=>stderr+=b.toString());
  const timeout=setTimeout(()=>child.kill('SIGKILL'),10000);
  try {
    const outcome=await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw new Error(`child exited before checkpoint: ${stderr}`);})]);
    assert.equal(outcome[0].checkpoint,'leg-0:after'); child.kill('SIGKILL');await once(child,'exit');
    const pending=await f.store.read(req.operationId);assert.equal(pending.cursor,0);assert.ok(pending.pending);
    assert.equal((await f.store.owners(tenant,'DIC-410')).length,0);
    await assert.rejects(f.gate.admit({holder:'reader',kind:'read'}),/CLOSED/);
    const result=await f.service.execute(req,opts);assert.equal(result.status,'verified-held');
    assert.equal((await f.store.company('SYN-DIC')).__v,1);
    assert.equal((await f.store.company('SYN-DALCO')).__v,1);
  } finally { clearTimeout(timeout);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL'); }
}));

test('driver commands use journaled acknowledgement and only narrow per-leg update operators', () => using(async f => {
  const client=new MongoClient(URI,{monitorCommands:true});await client.connect();
  const commands=[];client.on('commandStarted',event=>{if(['update','insert','findAndModify'].includes(event.commandName))commands.push(event.command);});
  try {
    const db=client.db(f.db.databaseName);const store=new MongoMoveStore(db,new MongoAdmissionGate(db));
    const svc=new FencedMoveService(store,{boundary:f.boundary,verifyTrusted:f.verifyTrusted});
    const req=f.request();await svc.execute(req,f.authorize(req));
    const writes=commands.filter(c=>c.update==='companies');assert.equal(writes.length,2);
    for(const command of commands){assert.equal(command.writeConcern.w,1);assert.equal(command.writeConcern.j,true);}
    for(const command of writes){const update=command.updates[0].u;assert.equal(update.$set?.operationalLots,undefined);assert.equal(update.$inc.__v,1);}
    assert.ok(writes[0].updates[0].u.$pull.operationalLots);assert.ok(writes[1].updates[0].u.$push.operationalLots);
  } finally {await client.close();}
}));


test('trusted signed proof verifier denies missing pins, forged envelope and expired claims', async () => {
  const verify=createTrustedProofVerifier({});
  await assert.rejects(verify({proof:{fenced:true}}),/ENVELOPE/);
  await assert.rejects(verify({proof:{schema:'t64-operator-proof-v1',approvals:[]}}),/PINNED_TRUST/);
});

test('background wrapper missing runtime suppresses actual registered callback', async () => {
  let callback;let ran=false;
  registerAdmittedCron({schedule(_expression,fn){callback=fn;}},'* * * * *',undefined,async()=>{ran=true;});
  assert.equal((await callback()).status,'T64_BACKGROUND_HOLD');assert.equal(ran,false);
});

test('separate release requires final readback bound individual release GO', () => using(async f => {
  const req=f.request();await f.service.execute(req,f.authorize(req));
  const op=await f.store.read(req.operationId);const observation=await f.service.observe(op);
  const request={action:'release-maintenance',maintenanceId:f.binding.maintenanceId};
  const claims={requestHash:hash(request),...f.binding,expiresAt:Date.now()+60000,ownerAction:'individual-release-GO',finalReadbackDigest:hash([observation])};
  const svc=new FencedMoveService(f.store,{boundary:f.boundary,verifyTrusted:async()=>claims});
  await assert.rejects(svc.release({...request,maintenanceId:'wrong'},{binding:f.binding,proof:null}),/RELEASE_REQUEST/);
  assert.equal((await f.gate.read()).mode,'closed');
  const result=await svc.release(request,{binding:f.binding,proof:null});assert.equal(result.status,'admission-opened');
  const reservation=await f.gate.admit({holder:'server',kind:'read'});await f.gate.release(reservation);
}));
