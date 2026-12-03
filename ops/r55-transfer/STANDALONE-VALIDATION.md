# R55 standalone companion — offline validation receipt

This receipt records implementation self-tests, **not independent review, owner GO, WS3 live acceptance or execution permission**. All test business data, signer keys, writer/channel boundaries and storage are synthetic. No production reads/writes, credentials inspection, provider calls, deployment or workflow dispatch occurred.

## Exact local results

| Check | Result |
|---|---:|
| Original offline core suite | 91 passed, 0 failed |
| New snapshot/restartable companion suite | 136 passed, 0 failed |
| Combined Node test invocation | 227 passed, 0 failed |
| Skipped/cancelled/todo | 0 / 0 / 0 |
| Syntax check on every `ops/r55-transfer/*.mjs` | Passed |
| `git diff --check` | Passed |

Commands:

```sh
node --test ops/r55-transfer/offline-checks.mjs
node --test ops/r55-transfer/standalone-checks.mjs
node --test ops/r55-transfer/offline-checks.mjs ops/r55-transfer/standalone-checks.mjs
for f in ops/r55-transfer/*.mjs; do node --check "$f"; done
git diff --check
```

The original core's standalone/unknown-topology refusal remains in force, including dry run. The companion is separate and uses the core only as a detached validation oracle. Its actual fake storage changes occur through independently ordered guard/intent/CAS/ack/receipt/verify/release primitives, not a two-company transaction. Tests round-trip JSON snapshots and recover an unknown add outcome in a fresh Node process using public trust keys and signed envelopes, without private signing keys. Snapshots are the explicit persistence contract: no disk durability, real database recovery or deployed fence is claimed.

Every transfer and inverse-transfer boundary (24 cases each) and retained-delist boundary (18 cases) has a before/after interruption test. Additional cases cover exact sequence, one-at-a-time admission, collision/replay, fresh content CAS, unknown outcomes, independently signed owner/scope/WS3/fence drift, lease loss/expiry and fresh approval renewal, stale epoch, foreign duplicate/orphan, expected held orphan, complete admitted writer/phantom denial, all admitted channel/action suspension, ordinary visibility, inverse order/no stale rollback, retained W/history and sealed CLI inputs.

Both confirmed native clients are separately required: **FS mobile** and **Mottainai Survey mobile**, with conservative existing WMS/Survey123 fixture coverage. Each has PAYT/monthly × residential/commercial cases. Unknown/missing channel or writer evidence denies the fixture admission; this is not a completeness finding about the deployed estate.

## Residential operator rule — exact implemented status

**Retired:** the old optional residential operator exception in the shared offline core. Every `legacyResidential` request field is denied, and a signed owner claim cannot restore it. The companion inherits that refusal and separately rejects per-native-client old DIC/W destinations. Forward DIC-410/DIC-413/WAS-061 future cases require DALCO for both residential and commercial. Tests explicitly deny both old operators for both classes on every admitted channel and retain opaque synthetic existing share-rate metadata and historical records. A separately authorized exact conditional inverse is not forward fallback.

The owner's clarification that Urban Spirit receives commercial tax and Mottainai receives main payout is documented, **not implemented as production financial routing**. No rates, split policy, provider identifiers/resources, customer money, production classifier or tax/payout adapters were added or changed. Real WS3 proofs of live operator/rate/tax/payout behavior remain required.

## Blocking production gaps

There is **no proven production all-writer/all-channel fence**, durable storage adapter, topology solution, live reader proof, complete live writer/channel inventory, trusted real issuer registry, approval collection path or production identity binder. A fixture deny boundary, mock signatures or CLI-only lock cannot establish one. The operator CLI cannot accept a DB/URL/credential/adapter or external snapshot path and has no production execution mode. Missing or drifted gates leave the synthetic operation held; neither a TTL nor an unknown acknowledgement releases it.

No production adapter, application file, package script or workflow was changed. Keep draft PR #23 unmerged and non-executable. Offline coverage is not permission to run a transfer, release a fence, create a pickup, change money, deploy or alter workflow/protection policy.

## Review disposition

The offline suite and repository Core Green are separate gates. Require Core Green on the current draft head; a green check from an earlier revision does not transfer. Neither check proves that a production adapter or an all-writer fence exists. This draft cannot execute a live transfer.
