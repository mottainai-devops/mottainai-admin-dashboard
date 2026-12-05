# Single-lot transfer — Claude review candidate

**SCRIPT FOR CLAUDE REVIEW ONLY. RUN NOTHING.** No candidate import, execution, syntax check, dry run, test, dependency installation, database connection, network request, GitHub operation, or production change was performed during authoring. This directory contains code and prose only; it contains no live identity manifest, connection configuration, backup, address, key, URL, or third-party record.

## Status and deliberate safety limit

`transfer-lot.mjs` is an **unexecuted, unverified candidate, not an approved operational tool**. Its `acquireOwnerFence()` unconditionally throws `HOLD_OWNER_FENCE_UNIMPLEMENTED`. Therefore **every apply, forward or inverse, is disabled before reading credentials, creating a filesystem lock, or opening a database connection**. This early HOLD does not claim a lock or fence was acquired. There is no flag, environment variable, fence assertion file, transaction detection, or force switch that enables apply.

This is intentional, not a missing CLI instruction. The real deployment is standalone MongoDB. Adding Dalco and removing the source are two separately durable operations, **not atomic**. A read/check, compare-and-set, local lock, timestamp, transaction on another topology, or maintenance banner cannot fence live field arrivals, queued jobs, direct DB writers, competing holders, or processes on another machine. Even a transaction does not, by itself, protect the global absence predicate from uncoordinated third-document writers. A momentary duplicate holder exists between the operations, and stale field clients/caches can route incorrectly after the database changes.

There is no evidence available here that the owner can positively fence and drain that entire population. The candidate therefore fails closed rather than accepting a human assertion as proof. An independently reviewed, **owner-controlled external fence implementation is required as a separate change before apply can be considered**. The hook contract in the code describes the required proof, lifetime, failure behavior, and cross-host exclusivity. It has no implementation and must not be replaced with `return true` or a simple token-file check. The external mechanism, not a JavaScript lease check, must prevent races and must remain held on uncertainty until owner-led reconciliation.

**Related outstanding issue:** new duplicate routes issue **#10 remains unsplit/unresolved**. This candidate neither splits route infrastructure nor changes live routing/arrival behavior. Do not infer that this data-transfer proposal resolves that issue. The independent reviewer must reconcile it with the owner before any operational approval.

## Reference and scope

The requested Admin reference exists locally as `182993aa4195fbdc45bf367ddd6d2da3918bb12c`. The supplied checkout itself is at `73263417848528bb631a55436796b07b1e94017f`, **not** the requested reference. Reference-specific inspection used read-only `git show`/`git grep` against `182993aa`; nothing was checked out, committed, or changed in the repository.

At that reference:

- `server/models/Company.ts` defines collection `companies` via the `Company` model, with `companyId`, `companyName`, `active`, timestamps, and `operationalLots` rows containing `lotCode`, `lotName`, `paytWebhook`, and `monthlyWebhook`. The candidate uses the native MongoDB driver, not Mongoose, to avoid casting, defaults, middleware, and schema stripping.
- `server/services/companyAdminEdits.ts` rejects unknown-lot additions in the normal one-company edit form and retains existing routes on blank edits. Its guard is not a cross-company transfer protocol.
- `server/services/paystackService.ts` describes the existing HTTPS `/survey/SPL_<residential>/SPL_<commercial>?token=<token>` dual-split route family. Owner review additionally identifies the established Monthly route as `/survey/monthly/SPL_<residential>/SPL_<commercial>?token=<token>`. Validation is mode-specific, allows an existing trailing slash before the query, and retains the token's original byte spelling without reserializing it. An approved private origin fingerprint is mandatory; **the candidate never generates a route**.
- `server/routers/lots.ts` serves configured routes to field enrichment clients. Thus DB-only exclusion does not prove absence of live or stale route users.

These observations are code facts, **not confirmation of any current database value or live operational state**.

One invocation accepts **exactly one canonical `--lot` argument**. There is no batch flag, wildcard, CSV, case folding of CLI inputs, or arbitrary company/source/destination option.

