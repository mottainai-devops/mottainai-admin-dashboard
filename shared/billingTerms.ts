// Dashboard replay adapter for the platform billingTerms contract.
// Capture is deliberately absent: these issuers only replay durable original terms.
export interface BillingTerms {
  policyVersion: 't64-class-vat-v1' | 'legacy-authoritative-v1';
  customerClass: 'residential' | 'commercial';
  unitAmountKobo: number;
  quantity: number;
  subtotalKobo: number;
  taxBps: number;
  taxAmountKobo: number;
  totalKobo: number;
  splitCode: string | null;
  billingMonth: string;
  provenance: string;
  serviceName: string;
  dueDate: string;
  zohoTaxId: string;
  zohoItemId?: string;
}
function hold(): never {
  throw new Error('Invoice held: missing or conflicting persisted price, class, tax, split or month evidence');
}
function integer(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}
function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}
export function toKobo(value: unknown): number {
  // Persisted amount is unit Naira. Do not round away conflicts with stored kobo.
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return hold();
  const result = Math.round(value * 100);
  if (!integer(result, 1) || Math.abs(value * 100 - result) > 0.000001) return hold();
  return result;
}
export function commercialVatKobo(subtotalKobo: number): number {
  if (!integer(subtotalKobo)) return hold();
  const result = Number((BigInt(subtotalKobo) * 750n + 5000n) / 10000n);
  if (!integer(result)) return hold();
  return result;
}
export function validateBillingTerms(raw: any): BillingTerms {
  const t = raw;
  if (!t || !['t64-class-vat-v1', 'legacy-authoritative-v1'].includes(t.policyVersion) ||
      !['residential', 'commercial'].includes(t.customerClass) ||
      !integer(t.unitAmountKobo, 1) || !integer(t.quantity, 1) ||
      !integer(t.subtotalKobo, 1) || t.subtotalKobo !== t.unitAmountKobo * t.quantity ||
      !integer(t.taxBps) || !integer(t.taxAmountKobo) || !integer(t.totalKobo, 1) ||
      t.totalKobo !== t.subtotalKobo + t.taxAmountKobo || ![0, 750].includes(t.taxBps) ||
      (t.taxBps === 0 && t.taxAmountKobo !== 0) ||
      (t.splitCode !== null && !text(t.splitCode)) ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(t.billingMonth) ||
      !text(t.provenance) || !text(t.serviceName) || !text(t.dueDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(t.dueDate) ||
      !Number.isFinite(Date.parse(t.dueDate)) || new Date(t.dueDate).toISOString().slice(0, 10) !== t.dueDate ||
      typeof t.zohoTaxId !== 'string' || (t.taxBps === 0 ? t.zohoTaxId !== '' : !text(t.zohoTaxId)) ||
      (t.zohoItemId !== undefined && !text(t.zohoItemId))) return hold();
  if (t.policyVersion === 't64-class-vat-v1' &&
      (t.taxBps !== (t.customerClass === 'commercial' ? 750 : 0) ||
       t.taxAmountKobo !== (t.taxBps ? commercialVatKobo(t.subtotalKobo) : 0) ||
       !text(t.splitCode) || t.splitCode.trim() === '000')) return hold();
  // Legacy tax/rounding is replayed verbatim from audited evidence, not recomputed.
  return structuredClone(t);
}
export function planPersistedInvoice(record: any): BillingTerms {
  const t = validateBillingTerms(record.billingTerms);
  if (record.splitCode != null && typeof record.splitCode !== 'string') return hold();
  if (toKobo(record.amount) !== t.unitAmountKobo || record.quantity !== t.quantity ||
      (record.splitCode || null) !== t.splitCode) return hold();
  if (record.billingMonth != null && record.billingMonth !== t.billingMonth) return hold();
  if (record.month != null && record.month !== t.billingMonth) {
    // Platform saveData stores a zero-based calendar month alongside YYYY-MM.
    // The immutable canonical month pins both year and calendar position on ALL policies.
    const zeroBasedMonth = Number(t.billingMonth.slice(5)) - 1;
    if (record.month !== zeroBasedMonth && record.month !== String(zeroBasedMonth)) return hold();
  }
  if (record.nameBin != null && record.nameBin !== t.serviceName) return hold();
  for (const field of ['customerClass', 'customerType']) {
    if (record[field] != null && record[field] !== t.customerClass) return hold();
  }
  return t;
}
/** State compatibility is deliberately an allowlist, never "anything not paid". */
export function invoiceReadyState(record: any): boolean {
  return record.transcationId === '000' &&
    [undefined, null, '', '000'].includes(record.quickbookInvoices) &&
    (record.status === false || record.status === 'false') &&
    [undefined, null, 'queued'].includes(record.billingState);
}
export function invoiceEligible(record: any): boolean {
  // A readiness flag alone is not evidence; legacy absent/null states still need terms.
  try { planPersistedInvoice(record); } catch { return false; }
  return invoiceReadyState(record) && record.invoiceIssuance == null;
}
export function invoicePreview(record: any) {
  try {
    const plan = planPersistedInvoice(record);
    const eligible = invoiceEligible(record);
    return { eligible, invoiceTotal: plan.totalKobo / 100,
      subtotal: plan.subtotalKobo / 100, vatAmount: plan.taxAmountKobo / 100,
      customerClass: plan.customerClass, billingMonth: plan.billingMonth,
      holdReason: eligible ? null : 'Invoice is held, claimed, issued or requires reconciliation' };
  } catch {
    return { eligible: false, invoiceTotal: null, subtotal: null, vatAmount: null,
      customerClass: null, billingMonth: null, holdReason: 'Review persisted invoice evidence before issuing' };
  }
}
export function paymentRequestFinancials(plan: BillingTerms) {
  return {
    description: `Waste Disposal Service - ${plan.billingMonth}`,
    line_items: [{ name: plan.serviceName, amount: plan.unitAmountKobo, quantity: plan.quantity }],
    ...(plan.taxBps ? { tax: [{ name: 'VAT', amount: plan.taxAmountKobo }] } : {}),
    ...(plan.splitCode && plan.splitCode !== '000' ? { split_code: plan.splitCode } : {}),
    due_date: plan.dueDate,
  };
}
export function assertProviderTotal(invoice: any, plan: BillingTerms): void {
  if (!integer(invoice?.amount, 1) || invoice.amount !== plan.totalKobo) {
    throw new Error('Provider total differs from persisted invoice evidence; reconciliation required');
  }
}
