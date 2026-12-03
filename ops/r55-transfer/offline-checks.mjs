import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { ALLOWLIST, IDs, GuardError, digest, preview, runOperation, stateDigest } from './core.mjs';
import { OfflineMemoryStore } from './memory-store.mjs';
import { CLOCK, makeFixture, makeRequest, makeIssuers, makeGates, signClaims, preparedFixture } from './synthetic-fixture.mjs';
import { parseArgs } from './cli.mjs';

function setup(state = makeFixture(), topology = 'replicaSet') {
  const issuers = makeIssuers();
  const store = new OfflineMemoryStore(state, { topology });
  const request = makeRequest(state);
  const options = { now: CLOCK, trust: issuers.trust, attestations: makeGates(state, request, issuers), commit: true };
  return { issuers, store, request, options, state };
}
async function rejectedUnchanged(ctx, code) {
  const before = ctx.store.snapshot();
  await assert.rejects(runOperation(ctx.store, ctx.request, ctx.options), error => error instanceof GuardError && (!code || error.code === code));
  assert.deepEqual(ctx.store.snapshot(), before);
}
function changeClaim(ctx, role, mutate) {
  const envelope = ctx.options.attestations.find(item => item.role === role);
  const claims = structuredClone(envelope.claims);
  mutate(claims);
  ctx.options.attestations = ctx.options.attestations.filter(item => item.role !== role).concat(signClaims(role, claims, ctx.issuers));
}
async function operate(store, issuers, request, extra = {}) {
  return runOperation(store, request, { now: CLOCK, trust: issuers.trust, attestations: makeGates(store.snapshot(), request, issuers), commit: true, ...extra });
}

