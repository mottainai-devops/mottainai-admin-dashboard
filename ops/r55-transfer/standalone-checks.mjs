import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { digest, IDs, runOperation, stateDigest } from './core.mjs';
import { OfflineMemoryStore } from './memory-store.mjs';
import { makeFixture } from './synthetic-fixture.mjs';
import { ACTIONS, CHANNELS, runStandalone, SnapshotStandaloneStore, WRITERS } from './standalone-companion.mjs';
import { CLOCK, makeRequest, preparedStandalone, setupStandalone, signClaims, standaloneProof } from './standalone-fixture.mjs';

const restart = store => new SnapshotStandaloneStore(JSON.parse(JSON.stringify(store.snapshot())));
const crash = label => name => { if (name === label) throw new Error('synthetic-power-loss'); };
const throws = (fn, code) => assert.rejects(fn, new RegExp(code));
function change(c, key, role, mutate) {
  const claims = structuredClone(c.proof[key].claims); mutate(claims);
  c.proof[key] = signClaims(role, claims, c.issuers);
}
async function apply(store, issuers, request) {
  const proof = await standaloneProof(store, request, issuers);
  return runStandalone(store, request, { proof, trust: issuers.trust, now: CLOCK });
}
function labels(count) {
  return ['prepare:before', 'prepare:after', ...Array.from({ length: count }, (_, index) => ['intent', 'leg', 'ack'].flatMap(kind => [`${kind}-${index}:before`, `${kind}-${index}:after`])).flat(), 'verify:before', 'verify:after', 'release:before', 'release:after'];
}

test('core still refuses standalone topology, including synthetic dry run', async () => {
  const c = await setupStandalone();
  await throws(() => runOperation(new OfflineMemoryStore(makeFixture(), { topology: 'standalone' }), c.request, { attestations: c.proof.core, trust: c.issuers.trust, now: CLOCK }), 'TRANSACTIONS_REQUIRED');
});

test('actual companion moves using three independently acknowledged writes, not core transaction', async () => {
  const c = await setupStandalone(); const trace = [];
  const result = await runStandalone(c.store, c.request, { ...c.options, checkpoint: name => trace.push(name) });
  assert.equal(result.independentLegs, 3);
  assert.equal(c.store.snapshot().guard.suspended, false);
  assert.deepEqual(c.store.operation().acks.map(item => item.index), [0, 1, 2]);
  assert.equal(c.store.state().companies.find(item => item.id === IDs.dic).lots.some(lot => lot.code === 'DIC-410'), false);
  assert.equal(c.store.state().companies.find(item => item.id === IDs.dalco).lots.some(lot => lot.code === 'DIC-410'), true);
  assert.deepEqual(c.store.state().records, makeFixture().records);
  assert.ok(trace.indexOf('leg-0:after') < trace.indexOf('intent-1:before'));
});

for (const label of labels(3)) test(`transfer restart reconciles crash at ${label}`, async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash(label) }), 'synthetic-power-loss');
  const store = restart(c.store);
  await runStandalone(store, c.request, c.options);
  assert.equal(store.operation().status, 'released');
  assert.equal(store.state().journal.length, 1);
  assert.equal(store.state().companies.find(item => item.id === IDs.dic).version, 6);
  assert.equal(store.state().companies.find(item => item.id === IDs.dalco).version, 9);
  assert.equal(store.operation().acks.length, 3);
});

for (const label of labels(2)) test(`retained delist restart reconciles crash at ${label}`, async () => {
  const c = await preparedStandalone('after-061');
  const request = makeRequest(c.store.state(), 'delist', null, 'synthetic-delist-crash');
  const proof = await standaloneProof(c.store, request, c.issuers);
  const options = { proof, trust: c.issuers.trust, now: CLOCK };
  await throws(() => runStandalone(c.store, request, { ...options, checkpoint: crash(label) }), 'synthetic-power-loss');
  const store = restart(c.store);
  await runStandalone(store, request, options);
  const w = store.state().companies.find(item => item.id === IDs.w);
  assert.equal(w.active, false); assert.equal(w.lots.length, 0);
  assert.deepEqual(store.state().records, makeFixture().records);
  assert.equal(store.state().companies.length, makeFixture().companies.length);
});

