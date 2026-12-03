import { createHash, verify } from 'node:crypto';

export class GuardError extends Error {
  constructor(code) { super(code); this.name = 'GuardError'; this.code = code; }
}
const demand = (condition, code) => { if (!condition) throw new GuardError(code); };
const canonical = value => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
};
export const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
export const signedBytes = value => Buffer.from(JSON.stringify(canonical(value)));

// These are stable OFFLINE ALIASES, not production IDs. There is deliberately no production binder.
export const IDs = Object.freeze({ dic: 'fixture:DIC', dalco: 'fixture:DALCO', w: 'fixture:W', scope: 'fixture:MOTTAINAI' });
export const ALLOWLIST = Object.freeze({
  'DIC-410': Object.freeze({ source: IDs.dic, target: IDs.dalco }),
  'DIC-413': Object.freeze({ source: IDs.dic, target: IDs.dalco }),
  'WAS-061': Object.freeze({ source: IDs.w, target: IDs.dalco }),
});
const MAX_AGE = 15 * 60 * 1000;
const clone = value => structuredClone(value);
const company = (state, id) => {
  const found = state.companies.filter(item => item.id === id);
  demand(found.length === 1, 'COMPANY_ID_NOT_UNIQUE');
  return found[0];
};
export const stateDigest = state => digest({ environment: state.environment, companies: state.companies, records: state.records, collectionCatalog: state.collectionCatalog });
const inverseConditions = state => digest({ environment: state.environment, companies: state.companies.map(({ version, ...rest }) => rest), records: state.records, collectionCatalog: state.collectionCatalog });
const members = (state, code) => state.companies.flatMap(item => item.lots.filter(lot => lot.code === code).map(lot => ({ owner: item.id, lot })));
const unrelated = (state, code, participants) => digest(state.companies.map(item => {
  if (!participants.includes(item.id)) return item;
  const { version, lots, active, ...rest } = item;
  // Include active separately in transfer validation; version necessarily changes.
  return { ...rest, active, lots: lots.filter(lot => lot.code !== code) };
}));
export function scopeView(state) {
  // Mirrors the deployed primary string-parent predicate. Never coerce ObjectId to string.
  return state.companies.filter(item => item.active && item.type === 'franchisee' && item.parentRef === IDs.scope)
    .flatMap(item => item.lots.map(lot => ({ owner: item.id, code: lot.code })))
    .sort((a, b) => `${a.owner}/${a.code}`.localeCompare(`${b.owner}/${b.code}`));
}
const ordinaryView = (state, id) => company(state, id).lots.map(lot => ({ code: lot.code, active: lot.active !== false })).sort((a, b) => a.code.localeCompare(b.code));
function validateState(state) {
  demand(state?.environment === 'r55-synthetic-only', 'SYNTHETIC_ONLY');
  demand(Array.isArray(state.companies) && Array.isArray(state.records) && Array.isArray(state.journal) && Array.isArray(state.collectionCatalog), 'STATE_SCHEMA');
  demand(new Set(state.companies.map(item => item.id)).size === state.companies.length, 'DUPLICATE_COMPANY');
  demand(new Set(state.journal.map(item => item.operationId)).size === state.journal.length && state.journal.every(item => item.schema === 'r55-private-journal/v1'), 'JOURNAL_INTEGRITY');
  for (const item of state.companies) {
    demand(Number.isSafeInteger(item.version) && item.version >= 0 && Array.isArray(item.lots), 'VERSION_REQUIRED');
    demand(new Set(item.lots.map(lot => lot.code)).size === item.lots.length, 'DUPLICATE_MEMBERSHIP');
  }
  for (const code of Object.keys(ALLOWLIST)) demand(members(state, code).length === 1, 'UNIQUE_MEMBERSHIP_REQUIRED');
  for (const record of state.records) demand(state.companies.some(item => item.id === record.companyId), 'ORPHANED_RECORD');
  const scope = scopeView(state);
  demand(new Set(scope.map(item => item.code)).size === scope.length, 'DUPLICATE_SCOPE');
}
function validateRequest(request) {
  demand(request && typeof request === 'object' && !Array.isArray(request), 'REQUEST_SCHEMA');
  const allowed = new Set(['schema', 'operation', 'operationId', 'expectedState', 'lot', 'source', 'target', 'inverseOf', 'legacyResidential']);
  demand(Object.keys(request).every(key => allowed.has(key)), 'UNKNOWN_REQUEST_FIELD');
  demand(request.schema === 'r55-operation/v1', 'REQUEST_SCHEMA');
  demand(['transfer', 'delist', 'inverse'].includes(request.operation), 'EXACTLY_ONE_OPERATION');
  demand(typeof request.operationId === 'string' && /^[a-z0-9-]{8,80}$/.test(request.operationId), 'OPERATION_ID_REQUIRED');
  demand(typeof request.expectedState === 'string' && /^[a-f0-9]{64}$/.test(request.expectedState), 'STATE_DIGEST_REQUIRED');
  if (request.operation === 'transfer') {
    demand(typeof request.lot === 'string' && Object.hasOwn(ALLOWLIST, request.lot), 'EXACT_ALLOWLIST_REQUIRED');
    const rule = ALLOWLIST[request.lot];
    demand(rule && request.source === rule.source && request.target === rule.target && !request.inverseOf, 'EXACT_ALLOWLIST_REQUIRED');
  } else if (request.operation === 'delist') {
    demand(request.source === IDs.w && !request.lot && !request.target && !request.inverseOf && !request.legacyResidential, 'DELIST_SCOPE');
  } else {
    demand(typeof request.inverseOf === 'string' && !request.lot && !request.source && !request.target && !request.legacyResidential, 'INVERSE_SCOPE');
  }
  if (request.legacyResidential) {
    const legacy = request.legacyResidential;
    demand(typeof legacy === 'object' && typeof legacy.policyRevision === 'string' && legacy.policyRevision.length > 0 && typeof legacy.treatmentDigest === 'string' && /^[a-f0-9]{64}$/.test(legacy.treatmentDigest) && Number.isSafeInteger(legacy.prospectiveUntil), 'EXPLICIT_LEGACY_TREATMENT_REQUIRED');
  }
}
function move(state, code, sourceId, targetId, targetIndex) {
  const source = company(state, sourceId);
  const target = company(state, targetId);
  const index = source.lots.findIndex(lot => lot.code === code);
  demand(index >= 0 && !target.lots.some(lot => lot.code === code), 'MEMBERSHIP_CHANGED');
  const [lot] = source.lots.splice(index, 1);
  // Preserve the complete private lot object, including canonical code, route metadata and history.
  target.lots.splice(targetIndex ?? target.lots.length, 0, lot);
  source.version += 1;
  target.version += 1;
}
function previewInternal(state, request) {
  validateRequest(request);
  validateState(state);
  demand(stateDigest(state) === request.expectedState, 'STALE_STATE');
  const after = clone(state);
  let participants;
  let lotCode;
  let previous;
  if (request.operation === 'transfer') {
    const source = company(state, request.source);
    const target = company(state, request.target);
    demand(source.active && target.active && source.type === 'franchisee' && target.type === 'franchisee', 'ACTIVE_FRANCHISEES_REQUIRED');
    const parentMatches = ref => ref === IDs.scope || (ref?.type === 'ObjectId' && ref.value === IDs.scope);
    demand(parentMatches(source.parentRef) && target.parentRef === IDs.scope, 'SCOPE_BOUNDARY');
    const predecessor = request.lot === 'DIC-413' ? 'DIC-410' : request.lot === 'WAS-061' ? 'DIC-413' : null;
    if (predecessor) demand(members(state, predecessor)[0].owner === IDs.dalco && state.journal.some(entry => entry.operation === 'transfer' && entry.lot === predecessor && !state.journal.some(inverse => inverse.inverseOf === entry.operationId)), 'PREVIOUS_LOT_VERIFICATION_REQUIRED');
    demand(members(state, request.lot)[0].owner === request.source, 'SOURCE_CHANGED');
    const lot = members(state, request.lot)[0].lot;
    demand(lot.active !== false && typeof lot.routes === 'object' && lot.routes.payt && lot.routes.monthly, 'PRIVATE_ROUTE_METADATA_REQUIRED');
    participants = [request.source, request.target];
    lotCode = request.lot;
    move(after, lotCode, ...participants);
    demand(unrelated(state, lotCode, participants) === unrelated(after, lotCode, participants), 'UNRELATED_CHANGED');
  } else if (request.operation === 'delist') {
    const w = company(state, IDs.w);
    demand(w.active && w.lots.length === 0, 'W_NOT_CONFIRMED_EMPTY');
    demand(members(state, 'WAS-061')[0].owner === IDs.dalco, 'WAS061_NOT_AT_DALCO');
    demand(state.journal.some(entry => entry.operation === 'transfer' && entry.lot === 'WAS-061' && !state.journal.some(inverse => inverse.inverseOf === entry.operationId)), 'WAS061_COMMITTED_RECEIPT_REQUIRED');
    demand(!state.records.some(record => record.companyId === IDs.w && record.status !== 'historical'), 'W_PRIOR_RECORDS_UNRESOLVED');
    participants = [IDs.w];
    company(after, IDs.w).active = false;
    company(after, IDs.w).version += 1;
  } else {
    previous = state.journal.find(entry => entry.operationId === request.inverseOf);
    demand(previous && previous.operation !== 'inverse', 'INVERSE_RECEIPT_REQUIRED');
    demand(!state.journal.some(entry => entry.inverseOf === request.inverseOf), 'ALREADY_REVERSED');
    demand(inverseConditions(state) === previous.afterConditions, 'INVERSE_CONDITIONS_CHANGED');
    participants = previous.participants;
    lotCode = previous.lot;
    if (previous.operation === 'transfer') {
      demand(members(state, lotCode)[0].owner === previous.target, 'INVERSE_OWNER_CHANGED');
      demand(company(state, previous.source).active, 'INVERSE_SOURCE_INACTIVE');
      move(after, lotCode, previous.target, previous.source, previous.sourceIndex);
      demand(digest(members(after, lotCode)[0].lot) === previous.privateLotDigest, 'PRIVATE_LOT_CHANGED');
    } else {
      demand(company(state, IDs.w).active === false && company(state, IDs.w).lots.length === 0, 'INVERSE_DELIST_CHANGED');
      company(after, IDs.w).active = true;
      company(after, IDs.w).version += 1;
    }
  }
  validateState(after);
  demand(digest(after.records) === digest(state.records), 'HISTORY_CHANGED');
  const expectedScope = scopeView(state).filter(item => !(lotCode && participants.includes(item.owner) && item.code === lotCode));
  const actualScope = scopeView(after).filter(item => !(lotCode && participants.includes(item.owner) && item.code === lotCode));
  demand(digest(expectedScope) === digest(actualScope), 'UNRELATED_SCOPE_CHANGED');
  return {
    after, participants, lotCode, previous,
    beforeDigest: stateDigest(state), afterDigest: stateDigest(after),
    beforeScope: digest(scopeView(state)), afterScope: digest(scopeView(after)),
    ordinaryBefore: digest(ordinaryView(state, IDs.dalco)), ordinaryAfter: digest(ordinaryView(after, IDs.dalco)),
  };
}
export function preview(state, request) {
  const plan = previewInternal(state, request);
  // Redacted receipt. Never emit lot payloads, route digests or identities from private records.
  return { operation: request.operation, lot: plan.lotCode ?? null, operationId: request.operationId, beforeState: plan.beforeDigest, afterState: plan.afterDigest, scopeBeforeCount: scopeView(state).length, scopeAfterCount: scopeView(plan.after).length, dryRun: true };
}
function attest(envelopes, role, trust, now, binding) {
  const candidates = envelopes.filter(item => item?.role === role);
  demand(candidates.length === 1, 'ATTESTATION_REQUIRED');
  const { signature, ...body } = candidates[0];
  demand(body.schema === 'r55-attestation/v1' && body.claims?.version === 1 && body.keyId === trust[role]?.keyId, 'ATTESTATION_VERSION_OR_KEY');
  demand(typeof signature === 'string' && verify(null, signedBytes(body), trust[role].publicKey, Buffer.from(signature, 'base64')), 'ATTESTATION_SIGNATURE');
  demand(Number.isSafeInteger(body.issuedAt) && Number.isSafeInteger(body.expiresAt) && body.issuedAt <= now && body.expiresAt > now && now - body.issuedAt <= MAX_AGE && body.expiresAt - body.issuedAt <= MAX_AGE, 'ATTESTATION_EXPIRED');
  demand(body.claims.binding === binding, 'ATTESTATION_BINDING');
  return body.claims;
}
function requireDigest(value, code) { demand(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), code); }
function verifyGates(state, request, plan, envelopes, trust, now) {
  demand(Array.isArray(envelopes), 'ATTESTATION_REQUIRED');
  const roles = ['owner', 'scope', 'visibility', 'inventory', 'ws3'];
  demand(envelopes.every(item => roles.includes(item?.role)), 'UNKNOWN_ATTESTOR');
  demand(roles.every(role => trust?.[role]?.publicKey) && new Set(roles.map(role => String(trust[role].publicKey))).size === roles.length, 'SEPARATE_TRUSTED_ISSUERS_REQUIRED');
  const binding = digest({ request, before: plan.beforeDigest, after: plan.afterDigest, journal: digest(state.journal) });
  const owner = attest(envelopes, 'owner', trust, now, binding);
  demand(owner.authority === 'owner' && owner.operationId === request.operationId && owner.decision === 'GO' && owner.prospectiveOnly === 'existing-unpaid-queued-settled-unchanged', 'OWNER_GO_REQUIRED');
  demand(digest(owner.legacyResidential ?? null) === digest(request.legacyResidential ?? null), 'LEGACY_OWNER_GATE');
  const scope = attest(envelopes, 'scope', trust, now, binding);
  demand(scope.before === plan.beforeScope && scope.after === plan.afterScope && scope.queryRevision === 'deployed-string-parent/v1' && scope.independentCount === 0, 'SCOPE_PROOF');
  const visibility = attest(envelopes, 'visibility', trust, now, binding);
  demand(visibility.role === 'ordinary-company-user' && visibility.company === IDs.dalco && visibility.readerRevision && visibility.before === plan.ordinaryBefore && visibility.after === plan.ordinaryAfter, 'ORDINARY_DALCO_VISIBILITY_PROOF');
  requireDigest(visibility.evidenceDigest, 'VISIBILITY_EVIDENCE_REQUIRED');
  const inventory = attest(envelopes, 'inventory', trust, now, binding);
  demand(inventory.catalog === digest(state.collectionCatalog) && inventory.records === digest(state.records) && inventory.disposition === 'retain-identities-history-no-cascade' && inventory.readability === 'historical-company-addressable-when-inactive', 'RECORD_INVENTORY_PROOF');
  demand(typeof inventory.catalogRevision === 'string' && inventory.catalogRevision.length > 0 && typeof inventory.writerInventoryRevision === 'string' && inventory.writerInventoryRevision.length > 0, 'INVENTORY_PROVENANCE_REQUIRED');
  const wRecords = state.records.filter(record => record.companyId === IDs.w);
  demand(inventory.wLotCount === company(state, IDs.w).lots.length && inventory.wRecordCount === wRecords.length && inventory.wUnresolvedCount === wRecords.filter(record => record.status !== 'historical').length, 'INVENTORY_COUNTS');
  requireDigest(inventory.evidenceDigest, 'INVENTORY_EVIDENCE_REQUIRED');
  const billing = attest(envelopes, 'ws3', trust, now, binding);
  demand(billing.schema === 'ws3-prospective-route-proof/v1' && typeof billing.verificationRevision === 'string' && billing.verificationRevision.length > 0 && typeof billing.routingCodeRevision === 'string' && billing.routingCodeRevision.length > 0, 'WS3_VERSIONED_PROOF');
  requireDigest(billing.evidenceDigest, 'WS3_EVIDENCE_REQUIRED');
  const destination = request.operation === 'inverse' && plan.previous.operation === 'transfer' ? plan.previous.source : IDs.dalco;
  demand(billing.destination === destination && billing.prospectiveState === plan.afterDigest && billing.historicalTreatment === 'unchanged', 'WS3_DESTINATION_PROOF');
  demand(Array.isArray(billing.channels) && billing.channels.length > 0 && new Set(billing.channels).size === billing.channels.length && billing.channels.every(channel => ['native', 'wms-survey123'].includes(channel)), 'ACTUAL_CHANNEL_PROOF_REQUIRED');
  demand(Array.isArray(billing.cases), 'WS3_CASES_REQUIRED');
  const verifyLots = plan.lotCode ? [plan.lotCode] : ['WAS-061'];
  const expectedCases = verifyLots.flatMap(lot => billing.channels.flatMap(channel => ['payt', 'monthly'].flatMap(mode => ['residential', 'commercial'].map(customerClass => ({ lot, channel, mode, customerClass })))));
  demand(billing.cases.length === expectedCases.length, 'WS3_CASE_COVERAGE');
  for (const expected of expectedCases) {
    const entries = billing.cases.filter(item => Object.keys(expected).every(key => item[key] === expected[key]));
    demand(entries.length === 1, 'WS3_CASE_COVERAGE');
    const entry = entries[0];
    const lot = members(plan.after, expected.lot)[0].lot;
    demand(entry.routeInputDigest === digest(lot.routes) && entry.destination === destination && entry.effective === 'future-only', 'WS3_LOT_ROUTE_BINDING');
    requireDigest(entry.proofDigest, 'WS3_CASE_EVIDENCE');
    if (entry.resolvedOperator !== destination) {
      const legacy = request.legacyResidential;
      demand(destination === IDs.dalco && entry.resolvedOperator === IDs.dic && expected.customerClass === 'residential' && legacy && legacy.prospectiveUntil > now && entry.treatment === 'explicit-unchanged-legacy-residential' && entry.treatmentDigest === legacy.treatmentDigest && entry.policyRevision === legacy.policyRevision, 'DIC_MONEY_REFUSED');
    } else demand(entry.treatment === 'destination-verified', 'WS3_TREATMENT');
  }
  // Undoing a transfer needs a fresh proof for the projected SOURCE, never a stale Dalco gate.
  if (request.operation === 'inverse' && plan.previous.operation === 'transfer') {
    demand(billing.inverseDestination === plan.previous.source && billing.inverseTreatment === 'restore-original-private-routes-prospective-only' && billing.inversePrivateLotDigest === plan.previous.privateLotDigest, 'INVERSE_BILLING_PROOF');
  }
}

