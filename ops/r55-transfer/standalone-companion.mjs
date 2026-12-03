// PORTABLE SYNTHETIC COMPANION ONLY. No DB, IO, URI, environment, network or production adapter.
import { verify } from 'node:crypto';
import { digest, GuardError, IDs, runOperation, signedBytes, stateDigest } from './core.mjs';
import { OfflineMemoryStore } from './memory-store.mjs';

const need = (condition, code) => { if (!condition) throw new GuardError(code); };
const copy = value => structuredClone(value);
const CAPABILITY = Symbol('private synthetic executor capability');
export const NATIVE_CLIENTS = Object.freeze(['fs-mobile', 'mottainai-survey-mobile']);
export const CHANNELS = Object.freeze([...NATIVE_CLIENTS, 'wms-survey123']);
export const WRITERS = Object.freeze(['company-editor', 'membership-api', 'admin-import', 'direct-writer', 'worker', 'transfer-companion']);
export const ACTIONS = Object.freeze(['pickup-create', 'webhook-invoice', 'deferred-bill', 'checkout', 'queued-worker']);
const company = (state, id) => state.companies.find(item => item.id === id);
const physicalOwners = (state, code) => state.companies.filter(item => item.lots.some(lot => lot.code === code)).map(item => item.id);
const fullDigest = state => digest(state);

function signedClaim(envelope, role, trust, now) {
  need(envelope && envelope.role === role, 'COMPANION_ATTESTATION_REQUIRED');
  const { signature, ...body } = envelope;
  need(body.schema === 'r55-attestation/v1' && body.claims?.version === 1 && body.keyId === trust?.[role]?.keyId, 'COMPANION_ATTESTATION_KEY');
  need(typeof signature === 'string' && verify(null, signedBytes(body), trust[role].publicKey, Buffer.from(signature, 'base64')), 'COMPANION_SIGNATURE');
  need(Number.isSafeInteger(now) && Number.isSafeInteger(body.issuedAt) && Number.isSafeInteger(body.expiresAt) && body.issuedAt <= now && body.expiresAt > now && now - body.issuedAt <= 900000 && body.expiresAt - body.issuedAt <= 900000, 'COMPANION_ATTESTATION_EXPIRED');
  return body.claims;
}
// Renewal can change issuedAt/signatures, never the authorized claims or intended operation.
export const operationBinding = (before, request, attestations) => digest({ before: fullDigest(before), request, gates: digest(attestations.map(({ role, keyId, claims }) => ({ role, keyId, claims }))) });

