# Independent review handoff — no execution

## What was done

Authored `transfer-lot.mjs` and `README.md` using filesystem writing tools only. Inspected repository files and historical source at Admin `182993aa4195fbdc45bf367ddd6d2da3918bb12c` with read-only text/Git commands. Inspected installed driver declaration/source text, without loading it, for raw reads, preserved numeric BSON types, BSON exports, and logger options. No generated code was executed, imported, compiled, parsed by a runtime, linted, or tested. No database, browser, GitHub, deployment, DNS/webhook request, or production access occurred.

**All correctness statements below are static design assessments, not verified outcomes.** The candidate's apply hook unconditionally HOLDs before filesystem lock creation or credential/database access. The executable write path is deliberately unreachable until a separately authorized and independently reviewed implementation change supplies a real fence.

## Static findings and design decisions

### 1. External fencing is the release blocker

The production topology is standalone MongoDB. The destination add and source removal are two operations and expose an intermediate duplicate globally. Conditional writes cannot protect the absence of a holder in a third document; local locks do not exclude another host, state directory, live field client, scheduler or direct DB client. Mongo transactions on a different topology would not alone establish the required global/arrival fence either.

The candidate rejects every apply with `HOLD_OWNER_FENCE_UNIMPLEMENTED`. There is no bypass switch. A positive fence must stop/drain the full live writer and field-arrival population, including cached and queued work, and survive crashes or uncertainty without reopening traffic. The code comments state the hook contract; **there is no real implementation or claimed proof**. New duplicate routes issue #10 remains unsplit/unresolved and must not be claimed as solved by a data move.

### 2. Source, donors, target and identity checks

One exact lot argument is allowed from the three-row map. Company names are fixed in source; pinned ObjectIds and companyIds must come from an owner-only manifest. All companies, including inactive holders, participate in global occurrence counts. Case/whitespace aliases count as suspicious occurrences, not acceptable canonical rows. Exact names/IDs must be unambiguous.

Both source and Dalco companies must explicitly have `active: true`. The target and donor rows use the owner-supplied deployed **selector-eligible** rule: reject either `active === false` or `isActive === false`; reject nonboolean flag values when present; accept both absent as selector-eligible, not as proof that an active flag exists. **The reference lot schema omits both optional flags**, so requiring a nonexistent row flag would incorrectly block established rows. The original and current target rows on inverse use the same rule. No activity flag is synthesized or changed. The persisted name field is **`lotName`**, confirmed in the reference Admin schema; it and every other row field are preserved exactly.

Each donor must be globally unique and on Dalco; the two stored PAYT values must agree exactly and separately the two monthly values must agree exactly. Mode-specific validation accepts PAYT `/survey/<pair>` and Monthly `/survey/monthly/<pair>`, each with the established optional trailing slash, HTTPS and the private approved-origin digest. The token query remains exactly as stored: it is validated but neither reserialized nor replaced. Donors are the only route source. No webhook fetch, URL input option, route regeneration or token copying from the other mode exists.

The mode-specific Monthly path was corrected following owner/parent static review; the generic generator at the reference describes the PAYT-shaped dual-split family and is not alone proof of live Monthly shape. No live donor was read.

### 3. Byte preservation is fail-closed, not inferred from JSON

Raw full-company BSON is copied from driver-owned memory. Numeric/string/regex/Binary representation is preserved when decoding. Affected documents must round-trip byte-identically before planning; otherwise HOLD. Whole-company expected BSON postimages permit exact final checks of every untouched field, array row, type and order. Entire unrelated documents must match raw bytes, not merely semantic JSON equality.

Guard predicates use full current documents under `$literal` and simple collation; actual writes are `$push`/`$pull` plus timestamp `$set`, not whole-document replacement. Mongo numeric equality is not raw type equality, so the external writer fence remains necessary even with those guards. A postcheck can detect damage but is not a substitute for preventing a race. Rejecting non-roundtrippable BSON is intentional, including representations that the driver would otherwise normalize.

### 4. Durable evidence and inverse

Only the two affected companies have complete private raw preimages/postimages. A global set of private per-document cryptographic witnesses permits exact quarantine classification without persisting unrelated full records. Exclusive creation plus file and directory `fsync` precede any DB write. Fixed phase journals capture intent before each operation; the expected postimage handles a lost acknowledgement. Backups remain private, unlogged and uncommitted.

Inverse requires a completed forward journal and matching protected manifest/record. It verifies that both current lot arrays exactly equal the forward postimages, restores the original row with original BSON metadata/routes and original source index, retains current non-array company metadata, and advances timestamps instead of restoring old dates. It adds back to source first and removes from Dalco second with the same guards/postchecks/lock namespace. Any intervening array edit, including unrelated additions, HOLDs. No stale whole-document overwrite or guessed inverse exists.

Preimages have no application-level signature/encryption. Host/filesystem ownership, encryption at rest and owner-controlled access are required. A malicious same-UID user or compromised root can alter them. Review must decide whether authenticated/encrypted backup storage is an additional prerequisite.

### 5. Exact partial-state quarantine, no blind recovery

The candidate deliberately implements quarantine, not automatic compensation/resume. Its read-only inspector can label exact preimage, exact add-only and exact complete states, or unknown. Every label is advisory without a fence. Acknowledgement loss is not treated as proof of failure. Unknown outcome keeps acquired lock/fence, and a separately reviewed owner recovery proposal is required. No retry, lock breaking, unguarded rollback, or automatic service release exists.

