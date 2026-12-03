// Synthetic independent keys and trusted boundaries, never production authorization.
import { generateKeyPairSync } from 'node:crypto';
import { digest, IDs, runOperation, stateDigest } from './core.mjs';
import { OfflineMemoryStore } from './memory-store.mjs';
import { CLOCK, makeFixture, makeGates, makeIssuers, makeRequest, signClaims } from './synthetic-fixture.mjs';
import { ACTIONS, CHANNELS, operationBinding, runStandalone, SnapshotStandaloneStore, WRITERS } from './standalone-companion.mjs';
export { CLOCK, makeRequest, signClaims };
export function standaloneIssuers() {
  const issuers = makeIssuers();
  const pair = generateKeyPairSync('ed25519');
  issuers.pairs.fence = pair;
  issuers.trust.fence = { keyId: 'synthetic-fence-key-v1', publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
  return issuers;
}
export async function standaloneProof(store, request, issuers, now = CLOCK, before = store.state()) {
  const core = makeGates(before, request, issuers, now);
  const oracle = new OfflineMemoryStore(before);
  await runOperation(oracle, request, { attestations: core, trust: issuers.trust, now, commit: true });
  const after = oracle.snapshot();
  const binding = operationBinding(before, request, core);
  const snap = store.snapshot();
  if (snap.guard.suspended && snap.guard.operation?.request.operationId === request.operationId) {
    after.journal.at(-1).recordedAt = snap.guard.operation.after.journal.at(-1).recordedAt;
    after.journal.at(-1).gateDigest = snap.guard.operation.after.journal.at(-1).gateDigest;
  }
  const epoch = snap.guard.suspended ? snap.guard.epoch : store.admission().epoch;
  const manifest = digest({ writers: WRITERS, channels: CHANNELS, actions: ACTIONS });
  const receipt = after.journal.at(-1);
  const code = receipt.lot ?? 'WAS-061';
  const destination = receipt.lot ? receipt.target : IDs.dalco;
  const lot = after.companies.flatMap(item => item.lots).find(item => item.code === code);
  const cases = CHANNELS.flatMap(channel => ['payt', 'monthly'].flatMap(mode => ['residential', 'commercial'].map(customerClass => ({ channel, mode, customerClass, lot: code, destination, resolvedOperator: destination, routeInputDigest: digest(lot.routes), effective: 'future-only', evidenceDigest: digest({ fixtureOnly: true, channel, mode, customerClass, code, destination, routes: digest(lot.routes) }) }))));
  return {
    core,
    fence: signClaims('fence', { binding, operationId: request.operationId, epoch, boundaryRevision: snap.boundary.revision, boundary: 'snapshot-fixture-only', enforcement: 'all-writers-all-channels-denied', manifest, denialEvidence: digest({ revision: snap.boundary.revision, manifest, result: 'fixture-probes-denied' }) }, issuers, now),
    clients: signClaims('ws3', { binding, schema: 'r55-both-native-clients/v1', channels: [...CHANNELS], afterState: stateDigest(after), cases }, issuers, now),
    release: signClaims('owner', { binding, action: 'release-synthetic-fence-after-verification', epoch, afterState: digest(after) }, issuers, now),
  };
}
export async function setupStandalone() {
  const store = SnapshotStandaloneStore.fixture(makeFixture(), CLOCK);
  const issuers = standaloneIssuers();
  const request = makeRequest(store.state());
  const proof = await standaloneProof(store, request, issuers);
  return { store, issuers, request, proof, options: { proof, trust: issuers.trust, now: CLOCK } };
}
export async function preparedStandalone(name = 'baseline') {
  const names = ['baseline', 'after-410', 'after-413', 'after-061', 'after-delist'];
  if (!names.includes(name)) throw new Error('UNKNOWN_SYNTHETIC_FIXTURE');
  const c = await setupStandalone();
  for (let index = 0; index < names.indexOf(name); index++) {
    const code = ['DIC-410', 'DIC-413', 'WAS-061'][index];
    const request = index < 3 ? makeRequest(c.store.state(), 'transfer', code, `synthetic-standalone-${index}`) : makeRequest(c.store.state(), 'delist', null, 'synthetic-standalone-3');
    const proof = await standaloneProof(c.store, request, c.issuers);
    await runStandalone(c.store, request, { proof, trust: c.issuers.trust, now: CLOCK });
  }
  return c;
}
