import { adminProcedure, router, publicProcedure } from '../_core/trpc';
import { z } from 'zod';
import {
  getOverallStats,
  getCompanyBreakdown,
  getLotBreakdown,
  getMonthlyTrends,
  generateBillingCSV,
  getReconciliation,
} from '../services/billingAnalytics';
import { getMongoDb } from '../mongodb';
import { assertProviderTotal, invoicePreview, paymentRequestFinancials } from '../../shared/billingTerms';
import { executeInvoiceBatch, invoiceRecordRevision, mongoInvoiceBatchStore, prepareInvoiceBatch, type PreparedBatch } from '../services/persistedInvoiceBatch';

// ============================================================
// In-memory job store for batch reinvoice jobs
// ============================================================
interface BatchJob {
  status: 'running' | 'completed' | 'failed';
  startedAt: Date;
  total: number;
  processed: number;
  success: number;
  failed: number;
  skipped: number;
  dryRun: boolean;
  errors: Array<{ id: string; buildingId?: string; error: string }>;
}

export function serializeBatchReinvoicePreviewRecord(record: any, customer: any) {
  const email = customer?.email || null;
  const phone = customer?.phone || null;
  return {
    _id: record._id.toString(),
    buildingId: record.buildingId,
    amount: record.amount,
    quantity: record.quantity,
    nameBin: record.nameBin,
    splitCode: record.splitCode,
    createdAt: record.createdAt,
    isMonthly: record.isMonthly,
    month: record.month,
    ...invoicePreview(record),
    invoiceRevision: invoiceRecordRevision(record),
    customerName: customer?.fullName || 'Unknown',
    hasValidEmail: !!(email && !email.includes('null') && email.includes('@')),
    hasValidPhone: !!(phone && phone.length >= 7),
  };
}

export function serializeBatchJobForAdmin(job: BatchJob) {
  return {
    status: job.status,
    startedAt: job.startedAt,
    total: job.total,
    processed: job.processed,
    success: job.success,
    failed: job.failed,
    skipped: job.skipped,
    dryRun: job.dryRun,
    errors: job.errors.slice(0, 10).map(({ id, buildingId }) => ({
      id,
      buildingId,
      error: 'Invoice request failed',
    })),
  };
}

const batchJobStore: Record<string, BatchJob> = {};

// ============================================================
// Paystack helpers — run entirely within this server
// ============================================================
function getPaystackToken(): string {
  const key = process.env.PAYSTACK_SECRET_KEY;
  if (!key) throw new Error('PAYSTACK_SECRET_KEY is not set in dashboard environment');
  return key;
}

