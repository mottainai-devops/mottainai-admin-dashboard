import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assertProviderTotal, commercialVatKobo, invoicePreview, paymentRequestFinancials, planPersistedInvoice, type BillingTerms } from '../../shared/billingTerms';
import { executeInvoiceBatch, invoiceRecordRevision, mongoInvoiceBatchStore, prepareInvoiceBatch, type InvoiceBatchStore } from './persistedInvoiceBatch';

function fixture(id = 'synthetic-a', customerClass: 'residential' | 'commercial' = 'residential') {
  const taxAmountKobo = customerClass === 'commercial' ? 7500 : 0;
  const billingTerms: BillingTerms = {
    policyVersion: 't64-class-vat-v1', customerClass, unitAmountKobo: 50000, quantity: 2,
    subtotalKobo: 100000, taxBps: customerClass === 'commercial' ? 750 : 0,
    taxAmountKobo, totalKobo: 100000 + taxAmountKobo, splitCode: 'synthetic-split',
    billingMonth: '2026-01', provenance: 'synthetic-audited-capture', serviceName: 'Synthetic Service',
    dueDate: '2026-02-02', zohoTaxId: customerClass === 'commercial' ? 'synthetic-tax-selection' : '',
  };
  return { _id: id, transcationId: '000', quickbookInvoices: '000', status: 'false',
    amount: 500, quantity: 2, splitCode: 'synthetic-split', month: '2026-01',
    nameBin: 'Synthetic Service', billingTerms };
}
function memoryStore(initial: any[]) {
  const records = structuredClone(initial);
  const store: InvoiceBatchStore = {
    load: vi.fn(async ids => structuredClone(records.filter(r => ids.includes(r._id)))),
    claim: vi.fn(async (record, claimId) => {
      const current = records.find(r => r._id === record._id);
      if (!current || current.invoiceIssuance) return false;
      current.invoiceIssuance = { claimId, phase: 'claimed' }; return true;
    }),
    release: vi.fn(async (id, claimId) => {
      const r = records.find(r => r._id === id);
      if (r?.invoiceIssuance?.claimId === claimId && r.invoiceIssuance.phase === 'claimed') delete r.invoiceIssuance;
    }),
    markAttempted: vi.fn(async (record, claimId) => {
      const r = records.find(r => r._id === record._id);
      if (!r || r.invoiceIssuance?.claimId !== claimId) return false;
      r.invoiceIssuance.phase = 'uncertain'; return true;
    }),
    complete: vi.fn(async (id, claimId, transactionId) => {
      const r = records.find(r => r._id === id);
      if (!r || r.invoiceIssuance?.claimId !== claimId) return false;
      r.transcationId = transactionId; r.invoiceIssuance.phase = 'issued'; return true;
    }),
  };
  return { store, records };
}
beforeEach(() => vi.restoreAllMocks());

