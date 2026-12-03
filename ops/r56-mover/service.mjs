import { hash, tenantEqual } from './mongo-store.mjs';
import { need } from './admission.mjs';
export const ORDER = Object.freeze(['DIC-410', 'DIC-413', 'WAS-061', 'delist-W']);
export const WIRE = Object.freeze({ version: 't64-pricing-v1', plans: ['res-2000', 'res-3000', 'com-240-6000', 'com-240-8000'] });
export class ProductionBoundaryBlocked {
  async verify() { throw new Error('PRODUCTION_BLOCKED_ALL_WRITERS_AND_DIRECT_DB_ISOLATION_UNPROVEN'); }
}

// verifyTrusted is an INTERNAL operator integration, never an HTTP input or boolean flag.
// Production defaults to unavailable; production adoption must replace boundary after independent review.
export class FencedMoveService {
  constructor(store, { boundary = new ProductionBoundaryBlocked(), verifyTrusted = async () => { throw new Error('TRUSTED_PROOFS_UNCONFIGURED'); } } = {}) {
    this.store = store; this.boundary = boundary; this.verifyTrusted = verifyTrusted;
  }
  async authorize(request, binding, proof) {
    need(request && typeof request.operationId === 'string' && /^[0-9a-f-]{36}$/i.test(request.operationId)
      && typeof request.tenantId === 'string' && Number.isSafeInteger(request.sequence), 'REQUEST_INVALID');
    need(['move', 'delist', 'inverse'].includes(request.kind), 'REQUEST_KIND');
    need(typeof request.source === 'string' && typeof request.target === 'string', 'EXACT_OPERATOR_BINDING_REQUIRED');
    await this.store.gate.assertClosed(binding);
    await this.boundary.verify({ binding, requestHash: hash(request), db: this.store.db });
    // Trusted verifier MUST authenticate operator + individual GO + routing + scope proof, tied to this request and epoch.
    const claims = await this.verifyTrusted({ proof, requestHash: hash(request), binding });
    need(claims?.requestHash === hash(request) && claims.epoch === binding.epoch
      && claims.maintenanceId === binding.maintenanceId && claims.expiresAt > Date.now()
      && claims.ownerAction === 'individual-GO' && typeof claims.operatorId === 'string'
      && claims.operatorId.length > 0 && claims.tenantId === request.tenantId, 'INDIVIDUAL_GO_OR_BINDING_INVALID');
    const expected = ['field-scheduler-mobile', 'survey-mobile'].flatMap(channel =>
      ['residential', 'commercial'].flatMap(customerType => ['payt', 'monthly'].map(mode => ({ channel, customerType, mode }))));
    need(Array.isArray(claims.routingCases) && claims.routingCases.length === expected.length, 'BOTH_CLIENT_CLASS_MODE_PROOFS_REQUIRED');
    for (const key of expected) {
      const cases = claims.routingCases.filter(item => Object.keys(key).every(k => item[k] === key[k]));
      need(cases.length === 1 && cases[0].operator === request.target && cases[0].lotCode === (request.lotCode ?? 'WAS-061')
        && cases[0].policyVersion === WIRE.version && typeof cases[0].evidenceDigest === 'string'
        && cases[0].evidenceDigest.length === 64, 'PROSPECTIVE_ROUTE_PROOF_INVALID');
    }
    const operators = claims.operatorBindings;
    need(operators && typeof operators.dic === 'string' && typeof operators.dalco === 'string'
      && typeof operators.w === 'string' && new Set(Object.values(operators)).size === 3, 'TRUSTED_OPERATOR_BINDINGS_REQUIRED');
    if (request.kind === 'move') need(request.target === operators.dalco
      && request.source === (request.lotCode === 'WAS-061' ? operators.w : operators.dic), 'OPERATOR_SCOPE_INVALID');
    if (request.kind === 'delist') need(request.source === operators.w && request.target === operators.dalco, 'DELIST_OPERATOR_INVALID');
    return claims;
  }
  async initialPlan(request) {
    const s = this.store;
    const source = await s.company(request.source); const target = await s.company(request.target);
    need(tenantEqual(source.parentCompanyId, request.tenantId) && tenantEqual(target.parentCompanyId, request.tenantId)
      && source.companyType === 'franchisee' && target.companyType === 'franchisee', 'TENANT_BINDING_MISMATCH');
    if (request.kind === 'move') {
      need(ORDER[request.sequence - 1] === request.lotCode && request.lotCode !== 'DIC-087'
        && source.active === true && target.active === true, 'TRANSFER_ORDER_OR_STATUS');
      const owners = await s.owners(request.tenantId, request.lotCode);
      need(owners.length === 1 && owners[0].companyId === request.source, 'OWNER_NOT_UNIQUE');
      const matches = source.operationalLots.filter(lot => lot.lotCode === request.lotCode);
      need(matches.length === 1, 'LOT_NOT_UNIQUE');
      const lot = matches[0];
      return { actions: [{ kind: 'remove', companyId: request.source, lotCode: request.lotCode, lotHash: hash(lot) },
        { kind: 'add', companyId: request.target, lotCode: request.lotCode, lot }], lotHash: hash(lot) };
    }
    if (request.kind === 'delist') {
      need(request.sequence === 4 && request.lotCode === undefined && source.active === true
        && source.operationalLots.length === 0, 'DELIST_PRECONDITION');
      const last = await s.journal.findOne({ sequence: 3, state: 'verified', 'request.lotCode': 'WAS-061' });
      const owners = await s.owners(request.tenantId, 'WAS-061');
      need(last && owners.length === 1 && owners[0].companyId === request.target, 'WAS061_VERIFICATION_REQUIRED');
      return { actions: [{ kind: 'active', companyId: request.source, beforeActive: true, afterActive: false }] };
    }
    const history = await s.journal.find({ state: 'verified' }).sort({ sequence: 1 }).toArray();
    const stack = [];
    for (const entry of history) {
      if (entry.request.kind === 'inverse') { need(stack.at(-1)?._id === entry.request.inverseOf, 'INVERSE_HISTORY_CORRUPT'); stack.pop(); }
      else stack.push(entry);
    }
    need(stack.at(-1)?._id === request.inverseOf, 'INVERSE_REVERSE_ORDER_REQUIRED');
    const original = stack.at(-1);
    need(original.request.tenantId === request.tenantId, 'INVERSE_TENANT_BINDING');
    need(request.source === original.request.target && request.target === original.request.source,
      'INVERSE_OPERATOR_BINDING');
    // Conditional inverse: exact canonical moved record + fresh unique owner, NOT global stale snapshots.
    // Later moves legitimately change shared destination/version; reverse those first, retain unrelated edits.
    if (original.request.kind === 'delist') {
      const w = await s.company(original.request.source);
      need(w.active === false && w.operationalLots.length === 0
        && hash(w) === original.acknowledgements[0].afterHash, 'INVERSE_CONDITION_CHANGED');
      return { inverseOf: original._id, actions: [{ kind: 'active', companyId: original.request.source,
        beforeActive: false, afterActive: true }] };
    }
    const code = original.request.lotCode;
    need(request.lotCode === code && target.active === true, 'INVERSE_LOT_OR_REACTIVATION_REQUIRED');
    const lot = original.plan.actions[1].lot;
    const owners = await s.owners(request.tenantId, code);
    const current = source.operationalLots.filter(item => item.lotCode === code);
    need(owners.length === 1 && owners[0].companyId === request.source && current.length === 1
      && hash(current[0]) === hash(lot) && !target.operationalLots.some(item => item.lotCode === code), 'INVERSE_CONDITION_CHANGED');
    return { inverseOf: original._id, lotHash: hash(lot), actions: [
      { kind: 'remove', companyId: request.source, lotCode: code, lotHash: hash(lot) },
      { kind: 'add', companyId: request.target, lotCode: code, lot }] };
  }
  async observe(op) {
    const request = op.request;
    const source = await this.store.company(request.source); const target = await this.store.company(request.target);
    if (op.plan.actions[0].kind === 'active') {
      const changed = await this.store.company(op.plan.actions[0].companyId);
      need(changed.active === op.plan.actions[0].afterActive && changed.operationalLots.length === 0, 'ACTIVE_FINAL_READBACK');
      return { active: changed.active, historicalResolvable: true, companyHash: hash(changed) };
    }
    const owners = await this.store.owners(request.tenantId, request.lotCode);
    need(owners.length === 1 && owners[0].companyId === request.target && target.active === true
      && !source.operationalLots.some(lot => lot.lotCode === request.lotCode), 'FINAL_OWNER_READBACK');
    const lot = target.operationalLots.filter(lot => lot.lotCode === request.lotCode);
    need(lot.length === 1 && hash(lot[0]) === op.plan.lotHash, 'CANONICAL_RECORD_CHANGED');
    return { owner: request.target, lotCode: request.lotCode, lotHash: hash(lot[0]),
      sourceHash: hash(source), targetHash: hash(target) };
  }
  async release(request, { binding, proof } = {}) {
    await this.store.gate.assertClosed(binding);
    await this.boundary.verify({ binding, requestHash: hash(request), db: this.store.db });
    need(request.action === 'release-maintenance' && request.maintenanceId === binding.maintenanceId,
      'SEPARATE_RELEASE_REQUEST_REQUIRED');
    const claims = await this.verifyTrusted({ proof, requestHash: hash(request), binding, purpose: 'release' });
    need(claims?.requestHash === hash(request) && claims.epoch === binding.epoch
      && claims.maintenanceId === binding.maintenanceId && claims.expiresAt > Date.now()
      && claims.ownerAction === 'individual-release-GO', 'SEPARATE_RELEASE_GO_REQUIRED');
    const history = await this.store.journal.find({}).sort({ sequence: 1 }).toArray();
    need(history.length > 0 && history.every(op => op.state === 'verified' && op.pending === null), 'RELEASE_UNRESOLVED_INTENT');
    const stack = [];
    for (const op of history) {
      if (op.request.kind === 'inverse') { need(stack.at(-1)?._id === op.request.inverseOf, 'RELEASE_HISTORY_CORRUPT'); stack.pop(); }
      else stack.push(op);
    }
    const observations = [];
    for (const op of stack) observations.push(await this.observe(op));
    // Latest inverse's fresh final readback also proves full rollback with an empty active stack.
    if (!stack.length) observations.push(await this.observe(history.at(-1)));
    need(claims.finalReadbackDigest === hash(observations), 'RELEASE_FINAL_READBACK_BINDING');
    await this.store.gate.reopen(binding);
    return { status: 'admission-opened', epoch: binding.epoch + 1 };
  }
  async execute(request, { binding, proof } = {}) {
    const claims = await this.authorize(request, binding, proof);
    const { expiresAt: _renewableExpiry, ...stableClaims } = claims;
    let op = await this.store.prepare(request, binding, hash(stableClaims));
    if (!op.plan) op = await this.store.persistPlan(op, await this.initialPlan(request));
    if (op.state === 'verified') { await this.observe(op); return { operationId: op._id, status: 'already-verified-held' }; }
    while (op.cursor < op.plan.actions.length) {
      await this.authorize(request, binding, proof);
      if (!op.pending) op = await this.store.planLeg(op, op.plan.actions[op.cursor]);
      op = await this.store.applyPending(op);
    }
    await this.authorize(request, binding, proof);
    op = await this.store.verify(op, await this.observe(op));
    // NO auto-open: explicit release GO is separate and production boundary still must be proven.
    return { operationId: op._id, status: 'verified-held', legs: op.cursor, observation: op.finalObservation };
  }
}
