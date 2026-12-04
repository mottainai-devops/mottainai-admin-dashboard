/**
 * Company Portal Router
 *
 * Provides all tRPC procedures for the independent company portal.
 * Authentication: PIN-based JWT (companyId + PIN → JWT → all portal procedures).
 *
 * Data segregation: every procedure is strictly scoped to the authenticated
 * company's lot codes and split codes — no cross-company data leakage.
 */

import { z } from 'zod';
import { router, publicProcedure, protectedProcedure } from '../_core/trpc';
import { TRPCError } from '@trpc/server';
import * as jose from 'jose';
import { Company } from '../models/Company';
import { Customer } from '../models/Customer';
import { MonthlyBillData } from '../models/MonthlyBillData';
import { getOrCreateCustomer } from '../services/paystackService';
import {
  getZohoContacts,
  getZohoInvoices,
  getZohoPayments,
  getAuthorizationUrl,
  isZohoConnected,
} from '../services/zohoService';
import axios from 'axios';
import mongoose from 'mongoose';
import { assertProviderTotal, invoicePreview, paymentRequestFinancials } from '../../shared/billingTerms';
import { executeInvoiceBatch, invoiceRecordRevision, mongoInvoiceBatchStore, prepareInvoiceBatch, type PreparedBatch } from '../services/persistedInvoiceBatch';
import { getMongoDb } from '../mongodb';
import { resolveInvoicePayer } from '../services/persistedInvoicePayer';

// ─── JWT Helpers ──────────────────────────────────────────────────────────────

const PORTAL_JWT_EXPIRY = '8h';
const PORTAL_JWT_ISSUER = 'mottainai-company-portal';

function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET || 'mottainai-portal-secret';
  return new TextEncoder().encode(secret);
}

export async function signPortalToken(companyId: string, companyName: string): Promise<string> {
  const secret = getJwtSecret();
  return new jose.SignJWT({ companyId, companyName, type: 'company-portal' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setIssuer(PORTAL_JWT_ISSUER)
    .setExpirationTime(PORTAL_JWT_EXPIRY)
    .sign(secret);
}

export async function verifyPortalToken(token: string): Promise<{ companyId: string; companyName: string }> {
  try {
    const secret = getJwtSecret();
    const { payload } = await jose.jwtVerify(token, secret, { issuer: PORTAL_JWT_ISSUER });
    if (payload.type !== 'company-portal' || !payload.companyId) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid portal token' });
    }
    return {
      companyId: payload.companyId as string,
      companyName: payload.companyName as string,
    };
  } catch {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Portal session expired. Please log in again.' });
  }
}

// ─── Portal Procedure Middleware ──────────────────────────────────────────────

/**
 * A procedure that requires a valid company portal JWT.
 * Injects { companyId, companyName } into context via input.portalToken.
 *
 * We use publicProcedure + manual token verification because the portal uses
 * a separate JWT from the admin dashboard's Manus OAuth session.
 */
const portalTokenSchema = z.object({ portalToken: z.string() });

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Get the split codes and lot codes for a company.
 * Used to scope all data queries.
 */
async function getCompanyScope(companyId: string) {
  const company = await Company.findOne({ companyId }).lean();
  if (!company) throw new TRPCError({ code: 'NOT_FOUND', message: 'Company not found' });
  if (company.companyId !== companyId) throw new TRPCError({ code: 'FORBIDDEN', message: 'Company identity is not established' });
  if (!company.portalEnabled) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Portal access is not enabled for this company. Please contact Mottainai.' });
  }

  const lotCodes = company.operationalLots.map((l) => l.lotCode);

  // Collect all split codes (from stored fields + webhook URLs)
  const splitCodes = new Set<string>();
  if (company.paystackSplitCodeResidential) splitCodes.add(company.paystackSplitCodeResidential);
  if (company.paystackSplitCodeCommercial) splitCodes.add(company.paystackSplitCodeCommercial);

  // Also extract from webhook URLs (for legacy companies)
  const splRegex = /\/(SPL_[A-Za-z0-9]+)/g;
  for (const lot of company.operationalLots) {
    for (const url of [lot.paytWebhook, lot.monthlyWebhook]) {
      if (!url) continue;
      splRegex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = splRegex.exec(url)) !== null) splitCodes.add(m[1]);
    }
  }

  return {
    company,
    lotCodes,
    splitCodes: Array.from(splitCodes),
  };
}