test('expected remove-first orphan stays unavailable across restart; no bill/pickup can pass', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-0:after') }), 'synthetic-power-loss');
  const store = restart(c.store);
  assert.equal(store.state().companies.filter(item => item.lots.some(lot => lot.code === 'DIC-410')).length, 0);
  assert.equal(store.operation().intent.index, 0); assert.equal(store.operation().acks.length, 0);
  for (const channel of CHANNELS) for (const action of ACTIONS) assert.throws(() => store.action(channel, action, 'DIC-410'), /ALL_CHANNELS_FENCED/);
  assert.throws(() => store.action('unknown-future-client', 'pickup-create', 'DIC-410'), /UNKNOWN_CHANNEL_OR_ACTION_DENIED/);
  await runStandalone(store, c.request, c.options);
  for (const channel of CHANNELS) for (const action of ACTIONS) assert.equal(store.action(channel, action, 'DIC-410').owner, IDs.dalco);
});

test('target membership remains hidden from ordinary Dalco until verified release', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-1:after') }), 'synthetic-power-loss');
  assert.equal(c.store.ordinaryDalcoView().includes('DIC-410'), false);
  assert.ok(c.store.ordinaryDalcoView().includes('DAL-414'));
  await runStandalone(restart(c.store), c.request, c.options);
});

for (const writer of [...WRITERS, 'rogue-driver']) test(`admitted fixture denies ${writer} membership/phantom writer while fenced`, async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('prepare:after') }), 'synthetic-power-loss');
  const before = c.store.state();
  assert.throws(() => c.store.writeCompany(writer, IDs.dic, item => item.lots.pop()), /WRITERS_FENCED|NONCOOPERATING_WRITER_DENIED/);
  assert.throws(() => c.store.insertCompany(writer, { id: 'fixture:phantom', lots: [] }), /WRITERS_FENCED|NONCOOPERATING_WRITER_DENIED/);
  assert.deepEqual(c.store.state(), before);
});

test('snapshot handle cannot mutate store and forged executor capability is denied', async () => {
  const c = await setupStandalone();
  c.store.snapshot().state.companies[0].lots = [];
  assert.equal(c.store.state().companies[0].lots.length, 3);
  assert.throws(() => c.store.prepare(Symbol('private synthetic executor capability'), {}, '', 1), /NONCOOPERATING_WRITER_DENIED/);
});

for (const key of ['fence', 'clients', 'release']) test(`missing independent ${key} proof fails before preparation`, async () => {
  const c = await setupStandalone(); delete c.proof[key]; const before = c.store.snapshot();
  await throws(() => runStandalone(c.store, c.request, c.options), 'COMPANION_ATTESTATION_REQUIRED');
  assert.deepEqual(c.store.snapshot(), before);
});

test('one fence signer cannot impersonate independent WS3/owner issuers', async () => {
  const c = await setupStandalone(); c.issuers.trust.fence = c.issuers.trust.owner;
  await throws(() => runStandalone(c.store, c.request, c.options), 'COMPANION_INDEPENDENT_FENCE_REQUIRED');
});

for (const patch of [
  { revision: 'synthetic-boundary/v2' }, { enforcementEnabled: false },
  { leaseUntil: CLOCK }, { channels: ['fs-mobile'] }, { writers: ['transfer-companion'] }, { actions: ['pickup-create'] },
]) test(`gate/fence drift stops before next independent leg: ${JSON.stringify(patch)}`, async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-0:after') }), 'synthetic-power-loss');
  c.store.fixtureBoundaryDrift(patch); const before = c.store.state();
  await throws(() => runStandalone(restart(c.store), c.request, c.options), 'FENCE_BINDING_OR_DRIFT|FIXTURE_FENCE_INCOMPLETE|FENCE_LEASE_EXPIRED');
  assert.deepEqual(c.store.state(), before); assert.equal(c.store.snapshot().guard.suspended, true);
});

test('gate expiry after unknown outcome fails closed; renewed independent approvals can recover exact state', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-0:after') }), 'synthetic-power-loss');
  const store = restart(c.store); const later = CLOCK + 600001;
  await throws(() => runStandalone(store, c.request, { ...c.options, now: later }), 'ATTESTATION_EXPIRED');
  assert.equal(store.snapshot().guard.suspended, true);
  store.fixtureBoundaryDrift({ leaseUntil: later + 600000 });
  const proof = await standaloneProof(store, c.request, c.issuers, later, store.operation().before);
  await runStandalone(store, c.request, { proof, trust: c.issuers.trust, now: later });
  assert.equal(store.operation().status, 'released');
});

