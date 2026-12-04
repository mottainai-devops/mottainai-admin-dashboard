import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ collection: { find: vi.fn(), updateOne: vi.fn() }, company: vi.fn(), customer: vi.fn(), axiosPost: vi.fn(), mongo: vi.fn(), ledgerFind: vi.fn(), ledgerCount: vi.fn(), ledgerAggregate: vi.fn(), customerCount: vi.fn() }));
vi.mock('../mongodb', () => ({ getMongoDb: mocks.mongo }));
vi.mock('../services/billingAnalytics', () => ({ getOverallStats: vi.fn(), getCompanyBreakdown: vi.fn(), getLotBreakdown: vi.fn(), getMonthlyTrends: vi.fn(), generateBillingCSV: vi.fn(), getReconciliation: vi.fn() }));
vi.mock('../models/Company', () => ({ Company: { findOne: mocks.company } }));
vi.mock('../models/MonthlyBillData', () => ({ MonthlyBillData: { collection: mocks.collection, find: mocks.ledgerFind, countDocuments: mocks.ledgerCount, aggregate: mocks.ledgerAggregate } }));
vi.mock('../models/Customer', () => ({ Customer: { collection: { findOne: mocks.customer }, countDocuments: mocks.customerCount } }));
vi.mock('../services/paystackService', () => ({ getOrCreateCustomer: mocks.customer }));
vi.mock('../services/zohoService', () => ({ getZohoContacts: vi.fn(), getZohoInvoices: vi.fn(), getZohoPayments: vi.fn(), getAuthorizationUrl: vi.fn(), isZohoConnected: vi.fn() }));
vi.mock('axios', () => ({ default: { post: mocks.axiosPost } }));
import { invoiceRecordRevision } from '../services/persistedInvoiceBatch';
import { billingRouter } from './billing';
import { companyPortalRouter, portalBillingScope, serializePortalBillingRecord, signPortalToken } from './companyPortal';

const idA = '000000000000000000000001';
const idB = '000000000000000000000002';
const ownerId = '000000000000000000000010';
function record(id: string, customerClass = 'residential') {
  return { _id: id, amount: 500, quantity: 2, nameBin: 'Synthetic Service', month: '0', billingMonth: '2026-01',
    billingOwnerCompanyId: ownerId, billingState: 'queued', lotCode: 'SYNTHETIC-LOT',
    splitCode: 'synthetic-split', status: 'false', transcationId: '000', quickbookInvoices: '000',
    billingTerms: { policyVersion: 't64-class-vat-v1', customerClass, unitAmountKobo: 50000, quantity: 2,
      subtotalKobo: 100000, taxBps: customerClass === 'commercial' ? 750 : 0,
      taxAmountKobo: customerClass === 'commercial' ? 7500 : 0, totalKobo: customerClass === 'commercial' ? 107500 : 100000,
      splitCode: 'synthetic-split', billingMonth: '2026-01', provenance: 'synthetic-audited-capture',
      serviceName: 'Synthetic Service', dueDate: '2026-02-02', zohoTaxId: customerClass === 'commercial' ? 'synthetic-tax-selection' : '' } };
}
const expectation = () => ({ expectedTotalKobo: 207500, expectedRevisions: { [idA]: invoiceRecordRevision(record(idA))!, [idB]: invoiceRecordRevision(record(idB, 'commercial'))! } });
const ctx: any = { user: { _id: 'synthetic-admin', role: 'admin' }, req: { headers: {} }, res: {} };
let token: string;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Forbidden network in source-only test'); }));
  mocks.mongo.mockResolvedValue({ collection: () => mocks.collection });
  mocks.company.mockReturnValue({ lean: async () => ({ _id: ownerId, companyId: 'synthetic-company', portalEnabled: true, operationalLots: [{ lotCode: 'SYNTHETIC-LOT' }], paystackSplitCodeResidential: 'synthetic-split' }) });
  mocks.collection.find.mockReturnValue({ toArray: async () => [record(idA), record(idB, 'commercial')] });
  token = await signPortalToken('synthetic-company', 'Synthetic Company');
});