// Independent oracle reuse: the existing transactional core validates signed scope/owner/WS3,
// ordinary visibility, inventory, exact order and conditional inverse against a DETACHED copy.
// Its transaction does NOT perform any of this companion's business-state writes.
async function validateOracle(before, request, proof, trust, now) {
  const oracle = new OfflineMemoryStore(before);
  await runOperation(oracle, request, { attestations: proof.core, trust, now, commit: true });
  return oracle.snapshot();
}
function verifyExtra(before, request, after, proof, trust, now, boundary, epoch) {
  const binding = operationBinding(before, request, proof.core);
  const roles = ['owner', 'scope', 'visibility', 'inventory', 'ws3', 'fence'];
  need(roles.every(role => trust?.[role]?.publicKey) && new Set(roles.map(role => String(trust[role].publicKey))).size === roles.length, 'COMPANION_INDEPENDENT_FENCE_REQUIRED');
  const fence = signedClaim(proof.fence, 'fence', trust, now);
  need(fence.binding === binding && fence.operationId === request.operationId && fence.epoch === epoch && fence.boundaryRevision === boundary.revision, 'FENCE_BINDING_OR_DRIFT');
  need(fence.boundary === 'snapshot-fixture-only' && fence.enforcement === 'all-writers-all-channels-denied' && fence.manifest === digest({ writers: WRITERS, channels: CHANNELS, actions: ACTIONS }), 'COMPLETE_FENCE_PROOF_REQUIRED');
  need(fence.denialEvidence === digest({ revision: boundary.revision, manifest: fence.manifest, result: 'fixture-probes-denied' }), 'FENCE_DENIAL_EVIDENCE_REQUIRED');
  need(boundary.enforcementEnabled && digest(boundary.writers) === digest(WRITERS) && digest(boundary.channels) === digest(CHANNELS) && digest(boundary.actions) === digest(ACTIONS), 'FIXTURE_FENCE_INCOMPLETE');
  need(boundary.leaseUntil > now, 'FENCE_LEASE_EXPIRED');
  const ws3 = signedClaim(proof.clients, 'ws3', trust, now);
  need(ws3.binding === binding && ws3.schema === 'r55-both-native-clients/v1' && digest(ws3.channels) === digest(CHANNELS) && ws3.afterState === stateDigest(after), 'BOTH_NATIVE_CLIENT_PROOFS_REQUIRED');
  const receipt = after.journal.at(-1);
  const code = receipt.lot ?? 'WAS-061';
  const lot = after.companies.flatMap(item => item.lots).find(item => item.code === code);
  const destination = receipt.lot ? receipt.target : IDs.dalco;
  const expected = CHANNELS.flatMap(channel => ['payt', 'monthly'].flatMap(mode => ['residential', 'commercial'].map(customerClass => ({ channel, mode, customerClass }))));
  need(Array.isArray(ws3.cases) && ws3.cases.length === expected.length, 'NATIVE_CASE_COVERAGE');
  for (const item of expected) {
    const cases = ws3.cases.filter(entry => Object.keys(item).every(key => entry[key] === item[key]));
    need(cases.length === 1, 'NATIVE_CASE_COVERAGE');
    const entry = cases[0];
    need(entry.lot === code && entry.destination === destination && entry.resolvedOperator === destination && entry.routeInputDigest === digest(lot.routes) && entry.effective === 'future-only' && entry.evidenceDigest === digest({ fixtureOnly: true, ...item, code, destination, routes: digest(lot.routes) }), 'NATIVE_ROUTE_OR_DESTINATION_PROOF');
  }
  const release = signedClaim(proof.release, 'owner', trust, now);
  need(release.binding === binding && release.action === 'release-synthetic-fence-after-verification' && release.epoch === epoch && release.afterState === fullDigest(after), 'SEPARATE_RELEASE_AUTHORIZATION_REQUIRED');
}

function buildLegs(before, after) {
  const receipt = after.journal.at(-1);
  const stages = [copy(before)];
  const legs = [];
  const add = (kind, id, mutate) => {
    const state = copy(stages.at(-1));
    const expected = id ? digest(company(state, id)) : digest(state.journal);
    if (id) { mutate(company(state, id)); company(state, id).version += 1; }
    else state.journal.push(copy(receipt));
    legs.push({ kind, companyId: id, before: expected, after: id ? digest(company(state, id)) : digest(state.journal), beforeState: fullDigest(stages.at(-1)), afterState: fullDigest(state) });
    stages.push(state);
  };
  if (receipt.lot) {
    const lot = copy(company(before, receipt.source).lots.find(item => item.code === receipt.lot));
    add('remove', receipt.source, item => { const index = item.lots.findIndex(value => value.code === receipt.lot); need(index >= 0, 'SOURCE_CHANGED'); item.lots.splice(index, 1); });
    const targetAfter = company(after, receipt.target);
    const insertion = targetAfter.lots.findIndex(item => item.code === receipt.lot);
    add('add', receipt.target, item => { need(!item.lots.some(value => value.code === receipt.lot), 'DUPLICATE_MEMBERSHIP'); item.lots.splice(insertion, 0, lot); });
  } else add('active', IDs.w, item => { item.active = company(after, IDs.w).active; });
  add('receipt', null);
  need(fullDigest(stages.at(-1)) === fullDigest(after), 'COMPANION_PLAN_MISMATCH');
  return { legs, stages };
}

/** Each method below models ONE durable record write, never a multi-document transaction.
 * snapshot()/restart() is the persistence contract: snapshots survive process recreation.
 * This is NOT fsync, a database, an OS security boundary or production fencing evidence.
 */