async function paystackRequest(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`https://api.paystack.co${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${getPaystackToken()}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.message || `Paystack ${res.status}`);
  return json.data;
}

/** Find or create a Paystack customer and return their customer_code */
async function getOrCreateCustomer(email: string, fullName: string, phone?: string): Promise<string> {
  // Normalise email — fall back to billing address
  const safeEmail = email && !email.includes('null') && email.includes('@')
    ? email.toLowerCase().trim()
    : 'billing@mottainai.africa';

  // Search for existing customer by email
  try {
    const existing = await paystackRequest('GET', `/customer/${encodeURIComponent(safeEmail)}`);
    if (existing?.customer_code) return existing.customer_code;
  } catch {
    // Not found — create below
  }

  const nameParts = (fullName || 'Unknown Customer').trim().split(/\s+/);
  const created = await paystackRequest('POST', '/customer', {
    first_name: nameParts[0] || fullName,
    last_name: nameParts.slice(1).join(' ') || nameParts[0],
    email: safeEmail,
    phone: phone || undefined,
  });
  return created.customer_code;
}

/** Sleep helper for rate limiting */
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// ============================================================
// Background batch processor
// ============================================================
async function processBatchInBackground(jobId: string, batch: PreparedBatch) {
  const job = batchJobStore[jobId];
  const db = await getMongoDb();
  const { ObjectId } = await import('mongodb');
  const store = mongoInvoiceBatchStore(db.collection('monthlybilldatas'), id => new ObjectId(id));
  await executeInvoiceBatch(store, batch, async ({ record, plan }) => {
      // Customer contact lookup is not price/class evidence.
      let customerName = 'Unknown Customer';
      let customerEmail = '';
      let customerPhone: string | undefined;
      if (record.userId) {
        try {
          const custOid = new ObjectId(record.userId.toString());
          const cust = await db.collection('customerdatas').findOne({ _id: custOid });
          if (cust) {
            customerName = cust.fullName || 'Unknown Customer';
            customerEmail = cust.email || '';
            customerPhone = cust.phone || undefined;
          }
        } catch { /* use defaults */ }
      }
      const customerCode = await getOrCreateCustomer(customerEmail, customerName, customerPhone);
      const invoice = await paystackRequest('POST', '/paymentrequest', {
        ...paymentRequestFinancials(plan), customer: customerCode, send_notification: false,
      });
      assertProviderTotal(invoice, plan);
      await sleep(1500);
      return invoice?.id != null ? String(invoice.id) : '';
  }, outcome => { job[outcome]++; job.processed++; }, async transactionId => {
    await paystackRequest('POST', `/paymentrequest/notify/${encodeURIComponent(transactionId)}`);
  });
  job.status = 'completed';
}

// ============================================================
// Router
// ============================================================
export const billingRouter = router({
  // Get overall billing statistics
  getStats: publicProcedure
    .input(
      z.object({
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      const startDate = input?.startDate ? new Date(input.startDate) : undefined;
      const endDate = input?.endDate ? new Date(input.endDate) : undefined;
      return await getOverallStats(startDate, endDate);
    }),

  getCompanyBreakdown: publicProcedure.query(async () => {
    return await getCompanyBreakdown();
  }),

  getLotBreakdown: publicProcedure.query(async () => {
    return await getLotBreakdown();
  }),

  getMonthlyTrends: publicProcedure.query(async () => {
    return await getMonthlyTrends();
  }),

  exportCompanyCSV: adminProcedure.query(async () => {
    const data = await getCompanyBreakdown();
    const csv = generateBillingCSV(data);
    return { csv };
  }),

  exportLotCSV: adminProcedure.query(async () => {
    const data = await getLotBreakdown();
    const csv = generateBillingCSV(data);
    return { csv };
  }),

  getReconciliation: adminProcedure
    .input(
      z.object({
        page: z.number().optional(),
        limit: z.number().optional(),
        status: z.enum(['paid', 'invoiced', 'yet_to_bill', 'not_billed', 'free', 'all']).optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        buildingId: z.string().optional(),
        lotCode: z.string().optional(),
        billingType: z.enum(['payt', 'monthly', 'all']).optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      return await getReconciliation({
        page: input?.page,
        limit: input?.limit,
        status: input?.status,
        startDate: input?.startDate ? new Date(input.startDate) : undefined,
        endDate: input?.endDate ? new Date(input.endDate) : undefined,
        buildingId: input?.buildingId,
        lotCode: input?.lotCode,
        billingType: input?.billingType,
      });
    }),

  exportReconciliationCSV: adminProcedure
    .input(
      z.object({
        status: z.enum(['paid', 'invoiced', 'yet_to_bill', 'not_billed', 'free', 'all']).optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        buildingId: z.string().optional(),
        lotCode: z.string().optional(),
        billingType: z.enum(['payt', 'monthly', 'all']).optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      const result = await getReconciliation({
        page: 1,
        limit: 10000,
        status: input?.status,
        startDate: input?.startDate ? new Date(input.startDate) : undefined,
        endDate: input?.endDate ? new Date(input.endDate) : undefined,
        buildingId: input?.buildingId,
        lotCode: input?.lotCode,
        billingType: input?.billingType,
      });
      const csvData = result.records.map((r: any) => ({
        customerId: r.buildingId, // MCU Customer ID
        buildingId: r.buildingId,
        customerType: r.customerType,
        binType: r.binType,
        binQuantity: r.binQuantity,
        pickupAmount: r.amount || 0,
        pickupDate: r.pickUpDate,
        billingStatus: r.billingStatus,
        billingAmount: r.billingRecord?.amount || 0,
        paystackInvoiceId: r.billingRecord?.transcationId || '',
        zohoInvoiceId: r.billingRecord?.quickbookInvoices || '',
        paidAt: r.billingRecord?.paidAt || '',
        createdAt: r.createdAt,
      }));
      const csv = generateBillingCSV(csvData);
      return { csv };
    }),

  // ============================================================
  // BATCH RE-INVOICING — runs entirely within this server
  // ============================================================

  /** Preview yet-to-bill records (paginated, with filters) */
  getBatchReinvoicePreview: adminProcedure
    .input(
      z.object({
        page: z.number().min(1).default(1),
        limit: z.number().min(1).max(200).default(50),
        splitCode: z.string().optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      const db = await getMongoDb();
      const page = input?.page ?? 1;
      const limit = input?.limit ?? 50;
      const skip = (page - 1) * limit;

      const query: any = { transcationId: '000', amount: { $gt: 0 } };
      if (input?.splitCode) query.splitCode = input.splitCode;
      if (input?.dateFrom || input?.dateTo) {
        query.createdAt = {};
        if (input?.dateFrom) query.createdAt.$gte = new Date(input.dateFrom);
        if (input?.dateTo) query.createdAt.$lte = new Date(input.dateTo);
      }

      const total = await db.collection('monthlybilldatas').countDocuments(query);
      const records = await db.collection('monthlybilldatas')
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();

      // Enrich with customer data
      const { ObjectId } = await import('mongodb');
      const userIds = [...new Set(records.map((r: any) => r.userId).filter(Boolean))];
      const validObjectIds = userIds.filter((id: any) => {
        try { new ObjectId(id); return true; } catch { return false; }
      });
      const customers = validObjectIds.length > 0
        ? await db.collection('customerdatas')
            .find({ _id: { $in: validObjectIds.map((id: any) => new ObjectId(id)) } })
            .toArray()
        : [];
      const custMap: Record<string, any> = {};
      customers.forEach((c: any) => { custMap[c._id.toString()] = c; });

      const enriched = records.map((r: any) => {
        const cust = custMap[r.userId?.toString()] || null;
        return serializeBatchReinvoicePreviewRecord(r, cust);
      });

      // Unique split codes for filter dropdown
      const splitCodes = await db.collection('monthlybilldatas').distinct('splitCode', {
        transcationId: '000', amount: { $gt: 0 }
      });

      // Total amount for current filter
      const amountAgg = await db.collection('monthlybilldatas').aggregate([
        { $match: query },
        { $group: { _id: null, totalAmount: { $sum: '$amount' } } }
      ]).toArray();
      const totalAmount = amountAgg[0]?.totalAmount || 0;

      return {
        total,
        totalAmount,
        amountLabel: 'Persisted pre-tax unit amounts; use validated invoice totals for issuance',
        page,
        pages: Math.ceil(total / limit),
        records: enriched,
        splitCodes: (splitCodes as string[]).filter(Boolean).sort(),
      };
    }),

  /** Get status of a batch job by jobId */
  getBatchJobStatus: adminProcedure
    .input(z.object({ jobId: z.string() }))
    .query(({ input }) => {
      const job = batchJobStore[input.jobId];
      if (!job) return { found: false, job: null };
      return { found: true, job: serializeBatchJobForAdmin(job) };
    }),

  /** Trigger a batch reinvoice job — processes entirely within this server */
  triggerBatchReinvoice: adminProcedure
    .input(
      z.object({
        recordIds: z.array(z.string()).min(1).max(100),
        dryRun: z.boolean().default(false),
        expectedTotalKobo: z.number().int().positive(),
        expectedRevisions: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
      })
    )
    .mutation(async ({ input }) => {
      const jobId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const db = await getMongoDb();
      const { ObjectId } = await import('mongodb');
      const store = mongoInvoiceBatchStore(db.collection('monthlybilldatas'), id => new ObjectId(id));
      const batch = await prepareInvoiceBatch(store, input.recordIds, jobId, input.dryRun,
        { totalKobo: input.expectedTotalKobo, revisions: input.expectedRevisions });

      // Initialise job record
      batchJobStore[jobId] = {
        status: input.dryRun ? 'completed' : 'running',
        startedAt: new Date(),
        total: input.recordIds.length,
        processed: input.dryRun ? input.recordIds.length : 0,
        success: input.dryRun ? input.recordIds.length : 0,
        failed: 0,
        skipped: 0,
        dryRun: input.dryRun,
        errors: [],
      };

      // Fire-and-forget background processing
      if (!input.dryRun) processBatchInBackground(jobId, batch).catch(err => {
        const job = batchJobStore[jobId];
        if (job) {
          job.status = 'failed';
          job.errors.push({ id: 'system', error: err.message });
        }
      });

      return {
        success: true,
        jobId,
        total: input.recordIds.length,
        dryRun: input.dryRun,
        totalAmount: batch.totalKobo / 100,
        message: input.dryRun
          ? `Dry run started for ${input.recordIds.length} records`
          : `Batch job started for ${input.recordIds.length} records`,
      };
    }),

  // ============================================================
  // MONTHLY BILLING MANAGEMENT (Gap 6)
  // ============================================================

  /**
   * List Monthly Billing records (isMonthly: true) with filters.
   * Used by the new Monthly Billing Management page in the admin dashboard.
   */
  listMonthlyBillingRecords: adminProcedure
    .input(
      z.object({
        page: z.number().min(1).default(1),
        limit: z.number().min(1).max(200).default(50),
        splitCode: z.string().optional(),
        month: z.string().optional(),       // e.g. "2024-11"
        status: z.enum(['paid', 'invoiced', 'yet_to_bill', 'all']).default('all'),
        buildingId: z.string().optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
      }).optional()
    )
    .query(async ({ input }) => {
      const db = await getMongoDb();
      const page = input?.page ?? 1;
      const limit = input?.limit ?? 50;
      const skip = (page - 1) * limit;

      // Only Monthly Billing records
      const query: any = { isMonthly: true };
      if (input?.splitCode) query.splitCode = input.splitCode;
      if (input?.buildingId) query.buildingId = { $regex: input.buildingId, $options: 'i' };
      if (input?.month) query.month = input.month;
      if (input?.dateFrom || input?.dateTo) {
        query.createdAt = {};
        if (input?.dateFrom) query.createdAt.$gte = new Date(input.dateFrom);
        if (input?.dateTo) query.createdAt.$lte = new Date(input.dateTo);
      }
      // Status filter
      if (input?.status === 'paid') {
        query.status = 'true';
        query.transcationId = { $nin: ['000', '', null] };
      } else if (input?.status === 'invoiced') {
        query.status = { $ne: 'true' };
        query.transcationId = { $nin: ['000', '', null] };
      } else if (input?.status === 'yet_to_bill') {
        query.transcationId = { $in: ['000', ''] };
      }

      const [total, records] = await Promise.all([
        db.collection('monthlybilldatas').countDocuments(query),
        db.collection('monthlybilldatas')
          .find(query)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .toArray(),
      ]);

      // Enrich with customer names
      const { ObjectId } = await import('mongodb');
      const userIds = [...new Set(records.map((r: any) => r.userId).filter(Boolean))];
      const validObjectIds = userIds.filter((id: any) => {
        try { new ObjectId(id); return true; } catch { return false; }
      });
      const customers = validObjectIds.length > 0
        ? await db.collection('customerdatas')
            .find({ _id: { $in: validObjectIds.map((id: any) => new ObjectId(id)) } })
            .toArray()
        : [];
      const custMap: Record<string, any> = {};
      customers.forEach((c: any) => { custMap[c._id.toString()] = c; });

      const enriched = records.map((r: any) => {
        const cust = custMap[r.userId?.toString()] || null;
        const txnId = r.transcationId;
        let billingStatus: string;
        if (!txnId || txnId === '000' || txnId === '') billingStatus = 'yet_to_bill';
        else if (r.status === 'true' || r.status === true) billingStatus = 'paid';
        else billingStatus = 'invoiced';
        return {
          _id: r._id.toString(),
          buildingId: r.buildingId,
          userId: r.userId,
          month: r.month,
          amount: r.amount,
          quantity: r.quantity,
          nameBin: r.nameBin,
          splitCode: r.splitCode,
          transcationId: txnId,
          status: r.status,
          billingStatus,
          quickbookInvoices: r.quickbookInvoices,
          createdAt: r.createdAt,
          customerName: cust?.fullName || 'Unknown',
          customerEmail: cust?.email || null,
          customerPhone: cust?.phone || null,
        };
      });

      // Distinct split codes and months for filter dropdowns
      const [splitCodes, months] = await Promise.all([
        db.collection('monthlybilldatas').distinct('splitCode', { isMonthly: true }),
        db.collection('monthlybilldatas').distinct('month', { isMonthly: true }),
      ]);

      // Summary stats for current filter
      const summaryAgg = await db.collection('monthlybilldatas').aggregate([
        { $match: { isMonthly: true, ...(input?.splitCode ? { splitCode: input.splitCode } : {}), ...(input?.month ? { month: input.month } : {}) } },
        { $group: {
          _id: null,
          totalAmount: { $sum: '$amount' },
          paidAmount: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'true'] }, { $not: { $in: ['$transcationId', ['000', '']] } }] }, '$amount', 0] } },
          paidCount: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'true'] }, { $not: { $in: ['$transcationId', ['000', '']] } }] }, 1, 0] } },
          yetToBillCount: { $sum: { $cond: [{ $in: ['$transcationId', ['000', '']] }, 1, 0] } },
          yetToBillAmount: { $sum: { $cond: [{ $in: ['$transcationId', ['000', '']] }, '$amount', 0] } },
          invoicedCount: { $sum: { $cond: [{ $and: [{ $ne: ['$status', 'true'] }, { $not: { $in: ['$transcationId', ['000', '']] } }] }, 1, 0] } },
          invoicedAmount: { $sum: { $cond: [{ $and: [{ $ne: ['$status', 'true'] }, { $not: { $in: ['$transcationId', ['000', '']] } }] }, '$amount', 0] } },
        }}
      ]).toArray();
      const summary = summaryAgg[0] || { totalAmount: 0, paidAmount: 0, paidCount: 0, yetToBillCount: 0, yetToBillAmount: 0, invoicedCount: 0, invoicedAmount: 0 };

      return {
        total,
        pages: Math.ceil(total / limit),
        page,
        records: enriched,
        splitCodes: (splitCodes as string[]).filter(Boolean).sort(),
        months: (months as string[]).filter(Boolean).sort().reverse(),
        summary,
      };
    }),
});