describe('Admin/portal offline route integration', () => {
  it('both dry runs use the same pinned exact total and never claim/notify/call any provider', async () => {
    const admin = await billingRouter.createCaller(ctx).triggerBatchReinvoice({ recordIds: [idA, idB], dryRun: true, ...expectation() });
    const portal = await companyPortalRouter.createCaller(ctx).triggerBatch({ portalToken: token, recordIds: [idA, idB], dryRun: true, ...expectation() });
    expect(admin.totalAmount).toBe(2075); expect(portal.totalAmount).toBe(2075);
    expect(mocks.collection.updateOne).not.toHaveBeenCalled(); expect(mocks.customer).not.toHaveBeenCalled();
    expect(mocks.axiosPost).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
    expect(mocks.company).toHaveBeenCalledWith({ companyId: 'synthetic-company' });
    expect(mocks.collection.find.mock.calls.some(([query]) => query.billingOwnerCompanyId === ownerId && query.splitCode?.$in?.includes('synthetic-split'))).toBe(true);
  });
  it.each(['Admin', 'Portal'])('%s does not silently replace a partially issued selection', async rail => {
    const issued = record(idB); issued.transcationId = 'synthetic-original-issued';
    mocks.collection.find.mockReturnValue({ toArray: async () => [record(idA), issued] });
    const call = rail === 'Admin'
      ? billingRouter.createCaller(ctx).triggerBatchReinvoice({ recordIds: [idA, idB], dryRun: true, ...expectation() })
      : companyPortalRouter.createCaller(ctx).triggerBatch({ portalToken: token, recordIds: [idA, idB], dryRun: true, ...expectation() });
    await expect(call).rejects.toThrow(/batch held/i);
    expect(mocks.collection.updateOne).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it('portal rejects an out-of-scope/missing member, not just a zero eligible batch', async () => {
    mocks.collection.find.mockReturnValue({ toArray: async () => [record(idA)] });
    await expect(companyPortalRouter.createCaller(ctx).triggerBatch({ portalToken: token, recordIds: [idA, idB], dryRun: true, ...expectation() })).rejects.toThrow(/batch held/i);
    expect(mocks.collection.updateOne).not.toHaveBeenCalled();
  });
  it.each([undefined, null, 'synthetic-company', 'synthetic-foreign-owner'])('same shared split with owner %s is never a portal tenant boundary', async owner => {
    const foreign: any = record(idB, 'commercial'); foreign.billingOwnerCompanyId = owner;
    mocks.collection.find.mockReturnValue({ toArray: async () => [record(idA), foreign] });
    await expect(companyPortalRouter.createCaller(ctx).triggerBatch({ portalToken: token, recordIds: [idA, idB], dryRun: true, ...expectation() })).rejects.toThrow(/batch held/i);
    expect(mocks.collection.updateOne).not.toHaveBeenCalled(); expect(mocks.customer).not.toHaveBeenCalled();
  });
  it('rejects an explicit lot outside the operator-owned lot list even with matching owner and split', async () => {
    const foreign = record(idB); foreign.lotCode = 'SYNTHETIC-FOREIGN-LOT';
    mocks.collection.find.mockReturnValue({ toArray: async () => [record(idA), foreign] });
    await expect(companyPortalRouter.createCaller(ctx).triggerBatch({ portalToken: token, recordIds: [idA, idB], dryRun: true, ...expectation() })).rejects.toThrow(/batch held/i);
  });
  it('owner-less history is not made visible by a current shared split and safe serializer excludes internal snapshot/contact fields', () => {
    const scope = portalBillingScope({ _id: ownerId, companyId: 'synthetic-company' }, ['SYNTHETIC-LOT'], ['synthetic-split']);
    expect(scope.billingOwnerCompanyId).toBe(ownerId);
    const r: any = record(idA); Object.assign(r, { userId: 'synthetic-user', email: 'synthetic@example.invalid', invoiceIssuance: { claimId: 'synthetic-job' } });
    for (const preview of [false, true]) {
      const safe = serializePortalBillingRecord(r, preview);
      for (const field of ['billingTerms', 'billingOwnerCompanyId', 'userId', 'email', 'invoiceIssuance', 'provenance', 'zohoTaxId', 'zohoItemId']) expect(safe).not.toHaveProperty(field);
      expect(safe._id).toBe(idA);
    }
  });
  it.each(['history', 'preview'])('%s excludes same-split foreign/missing owner rows and returns no raw snapshots', async surface => {
    const missing: any = record(idB); delete missing.billingOwnerCompanyId;
    const foreign: any = record(idB); foreign.billingOwnerCompanyId = 'synthetic-foreign-owner';
    const chain: any = {};
    for (const method of ['select', 'sort', 'skip', 'limit']) chain[method] = vi.fn(() => chain);
    chain.lean = vi.fn(async () => [record(idA), missing, foreign]);
    mocks.ledgerFind.mockReturnValue(chain); mocks.ledgerCount.mockResolvedValue(1); mocks.ledgerAggregate.mockResolvedValue([{ total: 500 }]);
    const caller = companyPortalRouter.createCaller(ctx);
    const result = surface === 'history' ? await caller.getBillingRecords({ portalToken: token }) : await caller.getBatchPreview({ portalToken: token });
    expect(result.records.map(r => r._id)).toEqual([idA]);
    expect(result.records[0]).not.toHaveProperty('billingTerms'); expect(result.records[0]).not.toHaveProperty('billingOwnerCompanyId');
    for (const [query] of mocks.ledgerFind.mock.calls) expect(query).toMatchObject({ billingOwnerCompanyId: ownerId, splitCode: { $in: ['synthetic-split'] } });
    for (const [query] of mocks.ledgerCount.mock.calls) expect(query.billingOwnerCompanyId).toBe(ownerId);
    for (const [pipeline] of mocks.ledgerAggregate.mock.calls) expect(pipeline[0].$match.billingOwnerCompanyId).toBe(ownerId);
    expect(mocks.customer).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it('dashboard billing counts and amounts are scoped to persisted owner, not shared settlement group', async () => {
    mocks.ledgerCount.mockResolvedValue(1); mocks.ledgerAggregate.mockResolvedValue([{ total: 500 }]); mocks.customerCount.mockResolvedValue(1);
    await companyPortalRouter.createCaller(ctx).dashboardStats({ portalToken: token });
    for (const [query] of mocks.ledgerCount.mock.calls) expect(query).toMatchObject({ billingOwnerCompanyId: ownerId });
    for (const [pipeline] of mocks.ledgerAggregate.mock.calls) expect(pipeline[0].$match).toMatchObject({ billingOwnerCompanyId: ownerId });
    expect(mocks.customer).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
});