for (const client of ['fs-mobile', 'mottainai-survey-mobile', 'wms-survey123']) test(`WS3 missing ${client} coverage is rejected`, async () => {
  const c = await setupStandalone(); change(c, 'clients', 'ws3', claim => { claim.cases = claim.cases.filter(item => item.channel !== client); });
  await throws(() => runStandalone(c.store, c.request, c.options), 'NATIVE_CASE_COVERAGE');
});

test('per-native-client DIC money resolution is denied, even if core native aggregate proof passes', async () => {
  const c = await setupStandalone(); change(c, 'clients', 'ws3', claim => { claim.cases[0].resolvedOperator = IDs.dic; });
  await throws(() => runStandalone(c.store, c.request, c.options), 'NATIVE_ROUTE_OR_DESTINATION_PROOF');
});

test('unknown acknowledgement plus foreign duplicate never blindly replays or rolls back', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-1:after') }), 'synthetic-power-loss');
  c.store.fixtureCorruptState(state => state.companies[0].lots.push(structuredClone(state.companies[1].lots.find(item => item.code === 'DIC-410'))));
  const store = restart(c.store); const before = store.state();
  await throws(() => runStandalone(store, c.request, c.options), 'RECOVERY_DUPLICATE_STOP');
  assert.deepEqual(store.state(), before); assert.equal(store.snapshot().guard.suspended, true);
});

test('unexplained orphan is rejected, unlike the exact known remove-first intermediate', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-1:after') }), 'synthetic-power-loss');
  c.store.fixtureCorruptState(state => { state.companies[1].lots = state.companies[1].lots.filter(item => item.code !== 'DIC-410'); });
  await throws(() => runStandalone(restart(c.store), c.request, c.options), 'RECOVERY_FOREIGN_ORPHAN_STOP');
});

test('fresh full content CAS detects writer that did not increment any revision', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('intent-1:after') }), 'synthetic-power-loss');
  c.store.fixtureCorruptState(state => { state.companies[1].retained = 'foreign edit no version bump'; });
  await throws(() => runStandalone(restart(c.store), c.request, c.options), 'RECOVERY_FOREIGN_ORPHAN_STOP');
});

test('gates rechecked after immediately-before-write hook; drift causes zero next-leg writes', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: name => { if (name === 'leg-0:before') c.store.fixtureBoundaryDrift({ enforcementEnabled: false }); } }), 'FIXTURE_FENCE_INCOMPLETE');
  assert.equal(stateDigest(c.store.state()), c.request.expectedState); assert.equal(c.store.snapshot().guard.suspended, true);
});

test('distinct operations cannot overlap; outstanding recovery blocks next lot', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('prepare:after') }), 'synthetic-power-loss');
  const next = makeRequest(c.store.state(), 'transfer', 'DIC-413', 'synthetic-overlap-413');
  await throws(() => runStandalone(c.store, next, c.options), 'ONE_OPERATION_AT_A_TIME');
});