describe('persisted commercial-only VAT contract', () => {
  it('residential has no tax property; unit amount, quantity, split and due month remain exact', () => {
    const r = fixture(); const original = structuredClone(r);
    const plan = planPersistedInvoice(r); const body = paymentRequestFinancials(plan);
    expect(body).not.toHaveProperty('tax');
    expect(body.line_items).toEqual([{ name: 'Synthetic Service', amount: 50000, quantity: 2 }]);
    expect(body).toMatchObject({ split_code: 'synthetic-split', due_date: '2026-02-02', description: 'Waste Disposal Service - 2026-01' });
    expect(invoicePreview(r).invoiceTotal).toBe(1000); expect(r).toEqual(original);
  });
  it('commercial tax is 7.5% of extended pre-tax units, not total-tax inclusive or divided quantity', () => {
    const r = fixture('synthetic-b', 'commercial');
    const plan = planPersistedInvoice(r);
    expect(paymentRequestFinancials(plan).tax).toEqual([{ name: 'VAT', amount: 7500 }]);
    expect(plan.totalKobo).toBe(107500); expect(invoicePreview(r).invoiceTotal).toBe(1075);
  });
  it('half-kobo tax rounding uses exact integer arithmetic', () => {
    expect(commercialVatKobo(20)).toBe(2); expect(commercialVatKobo(19)).toBe(1);
    const r = fixture('synthetic-c', 'commercial');
    Object.assign(r.billingTerms, { unitAmountKobo: 33333, quantity: 3, subtotalKobo: 99999, taxAmountKobo: 7500, totalKobo: 107499 });
    Object.assign(r, { amount: 333.33, quantity: 3 });
    expect(invoicePreview(r).invoiceTotal).toBe(1074.99);
  });
  it('original authoritative legacy residential tax/rounding is preserved, never replaced by new policy', () => {
    const r = fixture(); Object.assign(r.billingTerms, { policyVersion: 'legacy-authoritative-v1', taxBps: 750,
      taxAmountKobo: 7499, totalKobo: 107499, zohoTaxId: 'synthetic-original-selection' });
    r.month = '0';
    const p = planPersistedInvoice(r);
    expect(paymentRequestFinancials(p).tax).toEqual([{ name: 'VAT', amount: 7499 }]);
    expect(p.dueDate).toBe('2026-02-02'); expect(r.month).toBe('0');
  });
  it.each(['amount', 'quantity', 'splitCode', 'month', 'nameBin', 'customerClass', 'customerType', 'billingMonth'])(
    'holds conflicting persisted %s without current lookup', field => {
      const r: any = fixture(); r[field] = field === 'amount' ? 999 : field === 'quantity' ? 3 : 'conflicting';
      expect(() => planPersistedInvoice(r)).toThrow(); expect(invoicePreview(r).eligible).toBe(false);
    });
  it.each(['residential-commercial', 'industrial', '', undefined])('unknown class %s never defaults to residential', value => {
    const r: any = fixture(); r.billingTerms.customerClass = value;
    expect(() => planPersistedInvoice(r)).toThrow();
  });
  it('snapshotless old work holds rather than recalculating from customer or price', () => {
    const r: any = fixture(); delete r.billingTerms; r.customerType = 'residential';
    expect(() => planPersistedInvoice(r)).toThrow();
  });
  it('provider total mismatch blocks completion', () => {
    const p = planPersistedInvoice(fixture());
    expect(() => assertProviderTotal({ amount: 100001 }, p)).toThrow();
    expect(() => assertProviderTotal({ amount: 100000 }, p)).not.toThrow();
  });
});

