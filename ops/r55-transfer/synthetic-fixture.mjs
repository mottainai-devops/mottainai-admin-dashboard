// SYNTHETIC TEST DATA ONLY. No production key, route, identifier, customer or bank data.
import { generateKeyPairSync, sign } from 'node:crypto';
import { ALLOWLIST, IDs, attestationBinding, digest, signedBytes, stateDigest } from './core.mjs';
import { OfflineMemoryStore } from './memory-store.mjs';
export const CLOCK = 1_800_000_000_000;
const lot = code => ({ code, name: `Synthetic ${code}`, active: true, routes: { payt: `fixture-only:${code}:payt`, monthly: `fixture-only:${code}:monthly` }, history: [{ event: 'synthetic-created', revision: 1 }], retainedExtension: { preserve: true } });
export function makeFixture() {
  return {
    environment: 'r55-synthetic-only',
    companies: [
      { id: IDs.dic, version: 5, active: true, type: 'franchisee', parentRef: { type: 'ObjectId', value: IDs.scope }, lots: [lot('DIC-410'), lot('DIC-413'), lot('DIC-087')], retained: 'DIC synthetic extra field' },
      { id: IDs.dalco, version: 8, active: true, type: 'franchisee', parentRef: IDs.scope, lots: [lot('DAL-414'), lot('DAL-415')], retained: 'Dalco synthetic extra field' },
      { id: IDs.w, version: 2, active: true, type: 'franchisee', parentRef: IDs.scope, lots: [lot('WAS-061')], retained: 'W synthetic extra field' },
      { id: 'fixture:OTHER', version: 0, active: true, type: 'franchisee', parentRef: IDs.scope, lots: [lot('OTHER-001')] },
      { id: 'fixture:INDEPENDENT', version: 0, active: true, type: 'independent', parentRef: null, lots: [lot('IND-001')] },
      { id: 'fixture:TEST-OUTSIDE', version: 0, active: true, type: 'franchisee', parentRef: 'fixture:OTHER-TENANT', lots: [lot('DIC-087')] },
    ],
    collectionCatalog: ['synthetic-company-references', 'synthetic-historical-records'],
    records: [{ companyId: IDs.w, status: 'historical', kind: 'synthetic-history', id: 'fixture:history-one' }],
    journal: [],
  };
}
export function makeRequest(state, operation = 'transfer', lotCode = 'DIC-410', operationId = 'synthetic-op-410') {
  const common = { schema: 'r55-operation/v1', operation, operationId, expectedState: stateDigest(state) };
  if (operation === 'transfer') return { ...common, lot: lotCode, ...ALLOWLIST[lotCode] };
  if (operation === 'delist') return { ...common, source: IDs.w };
  return { ...common, inverseOf: lotCode };
}
export function makeIssuers() {
  const pairs = Object.fromEntries(['owner', 'scope', 'visibility', 'inventory', 'ws3'].map(role => [role, generateKeyPairSync('ed25519')]));
  const trust = Object.fromEntries(Object.entries(pairs).map(([role, pair]) => [role, { keyId: `synthetic-${role}-key-v1`, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }) }]));
  return { trust, pairs };
}
export function signClaims(role, claims, issuers, now = CLOCK) {
  const body = { schema: 'r55-attestation/v1', role, keyId: issuers.trust[role].keyId, issuedAt: now, expiresAt: now + 10 * 60 * 1000, claims: { version: 1, ...claims } };
  return { ...body, signature: sign(null, signedBytes(body), issuers.pairs[role].privateKey).toString('base64') };
}
export function makeGates(state, request, issuers, now = CLOCK) {
  const { binding, plan } = attestationBinding(state, request);
  const destination = request.operation === 'inverse' && plan.previous.operation === 'transfer' ? plan.previous.source : IDs.dalco;
  const channels = ['native', 'wms-survey123'];
  const cases = (plan.lotCode ? [plan.lotCode] : ['WAS-061']).flatMap(lot => channels.flatMap(channel => ['payt', 'monthly'].flatMap(mode => ['residential', 'commercial'].map(customerClass => ({
    lot, channel, mode, customerClass, destination, routeInputDigest: digest(plan.after.companies.flatMap(item => item.lots).find(item => item.code === lot).routes),
    effective: 'future-only', resolvedOperator: destination, treatment: 'destination-verified', proofDigest: digest({ synthetic: true, lot, channel, mode, customerClass, destination }),
  })))));
  const w = state.companies.find(item => item.id === IDs.w);
  const wRecords = state.records.filter(record => record.companyId === IDs.w);
  const claims = {
    owner: { binding, authority: 'owner', operationId: request.operationId, decision: 'GO', prospectiveOnly: 'existing-unpaid-queued-settled-unchanged', legacyResidential: request.legacyResidential ?? null },
    scope: { binding, before: plan.beforeScope, after: plan.afterScope, queryRevision: 'deployed-string-parent/v1', independentCount: 0 },
    visibility: { binding, role: 'ordinary-company-user', company: IDs.dalco, readerRevision: 'synthetic-reader/v1', before: plan.ordinaryBefore, after: plan.ordinaryAfter, evidenceDigest: digest('synthetic-ordinary-reader-evidence') },
    inventory: { binding, catalog: digest(state.collectionCatalog), records: digest(state.records), catalogRevision: 'synthetic-catalog/v1', writerInventoryRevision: 'synthetic-writers/v1', disposition: 'retain-identities-history-no-cascade', readability: 'historical-company-addressable-when-inactive', wLotCount: w.lots.length, wRecordCount: wRecords.length, wUnresolvedCount: wRecords.filter(record => record.status !== 'historical').length, evidenceDigest: digest('synthetic-inventory-evidence') },
    ws3: { binding, schema: 'ws3-prospective-route-proof/v1', verificationRevision: 'synthetic-ws3/v1', routingCodeRevision: 'synthetic-code-only', evidenceDigest: digest('synthetic-ws3-evidence'), destination, prospectiveState: plan.afterDigest, historicalTreatment: 'unchanged', channels, cases,
      ...(request.operation === 'inverse' && plan.previous.operation === 'transfer' ? { inverseDestination: destination, inverseTreatment: 'restore-original-private-routes-prospective-only', inversePrivateLotDigest: plan.previous.privateLotDigest } : {}) },
  };
  return Object.entries(claims).map(([role, value]) => signClaims(role, value, issuers, now));
}
// Fixture preparation is guarded simulation only; never external IO or a production invocation.
export async function preparedFixture(name = 'baseline') {
  const names = ['baseline', 'after-410', 'after-413', 'after-061', 'after-delist'];
  if (!names.includes(name)) throw new Error('UNKNOWN_SYNTHETIC_FIXTURE');
  const issuers = makeIssuers();
  const store = new OfflineMemoryStore(makeFixture());
  const { runOperation } = await import('./core.mjs');
  const count = names.indexOf(name);
  for (let index = 0; index < count; index++) {
    const state = store.snapshot();
    const code = ['DIC-410', 'DIC-413', 'WAS-061'][index];
    const request = index < 3 ? makeRequest(state, 'transfer', code, `synthetic-prepare-${index}`) : makeRequest(state, 'delist', null, 'synthetic-prepare-3');
    await runOperation(store, request, { trust: issuers.trust, attestations: makeGates(state, request, issuers), now: CLOCK, commit: true });
  }
  return { store, issuers };
}