test('concurrent admission has one winner, no stale-holder writes', async () => {
  const c = await setupStandalone(); const request = { ...c.request, operationId: 'synthetic-concurrent-410' };
  const proof = await standaloneProof(c.store, request, c.issuers);
  const outcomes = await Promise.allSettled([runStandalone(c.store, c.request, c.options), runStandalone(c.store, request, { proof, trust: c.issuers.trust, now: CLOCK })]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(c.store.state().journal.length, 1);
});

test('idempotency exact replay no-op, conflicting reuse fails; prior state replay cannot rewind', async () => {
  const c = await setupStandalone(); await runStandalone(c.store, c.request, c.options);
  const before = c.store.snapshot(); assert.equal((await runStandalone(c.store, c.request, c.options)).status, 'already-applied'); assert.deepEqual(c.store.snapshot(), before);
  await throws(() => runStandalone(c.store, { ...c.request, lot: 'DIC-413' }, c.options), 'IDEMPOTENCY_KEY_REUSED');
  await apply(c.store, c.issuers, makeRequest(c.store.state(), 'transfer', 'DIC-413', 'synthetic-next-413'));
  await throws(() => runStandalone(c.store, c.request, c.options), 'REPLAY_STATE_CHANGED');
});

for (const code of ['DIC-413', 'WAS-061']) test(`exact forward order refuses ${code} before its predecessor`, async () => {
  const c = await setupStandalone(); const request = makeRequest(c.store.state(), 'transfer', code, 'synthetic-wrong-order');
  await throws(() => standaloneProof(c.store, request, c.issuers), 'PREVIOUS_LOT_VERIFICATION_REQUIRED');
});

test('retained W cannot delist early or while unresolved records exist', async () => {
  const c = await setupStandalone();
  await throws(() => standaloneProof(c.store, makeRequest(c.store.state(), 'delist', null, 'synthetic-delist-early'), c.issuers), 'W_NOT_CONFIRMED_EMPTY');
  const prepared = await preparedStandalone('after-061');
  prepared.store.fixtureCorruptState(state => { state.records[0].status = 'pending'; });
  await throws(() => standaloneProof(prepared.store, makeRequest(prepared.store.state(), 'delist', null, 'synthetic-delist-unresolved'), prepared.issuers), 'W_PRIOR_RECORDS_UNRESOLVED');
});

test('conditional inverse exact reverse order reactivates retained W and restores private routes/history/array order', async () => {
  const c = await preparedStandalone('after-delist');
  for (const index of [3, 2, 1, 0]) {
    const request = makeRequest(c.store.state(), 'inverse', `synthetic-standalone-${index}`, `synthetic-inverse-${index}`);
    await apply(c.store, c.issuers, request);
  }
  const strip = state => state.companies.map(({ version, ...item }) => item);
  assert.deepEqual(strip(c.store.state()), strip(makeFixture()));
  assert.deepEqual(c.store.state().records, makeFixture().records);
  assert.equal(c.store.state().journal.length, 8);
});

test('inverse WAS-061 before inverse delist is denied', async () => {
  const c = await preparedStandalone('after-delist'); const request = makeRequest(c.store.state(), 'inverse', 'synthetic-standalone-2', 'synthetic-wrong-inverse');
  await throws(() => standaloneProof(c.store, request, c.issuers), 'INVERSE_CONDITIONS_CHANGED');
});

test('no stale rollback after unrelated edit or route change', async () => {
  for (const route of [false, true]) {
    const c = await preparedStandalone('after-410');
    c.store.fixtureCorruptState(state => { if (route) state.companies[1].lots.find(item => item.code === 'DIC-410').routes.payt = 'fixture-only:changed'; else state.companies[3].retained = 'foreign'; });
    const before = c.store.state();
    await throws(() => standaloneProof(c.store, makeRequest(c.store.state(), 'inverse', 'synthetic-standalone-0', 'synthetic-stale-inverse'), c.issuers), 'INVERSE_CONDITIONS_CHANGED');
    assert.deepEqual(c.store.state(), before);
  }
});

for (const label of labels(3)) test(`inverse restart preserves conditional plan at ${label}`, async () => {
  const c = await preparedStandalone('after-410'); const request = makeRequest(c.store.state(), 'inverse', 'synthetic-standalone-0', 'synthetic-inverse-crash');
  const proof = await standaloneProof(c.store, request, c.issuers); const options = { proof, trust: c.issuers.trust, now: CLOCK };
  await throws(() => runStandalone(c.store, request, { ...options, checkpoint: crash(label) }), 'synthetic-power-loss');
  const store = restart(c.store); await runStandalone(store, request, options);
  assert.deepEqual(store.state().companies[0].lots, makeFixture().companies[0].lots);
  assert.deepEqual(store.state().records, makeFixture().records);
});

test('synthetic store refuses production-like snapshots', () => {
  assert.throws(() => new SnapshotStandaloneStore({ schema: 'r55-standalone-snapshot/v1', state: { environment: 'production' } }), /SYNTHETIC_SNAPSHOT_ONLY/);
});

test('offline operator companion CLI has no DB/URL/credential path and refuses unknown arguments', () => {
  for (const arg of ['--uri', '--db', '--url', '--credential', '--commit', '--adapter']) {
    const result = spawnSync(process.execPath, ['ops/r55-transfer/standalone-cli.mjs', arg, 'anything'], { encoding: 'utf8' });
    assert.equal(result.status, 1); assert.match(result.stderr, /OFFLINE_ARGUMENT_REJECTED/);
  }
});

for (const role of ['owner', 'scope', 'ws3']) test(`independently signed ${role} gate drift after unknown acknowledgement leaves held`, async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-0:after') }), 'synthetic-power-loss');
  const item = c.proof.core.find(entry => entry.role === role);
  const claims = structuredClone(item.claims);
  if (role === 'owner') claims.decision = 'NO';
  if (role === 'scope') claims.before = digest('changed scope');
  if (role === 'ws3') claims.destination = IDs.dic;
  c.proof.core[c.proof.core.indexOf(item)] = signClaims(role, claims, c.issuers);
  const before = c.store.state();
  await throws(() => runStandalone(restart(c.store), c.request, c.options), 'OWNER_GO_REQUIRED|SCOPE_PROOF|WS3_DESTINATION_PROOF');
  assert.deepEqual(c.store.state(), before); assert.equal(c.store.snapshot().guard.suspended, true);
});