/** No external adapter accepted. All operations are synthetic, even when commit=true. */
export async function runOperation(store, request, { attestations, trust, now, commit = false, hooks = {} } = {}) {
  demand(typeof commit === 'boolean' && Number.isSafeInteger(now), 'EXPLICIT_CLOCK_REQUIRED');
  demand(store?.constructor?.name === 'OfflineMemoryStore', 'OFFLINE_STORE_ONLY');
  validateRequest(request);
  return store.transaction({ commit }, async tx => {
    const before = tx.state;
    validateState(before);
    const replay = before.journal.find(entry => entry.operationId === request.operationId);
    if (replay) {
      demand(replay.requestDigest === digest(request), 'IDEMPOTENCY_KEY_REUSED');
      demand(stateDigest(before) === replay.afterState && !before.journal.some(entry => entry.inverseOf === replay.operationId), 'REPLAY_STATE_CHANGED');
      return { operationId: request.operationId, status: 'already-applied', dryRun: !commit };
    }
    const plan = previewInternal(before, request);
    verifyGates(before, request, plan, attestations, trust, now);
    const beforePrivate = clone(before);
    const fingerprints = Object.fromEntries(plan.participants.map(id => [id, digest(company(before, id))]));
    const effectiveCode = plan.lotCode;
    let source = request.source;
    let target = request.target;
    if (request.operation === 'inverse' && plan.previous.operation === 'transfer') {
      source = plan.previous.target;
      target = plan.previous.source;
    }
    if (effectiveCode) {
      const privateLot = clone(members(before, effectiveCode)[0].lot);
      tx.casCompany(source, fingerprints[source], item => { item.lots.splice(item.lots.findIndex(lot => lot.code === effectiveCode), 1); });
      await hooks.afterSource?.();
      const insertion = request.operation === 'inverse' ? plan.previous.sourceIndex : company(before, target).lots.length;
      tx.casCompany(target, fingerprints[target], item => { item.lots.splice(insertion, 0, privateLot); });
    } else {
      tx.casCompany(IDs.w, fingerprints[IDs.w], item => { item.active = request.operation === 'inverse'; });
    }
    demand(stateDigest(before) === plan.afterDigest, 'POST_STATE_MISMATCH');
    validateState(before);
    demand(digest(before.records) === digest(beforePrivate.records), 'RECORDS_CHANGED');
    await hooks.beforeJournal?.();
    before.journal.push({
      schema: 'r55-private-journal/v1', operationId: request.operationId, requestDigest: digest(request),
      operation: request.operation, lot: effectiveCode, source, target, inverseOf: request.inverseOf,
      participants: plan.participants, beforeState: plan.beforeDigest, afterState: plan.afterDigest,
      afterConditions: inverseConditions(before),
      sourceIndex: effectiveCode ? company(beforePrivate, source).lots.findIndex(lot => lot.code === effectiveCode) : null,
      beforeVersions: plan.participants.map(id => ({ id, version: company(beforePrivate, id).version, digest: fingerprints[id] })),
      afterVersions: plan.participants.map(id => ({ id, version: company(before, id).version, digest: digest(company(before, id)) })),
      privateLotDigest: effectiveCode ? digest(members(before, effectiveCode)[0].lot) : null,
      // Evidence stays in the private transaction journal. No URLs, provider identifiers or money policy.
      gateDigest: digest(attestations), recordedAt: now,
    });
    await hooks.afterJournal?.();
    return { operationId: request.operationId, operation: request.operation, lot: effectiveCode ?? null, status: commit ? 'synthetic-applied' : 'dry-run', dryRun: !commit, scopeBeforeCount: scopeView(beforePrivate).length, scopeAfterCount: scopeView(before).length };
  });
}

export function attestationBinding(state, request) {
  const plan = previewInternal(state, request);
  return { binding: digest({ request, before: plan.beforeDigest, after: plan.afterDigest, journal: digest(state.journal) }), plan };
}