| Allowed lot | Required source `companyName` | Required destination `companyName` |
|---|---|---|
| `DIC-410` | `DIC` | `DALCO VENTURES` |
| `DIC-413` | `DIC` | `DALCO VENTURES` |
| `WAS-061` | `W ABDULSALAM MECH` | `DALCO VENTURES` |

Actual source/destination `_id` and `companyId` are deliberately **not guessed**. They must be independently pinned by the owner in a private identity manifest. Different source manifests are needed for the DIC and W ABDULSALAM MECH cases. No real manifest is supplied.

## Proposed interface — documentation only, do not invoke

The parser accepts these tokens only:

- `--lot`: one exact entry from the allowlist.
- `--identities`: an absolute, normalized path to the private owner manifest.
- `--state-dir`: an absolute, normalized path to an existing owner-only durable state directory.
- `--inverse`: select the matching inverse; absent means forward.
- `--apply`: explicitly request writes; absent means advisory DB-read-only dry run. **Still always HOLD in this candidate.**
- `--inspect`: advisory read-only classification from an existing record; cannot be combined with `--apply`.

There are intentionally no copy-and-paste execution commands in this handoff. **A dry run is still execution and would connect to a database; none was run or authorized here.** The owner must separately authorize any later runtime validation.

The planned connection input is `MONGODB_URI`, privately provided later in a controlled environment. It has no hardcoded fallback and is never printed. The manifest supplies the database name; the collection is fixed to `companies`. The URI is limited to one direct `mongodb://` host and explicit port, the exact manifest database, and a small allowlist of authentication/TLS/direct-connection options. SRV, multi-host discovery, Unix sockets, proxies, URI-selected certificate files, insecure TLS overrides, arbitrary options, non-SCRAM authentication and logging/debug/trust-root injection environment variables HOLD. Remote endpoints require TLS; only literal loopback can omit TLS. Driver log severities are explicitly off and a discard-only sink is supplied. A trusted, sanitized launch process and independently verified endpoint/DNS/system trust store remain mandatory; hostile code injected before module startup cannot be neutralized by these checks. There is no webhook URL or donor override input, and no webhook client. Node's `URL` is used solely for local string validation.

The manifest is strict JSON containing **only** `database`, `routeOriginSha256`, `source`, and `destination`. Each identity contains **only** `idHex` (lowercase 24-hex ObjectId), `companyId` (exact nonempty string), and `companyName` (exact allowlisted name). `routeOriginSha256` is a lowercase SHA-256 digest of the approved canonical HTTPS origin's UTF-8 bytes, obtained by the owner from trusted existing configuration, without a trailing slash. It is not a route URL and cannot override a donor string. Review must confirm the fingerprint independently; a manifest provided by an untrusted requester is not an authority. This intentionally conservative candidate supports ObjectId company identities only; other ID types HOLD rather than being coerced.

The owner must prepare the manifest as mode `0600` and the state directory as mode `0700`, owned by the executing effective user. The code checks UID/mode, rejects symlinks and hard-linked input files, and checks real paths. Use a private **persistent, access-controlled, encrypted-at-rest local filesystem** whose `fsync`/directory durability semantics have been vetted. Do not use this temporary review directory as the operational state store. Same-UID malicious code/root compromise and hostile filesystem ancestors are outside the protection boundary. The candidate does not implement cryptographic authenticity or encryption; filesystem/host ownership is a trust requirement, not proof of correctness.

## Forward invariants

