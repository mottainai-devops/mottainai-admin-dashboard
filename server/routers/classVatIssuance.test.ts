import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ collection: { find: vi.fn(), updateOne: vi.fn() }, company: vi.fn(), customer: vi.fn(), axiosPost: vi.fn(), mongo: vi.fn() }));
vi.mock('../mongodb', () => ({ getMongoDb: mocks.mongo }));
vi.mock('../services/billingAnalytics', () => ({ getOverallStats: vi.fn(), getCompanyBreakdown: vi.fn(), getLotBreakdown: vi.fn(), getMonthlyTrends: vi.fn(), generateBillingCSV: vi.fn(), getReconciliation: vi.fn() }));
vi.mock('../models/Company', () => ({ Company: { findOne: mocks.company } }));
vi.mock('../models/MonthlyBillData', () => ({ MonthlyBillData: { collection: mocks.collection } }));
vi.mock('../models/Customer', () => ({ Customer: { collection: { findOne: mocks.customer } } }));
vi.mock('../services/paystackService', () => ({ getOrCreateCustomer: mocks.customer }));
vi.mock('../services/zohoService', () => ({ getZohoContacts: vi.fn(), getZohoInvoices: vi.fn(), getZohoPayments: vi.fn(), getAuthorizationUrl: vi.fn(), isZohoConnected: vi.fn() }));
vi.mock('axios', () => ({ default: { post: mocks.axiosPost } }));
import { invoiceRecordRevision } from '../services/persistedInvoiceBatch';
import { billingRouter } from './billing';
import { companyPortalRouter, signPortalToken } from './companyPortal';

const idA = '000000000000000000000001';
const idB = '000000000000000000000002';
function record(id: string, customerClass = 'residential') {
  return { _id: id, amount: 500, quantity: 2, nameBin: 'Synthetic Service', month: '2026-01',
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
  mocks.company.mockReturnValue({ lean: async () => ({ portalEnabled: true, operationalLots: [], paystackSplitCodeResidential: 'synthetic-split' }) });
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
    expect(mocks.collection.find.mock.calls.some(([query]) => query.splitCode?.$in?.includes('synthetic-split'))).toBe(true);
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
});