// Token companyId is the login alias; only the server-resolved company _id is
// the immutable capture owner. Shared settlement splits are NOT a tenant key.
export function portalBillingScope(company: any, lotCodes: string[], splitCodes: string[]) {
  if (!company._id || !company.companyId) throw new TRPCError({ code: 'FORBIDDEN', message: 'Billing ownership is not established' });
  // Native rows may lack a separate lotCode. Owner evidence is mandatory regardless;
  // when a lot is saved, it must belong to the operator, not a client-supplied lot.
  return { billingOwnerCompanyId: String(company._id), splitCode: { $in: splitCodes },
    $and: [{ $or: [{ lotCode: { $in: lotCodes } }, { lotCode: null }] }] };
}
function inBillingScope(record: any, scope: ReturnType<typeof portalBillingScope>) {
  return record.billingOwnerCompanyId === scope.billingOwnerCompanyId &&
    (record.lotCode == null || scope.$and[0].$or[0].lotCode?.$in.includes(record.lotCode)) &&
    scope.splitCode.$in.includes(record.splitCode);
}
export function serializePortalBillingRecord(record: any, preview = false) {
  const safe = { _id: String(record._id), buildingId: record.buildingId,
    amount: record.amount, quantity: record.quantity, nameBin: record.nameBin, splitCode: record.splitCode,
    month: record.billingMonth ?? record.month, createdAt: record.createdAt,
    transcationId: record.transcationId, status: record.status, isMonthly: record.isMonthly };
  return preview ? { ...safe, ...invoicePreview(record), invoiceRevision: invoiceRecordRevision(record) } : safe;
}

// In-memory batch job store (same pattern as billing.ts)
const portalBatchJobs = new Map<string, {
  status: 'running' | 'done' | 'failed';
  companyId: string;
  total: number;
  processed: number;
  success: number;
  failed: number;
  skipped: number;
  errors: string[];
  startedAt: Date;
  completedAt?: Date;
}>();

// ─── Router ───────────────────────────────────────────────────────────────────