1. Snapshot **all companies, including inactive**, with unprojected `raw: true` BSON reads. Bound each read to 10,000 companies, 64 MiB raw bytes, batch size 25 and server `maxTimeMS` 15 seconds; exceeding any bound HOLDs rather than treating a truncated result as complete. Client selection/connect/socket timeouts are also bounded. Reject malformed lot arrays. Count row occurrences globally, including normalized aliases to detect whitespace/case variants. The selected lot must have exactly one row, with its code stored exactly canonically, on the exact expected source, and be selector-eligible.
2. Resolve source and Dalco by the owner's pinned `_id`, `companyId`, and exact `companyName`; ambiguous exact name/ID matches HOLD. Both source and Dalco must be boolean `active: true`. Inactive companies still count when checking all possible holders. Row activity follows the owner-supplied deployed selector rule: reject `active === false` or `isActive === false`; reject a nonboolean value for either flag when present; accept both absent as **selector-eligible**, not as proof of an explicit active flag. This is compatible with the reference lot schema omitting both optional flags. No flags are added or changed.
3. Require **one global `DAL-414` row and one global `DAL-415` row**, both exactly canonical, selector-eligible under that same rule, and on Dalco. Each donor route must already be a canonical, approved-origin, mode-correct dual-split stored route. The two donors' **PAYT strings must be identical to each other**, and independently their **monthly strings must be identical to each other**. PAYT need not equal monthly. No majority vote, fallback donor, provider lookup, URL repair, trimming, token re-encoding, route synthesis, or network validation occurs.
4. Validate the source's two existing routes under the same conservative rules. Copy the entire source row, including code, the actual persisted **`lotName`** property confirmed in the Admin schema, unknown fields, BSON types, and field order. Replace **only** `paytWebhook` and `monthlyWebhook` with the corresponding donor's **exact stored strings**. A blank/malformed name or route HOLDs.
5. Prepare and `fsync` exclusive-create private raw BSON preimages, expected postimages, original array index, manifest fingerprint and global witnesses **before any company write**. Save only the two affected full company documents; unrelated companies have private cryptographic witnesses. Files can contain secrets and must never be pasted into review, logs, Git, or tickets.
6. Under a proven external fence and a per-lot exclusive lock shared by both directions, re-read the complete global snapshot byte-for-byte, record add intent durably, then guarded `$push` the copied row **to Dalco first**, with a strictly larger `updatedAt`.
7. Verify the exact intermediate state: source still one, Dalco now one, globally two; all other raw documents are byte-identical. Record remove intent durably, then guarded `$pull` **only the selected source row** and advance its `updatedAt` strictly again.
8. Verify final source zero, Dalco one, globally exactly one; validate pinned identities, active Dalco and donors again. Compare the **entire raw BSON of every company** against the exact planned result, allowing only the two intentional array changes and timestamp increments. Do not write another lot, bank field, company flag, or any other collection. In particular **never mark any source company inactive**.

The whole-document raw-byte postcheck is intentionally stronger than comparing unrelated arrays. It proves byte-identical unrelated array elements/order/types **if the read succeeds and matches**; it also rejects concurrent unrelated company metadata changes. Therefore the future fence must cover all writers that could change the `companies` snapshot, not merely this process. This may be operationally restrictive; loosening that rule is a separate reviewed design decision.

## BSON and conditional-write discipline

Reads preserve original raw BSON; native decoding uses `promoteValues: false`, `promoteLongs: false`, `promoteBuffers: false`, and `bsonRegExp: true`. Affected documents must deserialize and reserialize **byte-identically** before becoming eligible. This rejects unsupported/legacy/ambiguous BSON representations, duplicate field names, and key-order or numeric-promotion cases that JavaScript would silently change. No JSON stringify/parse, Mongoose cast, EJSON canonicalization, or JSON clone is used for route rows or comparisons.

Conditional predicates include `_id` and a full fresh document `$expr` equality against `$literal`; updates are **field-level operators**, never replacement writes. Reads and writes explicitly request simple binary collation, rather than inheriting a potentially case-insensitive collection default. MongoDB's predicate semantics can still treat different numeric BSON types as equal; the predicate is not itself byte-exact. The mandatory external writer fence and raw pre/postchecks are what close that gap. The code does not claim that a MongoDB equality test alone proves byte identity.

`updatedAt` must be an existing valid BSON date. Planned dates are greater than both affected dates and monotonically ordered across the two operations; each touched company advances, including on inverse. The inverse does **not** restore stale company timestamps. Retryable reads and writes are disabled. Acknowledgement is requested with majority + journaling, but on a standalone this is **not multi-document atomicity** and must not be represented as replica-set protection.

## Matching inverse

The explicit inverse requires the private **forward record and exact complete forward journal**, tied to the same lot and manifest. There is no inverse using current guessed routes. It restores the original row's exact original route strings, every unknown field and metadata item, BSON types/order, and original source array position from the protected raw preimage.