test('default dry run never commits or journals', async () => {
  const c = setup(); delete c.options.commit;
  const before = c.store.snapshot();
  assert.equal((await runOperation(c.store, c.request, c.options)).status, 'dry-run');
  assert.deepEqual(c.store.snapshot(), before);
});
test('one-lot commit preserves exact private lot, canonical code, unrelated arrays and all records', async () => {
  const c = setup();
  const original = structuredClone(c.state.companies.find(item => item.id === IDs.dic).lots[0]);
  const result = await runOperation(c.store, c.request, c.options);
  assert.equal(result.status, 'synthetic-applied');
  const after = c.store.snapshot();
  assert.deepEqual(after.companies.find(item => item.id === IDs.dalco).lots.at(-1), original);
  assert.deepEqual(after.companies.find(item => item.id === IDs.dic).lots.map(lot => lot.code), ['DIC-413', 'DIC-087']);
  assert.deepEqual(after.companies.slice(2), c.state.companies.slice(2));
  assert.deepEqual(after.records, c.state.records);
  assert.equal(after.journal.length, 1);
  assert.equal(after.journal[0].beforeVersions.length, 2);
  assert.equal(result.scopeAfterCount - result.scopeBeforeCount, 1);
});
test('scope measured from fresh predicate; ordinary Dalco already retains 414 and 415', () => {
  const c = setup(); const result = preview(c.state, c.request);
  assert.equal(result.scopeBeforeCount, 4); assert.equal(result.scopeAfterCount, 5);
  assert.deepEqual(c.state.companies.find(item => item.id === IDs.dalco).lots.map(lot => lot.code), ['DAL-414', 'DAL-415']);
});
for (const topology of ['standalone', 'unknown', '', 'single']) test(`topology ${topology || 'empty'} fails closed, including dry run`, async () => {
  const c = setup(makeFixture(), topology); c.options.commit = false;
  await rejectedUnchanged(c, 'TRANSACTIONS_REQUIRED');
});
test('reject non-synthetic input before store initialization', () => assert.throws(() => new OfflineMemoryStore({ environment: 'production' }), /SYNTHETIC_ONLY/));
for (const patch of [
  { lot: 'DIC-087' }, { lot: 'DAL-410' }, { lot: ['DIC-410', 'DIC-413'] }, { source: IDs.w }, { target: 'fixture:OTHER' },
  { operation: ['transfer', 'delist'] }, { operation: 'delete' }, { operationId: '' }, { expectedState: '' }, { uri: 'forbidden' },
  { inverseOf: 'synthetic-other' }, { legacyResidential: true },
]) test(`request refuses invalid patch ${JSON.stringify(patch)}`, async () => {
  const c = setup(); Object.assign(c.request, patch); await rejectedUnchanged(c);
});
test('stale before-state refuses unrelated new company version', async () => {
  const c = setup();
  await c.store.transaction({ commit: true }, tx => { tx.state.companies[3].version += 1; });
  await rejectedUnchanged(c, 'STALE_STATE');
});
test('duplicate targeted ownership fails before any writes', () => {
  const state = makeFixture(); state.companies[3].lots.push(structuredClone(state.companies[0].lots[0]));
  assert.throws(() => preview(state, makeRequest(state)), /UNIQUE_MEMBERSHIP_REQUIRED/);
});
test('duplicate within one company fails before any writes', () => {
  const state = makeFixture(); state.companies[0].lots.push(structuredClone(state.companies[0].lots[0]));
  assert.throws(() => preview(state, makeRequest(state)), /DUPLICATE_MEMBERSHIP/);
});
test('source cannot be inactive', () => { const state = makeFixture(); state.companies[0].active = false; assert.throws(() => preview(state, makeRequest(state)), /ACTIVE_FRANCHISEES_REQUIRED/); });
test('Dalco ObjectId parent cannot broaden deployed string scope', () => { const state = makeFixture(); state.companies[1].parentRef = { type: 'ObjectId', value: IDs.scope }; assert.throws(() => preview(state, makeRequest(state)), /SCOPE_BOUNDARY/); });
test('out of scope company cannot be repaired implicitly', () => { const state = makeFixture(); state.companies[0].parentRef = 'fixture:OTHER'; assert.throws(() => preview(state, makeRequest(state)), /SCOPE_BOUNDARY/); });
test('orphaned prior records fail preflight', () => { const state = makeFixture(); state.records[0].companyId = 'fixture:MISSING'; assert.throws(() => preview(state, makeRequest(state)), /ORPHANED_RECORD/); });
for (const role of ['owner', 'scope', 'visibility', 'inventory', 'ws3']) test(`missing ${role} attestation refuses`, async () => {
  const c = setup(); c.options.attestations = c.options.attestations.filter(item => item.role !== role); await rejectedUnchanged(c, 'ATTESTATION_REQUIRED');
});
test('duplicate attestation refuses', async () => { const c = setup(); c.options.attestations.push(c.options.attestations[0]); await rejectedUnchanged(c, 'ATTESTATION_REQUIRED'); });
test('attestation tampering refuses signature', async () => { const c = setup(); c.options.attestations[0].claims.decision = 'GO-WITHOUT-SIGNATURE'; await rejectedUnchanged(c, 'ATTESTATION_SIGNATURE'); });
test('expired evidence refuses', async () => { const c = setup(); c.options.now = CLOCK + 16 * 60 * 1000; await rejectedUnchanged(c, 'ATTESTATION_EXPIRED'); });
test('future evidence refuses', async () => { const c = setup(); c.options.now = CLOCK - 1; await rejectedUnchanged(c, 'ATTESTATION_EXPIRED'); });
test('one issuer cannot act as all independent issuers', async () => { const c = setup(); c.options.trust.ws3 = c.options.trust.owner; await rejectedUnchanged(c, 'SEPARATE_TRUSTED_ISSUERS_REQUIRED'); });
for (const [role, code, mutation] of [
  ['owner', 'OWNER_GO_REQUIRED', claims => { claims.decision = 'NO'; }],
  ['owner', 'ATTESTATION_BINDING', claims => { claims.binding = digest('wrong'); }],
  ['scope', 'SCOPE_PROOF', claims => { claims.after = digest('wrong'); }],
  ['scope', 'SCOPE_PROOF', claims => { claims.independentCount = 1; }],
  ['visibility', 'ORDINARY_DALCO_VISIBILITY_PROOF', claims => { claims.role = 'admin'; }],
  ['visibility', 'VISIBILITY_EVIDENCE_REQUIRED', claims => { delete claims.evidenceDigest; }],
  ['inventory', 'RECORD_INVENTORY_PROOF', claims => { claims.readability = 'unknown'; }],
  ['inventory', 'INVENTORY_COUNTS', claims => { claims.wLotCount = 0; }],
  ['ws3', 'WS3_VERSIONED_PROOF', claims => { claims.schema = 'ws3/v0'; }],
  ['ws3', 'WS3_DESTINATION_PROOF', claims => { claims.destination = IDs.dic; }],
  ['ws3', 'ACTUAL_CHANNEL_PROOF_REQUIRED', claims => { claims.channels = []; }],
  ['ws3', 'WS3_CASE_COVERAGE', claims => { claims.cases.pop(); }],
  ['ws3', 'WS3_LOT_ROUTE_BINDING', claims => { claims.cases[0].routeInputDigest = digest('stale'); }],
  ['ws3', 'WS3_CASE_EVIDENCE', claims => { delete claims.cases[0].proofDigest; }],
  ['ws3', 'DIC_MONEY_REFUSED', claims => { claims.cases[0].resolvedOperator = IDs.dic; }],
  ['ws3', 'DIC_MONEY_REFUSED', claims => { claims.cases.find(item => item.customerClass === 'commercial').resolvedOperator = IDs.dic; }],
]) test(`${role}: ${code} refuses signed but inadequate evidence`, async () => { const c = setup(); changeClaim(c, role, mutation); await rejectedUnchanged(c, code); });
test('bare billing verified boolean is insufficient', async () => {
  const c = setup(); changeClaim(c, 'ws3', claims => { for (const key of Object.keys(claims)) if (!['version', 'binding'].includes(key)) delete claims[key]; claims.verified = true; });
  await rejectedUnchanged(c, 'WS3_VERSIONED_PROOF');
});
test('explicit owner+WS3 legacy residential gate allows only specified prospective treatment', async () => {
  const c = setup();
  c.request.legacyResidential = { policyRevision: 'synthetic-legacy-policy-v1', treatmentDigest: digest('synthetic-legacy-residential'), prospectiveUntil: CLOCK + 60000 };
  c.options.attestations = makeGates(c.state, c.request, c.issuers);
  changeClaim(c, 'ws3', claims => { for (const entry of claims.cases.filter(item => item.customerClass === 'residential')) Object.assign(entry, { resolvedOperator: IDs.dic, treatment: 'explicit-unchanged-legacy-residential', ...c.request.legacyResidential }); });
  assert.equal((await runOperation(c.store, c.request, c.options)).status, 'synthetic-applied');
});
test('legacy residential exception never allows commercial DIC routing', async () => {
  const c = setup(); c.request.legacyResidential = { policyRevision: 'synthetic-legacy', treatmentDigest: digest('legacy'), prospectiveUntil: CLOCK + 60000 };
  c.options.attestations = makeGates(c.state, c.request, c.issuers);
  changeClaim(c, 'ws3', claims => { Object.assign(claims.cases.find(item => item.customerClass === 'commercial'), { resolvedOperator: IDs.dic, treatment: 'explicit-unchanged-legacy-residential', ...c.request.legacyResidential }); });
  await rejectedUnchanged(c, 'DIC_MONEY_REFUSED');
});
for (const point of ['afterSource', 'beforeJournal', 'afterJournal']) test(`failure ${point} rolls back companies and journal together`, async () => {
  const c = setup(); c.options.hooks = { [point]: () => { throw new GuardError('INJECTED_FAILURE'); } }; await rejectedUnchanged(c, 'INJECTED_FAILURE');
});
test('CAS mismatch refuses without applying draft', async () => {
  const c = setup(); const before = c.store.snapshot();
  await assert.rejects(c.store.transaction({ commit: true }, tx => tx.casCompany(IDs.dic, digest('wrong'), item => { item.active = false; })), /CAS_CONFLICT/);
  assert.deepEqual(c.store.snapshot(), before);
});
test('concurrent transfer same fresh snapshot: exactly one commit', async () => {
  const c = setup(); const second = structuredClone(c.request); second.operationId = 'synthetic-race-two';
  let release; const barrier = new Promise(resolve => { release = resolve; }); let arrivals = 0;
  const hooks = { afterSource: async () => { if (++arrivals === 2) release(); await barrier; } };
  const results = await Promise.allSettled([
    runOperation(c.store, c.request, { ...c.options, hooks }),
    runOperation(c.store, second, { ...c.options, attestations: makeGates(c.state, second, c.issuers), hooks }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'CONCURRENT_STATE_CHANGE');
  assert.equal(c.store.snapshot().journal.length, 1);
});
test('phantom/unrelated writer wins; stale transfer aborts without losing foreign edit', async () => {
  const c = setup(); c.options.hooks = { afterSource: async () => { await c.store.transaction({ commit: true }, tx => { tx.state.companies.push({ id: 'fixture:PHANTOM', version: 0, active: false, lots: [] }); }); } };
  await assert.rejects(runOperation(c.store, c.request, c.options), /CONCURRENT_STATE_CHANGE/);
  assert.equal(c.store.snapshot().journal.length, 0); assert.equal(c.store.snapshot().companies.length, 7);
  assert.deepEqual(c.store.snapshot().companies.slice(0, 6), c.state.companies);
});
test('same operation replay is no-op; key reuse refuses', async () => {
  const c = setup(); await runOperation(c.store, c.request, c.options);
  const before = c.store.snapshot();
  assert.equal((await runOperation(c.store, c.request, c.options)).status, 'already-applied'); assert.deepEqual(c.store.snapshot(), before);
  c.request.lot = 'DIC-413'; await rejectedUnchanged(c, 'IDEMPOTENCY_KEY_REUSED');
});
test('later unrelated edit prevents unsafe stale idempotent success', async () => {
  const c = setup(); await runOperation(c.store, c.request, c.options);
  await c.store.transaction({ commit: true }, tx => { tx.state.companies[3].version += 1; });
  await rejectedUnchanged(c, 'REPLAY_STATE_CHANGED');
});
test('413/061 cannot skip prior verified lot', () => {
  const state = makeFixture();
  for (const code of ['DIC-413', 'WAS-061']) assert.throws(() => preview(state, makeRequest(state, 'transfer', code)), /PREVIOUS_LOT_VERIFICATION_REQUIRED/);
});
test('full sequence moves one lot at a time then separately inactive-retains W', async () => {
  const { store, issuers } = await preparedFixture('after-061');
  let state = store.snapshot();
  assert.equal(state.companies.find(item => item.id === IDs.w).active, true);
  assert.equal(state.companies.find(item => item.id === IDs.w).lots.length, 0);
  const records = structuredClone(state.records);
  await operate(store, issuers, makeRequest(state, 'delist', null, 'synthetic-delist'));
  state = store.snapshot();
  assert.equal(state.companies.find(item => item.id === IDs.w).active, false);
  assert.equal(state.companies.length, 6); assert.deepEqual(state.records, records);
  assert.deepEqual(state.companies[0].lots.map(lot => lot.code), ['DIC-087']);
  assert.deepEqual(state.companies[1].lots.map(lot => lot.code), ['DAL-414', 'DAL-415', 'DIC-410', 'DIC-413', 'WAS-061']);
});
test('delist before W empty refuses', () => { const state = makeFixture(); assert.throws(() => preview(state, makeRequest(state, 'delist')), /W_NOT_CONFIRMED_EMPTY/); });
test('delist refuses unresolved prior W work', async () => {
  const { store } = await preparedFixture('after-061');
  const state = store.snapshot(); state.records[0].status = 'pending';
  assert.throws(() => preview(state, makeRequest(state, 'delist')), /W_PRIOR_RECORDS_UNRESOLVED/);
});
test('delist requires committed WAS061 transfer receipt, not just zero list', async () => {
  const { store } = await preparedFixture('after-061'); const state = store.snapshot(); state.journal = [];
  assert.throws(() => preview(state, makeRequest(state, 'delist')), /WAS061_COMMITTED_RECEIPT_REQUIRED/);
});
test('conditional inverse restores exact code/routes/history and original array order', async () => {
  const c = setup(); await runOperation(c.store, c.request, c.options);
  const inverse = makeRequest(c.store.snapshot(), 'inverse', c.request.operationId, 'synthetic-undo-410');
  await operate(c.store, c.issuers, inverse);
  const after = c.store.snapshot();
  assert.deepEqual(after.companies.map(({ version, ...rest }) => rest), c.state.companies.map(({ version, ...rest }) => rest));
  assert.deepEqual(after.records, c.state.records); assert.equal(after.journal.length, 2);
  await assert.rejects(runOperation(c.store, c.request, c.options), /REPLAY_STATE_CHANGED/);
});
test('conditional inverse refuses unrelated changed state', async () => {
  const c = setup(); await runOperation(c.store, c.request, c.options);
  await c.store.transaction({ commit: true }, tx => { tx.state.companies[3].lots[0].name = 'foreign edit'; });
  assert.throws(() => preview(c.store.snapshot(), makeRequest(c.store.snapshot(), 'inverse', c.request.operationId, 'synthetic-undo-410')), /INVERSE_CONDITIONS_CHANGED/);
});
test('conditional inverse refuses private route change', async () => {
  const c = setup(); await runOperation(c.store, c.request, c.options);
  await c.store.transaction({ commit: true }, tx => { tx.state.companies[1].lots.at(-1).routes.payt = 'fixture-only:changed'; });
  assert.throws(() => preview(c.store.snapshot(), makeRequest(c.store.snapshot(), 'inverse', c.request.operationId, 'synthetic-undo-410')), /INVERSE_CONDITIONS_CHANGED/);
});
test('delist inverse followed by reverse transfers is conditionally possible in order', async () => {
  const { store, issuers } = await preparedFixture('after-delist');
  for (const index of [3, 2, 1, 0]) {
    const request = makeRequest(store.snapshot(), 'inverse', `synthetic-prepare-${index}`, `synthetic-undo-all-${index}`);
    await operate(store, issuers, request);
  }
  assert.deepEqual(store.snapshot().companies.map(({ version, ...rest }) => rest), makeFixture().companies.map(({ version, ...rest }) => rest));
});
test('inverse transfer requires independently signed source-specific billing proof', async () => {
  const { store, issuers } = await preparedFixture('after-410');
  const request = makeRequest(store.snapshot(), 'inverse', 'synthetic-prepare-0', 'synthetic-undo-proof');
  const options = { now: CLOCK, trust: issuers.trust, attestations: makeGates(store.snapshot(), request, issuers), commit: true };
  const c = { store, issuers, request, options };
  changeClaim(c, 'ws3', claims => { delete claims.inverseDestination; });
  await rejectedUnchanged(c, 'INVERSE_BILLING_PROOF');
});
for (const args of [[], ['--transfer', 'DIC-410'], ['--fixture', 'baseline'], ['--fixture', 'baseline', '--transfer', 'DIC-410', '--delist-w'], ['--fixture', 'baseline', '--uri', 'forbidden'], ['--fixture', 'baseline', '--transfer', 'DIC-410', '--commit'], ['--fixture', 'baseline', '--transfer', 'DIC-410', '--fixture', 'after-410']]) test(`CLI invalid/exclusive options ${JSON.stringify(args)}`, () => assert.throws(() => parseArgs(args), GuardError));
test('CLI default is dry-run, redacted, and ignores production-like environment', () => {
  const result = spawnSync(process.execPath, ['ops/r55-transfer/cli.mjs', '--fixture', 'baseline', '--transfer', 'DIC-410'], { cwd: new URL('../../', import.meta.url), encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'production', MONGODB_URI: 'forbidden-unused-sentinel' } });
  assert.equal(result.status, 0, result.stderr); const output = JSON.parse(result.stdout);
  assert.equal(output.dryRun, true); assert.equal(output.environment, 'synthetic-only');
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-only:|privateKey|forbidden-unused-sentinel|routes/);
});
test('CLI synthetic commit persists no external state', () => {
  const result = spawnSync(process.execPath, ['ops/r55-transfer/cli.mjs', '--fixture', 'after-061', '--delist-w', '--simulate-commit'], { cwd: new URL('../../', import.meta.url), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout).status, 'synthetic-applied');
});
test('source safety boundary: no drivers, env loading, external IO or application imports', () => {
  for (const file of ['core.mjs', 'memory-store.mjs', 'synthetic-fixture.mjs', 'cli.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /from\s+['"](?:mongodb|mongoose|dotenv|node:(?:net|http|https|fs|child_process))['"]|process\.env|fetch\s*\(|\.connect\s*\(|writeFile/);
  }
});

test('unknown attestor is refused, not silently ignored', async () => {
  const c = setup(); c.options.attestations.push({ role: 'unapproved' }); await rejectedUnchanged(c, 'UNKNOWN_ATTESTOR');
});
test('catalog/writer inventory must have provenance, not only a boolean', async () => {
  const c = setup(); changeClaim(c, 'inventory', claims => { delete claims.writerInventoryRevision; }); await rejectedUnchanged(c, 'INVENTORY_PROVENANCE_REQUIRED');
});
test('exact before/after route gates cannot be reused after private journal changes', async () => {
  const c = setup();
  await c.store.transaction({ commit: true }, tx => { tx.state.journal.push({ schema: 'r55-private-journal/v1', operationId: 'synthetic-unrelated-receipt', operation: 'inverse' }); });
  await rejectedUnchanged(c, 'ATTESTATION_BINDING');
});
test('duplicate journal operation IDs refuse preflight', () => {
  const state = makeFixture(); const entry = { schema: 'r55-private-journal/v1', operationId: 'synthetic-duplicate-id' }; state.journal.push(entry, structuredClone(entry));
  assert.throws(() => preview(state, makeRequest(state)), /JOURNAL_INTEGRITY/);
});
test('commercial destination proof never infers residential treatment or vice versa', async () => {
  const c = setup(); changeClaim(c, 'ws3', claims => { claims.cases = claims.cases.map(item => ({ ...item, customerClass: 'commercial' })); }); await rejectedUnchanged(c, 'WS3_CASE_COVERAGE');
});
test('route metadata is required before any transfer', () => {
  const state = makeFixture(); delete state.companies[0].lots[0].routes.monthly;
  assert.throws(() => preview(state, makeRequest(state)), /PRIVATE_ROUTE_METADATA_REQUIRED/);
});
test('retained inactive W cannot receive inverse transfer before reactivation', async () => {
  const { store } = await preparedFixture('after-delist');
  const state = store.snapshot();
  assert.throws(() => preview(state, makeRequest(state, 'inverse', 'synthetic-prepare-2', 'synthetic-wrong-inverse-order')), /INVERSE_CONDITIONS_CHANGED/);
});
