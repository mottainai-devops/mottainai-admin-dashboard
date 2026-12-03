import { randomUUID } from 'node:crypto';
export const WC = Object.freeze({ w: 1, j: true, wtimeoutMS: 10000 });
export const GATE_COLLECTION = 't64_admission_v1';
export const GATE_ID = 'mottainai-global';
export function need(ok, code) { if (!ok) throw new Error(code); }

// No expiry index. Lost processes/reservations require explicit investigation, never TTL cleanup.
export class MongoAdmissionGate {
  constructor(db) { this.collection = db.collection(GATE_COLLECTION); }
  async initializeClosed() {
    await this.collection.updateOne({ _id: GATE_ID }, { $setOnInsert: {
      schemaVersion: 1, mode: 'closed', epoch: 0, reservations: [], maintenanceId: null
    } }, { upsert: true, writeConcern: WC });
    return this.read();
  }
  async read() {
    const gate = await this.collection.findOne({ _id: GATE_ID }, { readPreference: 'primary' });
    need(gate?.schemaVersion === 1 && ['closed', 'draining', 'open'].includes(gate.mode)
      && Number.isSafeInteger(gate.epoch) && Array.isArray(gate.reservations), 'ADMISSION_MISSING_OR_MALFORMED');
    return gate;
  }
  async admit({ holder, kind }) {
    need(typeof holder === 'string' && holder.length > 0 && typeof kind === 'string' && kind.length > 0, 'SERVER_IDENTITY_REQUIRED');
    const before = await this.read();
    const reservation = { id: randomUUID(), holder, kind, epoch: before.epoch, admittedAt: new Date() };
    const result = await this.collection.findOneAndUpdate({ _id: GATE_ID, schemaVersion: 1,
      mode: 'open', epoch: before.epoch, reservations: { $type: 'array' } },
    { $push: { reservations: reservation } }, { returnDocument: 'after', writeConcern: WC });
    need(result, 'ADMISSION_CLOSED');
    return reservation;
  }
  async release(reservation) {
    const result = await this.collection.updateOne({ _id: GATE_ID, schemaVersion: 1,
      reservations: { $elemMatch: { id: reservation.id, holder: reservation.holder, epoch: reservation.epoch } } },
    { $pull: { reservations: { id: reservation.id, holder: reservation.holder, epoch: reservation.epoch } } }, { writeConcern: WC });
    need(result.acknowledged && result.matchedCount === 1, 'RESERVATION_RELEASE_UNKNOWN');
  }
  async close({ maintenanceId }) {
    need(typeof maintenanceId === 'string' && maintenanceId.length > 0, 'MAINTENANCE_ID_REQUIRED');
    let gate = await this.read();
    if (gate.mode === 'open') {
      gate = await this.collection.findOneAndUpdate({ _id: GATE_ID, schemaVersion: 1, mode: 'open', epoch: gate.epoch },
        { $set: { mode: 'draining', maintenanceId }, $inc: { epoch: 1 } }, { returnDocument: 'after', writeConcern: WC });
      need(gate, 'CLOSE_CAS_CONFLICT');
    }
    if (gate.mode === 'closed' && gate.maintenanceId === null) {
      gate = await this.collection.findOneAndUpdate({ _id: GATE_ID, mode: 'closed', epoch: gate.epoch, maintenanceId: null, reservations: { $size: 0 } },
        { $set: { maintenanceId }, $inc: { epoch: 1 } }, { returnDocument: 'after', writeConcern: WC });
      need(gate, 'CLOSE_CAS_CONFLICT');
    }
    need(gate.maintenanceId === maintenanceId, 'OTHER_MAINTENANCE_HOLDER');
    if (gate.mode === 'draining') {
      need(gate.reservations.length === 0, 'INFLIGHT_DRAIN_REQUIRED');
      gate = await this.collection.findOneAndUpdate({ _id: GATE_ID, mode: 'draining', epoch: gate.epoch,
        maintenanceId, reservations: { $size: 0 } }, { $set: { mode: 'closed' } }, { returnDocument: 'after', writeConcern: WC });
      need(gate, 'DRAIN_CAS_CONFLICT');
    }
    const binding = { maintenanceId, epoch: gate.epoch };
    await this.assertClosed(binding);
    return binding;
  }
  async assertClosed(binding) {
    const gate = await this.read();
    need(gate.mode === 'closed' && gate.maintenanceId === binding.maintenanceId && gate.epoch === binding.epoch
      && gate.reservations.length === 0, 'FENCE_LOST_OR_UNDRAINED');
    return gate;
  }
  // Intentionally internal: caller must verify final readbacks + explicit trusted release proof.
  async reopen(binding) {
    const result = await this.collection.updateOne({ _id: GATE_ID, schemaVersion: 1, mode: 'closed',
      maintenanceId: binding.maintenanceId, epoch: binding.epoch, reservations: { $size: 0 } },
    { $set: { mode: 'open', maintenanceId: null }, $inc: { epoch: 1 } }, { writeConcern: WC });
    need(result.acknowledged && result.matchedCount === 1, 'REOPEN_CAS_CONFLICT');
    const gate = await this.read();
    need(gate.mode === 'open' && gate.epoch === binding.epoch + 1, 'REOPEN_READBACK_FAILED');
  }
}

// Unknown callback outcomes retain reservations. No catch/finally auto-release.
export async function withAdmission(gate, identity, work) {
  const reservation = await gate.admit(identity);
  const result = await work(reservation);
  await gate.release(reservation);
  return result;
}