The inverse is deliberately conservative: both current affected lot arrays must be byte-identical to their recorded complete forward postimages. Any intervening edit, even a benign unrelated row addition, HOLDs for a fresh separately reviewed rebase/recovery proposal. Current non-array company metadata is retained rather than overwritten from a backup. The current target row must still equal the recorded transferred row and the current approved donors. Source and Dalco must still have `active: true`; original/current target and donors must be selector-eligible by the same optional-flag rule. Original source routes must still pass the conservative approved-origin route rules.

After proving the global sole holder is Dalco, inverse adds the exact original row back to the source **at its original array position first**, advances that company's timestamp, proves the exact intermediate duplicate state, then removes only the selected row from Dalco and advances its timestamp. It saves its own durable preimages/journal before either write. Postchecks require source one, Dalco zero, globally one and byte-identical unrelated data. The same per-lot lock namespace is used in both directions; the future external mechanism must provide cross-host exclusivity too.

## Partial state, unknown outcomes, and quarantine

There is **no automatic retry, rollback, resume, lock breaking, or repair**. A timeout, lost acknowledgement, failed checkpoint, crash, lost fence, mismatched count, or failed postcheck is an unknown outcome. Failure retains the lock; any implemented external fence must also remain effective. Keep live field arrivals and all relevant writers stopped while the owner investigates. Never release traffic on the basis of the process exiting or a lease expiring.

`--inspect` is advisory and non-mutating. It requires protected records and two identical reads, but has no external fence and therefore cannot authorize recovery. Its fixed output can distinguish these exact recorded patterns without exposing data:

| Classification | Exact observed pattern | Required treatment |
|---|---|---|
| `QUARANTINE_EXACT_BEFORE` | Both company preimages, unrelated witnesses unchanged | No inferred write failure and no blind retry. Owner verifies durable intent/outcomes first. |
| `QUARANTINE_EXACT_ADD_ONLY` | Add-company expected postimage; remove-company exact preimage | Temporary duplicate state. Keep fence. Owner chooses a separately guarded completion or exact compensation proposal. |
| `QUARANTINE_EXACT_COMPLETE` | Both exact planned postimages | DB looks complete; still reconcile journal, fence and arrivals before any release. |
| `QUARANTINE_UNKNOWN` | Anything else, missing company, or unrelated witness drift | Do not mutate. Private owner-led reconciliation and a new reviewed plan are required. |

The supported recovery path in this candidate is **quarantine**, not an executable repair command. Raw preimages and postimages permit precise private inspection and a separately authored exact compensation if later authorized. They do not justify stale whole-document overwrite. A completed record is single-use: exclusive-create persistence prevents silently replacing it; a repeated forward/inverse cycle needs an explicit retention and generation design rather than deleting the old evidence. Lock files are local barriers only; a future external global fence must prevent bypass through another state directory or host.

## Logging and data handling

The script emits fixed status/error codes only. It never deliberately prints lots, identity values, raw database errors, stack traces, connection strings, hashes/witnesses, webhook destinations, tokens, document contents, or backup contents. Driver command monitoring is disabled. The owner must separately ensure that driver, platform, profiler/audit, shell tracing, crash dumps, and process supervisors cannot expose values. Database servers may log commands according to their own configuration; this script cannot control those logs.

Private backups contain full sensitive documents. Keep them encrypted at rest, restrict access, define retention, and do not attach them to a GitHub draft. **Only these candidate source and prose files are intended for review.** The parent handles any GitHub draft; no GitHub/browser/deployment/DB access was used here.

## Independent review before even runtime validation

See `REVIEW_NOTES.md` for the static review and unexecuted verification matrix. Minimum gate: a reviewer must check driver/server compatibility, raw-BSON behavior, `$push`/`$pull` ordering and conditional predicates, filesystem durability and privacy, identities/origin approval, protected-record integrity, inverse drift policy, exact quarantine classifications, external fence implementation and crash survival, issue #10, and live field-client/cache/queue handling. Then obtain new explicit owner authorization for any isolated runtime validation. **No production readiness or successful test result is claimed.**
