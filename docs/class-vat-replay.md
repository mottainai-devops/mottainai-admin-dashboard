# Admin and company portal: persisted VAT replay

These issuers replay the Platform/Native `billingTerms` contract. They do not capture tariffs, infer class from a building/bin/split, or repair historical records. Examples and tests are synthetic; no commercial ledger or provider records are included.

## Amount and calendar contract

`monthlybilldatas.amount` is **pre-tax unit Naira**. `quantity` is the original multiplier. Immutable `billingTerms` includes policy version, known customer class, integer-kobo unit/subtotal/tax/total, quantity, original split, authoritative canonical billing month, provenance, original service/due date, and tax/item selections.

For `t64-class-vat-v1`, commercial VAT is 750 basis points (7.5%) on extended pre-tax units, rounded half-up in kobo. Residential has zero VAT and the payment request omits `tax`. New-policy settlement recipient evidence must be nonempty and cannot be null or the `000` sentinel. All row amount/quantity/split/calendar/class/service evidence must reconcile with the frozen terms before issuance.

Platform monthly `saveData` persists both `month: String(Number(billingMonth.slice(5)) - 1)` and `billingMonth: YYYY-MM`. On **both** policies, the Admin adapter accepts an exact canonical month or only its matching zero-based calendar month (number or canonical numeric string). Synthetic January `2026-01` matches `0`; December `2026-12` matches `11`. The pinned terms supply the year; a conflicting saved `billingMonth`, contradictory calendar position, one-based value, padded numeric string, or unknown month representation holds. Saved fields are never rewritten to normalize them.

`legacy-authoritative-v1` preserves audited original tax amounts and rounding verbatim, including historical residential VAT. An original true no-split may remain no-split; a conflicting row split cannot be suppressed or replaced. Legacy terms must contain known class/month and original tax evidence; this adapter does not default unknown class to residential or absent month to today. Missing snapshots require review, not a current tariff lookup.

## Platform state and batch safety

Readiness is an allowlist: `billingState` must be `queued` or an old absent/null state **with complete validated terms**; payment `status` must explicitly be boolean `false` or string `false`. `hold`, `processing`, `invoiced`, `open`, empty, and unknown states hold, even without an Admin `invoiceIssuance`. Existing transaction/other-issuer/claim evidence also holds. Preview, full-selection preparation, pre-provider whole-batch reread, and every Mongo claim/attempt/completion/cleanup CAS enforce these guards.

Both mutation inputs require exact `expectedTotalKobo` and opaque `expectedRevisions` from preview. A stale revision or changed total holds the entire selection. Duplicates, missing/out-of-scope/held/paid/issued/other-issuer-issued/claimed/inconsistent members are never silently dropped. Every member must be claimed before provider work. Native Mongo and Mongoose collection paths use the same adapter.

The durable protocol is `claimed` → `uncertain` → `issued`, with ownership by `claimId`. Exact price, terms, identity, owner, saved month, and readiness evidence is pinned through claim, attempt, and completion. Authenticated scope is conjunctive with row evidence, not an overlapping object spread that could overwrite a pinned split or owner. A concurrent Platform hold is not cleared during cleanup; held or uncertain claims need reconciliation. Successful completion also marks Platform `billingState: invoiced` without changing financial terms.

Provider creation disables automatic notification. The response **must contain an exact positive integer total in kobo** equal to persisted `totalKobo`; missing/null/string/mismatching totals hold. Only an established invoice ID and successful evidence-pinned persistence permit separate notification. Ambiguous provider results, concurrent holds/changes, or failed persistence never notify or blindly retry. A notification failure may leave a valid issued invoice and requires notification-only reconciliation.

## Company ownership and payer boundary

The portal token carries the company's login `companyId` alias. The server resolves and verifies that alias against the Admin company record; its `_id` is the capture owner identity. The coordinated optional immutable row field is:

```text
billingOwnerCompanyId = String(serverResolvedAdminCompany._id)
```

It is captured server-side for new native saved ledger rows, never from a client-selected company or a current contact owner lookup. Portal billing preview, history, billing dashboard aggregates, selection, pre-IO store reread, and all issuance CAS require this exact authenticated owner plus a configured split. Shared settlement splits alone are **not** a tenant boundary. A saved `lotCode`, when present, must be in the server-resolved operator-owned lots; old rows without a separate lot field still require immutable owner evidence. Missing or ambiguous owner rows are not visible or eligible. There is no historical owner backfill or inference from a shared split.

History projects necessary fields; history and preview use explicit safe serialization rather than spreading raw ledger rows. The browser does not receive `billingTerms`, provenance, Zoho selections, payer `userId`, capture owner keys, contact email/phone, or claim internals. It receives the record selection ID, service/amount/calendar/status fields, and preview's validated totals/class/opaque revision when needed.

Ledger `userId` is resolved only in the established `customerdatas` collection with exact ID/building identity. A saved contact owner, if supplied, must agree with captured ledger owner; contact assignments never establish ledger billing ownership. Missing/invalid/mismatching payer evidence, name, or email holds before customer/provider calls. The issuers do not fall through to Admin `customers`, a generic billing address, or an `Unknown` customer. Unestablished collection semantics for other capture sources must remain held until verified; no arbitrary multi-collection search is allowed.

## Validation and release holds

Offline synthetic tests cover native/Survey monthly stored shapes; January/December round trips; both policy month conflicts; residential omission/commercial VAT/rounding; original legacy tax/no-split; exact provider totals; state/status allowlists; whole-selection and stale-preview holds; operator/owner scope; safe portal history/preview; all Mongo CAS; payer identity; held races before attempt and after provider response; and notification ordering. Tests run in a network-isolated namespace. No live query, provider call, deployment, cache refresh, or migration is authorized.

Release remains held pending coordinated Platform owner persistence and matching claim semantics across every active issuer, plus the separate real saved-row cross-repository compatibility test. Owner-less historical portal rows stay hidden; missing authoritative class/month/tax or payer evidence stays held. Process-local job status and restart reconciliation for durable claimed/uncertain records still require controlled release validation.

**Independent containment still required:** inherited nonbilling portal reads (including lot-based customer/pickup/reporting paths), fixed-billing routes, and setup/profile surfaces are not certified tenant-safe by this invoice change. Any remaining shared-split reporting or unrelated authorization defects require independent review before broad portal release. This is not a broad portal rewrite or a production approval.

No build or deployment is included. Unrelated repository-wide TypeScript debt is outside this patch; the authorized core check must remain clean.
