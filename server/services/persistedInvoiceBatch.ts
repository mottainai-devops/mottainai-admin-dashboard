import { BillingTerms, invoiceEligible, invoiceReadyState, planPersistedInvoice } from '../../shared/billingTerms';
import { createHash } from 'node:crypto';

export interface InvoiceBatchStore {
  load(ids: string[]): Promise<any[]>;
  claim(record: any, claimId: string): Promise<boolean>;
  release(id: string, claimId: string): Promise<void>;
  markAttempted(record: any, claimId: string): Promise<boolean>;
  complete(record: any, claimId: string, transactionId: string): Promise<boolean>;
}
export interface PreparedInvoice {
  id: string;
  record: any;
  plan: BillingTerms;
}
export interface PreparedBatch {
  claimId: string;
  invoices: PreparedInvoice[];
  totalKobo: number;
}
function hold(): never {
  throw new Error('Entire batch held: selected records are missing, held, issued, claimed, changed or lack complete persisted invoice evidence');
}
export function invoiceRecordRevision(record: any): string | null {
  try {
    const plan = planPersistedInvoice(record);
    const sorted = Object.fromEntries(Object.entries(plan).sort(([a], [b]) => a.localeCompare(b)));
    return createHash('sha256').update(JSON.stringify({ plan: sorted,
      id: String(record._id), userId: String(record.userId || ''), buildingId: record.buildingId || '',
      billingOwnerCompanyId: record.billingOwnerCompanyId ?? null, lotCode: record.lotCode ?? null,
      billingState: record.billingState ?? null, status: record.status,
      month: record.month ?? null, billingMonth: record.billingMonth ?? null,
      nameBin: record.nameBin ?? null, customerClass: record.customerClass ?? null,
      customerType: record.customerType ?? null })).digest('hex');
  } catch { return null; }
}
export interface InvoiceBatchExpectation {
  totalKobo: number;
  revisions: Record<string, string>;
}
export async function prepareInvoiceBatch(store: InvoiceBatchStore, ids: string[], claimId: string, dryRun: boolean, expected?: InvoiceBatchExpectation): Promise<PreparedBatch> {
  if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length) return hold();
  const records = await store.load(ids);
  const byId = new Map(records.map(r => [String(r._id), r]));
  if (records.length !== ids.length || byId.size !== ids.length) return hold();
  const invoices = ids.map(id => {
    const record = byId.get(id);
    if (!record || !invoiceEligible(record)) return hold();
    if (expected && expected.revisions[id] !== invoiceRecordRevision(record)) return hold();
    return { id, record, plan: planPersistedInvoice(record) };
  });
  const totalKobo = invoices.reduce((sum, item) => sum + item.plan.totalKobo, 0);
  if (!Number.isSafeInteger(totalKobo) || (expected && expected.totalKobo !== totalKobo)) return hold();
  if (!dryRun) {
    const claimed: string[] = [];
    try {
      for (const item of invoices) {
        if (!await store.claim(item.record, claimId)) return hold();
        claimed.push(item.id);
      }
    } catch (error) {
      // No provider work starts unless EVERY selected record was claimed.
      for (const id of claimed) await store.release(id, claimId);
      throw error;
    }
  }
  return { claimId, invoices, totalKobo };
}

