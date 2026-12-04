# Admin and company portal: persisted VAT replay

These two issuers replay the Platform/Native `billingTerms` contract. They do not capture new tariffs, infer class from a building/bin/split, or repair historical records.

## Amount and persistence contract

`monthlybilldatas.amount` is **pre-tax unit Naira**. `quantity` is the original multiplier. `billingTerms` stores `policyVersion`, `customerClass`, `unitAmountKobo`, `quantity`, `subtotalKobo`, `taxBps`, `taxAmountKobo`, `totalKobo`, `splitCode`, `billingMonth`, `provenance`, `serviceName`, `dueDate`, `zohoTaxId`, and optional `zohoItemId`.

For `t64-class-vat-v1`, commercial VAT is 750 basis points (7.5%) on the extended pre-tax units, rounded half-up in kobo. Residential has zero VAT and the Paystack request omits `tax`. Amount, quantity, split, available canonical month/class/service evidence and terms must reconcile before issuance. Original due dates are retained.

`legacy-authoritative-v1` replays original supported tax amounts and rounding verbatim, including historical residential VAT. It must be supplied from audited original evidence, not reconstructed from today's rate or class. Historical numeric month attributes are not rewritten; the audited canonical billing month must be present in the terms. This Admin adapter deliberately holds legacy terms with null/unknown class or month, even though the Platform compatibility envelope can represent those as unknown. A missing class must not become a residential default, and an absent month must not become today's month.

The optional Mixed schema attributes have no defaults or backfill. This patch changes no tariffs, issued records, accrued financial terms, other issuers, or split configuration.

## Batch and notification safety

Both mutation inputs require `expectedTotalKobo` and `expectedRevisions`, derived from the actual preview. A stale revision or changed total holds the entire selection, even when the replacement record is internally consistent. Duplicate, missing, out-of-company-scope, paid, issued, other-issuer-issued, claimed, unknown, or inconsistent members are not silently dropped. Portal issuer exclusions remain enforced.

Every selected record is validated before any provider/customer call. All records must be atomically claimed with compare-and-set predicates before background work starts. The durable `invoiceIssuance` protocol is `claimed` → `uncertain` → `issued`, with `claimId` identifying ownership. Only this owner's unattempted claims are released. Before provider work, queued evidence is revalidated and attempt markers compare exact price/identity evidence.

Provider invoices are created without automatic notification. Returned totals, when supplied, must match the persisted expected total. Only after invoice ID persistence does the separate provider notification run. An ambiguous provider result, amount mismatch, persistence failure or notification failure stops remaining work; an attempted record is never blindly reissued. A failed notification can leave a valid invoice issued and needs notification-only reconciliation.

The browser shows exact tax-inclusive invoice totals, not summed unit amounts. Selection is page-scoped to avoid partial cross-page confirmation totals. The fixed-billing portal consumer requires a complete company preview; it cannot claim to notify all ledger balances using a truncated preview.

## Validation and release limits

Offline tests cover residential omission, commercial tax, half-kobo rounding, exact quantity/split/month/due date, legacy tax preservation, unknown/conflicting/missing evidence, full-selection holds, stale previews, company scope, owned claims, uncertain outcomes and notification ordering. All provider/database behavior is mocked; no provider, production, deployment, cache refresh or migration calls are authorized by these tests.

Release requires coordinated Platform/Native terms persistence and matching claim semantics across every active issuer. Existing work without authoritative known class/month/original tax remains held pending reviewed evidence, with no automatic migration. Worker restart recovery for durable claimed/uncertain records and provider notification behavior require controlled release validation. The job status map is still process-local; durable record claims survive a restart and require explicit reconciliation rather than an automatic retry.

No full build or deployment is included. Full repository TypeScript diagnostics must be compared to the unchanged main baseline; unrelated baseline errors are not repaired in this patch.
