# R-055 WS2: guarded offline transfer and retained delisting candidate

**STOP: not a production executable.** The current deployment is reported to be standalone MongoDB. This candidate rejects standalone and unknown topology. It has no MongoDB driver, database connection, environment loader, provider client, production identity mapping, API handler or startup hook. No production data, credentials, customer details or routes were used. It does not make Dalco pickup safe or enable any pickup.

All new files are under `ops/r55-transfer/`. Existing application files, workflows, package scripts and WS1 files are unchanged. The code uses only built-in Node modules and synthetic data. Node 22 is sufficient; no install, network request or external account is needed.

## Rehearse safely

From the repository root:

```sh
node --test ops/r55-transfer/offline-checks.mjs
node ops/r55-transfer/cli.mjs --fixture baseline --transfer DIC-410
node ops/r55-transfer/cli.mjs --fixture after-410 --transfer DIC-413
node ops/r55-transfer/cli.mjs --fixture after-413 --transfer WAS-061
node ops/r55-transfer/cli.mjs --fixture after-061 --delist-w
node ops/r55-transfer/cli.mjs --fixture after-delist --inverse synthetic-prepare-3
```

The CLI defaults to dry run. Exactly one transfer, delist or inverse operation is allowed. Unknown/repeated options, extra operations, arbitrary paths, URIs and `--commit` are rejected. `--simulate-commit` optionally changes ephemeral synthetic memory only; the process exits without persisting it. Even `NODE_ENV=production` cannot select a database or bypass the synthetic store. Mock issuers are generated in memory for rehearsal; they provide **no real authorization**.

The fixture scenarios each start a new isolated in-memory store. Preparation performs the preceding synthetic operations with synthetic gates; it never invokes an external system. No command is a live runbook or approval to execute. Tests and CLI receipts omit private route payloads and provider/customer identifiers.

## Enforced invariants

The allowlist is exact: DIC-410 from synthetic DIC to synthetic Dalco, then DIC-413, then WAS-061 from synthetic W to synthetic Dalco. DIC-087 and the unrelated cross-tenant code control remain untouched. The target's 414 and 415 controls are present. Stable `fixture:` aliases deliberately cannot bind to live company identities. Canonical lot codes are never renamed.

The engine rechecks fresh before-state hashes, company revisions, exact source/target, one unique targeted membership, scope boundary and prior verified receipt before each operation. Each update uses a per-record CAS fingerprint. The memory store atomically commits both legs and the private idempotency journal only if its generation fence is unchanged; concurrent or phantom writes fail without automatic retries. It never replaces a company document or stale whole lots array. Full private lot metadata, routes, history and extension fields move unchanged. All historical records and all unrelated lots are preserved. The DIC parent reference type is not normalized or broadened.

A signed per-operation scope proof binds fresh before/after sets using the deployed string-parent query semantics. Scope is measured rather than hard-coded to a production count. A distinct ordinary-company-user proof binds Dalco's projected visible set and reader revision; an administrator's visibility is insufficient. Synthetic proofs exercise the contract, not the real serializer or a live session. A live reader verifier remains missing.

All gates bind the exact request, before-state, projected state and current private journal digest. Five independent Ed25519 issuers represent owner approval, WS3 routing verification, scope, ordinary visibility and record inventory. They use versioned claims, signer key IDs, explicit evidence digests and short expiry; `verified: true` is not accepted. The offline fixture creates mock keys at runtime. A real trust registry, approval collection process and independent issuers are intentionally absent. Swapping in public keys or mock signatures is not an execution mechanism or authorization.

WS3 proof must identify its verification revision, routing-code revision, actual approved channel set and prospective lot/destination binding. Every attested channel covers PAYT/monthly and residential/commercial with the exact preserved private route-input digest. It must show resolved operator identity, future-only treatment and case-specific evidence. The CLI does not discover the actual Dalco channel, create or edit routes, calculate financial allocation, change subaccounts, create provider resources, or infer that copying DIC routes makes Dalco safe. A lot-aware WS3 resolver must be independently built and verified first. All declared channels are checked; real completeness of channel inventory must be attested by WS3, not guessed here.

DIC money for a Dalco destination fails closed. A narrowly explicit residential exception requires a structured policy revision, treatment digest and prospective expiry in the operation, exact matching owner approval, plus WS3's matching unchanged-legacy-residential case evidence. It can never authorize commercial DIC routing. This exception does **not** assert that existing residential allocations are common across lots or safe to change. The reported existing per-lot/class distinctions require separate evidence; no split table or routing policy is invented here. Existing unpaid, queued and settled requests stay unchanged.

Delisting is a separate `active=false` operation only after WAS-061 has a committed transfer receipt, it is uniquely at Dalco, and W has a freshly confirmed zero-lot list. It requires versioned collection/writer inventory, prior-record count/digest, historical readability proof and no unresolved W work. W's identity, records and history remain. There is no delete, cascade, orphaning or automatic record reassignment. A real complete collection inventory and real inactive-record reader behavior remain unverified.

The private journal and state commit together. Reusing an operation ID with a different request fails; exact replays are no-op only while the original after-state still holds. The journal records fingerprints, revisions, private lot digest, gate digest and inverse conditions, not webhook payloads. An inverse is a separate fresh owner-approved, route-verified operation. It restores canonical routes/history and original array position only if current content matches the journal conditions, and still CAS-checks the latest revisions. Inverse delisting must precede inverse WAS-061 transfer. Changed ownership, private routes, unrelated state or unresolved records stop rollback. It restores future references only and never reverses money, replays pickups or alters historical charges.

## Production adapter requirements — not implemented

For a transaction-capable future MongoDB deployment, a separate reviewed adapter would need an actual topology check, session transactions, explicit snapshot/majority durability policy, unique journal idempotency index and compare-and-set filters that prove all relevant before-state fields even for legacy writers that do not bump revisions. It must not treat an unavailable session or standalone server as a reason to downgrade to two saves. A memory generation fence is stronger than ordinary Mongo snapshot isolation: the real implementation also needs a demonstrable global affected-lot uniqueness/phantom fence covering **all** company writers. Existing writers that ignore such a fence can violate cross-document uniqueness even while a new CLI transacts. Do not claim this simulator solves that deployment problem. Unknown commit acknowledgement must stop for journal reconciliation, never blindly replay or report success.

The deployed standalone case requires a different, explicitly recoverable lifecycle plus verifiable all-channel billing suspension and all-writer fencing. `STANDALONE-DESIGN.md` names the missing enforcement and acceptance cases. A lock/journal alone is not sufficient. No live standalone executor is supplied because those enforcement prerequisites are outside this bounded candidate and not proven.

## Validation boundary

The built-in Node test suite exercises offline dry-run defaults, exact allowlist, stale state/CAS, duplicate/orphan checks, scope and ordinary visibility gates, signatures/expiry, WS3 mode/class/channel coverage, DIC money denial and explicit residential exception, atomic rollback on injected failures, concurrent and phantom writers, idempotent replay, conditional inverses, sequential transfers and separate retained delisting. It does not connect to MongoDB, run integration checks against the Admin server, validate the actual deployed reader, validate real payment routes, run a billable pickup or prove standalone recovery.

No merge, release, deployment, production mutation, provider activity, branch protection change, gate change or live acceptance test is authorized by this candidate.