describe('source-only whole-batch issuance', () => {
  it('stale preview evidence cannot silently substitute a changed but internally valid snapshot', async () => {
    const a = fixture();
    const expected = { totalKobo: 100000, revisions: { 'synthetic-a': invoiceRecordRevision(a)! } };
    a.billingTerms.provenance = 'synthetic-different-capture';
    const { store } = memoryStore([a]);
    await expect(prepareInvoiceBatch(store, ['synthetic-a'], 'synthetic-job', false, expected)).rejects.toThrow();
    expect(store.claim).not.toHaveBeenCalled();
  });
  it('confirmation amount must equal exact persisted notification total', async () => {
    const a = fixture(); const { store } = memoryStore([a]);
    await expect(prepareInvoiceBatch(store, ['synthetic-a'], 'synthetic-job', false,
      { totalKobo: 99999, revisions: { 'synthetic-a': invoiceRecordRevision(a)! } })).rejects.toThrow();
    expect(store.claim).not.toHaveBeenCalled();
  });
  it('dry-run validates every record and exact notification total, with no claim or issue', async () => {
    const { store } = memoryStore([fixture(), fixture('synthetic-b', 'commercial')]);
    const batch = await prepareInvoiceBatch(store, ['synthetic-a', 'synthetic-b'], 'synthetic-job', true);
    expect(batch.totalKobo).toBe(207500); expect(store.claim).not.toHaveBeenCalled();
  });
  it.each(['missing', 'issued', 'paid', 'other-issuer', 'queued', 'unknown'])('a %s member holds entire selection before claims', async state => {
    const a = fixture(); const b: any = fixture('synthetic-b');
    if (state === 'issued') b.transcationId = 'synthetic-original-invoice';
    if (state === 'paid') b.status = 'true';
    if (state === 'other-issuer') b.quickbookInvoices = 'synthetic-original-other-issuer';
    if (state === 'queued') b.invoiceIssuance = { claimId: 'synthetic-original-job', phase: 'uncertain' };
    if (state === 'unknown') delete b.billingTerms;
    const { store, records } = memoryStore(state === 'missing' ? [a] : [a, b]);
    const before = structuredClone(records);
    await expect(prepareInvoiceBatch(store, ['synthetic-a', 'synthetic-b'], 'synthetic-job', false)).rejects.toThrow();
    expect(store.claim).not.toHaveBeenCalled(); expect(records).toEqual(before);
  });
  it('duplicate selections never issue twice', async () => {
    const { store } = memoryStore([fixture()]);
    await expect(prepareInvoiceBatch(store, ['synthetic-a', 'synthetic-a'], 'synthetic-job', false)).rejects.toThrow();
    expect(store.load).not.toHaveBeenCalled();
  });
  it('failed compare-and-set rolls back only owned unattempted claims before provider work', async () => {
    const { store, records } = memoryStore([fixture(), fixture('synthetic-b')]);
    const claim = store.claim;
    store.claim = vi.fn(async (r, j) => r._id === 'synthetic-b' ? false : claim(r, j));
    await expect(prepareInvoiceBatch(store, ['synthetic-a', 'synthetic-b'], 'synthetic-job', false)).rejects.toThrow();
    expect(records.every(r => !r.invoiceIssuance)).toBe(true);
  });
  it('post-queue change to any member holds whole selection before any provider call', async () => {
    const { store, records } = memoryStore([fixture(), fixture('synthetic-b')]);
    const batch = await prepareInvoiceBatch(store, ['synthetic-a', 'synthetic-b'], 'synthetic-job', false);
    records[1].quantity = 9;
    const issue = vi.fn();
    await expect(executeInvoiceBatch(store, batch, issue, vi.fn())).rejects.toThrow();
    expect(issue).not.toHaveBeenCalled(); expect(records.every(r => !r.invoiceIssuance)).toBe(true);
  });
  it('success changes transaction status only, preserving all original terms and splits', async () => {
    const a = fixture(); const { store, records } = memoryStore([a]);
    const batch = await prepareInvoiceBatch(store, ['synthetic-a'], 'synthetic-job', false);
    const issue = vi.fn(async () => 'synthetic-new-invoice'); const progress = vi.fn();
    const notify = vi.fn(async () => { expect(records[0].transcationId).toBe('synthetic-new-invoice'); });
    await executeInvoiceBatch(store, batch, issue, progress, notify);
    expect(notify).toHaveBeenCalledWith('synthetic-new-invoice', batch.invoices[0]);
    expect(records[0].billingTerms).toEqual(a.billingTerms); expect(records[0].amount).toBe(a.amount);
    expect(records[0].transcationId).toBe('synthetic-new-invoice'); expect(progress).toHaveBeenCalledWith('success');
  });
  it('uncertain provider outcome stops batch and holds attempted record against blind replay', async () => {
    const { store, records } = memoryStore([fixture(), fixture('synthetic-b')]);
    const batch = await prepareInvoiceBatch(store, ['synthetic-a', 'synthetic-b'], 'synthetic-job', false);
    const issue = vi.fn(async () => { throw new Error('synthetic failure'); });
    const notify = vi.fn();
    await expect(executeInvoiceBatch(store, batch, issue, vi.fn(), notify)).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
    expect(issue).toHaveBeenCalledOnce(); expect(records[0].invoiceIssuance.phase).toBe('uncertain');
    expect(records[1].invoiceIssuance).toBeUndefined();
    await expect(prepareInvoiceBatch(store, ['synthetic-a'], 'synthetic-retry', false)).rejects.toThrow();
  });
  it('native adapter CAS pins exact evidence and never rewrites price/tax/month/split', async () => {
    const updateOne = vi.fn(async () => ({ modifiedCount: 1 }));
    const store = mongoInvoiceBatchStore({ updateOne }, id => id, { companyId: 'synthetic-company' });
    const r = fixture(); await store.claim(r, 'synthetic-job'); await store.markAttempted(r, 'synthetic-job');
    await store.complete(r._id, 'synthetic-job', 'synthetic-invoice');
    expect(updateOne.mock.calls[0][0]).toMatchObject({ amount: 500, quantity: 2, splitCode: 'synthetic-split',
      invoiceIssuance: { $exists: false }, companyId: 'synthetic-company',
      $expr: { $eq: ['$billingTerms', { $literal: r.billingTerms }] } });
    for (const [, update] of updateOne.mock.calls as any) {
      expect(Object.keys(update.$set || {}).some(key => ['amount', 'quantity', 'splitCode', 'month', 'billingTerms'].includes(key))).toBe(false);
    }
  });
});