for (const kind of ['forged', 'wrong-epoch', 'wrong-manifest', 'missing-release-action']) test(`invalid fence/release authorization ${kind} denied before any write`, async () => {
  const c = await setupStandalone();
  if (kind === 'forged') c.proof.fence.signature = Buffer.alloc(64).toString('base64');
  if (kind === 'wrong-epoch') change(c, 'fence', 'fence', claim => { claim.epoch += 1; });
  if (kind === 'wrong-manifest') change(c, 'fence', 'fence', claim => { claim.manifest = digest({ writers: ['transfer-companion'] }); });
  if (kind === 'missing-release-action') change(c, 'release', 'owner', claim => { delete claim.action; });
  const before = c.store.snapshot();
  await throws(() => runStandalone(c.store, c.request, c.options), 'COMPANION_SIGNATURE|FENCE_BINDING_OR_DRIFT|COMPLETE_FENCE_PROOF_REQUIRED|SEPARATE_RELEASE_AUTHORIZATION_REQUIRED');
  assert.deepEqual(c.store.snapshot(), before);
});

test('pre-admission checkpoint fence drift cannot acquire or mutate any record', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: name => { if (name === 'prepare:before') c.store.fixtureBoundaryDrift({ enforcementEnabled: false }); } }), 'FIXTURE_FENCE_INCOMPLETE');
  assert.equal(c.store.snapshot().guard.suspended, false); assert.equal(c.store.operation(), null); assert.equal(stateDigest(c.store.state()), c.request.expectedState);
});

test('stale epoch snapshot is held, never used to apply or acknowledge a leg', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('intent-0:after') }), 'synthetic-power-loss');
  const snapshot = c.store.snapshot(); snapshot.guard.epoch += 1;
  const store = new SnapshotStandaloneStore(snapshot); const before = store.state();
  await throws(() => runStandalone(store, c.request, c.options), 'STALE_FENCE_HOLDER');
  assert.deepEqual(store.state(), before); assert.equal(store.snapshot().guard.suspended, true);
});