export const companyPortalRouter = router({

  // ── Authentication ──────────────────────────────────────────────────────────

  /**
   * Login with companyId + PIN.
   * Returns a signed JWT for subsequent portal API calls.
   */
  login: publicProcedure
    .input(z.object({
      companyId: z.string().min(1),
      pin: z.string().min(4).max(8),
    }))
    .mutation(async ({ input }) => {
      const company = await Company.findOne({
        companyId: input.companyId,
        pin: input.pin,
        active: true,
        companyType: 'independent',
      }).lean();

      if (!company) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'Invalid company ID or PIN. Please check your credentials.',
        });
      }

      if (!company.portalEnabled) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Portal access is not yet enabled for your company. Please contact Mottainai.',
        });
      }

      const token = await signPortalToken(company.companyId, company.companyName);

      return {
        token,
        company: {
          companyId: company.companyId,
          companyName: company.companyName,
          paystackSetupStatus: company.paystackSetupStatus,
          zohoSetupStatus: company.zohoSetupStatus,
          portalEnabled: company.portalEnabled,
        },
      };
    }),

  /**
   * Get the authenticated company's profile.
   */
  me: publicProcedure
    .input(portalTokenSchema)
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { company, lotCodes, splitCodes } = await getCompanyScope(companyId);

      const zohoConnected = await isZohoConnected(companyId);

      return {
        companyId: company.companyId,
        companyName: company.companyName,
        companyType: company.companyType,
        operationalLots: company.operationalLots,
        lotCodes,
        splitCodes,
        paystackSetupStatus: company.paystackSetupStatus,
        paystackSubaccountCode: company.paystackSubaccountCode,
        paystackSplitCodeResidential: company.paystackSplitCodeResidential,
        paystackSplitCodeCommercial: company.paystackSplitCodeCommercial,
        paystackPercentageCharge: company.paystackPercentageCharge,
        zohoSetupStatus: company.zohoSetupStatus,
        zohoOrganizationId: company.zohoOrganizationId,
        zohoConnected,
        portalEnabled: company.portalEnabled,
      };
    }),

  // ── Dashboard KPIs ──────────────────────────────────────────────────────────

  /**
   * Dashboard summary: customers, pickups, revenue, outstanding invoices.
   */
  dashboardStats: publicProcedure
    .input(portalTokenSchema)
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { company, lotCodes, splitCodes } = await getCompanyScope(companyId);
      const billingScope = portalBillingScope(company, lotCodes, splitCodes);

      const [
        totalCustomers,
        totalBillingRecords,
        yetToBillCount,
        billedCount,
        totalBilledAmount,
        totalOutstandingAmount,
      ] = await Promise.all([
        // Total customers in the company's lots
        Customer.countDocuments({ lotCode: { $in: lotCodes } }),

        // Total billing records
        MonthlyBillData.countDocuments({ ...billingScope }),

        // Yet to bill
        MonthlyBillData.countDocuments({
          ...billingScope,
          transcationId: '000',
        }),

        // Billed
        MonthlyBillData.countDocuments({
          ...billingScope,
          transcationId: { $nin: ['000', null, ''] },
        }),

        // Total billed amount
        MonthlyBillData.aggregate([
          { $match: { ...billingScope, transcationId: { $nin: ['000', null, ''] } } },
          { $group: { _id: null, total: { $sum: '$amount' } } },
        ]).then((r) => r[0]?.total || 0),

        // Total outstanding (yet to bill)
        MonthlyBillData.aggregate([
          { $match: { ...billingScope, transcationId: '000' } },
          { $group: { _id: null, total: { $sum: '$amount' } } },
        ]).then((r) => r[0]?.total || 0),
      ]);

      return {
        totalCustomers,
        totalBillingRecords,
        yetToBillCount,
        billedCount,
        totalBilledAmount,
        totalOutstandingAmount,
        collectionRate: totalBillingRecords > 0
          ? Math.round((billedCount / totalBillingRecords) * 100)
          : 0,
      };
    }),

  // ── Customers ───────────────────────────────────────────────────────────────

  getCustomers: publicProcedure
    .input(portalTokenSchema.extend({
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(50),
      search: z.string().optional(),
      customerType: z.string().optional(),
    }))
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { lotCodes } = await getCompanyScope(companyId);

      const filter: any = { lotCode: { $in: lotCodes } };
      if (input.search) {
        filter.$or = [
          { fullName: { $regex: input.search, $options: 'i' } },
          { email: { $regex: input.search, $options: 'i' } },
          { buildingId: { $regex: input.search, $options: 'i' } },
        ];
      }
      if (input.customerType) filter.customerType = input.customerType;

      const skip = (input.page - 1) * input.limit;
      const [customers, total] = await Promise.all([
        Customer.find(filter).sort({ createdAt: -1 }).skip(skip).limit(input.limit).lean(),
        Customer.countDocuments(filter),
      ]);

      return { customers, total, page: input.page, totalPages: Math.ceil(total / input.limit) };
    }),

  // ── Billing Records ─────────────────────────────────────────────────────────

  getBillingRecords: publicProcedure
    .input(portalTokenSchema.extend({
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(50),
      status: z.enum(['all', 'billed', 'yet_to_bill']).default('all'),
      month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
    }))
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { company, lotCodes, splitCodes } = await getCompanyScope(companyId);
      const billingScope = portalBillingScope(company, lotCodes, splitCodes);

      const filter: any = { ...billingScope };
      if (input.status === 'billed') filter.transcationId = { $nin: ['000', null, ''] };
      if (input.status === 'yet_to_bill') filter.transcationId = '000';
      if (input.month) filter.$or = [{ billingMonth: input.month }, { 'billingTerms.billingMonth': input.month }];

      const skip = (input.page - 1) * input.limit;
      const [records, total] = await Promise.all([
        MonthlyBillData.find(filter).select('_id buildingId amount quantity nameBin splitCode month billingMonth createdAt transcationId status isMonthly billingOwnerCompanyId lotCode')
          .sort({ createdAt: -1 }).skip(skip).limit(input.limit).lean(),
        MonthlyBillData.countDocuments(filter),
      ]);

      return { records: records.filter(record => inBillingScope(record, billingScope)).map(record => serializePortalBillingRecord(record)), total, page: input.page, totalPages: Math.ceil(total / input.limit) };
    }),

  // ── Batch Invoicing (Company-Scoped) ────────────────────────────────────────

  getBatchPreview: publicProcedure
    .input(portalTokenSchema.extend({
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(50),
    }))
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { company, lotCodes, splitCodes } = await getCompanyScope(companyId);
      const billingScope = portalBillingScope(company, lotCodes, splitCodes);

      const filter = {
        ...billingScope,
        transcationId: '000',
      };

      const skip = (input.page - 1) * input.limit;
      const [records, total, totalAmountResult] = await Promise.all([
        MonthlyBillData.find(filter).sort({ createdAt: -1 }).skip(skip).limit(input.limit).lean(),
        MonthlyBillData.countDocuments(filter),
        MonthlyBillData.aggregate([
          { $match: filter },
          { $group: { _id: null, total: { $sum: '$amount' } } },
        ]),
      ]);

      return {
        records: records.filter(record => inBillingScope(record, billingScope)).map(record => serializePortalBillingRecord(record, true)),
        total,
        totalAmount: totalAmountResult[0]?.total || 0,
        amountLabel: 'Persisted pre-tax unit amounts; use validated invoice totals for issuance',
        page: input.page,
        totalPages: Math.ceil(total / input.limit),
      };
    }),

  triggerBatch: publicProcedure
    .input(portalTokenSchema.extend({
      recordIds: z.array(z.string()).min(1).max(100),
      dryRun: z.boolean().default(false),
      expectedTotalKobo: z.number().int().positive(),
      expectedRevisions: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
    }))
    .mutation(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { company, lotCodes, splitCodes } = await getCompanyScope(companyId);
      const billingScope = portalBillingScope(company, lotCodes, splitCodes);

      // Load every selection in company scope: no eligible-subset substitution.
      const store = mongoInvoiceBatchStore(MonthlyBillData.collection,
        id => new mongoose.Types.ObjectId(id), billingScope);
      const selectedRecords = await store.load(input.recordIds);
      for (const record of selectedRecords) {
        if (!inBillingScope(record, billingScope)) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Entire batch held: billing ownership is not established' });
        if ((record.splitCode || '').toUpperCase().includes('LASIKA06') ||
          (record.lotCode || '').toUpperCase().includes('LASIKA06')) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Entire batch held: selected issuer is excluded' });
        }
      }
      const jobId = `portal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const batch = await prepareInvoiceBatch(store, input.recordIds, jobId, input.dryRun,
        { totalKobo: input.expectedTotalKobo, revisions: input.expectedRevisions });
      if (input.dryRun) {
        return { dryRun: true, eligible: batch.invoices.length, totalAmount: batch.totalKobo / 100,
          message: 'Dry run validated all selected persisted invoices; no provider calls' };
      }

      // Start background job
      portalBatchJobs.set(jobId, {
        status: 'running',
        companyId,
        total: batch.invoices.length,
        processed: 0,
        success: 0,
        failed: 0,
        skipped: 0,
        errors: [],
        startedAt: new Date(),
      });

      // Fire and forget
      processBatchInBackground(jobId, batch, billingScope).catch((err) => {
        const job = portalBatchJobs.get(jobId);
        if (job) {
          job.status = 'failed';
          job.errors.push('Batch held; review persisted evidence and reconcile any uncertain provider outcome');
        }
      });

      return { jobId, total: batch.invoices.length, totalAmount: batch.totalKobo / 100, dryRun: false };
    }),

  getBatchJobStatus: publicProcedure
    .input(portalTokenSchema.extend({ jobId: z.string() }))
    .query(async ({ input }) => {
      const job = portalBatchJobs.get(input.jobId);
      const { companyId } = await verifyPortalToken(input.portalToken);
      if (!job || job.companyId !== companyId) throw new TRPCError({ code: 'NOT_FOUND', message: 'Job not found' });
      return job;
    }),

  // ── Webhooks ────────────────────────────────────────────────────────────────

  getWebhookHealth: publicProcedure
    .input(portalTokenSchema)
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const { company } = await getCompanyScope(companyId);

      const results = [];
      for (const lot of company.operationalLots) {
        for (const [type, url] of [['payt', lot.paytWebhook], ['monthly', lot.monthlyWebhook]] as const) {
          if (!url) continue;
          try {
            const start = Date.now();
            const resp = await axios.get(url, { timeout: 5000, validateStatus: () => true });
            results.push({
              lotCode: lot.lotCode,
              lotName: lot.lotName,
              type,
              url,
              status: resp.status < 500 ? 'healthy' : 'degraded',
              httpStatus: resp.status,
              responseMs: Date.now() - start,
            });
          } catch {
            results.push({
              lotCode: lot.lotCode,
              lotName: lot.lotName,
              type,
              url,
              status: 'unreachable',
              httpStatus: 0,
              responseMs: 0,
            });
          }
        }
      }

      return {
        lots: results,
        healthy: results.filter((r) => r.status === 'healthy').length,
        degraded: results.filter((r) => r.status === 'degraded').length,
        unreachable: results.filter((r) => r.status === 'unreachable').length,
      };
    }),

  // ── Zoho Integration ────────────────────────────────────────────────────────

  getZohoAuthUrl: publicProcedure
    .input(portalTokenSchema)
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const url = getAuthorizationUrl(companyId);
      return { url };
    }),

  getZohoContacts: publicProcedure
    .input(portalTokenSchema.extend({ page: z.number().min(1).default(1) }))
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const company = await Company.findOne({ companyId }).lean();
      if (!company?.zohoOrganizationId) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Zoho Books is not connected. Please connect in Settings.' });
      }
      return getZohoContacts(companyId, company.zohoOrganizationId, input.page);
    }),

  getZohoInvoices: publicProcedure
    .input(portalTokenSchema.extend({ page: z.number().min(1).default(1) }))
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const company = await Company.findOne({ companyId }).lean();
      if (!company?.zohoOrganizationId) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Zoho Books is not connected. Please connect in Settings.' });
      }
      return getZohoInvoices(companyId, company.zohoOrganizationId, input.page);
    }),

  getZohoPayments: publicProcedure
    .input(portalTokenSchema.extend({ page: z.number().min(1).default(1) }))
    .query(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const company = await Company.findOne({ companyId }).lean();
      if (!company?.zohoOrganizationId) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'Zoho Books is not connected. Please connect in Settings.' });
      }
      return getZohoPayments(companyId, company.zohoOrganizationId, input.page);
    }),

  // ── Settings ────────────────────────────────────────────────────────────────

  changePin: publicProcedure
    .input(portalTokenSchema.extend({
      currentPin: z.string().min(4).max(8),
      newPin: z.string().min(6).max(8),
    }))
    .mutation(async ({ input }) => {
      const { companyId } = await verifyPortalToken(input.portalToken);
      const company = await Company.findOne({ companyId });
      if (!company) throw new TRPCError({ code: 'NOT_FOUND', message: 'Company not found' });
      if (company.pin !== input.currentPin) {
        throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Current PIN is incorrect' });
      }
      company.pin = input.newPin;
      await company.save();
      return { success: true };
    }),
});

// ─── Background Batch Processor ───────────────────────────────────────────────

async function processBatchInBackground(
  jobId: string,
  batch: PreparedBatch,
  billingScope: ReturnType<typeof portalBillingScope>
): Promise<void> {
  const job = portalBatchJobs.get(jobId)!;
  const key = process.env.PAYSTACK_SECRET_KEY;
  const store = mongoInvoiceBatchStore(MonthlyBillData.collection,
    id => new mongoose.Types.ObjectId(id), billingScope);
  if (!key) {
    for (const item of batch.invoices) await store.release(item.id, batch.claimId);
    throw new Error('Invoice provider is not configured');
  }
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  await executeInvoiceBatch(store, batch, async ({ record, plan }) => {
    if (!inBillingScope(record, billingScope)) throw new Error('Invoice held: billing ownership changed');
    const contact = await resolveInvoicePayer(await getMongoDb(), record);
    const customer = await getOrCreateCustomer(contact.email, contact.fullName, contact.phone);
    if (!customer?.customer_code) throw new Error('Could not resolve invoice customer');
    const invoiceData = {
      ...paymentRequestFinancials(plan), customer: customer.customer_code, send_notification: false,
    };
    const response = await axios.post('https://api.paystack.co/paymentrequest', invoiceData, { headers });
    if (!response.data.status) throw new Error('Invoice request failed');
    assertProviderTotal(response.data.data, plan);
    await new Promise(resolve => setTimeout(resolve, 1500));
    // Keep the established numeric transaction ID field contract.
    return response.data.data?.id != null ? String(response.data.data.id) : '';
  }, outcome => { job[outcome]++; job.processed++; }, async transactionId => {
    const response = await axios.post(`https://api.paystack.co/paymentrequest/notify/${encodeURIComponent(transactionId)}`, {}, { headers });
    if (!response.data.status) throw new Error('Invoice notification failed; invoice remains issued');
  });
  job.status = 'done';
  job.completedAt = new Date();
}