export class SnapshotStandaloneStore {
  #db;
  constructor(snapshot) {
    need(snapshot?.schema === 'r55-standalone-snapshot/v1' && snapshot.state?.environment === 'r55-synthetic-only', 'SYNTHETIC_SNAPSHOT_ONLY');
    this.#db = copy(snapshot);
  }
  static fixture(state, now) {
    need(state?.environment === 'r55-synthetic-only' && Number.isSafeInteger(now), 'SYNTHETIC_ONLY');
    return new SnapshotStandaloneStore({ schema: 'r55-standalone-snapshot/v1', state, guard: { epoch: 0, suspended: false, operation: null }, completed: [], boundary: { revision: 'synthetic-boundary/v1', enforcementEnabled: true, leaseUntil: now + 600000, writers: [...WRITERS], channels: [...CHANNELS], actions: [...ACTIONS] } });
  }
  snapshot() { return copy(this.#db); }
  state() { return copy(this.#db.state); }
  operation() { return copy(this.#db.guard.operation); }
  admission() { return { epoch: this.#db.guard.epoch + 1, boundary: copy(this.#db.boundary) }; }
  // Deliberately named fixture-only fault injection, not a route or production adapter.
  fixtureBoundaryDrift(patch) { Object.assign(this.#db.boundary, copy(patch)); }
  fixtureCorruptState(mutate) { mutate(this.#db.state); }
  #cap(cap) { need(cap === CAPABILITY, 'NONCOOPERATING_WRITER_DENIED'); }
  #held(cap, operationId, epoch, now) {
    this.#cap(cap);
    need(this.#db.guard.suspended && this.#db.guard.epoch === epoch && this.#db.guard.operation?.request.operationId === operationId, 'STALE_FENCE_HOLDER');
    need(this.#db.boundary.enforcementEnabled && this.#db.boundary.leaseUntil > now, 'FENCE_LEASE_OR_ENFORCEMENT_LOST');
  }
  prepare(cap, operation, expectedBefore, expectedEpoch) {
    this.#cap(cap);
    need(!this.#db.guard.suspended && (!this.#db.guard.operation || this.#db.guard.operation.status === 'released'), 'ONE_OPERATION_AT_A_TIME');
    need(fullDigest(this.#db.state) === expectedBefore && this.#db.guard.epoch + 1 === expectedEpoch, 'PREPARE_CAS_CONFLICT');
    need(!this.#db.completed.some(item => item.request.operationId === operation.request.operationId) && this.#db.guard.operation?.request.operationId !== operation.request.operationId && !this.#db.state.journal.some(item => item.operationId === operation.request.operationId), 'IDEMPOTENCY_KEY_REUSED');
    if (this.#db.guard.operation) this.#db.completed.push(copy(this.#db.guard.operation));
    // One synthetic per-lot guard record: durable fence + operation intent together.
    this.#db.guard = { epoch: expectedEpoch, suspended: true, operation: copy(operation) };
  }
  intent(cap, id, epoch, index, now) {
    this.#held(cap, id, epoch, now);
    const op = this.#db.guard.operation;
    need(op.acks.length === index && !op.intent, 'INTENT_ORDER');
    need(fullDigest(this.#db.state) === op.legs[index].beforeState, 'FRESH_LEG_STATE_CONFLICT');
    op.intent = { index, ...copy(op.legs[index]) }; // Durable BEFORE the independent business write.
  }
  casLeg(cap, id, epoch, index, now) {
    this.#held(cap, id, epoch, now);
    const op = this.#db.guard.operation;
    const leg = op.legs[index];
    need(op.intent?.index === index && op.acks.length === index, 'INTENT_REQUIRED');
    need(fullDigest(this.#db.state) === leg.beforeState, 'FRESH_LEG_STATE_CONFLICT');
    // Read each affected document afresh at its own CAS; no reused source/target snapshot save.
    if (leg.companyId) {
      const current = company(this.#db.state, leg.companyId);
      need(digest(current) === leg.before, 'FRESH_COMPANY_CAS_CONFLICT');
      const receipt = op.after.journal.at(-1);
      if (leg.kind === 'remove') {
        const index = current.lots.findIndex(item => item.code === receipt.lot);
        need(index >= 0, 'SOURCE_CHANGED'); current.lots.splice(index, 1);
      } else if (leg.kind === 'add') {
        need(!current.lots.some(item => item.code === receipt.lot), 'DUPLICATE_MEMBERSHIP');
        const original = company(op.before, receipt.source).lots.find(item => item.code === receipt.lot);
        const insertion = company(op.after, receipt.target).lots.findIndex(item => item.code === receipt.lot);
        current.lots.splice(insertion, 0, copy(original));
      } else current.active = company(op.after, IDs.w).active;
      current.version += 1;
      need(digest(current) === leg.after, 'LEG_POSTCONDITION');
    } else {
      need(digest(this.#db.state.journal) === leg.before, 'JOURNAL_CAS_CONFLICT');
      this.#db.state.journal.push(copy(op.after.journal.at(-1)));
    }
  }
  acknowledge(cap, id, epoch, index, now) {
    this.#held(cap, id, epoch, now);
    const op = this.#db.guard.operation;
    need(op.intent?.index === index && op.acks.length === index && fullDigest(this.#db.state) === op.legs[index].afterState, 'ACK_POSTCONDITION');
    op.acks.push({ index, observed: op.legs[index].afterState }); op.intent = null;
  }
  verified(cap, id, epoch, now) {
    this.#held(cap, id, epoch, now);
    const op = this.#db.guard.operation;
    need(!op.intent && op.acks.length === op.legs.length && fullDigest(this.#db.state) === fullDigest(op.after), 'VERIFY_POSTCONDITION');
    op.status = 'verified';
  }
  release(cap, id, epoch, now) {
    this.#held(cap, id, epoch, now);
    const op = this.#db.guard.operation;
    need(op.status === 'verified' && fullDigest(this.#db.state) === fullDigest(op.after), 'RELEASE_POSTCONDITION');
    op.status = 'released'; this.#db.guard.suspended = false;
  }
  // The admitted fixture has no writable raw collection handle. Unknown/unregistered writers
  // are denied even when idle; known writers cannot bypass the suspended global write gate.
  writeCompany(writer, id, mutate) {
    need(WRITERS.includes(writer), 'NONCOOPERATING_WRITER_DENIED');
    need(!this.#db.guard.suspended, 'ALL_WRITERS_FENCED');
    mutate(company(this.#db.state, id));
  }
  insertCompany(writer, value) {
    need(WRITERS.includes(writer), 'NONCOOPERATING_WRITER_DENIED');
    need(!this.#db.guard.suspended, 'ALL_WRITERS_FENCED');
    this.#db.state.companies.push(copy(value));
  }
  action(channel, action, lot) {
    need(CHANNELS.includes(channel) && ACTIONS.includes(action), 'UNKNOWN_CHANNEL_OR_ACTION_DENIED');
    const op = this.#db.guard.operation;
    need(!this.#db.guard.suspended || lot !== (op?.after.journal.at(-1).lot ?? 'WAS-061'), 'ALL_CHANNELS_FENCED');
    const owners = physicalOwners(this.#db.state, lot);
    need(owners.length === 1, 'EFFECTIVE_OWNER_NOT_UNIQUE');
    return { owner: owners[0], simulatedOnly: true }; // No invoice, provider, money or pickup creation.
  }
  ordinaryDalcoView() {
    const blocked = this.#db.guard.suspended ? (this.#db.guard.operation?.after.journal.at(-1).lot ?? 'WAS-061') : null;
    return company(this.#db.state, IDs.dalco).lots.filter(lot => lot.code !== blocked).map(lot => lot.code);
  }
}

async function checkHeld(store, op, proof, trust, now) {
  const snap = store.snapshot();
  need(snap.guard.suspended && snap.guard.epoch === op.epoch && snap.guard.operation?.request.operationId === op.request.operationId, 'STALE_FENCE_HOLDER');
  const after = await validateOracle(op.before, op.request, proof, trust, now);
  // Revalidation uses the fresh clock. Preserve immutable admission receipt metadata;
  // all business fields and all original receipt conditions must still match exactly.
  const receipt = after.journal.at(-1);
  receipt.recordedAt = op.after.journal.at(-1).recordedAt;
  receipt.gateDigest = op.after.journal.at(-1).gateDigest;
  need(fullDigest(after) === fullDigest(op.after), 'GATE_PLAN_DRIFT');
  verifyExtra(op.before, op.request, after, proof, trust, now, snap.boundary, op.epoch);
}
function classify(state, op, index) {
  const leg = op.legs[index];
  if (fullDigest(state) === leg.beforeState) return 'not-applied';
  if (fullDigest(state) === leg.afterState && op.intent?.index === index) return 'applied-unacknowledged';
  const code = op.after.journal.at(-1).lot;
  if (code && physicalOwners(state, code).length > 1) throw new GuardError('RECOVERY_DUPLICATE_STOP');
  if (code && physicalOwners(state, code).length === 0) throw new GuardError('RECOVERY_FOREIGN_ORPHAN_STOP');
  throw new GuardError('RECOVERY_FOREIGN_STATE_STOP');
}

/** Exactly one requested operation. Recovery only reconciles known, exact per-leg states.
 * A hook can emulate power loss before/after every durable primitive. No rollback exists.
 * Missing/stale/revoked external gates always leave the lot held unavailable.
 */
export async function runStandalone(store, request, { proof, trust, now, checkpoint = () => {} } = {}) {
  need(store instanceof SnapshotStandaloneStore, 'SYNTHETIC_STANDALONE_STORE_ONLY');
  need(Number.isSafeInteger(now), 'EXPLICIT_CLOCK_REQUIRED');
  const hit = async name => checkpoint(name);
  let op = store.operation();
  if (op && op.request.operationId === request.operationId) {
    need(digest(op.request) === digest(request), 'IDEMPOTENCY_KEY_REUSED');
    if (op.status === 'released') {
      need(fullDigest(store.state()) === fullDigest(op.after), 'REPLAY_STATE_CHANGED');
      return { operationId: request.operationId, status: 'already-applied', syntheticOnly: true };
    }
  } else {
    need(!store.snapshot().guard.suspended, 'ONE_OPERATION_AT_A_TIME');
    const before = store.state();
    const { epoch, boundary } = store.admission();
    const after = await validateOracle(before, request, proof, trust, now);
    verifyExtra(before, request, after, proof, trust, now, boundary, epoch);
    const { legs, stages } = buildLegs(before, after);
    op = { schema: 'r55-standalone-intent/v1', request: copy(request), before, after, epoch, legs, stages, status: 'prepared', intent: null, acks: [] };
    await hit('prepare:before');
    await validateOracle(before, request, proof, trust, now);
    verifyExtra(before, request, after, proof, trust, now, store.snapshot().boundary, epoch);
    store.prepare(CAPABILITY, op, fullDigest(before), epoch);
    await hit('prepare:after');
  }
  // Never trust a remembered cursor after restart: inspect durable intent and fresh state.
  op = store.operation();
  while (op.acks.length < op.legs.length) {
    const index = op.acks.length;
    await checkHeld(store, op, proof, trust, now);
    const observed = classify(store.state(), op, index);
    if (!op.intent) {
      await hit(`intent-${index}:before`);
      await checkHeld(store, op, proof, trust, now);
      store.intent(CAPABILITY, request.operationId, op.epoch, index, now);
      await hit(`intent-${index}:after`);
      op = store.operation();
    }
    if (observed === 'not-applied') {
      await hit(`leg-${index}:before`);
      await checkHeld(store, op, proof, trust, now);
      store.casLeg(CAPABILITY, request.operationId, op.epoch, index, now);
      await hit(`leg-${index}:after`); // Lost acknowledgement: durable state may already be changed.
    }
    await hit(`ack-${index}:before`);
    await checkHeld(store, op, proof, trust, now);
    store.acknowledge(CAPABILITY, request.operationId, op.epoch, index, now);
    await hit(`ack-${index}:after`);
    op = store.operation();
  }
  await checkHeld(store, op, proof, trust, now);
  await hit('verify:before');
  await checkHeld(store, op, proof, trust, now);
  store.verified(CAPABILITY, request.operationId, op.epoch, now);
  await hit('verify:after');
  await hit('release:before');
  await checkHeld(store, op, proof, trust, now);
  store.release(CAPABILITY, request.operationId, op.epoch, now);
  await hit('release:after');
  return { operationId: request.operationId, status: 'synthetic-standalone-applied', syntheticOnly: true, independentLegs: op.legs.length, fenceEpoch: op.epoch };
}