A future fence implementation needs careful lifecycle review: acquisition currently precedes private input validation and lock acquisition to ensure the present unimplemented hook fails before filesystem effects. If that hook becomes functional, **every later preflight failure must retain and surface that externally acquired fence safely**; the external owner mechanism must not rely solely on this process's local cleanup or messages. Never simply fill in the hook and assume all lifecycle paths have been tested. Failed fence release, failed lock deletion and failed durable checkpoint are unknown outcomes too.

### 6. Bounded reads, privacy and URI scope

Snapshots are limited to 10,000 companies and 64 MiB raw bytes, batch size 25 and server `maxTimeMS` 15 seconds; hitting a bound HOLDs rather than truncating silently. Client selection/connect/socket timeouts are set. Multiple raw snapshots and decoded plans can use more memory than the raw-byte ceiling; this is bounded but not a constant-memory design. Cursor `maxTimeMS` is server execution time, **not a guaranteed end-to-end wall-clock bound**. Server/driver details need isolated validation before use.

URI handling is deliberately restrictive: one direct standalone endpoint, exact manifest DB, explicit port, limited SCRAM/TLS options, no SRV/multi-host, URI-provided certificates, proxies, arbitrary logging options or insecure TLS overrides. Non-loopback requires TLS. Suspicious loader/debug/log/proxy/trust environment variables cause HOLD. Driver command monitoring is disabled, logging severity is off and an explicit discard sink is supplied. Errors are fixed codes only.

Residual privacy boundaries: a trusted clean launch process is required; environment checks cannot undo module-loader injection that happens before code startup. Standard Node TLS trust, DNS, privileged tracing, server audit/profiler, core dumps and OS-level process/environment access remain owner responsibilities. Credentials still exist in process memory/environment. The local repository dependency version/range is not a reviewed supply-chain lock for a future runtime environment. Custom certificate, X.509, SRV or tunneled setups are intentionally unsupported, not auto-configured.

### 7. Conservative limitations to preserve

- The snapshot requires every company to have a valid array and valid lotCode strings. Historical malformed/unrelated companies can HOLD the entire operation.
- Full-document byte postchecks reject even unrelated concurrent metadata edits. A future external fence must cover all writers to the inspected collection for that claim to hold.
- Source and destination IDs must be ObjectIds. No string-ID coercion is supplied.
- Existing `updatedAt` must be a valid date and new dates strictly increase. Timestamp equality, missing dates or overflow HOLD.
- Private state record paths are single-use per lot/direction in a given state directory. Repeat transfer cycles require a separately reviewed generation/retention design, not deleting evidence.
- Local lock namespace covers both directions but cannot prevent another machine/state directory; the external fence must provide that global exclusion.
- Global witnesses use SHA-256 collision resistance; raw unrelated documents are not persisted for recovery.
- Raw byte equality may conservatively fail because of server update ordering or BSON behavior. The safe response is quarantine, not weakening postchecks during an incident.

## Independent review checklist before any execution

All entries below are **proposed verification only; none was run**. The owner's present RUN NOTHING restriction remains in force. A reviewer may inspect code and produce notes, but must obtain new authorization before syntax checks, imports, fixtures or tests.

| Area | Static questions / later isolated verification proposal |
|---|---|
| CLI | Exactly one allowlisted canonical lot; duplicate/unknown tokens rejected; explicit inverse; no accidental apply; apply HOLD before credentials/lock. |
| Identity | Correct private owner IDs/companyIds, exact names, duplicates, source/destination collision, correct database, source/Dalco activity. |
| Global holders | Inactive or third-holder occurrence; duplicate rows on one holder; aliases; absent/invalid arrays; both forward and inverse. |
| Row eligibility | Both flags absent is selector-eligible; either false is ineligible; present nonboolean values HOLD; verify target, donors and original/current inverse target. Company activity still requires true. |
| Donors/routes | Each donor globally unique; exact per-mode agreement; PAYT and Monthly distinct path rules; stored trailing slash; unchanged percent-encoded token; malformed URL/query/origin; no invocation. |
| BSON | Int32 vs Double vs Long, Decimal128, Binary subtypes, regex, unknown nested arrays, key order, unsupported legacy types, duplicate keys, source copy with only route substitutions. |
| Guards | Server support for `$expr`/`$$ROOT`/`$literal`; simple collation on every read/write; exact selected row removal; numeric-comparison caveat. |
| Writes | Destination add first; source remove second; monotonic timestamps; no source inactive update; no other collection/lot writes; raw intermediate/final postchecks. |
| Inverse | Exact original source index/bytes/metadata; strict postimage array drift guard; current non-array metadata preserved; no stale timestamp restoration. |
| Filesystem | UID/modes, symlink/hardlink rejection, trusted ancestors, durable storage semantics, exclusive create, file/directory fsync, ENOSPC/crash windows, no plaintext publication. |
| Unknown outcomes | Every write/ack/checkpoint/postcheck/fence-release boundary; quarantine exact states vs unknown; no blind retry; retain external stop. |
| Fence | Positive independent evidence across field arrivals/caches/queues/all DB writers/other holders, cross-host/dir exclusion, crash survival, no automatic expiry reopening. |
| Client/privacy | URI allowlist, endpoint trust, TLS, no debug/proxy/cert redirection, discarded driver logs, sanitized supervisors, raw error containment, no secret fixtures. |
| Resource limits | Too many companies/bytes, slow cursor/getMore, maxTimeMS support, memory amplification, server/driver timeout semantics. |
| Issue #10 | New duplicate routes remains unsplit; live route/client behavior not repaired here. Obtain owner disposition before any approval. |

## Approval recommendation

**HOLD.** Suitable only for independent source review. No tests passed because none ran. The owner supplied selector-eligibility semantics, but no operational fence, live identities, live row/route evidence or production preimages have been established. Do not approve execution, upload private backups, or label this production-ready.