test('fresh Node process recovers serialized unknown add outcome without private keys or replaying remove/add', async () => {
  const c = await setupStandalone();
  await throws(() => runStandalone(c.store, c.request, { ...c.options, checkpoint: crash('leg-1:after') }), 'synthetic-power-loss');
  const input = JSON.stringify({ snapshot: c.store.snapshot(), request: c.request, proof: c.proof, trust: c.issuers.trust, now: CLOCK });
  const code = `import {readFileSync} from 'node:fs';
    import {runStandalone, SnapshotStandaloneStore} from './ops/r55-transfer/standalone-companion.mjs';
    const input=JSON.parse(readFileSync(0,'utf8')); const store=new SnapshotStandaloneStore(input.snapshot);
    await runStandalone(store,input.request,{proof:input.proof,trust:input.trust,now:input.now});
    const state=store.state(); console.log(JSON.stringify({versions:state.companies.slice(0,2).map(x=>x.version),receipts:state.journal.length,status:store.operation().status}));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { input, encoding: 'utf8', cwd: process.cwd() });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { versions: [6, 9], receipts: 1, status: 'released' });
});

for (const args of [
  ['--fixture', 'baseline', '--transfer', 'DIC-410'],
  ['--fixture', 'baseline', '--transfer', 'DIC-410', '--simulate', '--crash-at', 'leg-0:after'],
  ['--fixture', 'after-061', '--delist-w', '--simulate', '--crash-at', 'leg-0:after'],
  ['--fixture', 'after-delist', '--inverse', 'synthetic-standalone-3', '--simulate', '--crash-at', 'ack-0:after'],
]) test(`offline standalone CLI executes guarded fixture: ${args.join(' ')}`, () => {
  const child = spawnSync(process.execPath, ['ops/r55-transfer/standalone-cli.mjs', ...args], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout);
  assert.equal(result.syntheticOnly, true); assert.equal(result.productionFenceProven, false); assert.equal(result.productionExecutionPermitted, false);
  assert.equal(result.dryRun, !args.includes('--simulate')); assert.equal(result.restartedSnapshotFake, args.includes('--crash-at'));
});

for (const stage of ['baseline', 'after-413']) for (const customerClass of ['residential', 'commercial']) for (const channel of CHANNELS) test(`no old operator fallback: ${stage}, ${customerClass}, ${channel}`, async () => {
  const c = await preparedStandalone(stage);
  const code = stage === 'baseline' ? 'DIC-410' : 'WAS-061';
  const request = makeRequest(c.store.state(), 'transfer', code, 'synthetic-no-old-operator');
  const proof = await standaloneProof(c.store, request, c.issuers);
  const claims = structuredClone(proof.clients.claims);
  claims.cases.find(item => item.channel === channel && item.customerClass === customerClass).resolvedOperator = stage === 'baseline' ? IDs.dic : IDs.w;
  proof.clients = signClaims('ws3', claims, c.issuers);
  const before = c.store.snapshot();
  await throws(() => runStandalone(c.store, request, { proof, trust: c.issuers.trust, now: CLOCK }), 'NATIVE_ROUTE_OR_DESTINATION_PROOF');
  assert.deepEqual(c.store.snapshot(), before);
});

test('companion cannot admit the retired residential exception field even with signed owner approval', async () => {
  const c = await setupStandalone();
  c.request.legacyResidential = { policyRevision: 'synthetic-retired', treatmentDigest: digest('synthetic-retired'), prospectiveUntil: CLOCK + 60000 };
  const before = c.store.snapshot();
  await throws(() => runStandalone(c.store, c.request, c.options), 'LEGACY_RESIDENTIAL_OPERATOR_EXCEPTION_RETIRED');
  assert.deepEqual(c.store.snapshot(), before);
});

test('incoming 410/413/061 future proofs all resolve both classes to Dalco, with private share-rate metadata unchanged', async () => {
  const c = await setupStandalone();
  // Opaque fixture marker only, not an invented rate or money-allocation implementation.
  c.store.fixtureCorruptState(state => {
    for (const item of state.companies) for (const lot of item.lots) lot.shareRateByCustomerType = { residential: `fixture-only:${lot.code}:existing-residential-rate`, commercial: `fixture-only:${lot.code}:existing-commercial-rate` };
  });
  const privateLots = Object.fromEntries(c.store.state().companies.flatMap(item => item.lots).filter(lot => ['DIC-410', 'DIC-413', 'WAS-061'].includes(lot.code)).map(lot => [lot.code, structuredClone(lot)]));
  for (const code of ['DIC-410', 'DIC-413', 'WAS-061']) {
    const request = makeRequest(c.store.state(), 'transfer', code, `synthetic-both-classes-${code.toLowerCase()}`);
    const proof = await standaloneProof(c.store, request, c.issuers);
    assert.ok(proof.clients.claims.cases.every(item => item.resolvedOperator === IDs.dalco));
    assert.deepEqual(new Set(proof.clients.claims.cases.map(item => item.customerClass)), new Set(['residential', 'commercial']));
    await runStandalone(c.store, request, { proof, trust: c.issuers.trust, now: CLOCK });
    assert.deepEqual(c.store.state().companies.find(item => item.id === IDs.dalco).lots.find(item => item.code === code), privateLots[code]);
  }
  assert.deepEqual(c.store.state().records, makeFixture().records);
});