export async function executeInvoiceBatch(store: InvoiceBatchStore, batch: PreparedBatch,
  issue: (item: PreparedInvoice) => Promise<string>,
  progress: (outcome: 'success' | 'failed' | 'skipped') => void,
  notify?: (transactionId: string, item: PreparedInvoice) => Promise<void>): Promise<void> {
  let attempted = 0;
  try {
    // Revalidate the ENTIRE queued snapshot, not only each record as it is issued.
    const fresh = await store.load(batch.invoices.map(i => i.id));
    const byId = new Map(fresh.map(r => [String(r._id), r]));
    if (fresh.length !== batch.invoices.length || byId.size !== batch.invoices.length) return hold();
    for (const item of batch.invoices) {
      const record = byId.get(item.id);
      if (!record || record.invoiceIssuance?.claimId !== batch.claimId ||
          record.invoiceIssuance?.phase !== 'claimed' || !invoiceReadyState(record) ||
          invoiceRecordRevision(record) !== invoiceRecordRevision(item.record)) return hold();
    }
    for (const item of batch.invoices) {
      // Attempt marker is durable BEFORE customer/invoice calls. Ambiguous outcomes
      // are held for reconciliation, never automatically retried/substituted.
      if (!await store.markAttempted(item.record, batch.claimId)) return hold();
      attempted++;
      try {
        const transactionId = await issue(item);
        if (!transactionId || transactionId === '000' ||
            !await store.complete(item.record, batch.claimId, transactionId)) return hold();
        // Never notify on holds, mismatches, failed creates or failed persistence.
        if (notify) await notify(transactionId, item);
        progress('success');
      } catch (error) {
        progress('failed');
        throw error;
      }
    }
  } finally {
    for (const item of batch.invoices.slice(attempted)) {
      await store.release(item.id, batch.claimId);
      progress('skipped');
    }
  }
}

/** Shared native Mongo adapter, also used through Mongoose.collection. */
export function mongoInvoiceBatchStore(collection: any, objectId: (id: string) => any, scope: Record<string, unknown> = {}): InvoiceBatchStore {
  const readiness = {
    transcationId: '000', status: { $in: [false, 'false'] },
    quickbookInvoices: { $in: [null, '', '000'] }, billingState: { $in: [null, 'queued'] },
  };
  const evidence = (record: any) => ({
    amount: record.amount, quantity: record.quantity, splitCode: record.splitCode ?? null,
    month: record.month ?? null, nameBin: record.nameBin ?? null,
    billingMonth: record.billingMonth ?? null, customerClass: record.customerClass ?? null,
    customerType: record.customerType ?? null, userId: record.userId ?? null,
    buildingId: record.buildingId ?? null, lotCode: record.lotCode ?? null,
    billingOwnerCompanyId: record.billingOwnerCompanyId ?? null,
    // Exact state in addition to the allowlist catches transitions between valid states.
    $expr: { $and: [
      { $eq: ['$billingTerms', { $literal: record.billingTerms }] },
      { $eq: [{ $ifNull: ['$billingState', null] }, { $literal: record.billingState ?? null }] },
      { $eq: ['$status', { $literal: record.status }] },
    ] },
  });
  return {
    load: ids => collection.find({ ...scope, _id: { $in: ids.map(objectId) } }).toArray(),
    claim: async (record, claimId) => {
      if (!invoiceEligible(record)) return false;
      const result = await collection.updateOne({
        ...evidence(record), ...readiness, $and: [scope], _id: record._id, invoiceIssuance: null,
      }, { $set: { invoiceIssuance: { claimId, phase: 'claimed' } } });
      return result.modifiedCount === 1;
    },
    release: async (id, claimId) => {
      // A concurrent Platform hold is never cleared; leave its claim for reconciliation.
      await collection.updateOne({ ...scope, ...readiness, _id: objectId(id),
        'invoiceIssuance.claimId': claimId, 'invoiceIssuance.phase': 'claimed' },
      { $unset: { invoiceIssuance: '' } });
    },
    markAttempted: async (record, claimId) => {
      if (!invoiceReadyState(record)) return false;
      const result = await collection.updateOne({ ...evidence(record), ...readiness, $and: [scope], _id: record._id,
        'invoiceIssuance.claimId': claimId, 'invoiceIssuance.phase': 'claimed' },
      { $set: { 'invoiceIssuance.phase': 'uncertain' } });
      return result.modifiedCount === 1;
    },
    complete: async (record, claimId, transactionId) => {
      if (!invoiceReadyState(record)) return false;
      const result = await collection.updateOne({ ...evidence(record), ...readiness, $and: [scope], _id: record._id,
        'invoiceIssuance.claimId': claimId, 'invoiceIssuance.phase': 'uncertain' },
      { $set: { transcationId: transactionId, 'invoiceIssuance.phase': 'issued', billingState: 'invoiced' } });
      return result.modifiedCount === 1;
    },
  };
}
