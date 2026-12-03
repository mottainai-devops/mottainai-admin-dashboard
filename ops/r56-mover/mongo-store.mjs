import { createHash } from 'node:crypto';
import { BSON, ObjectId } from 'mongodb';
import { WC, need } from './admission.mjs';
export const hash = value => createHash('sha256').update(BSON.EJSON.stringify(value, { relaxed: false })).digest('hex');
const clone = value => BSON.EJSON.parse(BSON.EJSON.stringify(value, { relaxed: false }));
const versionMatch = doc => doc.__v === undefined ? { $exists: false } : doc.__v;
export const tenantEqual = (parent, tenant) => String(parent) === tenant;
export const JOURNAL = 't64_move_intents_v1';

export class MongoMoveStore {
  constructor(db, gate, checkpoint = async () => {}) {
    this.db = db; this.gate = gate; this.companies = db.collection('companies');
    this.journal = db.collection(JOURNAL); this.checkpoint = checkpoint;
  }
  async initialize() {
    await this.journal.createIndex({ sequence: 1 }, { unique: true, writeConcern: WC });
  }
  async company(companyId) {
    const docs = await this.companies.find({ companyId }, { readPreference: 'primary' }).limit(2).toArray();
    need(docs.length === 1, 'COMPANY_MISSING_OR_AMBIGUOUS');
    need(Array.isArray(docs[0].operationalLots), 'LOTS_MALFORMED');
    return docs[0]; // Historical lookup deliberately has NO active:true predicate.
  }
  async owners(tenantId, lotCode) {
    // Parent bindings must be resolved independently by trusted scope proof; raw suffix matching is forbidden.
    const parents = ObjectId.isValid(tenantId) ? [tenantId, new ObjectId(tenantId)] : [tenantId];
    return this.companies.find({ parentCompanyId: { $in: parents }, companyType: 'franchisee', active: true, 'operationalLots.lotCode': lotCode },
      { readPreference: 'primary' }).toArray();
  }
  async read(id) { return this.journal.findOne({ _id: id }, { readPreference: 'primary' }); }
  async prepare(request, binding, proofDigest) {
    await this.gate.assertClosed(binding);
    const old = await this.read(request.operationId);
    if (old) { need(old.requestHash === hash(request) && old.proofDigest === proofDigest
      && hash(old.binding) === hash(binding), 'IDEMPOTENCY_BINDING_CONFLICT'); return old; }
    const unresolved = await this.journal.findOne({ state: { $ne: 'verified' } });
    need(!unresolved, 'UNRESOLVED_INTENT_BLOCKS_NEXT');
    const previous = await this.journal.find({}).sort({ sequence: -1 }).limit(1).toArray();
    need(request.sequence === (previous[0]?.sequence ?? 0) + 1, 'SEQUENCE_CONFLICT');
    const op = { _id: request.operationId, request: clone(request), requestHash: hash(request),
      sequence: request.sequence, binding: clone(binding), proofDigest,
      state: 'prepared', cursor: 0, revision: 0, pending: null, acknowledgements: [], createdAt: new Date() };
    await this.checkpoint('prepare:before');
    try { await this.journal.insertOne(op, { writeConcern: WC }); }
    catch (error) {
      // An unknown insert is reconciled by exact id + immutable binding, never blindly retried.
      const persisted = await this.read(request.operationId);
      if (!persisted || persisted.requestHash !== op.requestHash || persisted.proofDigest !== proofDigest
        || hash(persisted.binding) !== hash(binding)) throw error;
    }
    await this.checkpoint('prepare:after');
    const persisted = await this.read(request.operationId);
    need(persisted?.requestHash === op.requestHash && persisted.proofDigest === proofDigest, 'INTENT_READBACK_FAILED');
    return persisted;
  }
  async planLeg(op, action) {
    await this.gate.assertClosed(op.binding);
    const current = await this.company(action.companyId);
    const before = clone(current); const after = clone(current);
    let update;
    if (action.kind === 'remove') {
      const matches = current.operationalLots.filter(lot => lot.lotCode === action.lotCode);
      need(matches.length === 1 && hash(matches[0]) === action.lotHash, 'REMOVE_RECORD_CONFLICT');
      after.operationalLots = after.operationalLots.filter(lot => lot.lotCode !== action.lotCode);
      update = { $pull: { operationalLots: { lotCode: action.lotCode } }, $inc: { __v: 1 } };
    } else if (action.kind === 'add') {
      need(current.active === true && !current.operationalLots.some(lot => lot.lotCode === action.lotCode), 'ADD_RECORD_CONFLICT');
      after.operationalLots.push(clone(action.lot));
      update = { $push: { operationalLots: clone(action.lot) }, $inc: { __v: 1 } };
    } else if (action.kind === 'active') {
      need(current.active === action.beforeActive && current.operationalLots.length === 0, 'ACTIVE_PRECONDITION');
      after.active = action.afterActive;
      update = { $set: { active: action.afterActive }, $inc: { __v: 1 } };
    } else throw new Error('UNKNOWN_LEG');
    after.__v = (before.__v ?? 0) + 1;
    // Snapshot only this leg's document; never use these arrays as write replacement values.
    const pending = { action: clone(action), before, after, beforeHash: hash(before), afterHash: hash(after), update };
    await this.checkpoint(`intent-${op.cursor}:before`);
    const result = await this.journal.updateOne({ _id: op._id, revision: op.revision, cursor: op.cursor,
      pending: null, state: 'prepared' }, { $set: { pending }, $inc: { revision: 1 } }, { writeConcern: WC });
    need(result.acknowledged && result.matchedCount === 1, 'LEG_INTENT_CAS');
    await this.checkpoint(`intent-${op.cursor}:after`);
    const fresh = await this.read(op._id);
    need(fresh.pending?.beforeHash === pending.beforeHash && fresh.pending?.afterHash === pending.afterHash, 'LEG_INTENT_READBACK');
    return fresh;
  }
  async applyPending(op) {
    await this.gate.assertClosed(op.binding);
    const leg = op.pending; need(leg, 'DURABLE_LEG_INTENT_REQUIRED');
    let fresh = await this.company(leg.action.companyId);
    const observed = hash(fresh);
    need(observed === leg.beforeHash || observed === leg.afterHash, 'UNKNOWN_OR_FOREIGN_LEG_STATE');
    if (observed === leg.beforeHash) {
      // Match full fresh document fields (including arrays) to detect even non-versioned writers;
      // UPDATE is only $pull/$push/$set(active)+$inc, never a whole-array save.
      const filter = { ...clone(leg.before), _id: leg.before._id, __v: versionMatch(leg.before) };
      await this.checkpoint(`leg-${op.cursor}:before`);
      await this.gate.assertClosed(op.binding);
      let result;
      try { result = await this.companies.updateOne(filter, leg.update, { writeConcern: WC }); }
      catch (error) {
        // Ambiguous network acknowledgement: fresh primary read is mandatory. If unavailable, stop held.
        fresh = await this.company(leg.action.companyId);
        if (hash(fresh) !== leg.afterHash) throw error;
      }
      if (result) need(result.acknowledged && result.matchedCount === 1, 'LEG_WRITE_CAS_CONFLICT');
      await this.checkpoint(`leg-${op.cursor}:after`);
    }
    fresh = await this.company(leg.action.companyId);
    need(hash(fresh) === leg.afterHash, 'LEG_READBACK_FAILED');
    await this.checkpoint(`readback-${op.cursor}:after`);
    await this.gate.assertClosed(op.binding);
    const receipt = { index: op.cursor, kind: leg.action.kind, companyId: leg.action.companyId,
      beforeHash: leg.beforeHash, afterHash: leg.afterHash, observedAt: new Date() };
    await this.checkpoint(`ack-${op.cursor}:before`);
    const result = await this.journal.updateOne({ _id: op._id, revision: op.revision, cursor: op.cursor,
      'pending.afterHash': leg.afterHash }, { $push: { acknowledgements: receipt },
      $set: { pending: null }, $inc: { cursor: 1, revision: 1 } }, { writeConcern: WC });
    need(result.acknowledged && result.matchedCount === 1, 'ACK_CAS_CONFLICT');
    await this.checkpoint(`ack-${op.cursor}:after`);
    const persisted = await this.read(op._id);
    need(persisted.cursor === op.cursor + 1 && persisted.pending === null
      && persisted.acknowledgements.at(-1).afterHash === leg.afterHash, 'ACK_READBACK_FAILED');
    return persisted;
  }
  async persistPlan(op, plan) {
    if (op.plan) { need(hash(op.plan) === hash(plan), 'PLAN_DRIFT'); return op; }
    const result = await this.journal.updateOne({ _id: op._id, revision: op.revision, plan: { $exists: false } },
      { $set: { plan: clone(plan) }, $inc: { revision: 1 } }, { writeConcern: WC });
    need(result.acknowledged && result.matchedCount === 1, 'PLAN_CAS_CONFLICT');
    const fresh = await this.read(op._id); need(hash(fresh.plan) === hash(plan), 'PLAN_READBACK_FAILED'); return fresh;
  }
  async verify(op, observation) {
    await this.gate.assertClosed(op.binding);
    need(op.pending === null && op.cursor === op.plan.actions.length, 'INCOMPLETE_OPERATION');
    await this.checkpoint('verify:before');
    const result = await this.journal.updateOne({ _id: op._id, revision: op.revision, state: 'prepared',
      pending: null, cursor: op.cursor }, { $set: { state: 'verified', finalObservation: observation, verifiedAt: new Date() },
      $inc: { revision: 1 } }, { writeConcern: WC });
    need(result.acknowledged && result.matchedCount === 1, 'VERIFY_CAS_CONFLICT');
    await this.checkpoint('verify:after');
    const persisted = await this.read(op._id); need(persisted.state === 'verified', 'VERIFY_READBACK_FAILED'); return persisted;
  }
}
