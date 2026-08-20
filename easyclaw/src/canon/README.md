# The canon

Behavioural ruleset for the availability family: [RULES.md](RULES.md).

One file per fact. Each module in this directory is the single owner of one
fact the platform depends on in the models / providers / accounts / auth
domain: a vocabulary, a policy table, a comparator family, or a derivation.
Everything else imports from here; a copy that physically cannot import (a
patched dist, a UI mirror across the wire) carries a parity test in this
directory that fails the build when it drifts.

| Module | The fact it owns |
|---|---|
| `oauth-refresh-codes.ts` | The OAuth refresh error-code vocabulary: which structured codes are recognized, and which mean the refresh credential is dead. The pi dist patch's embedded copies are pinned by `oauth-refresh-codes.test.ts`. |
| `reason-policy.ts` | The failure-reason union and its operational policy: per reason — rotate to a sibling account, bench the profile, sideline the provider, allow a cooldown probe. |
| `availability.ts` | Account availability: the one verdict (`available` / `cooled` / `disabled`) derived purely from durable state, the operator disable, the provider-level aggregation, the fault-injection consultation point, the three oauth refresh-evidence predicates, the provider arm of operator intent (which providers the operator switched off — consumed by route compile, run-primary admission and the annotation alike), and the model arm (which models the operator ignored — run-primary admission and write-time pin refusal). |
| `displacement.ts` | Displacement notices (ruling 25): is routing around the selection news at all (silent for an operator-ignored model on a default selection; announced every turn when the model was pinned or explicitly picked), which reasons are operator intent, and the one complete second-line sentence the card shows ("You've ignored <model>" / "You've switched off the provider of <model>"). |
| `provider-result.ts` | Provider result classification: the per-provider classifier interface, the central assess-and-log entry, and `attemptProviderDispatch` — the dispatch seam where fault injection short-circuits and every failure is assessed exactly once. |
| `profile-identity.ts` | Profile-row identity: the account comparators with their deliberate postures (fail-closed reuse, fail-open difference, derived known-account), the profile slug, and the credential identity projection. |
| `account-name.ts` | The operator-defined account name: the read accessor and the write precedence (a writer that states the key wins; the name follows the operator's slot intent on reconnect). |
| `channel-ids.ts` | The chat channel-id vocabulary: order, aliases, reserved config keys, and the env-prefix table. |
| `test-model.ts` | The connectivity-test model: the per-provider derivation (curated tier, lowest known cost, quickest, oldest portable id, text-capable) and the `faultInjection` flag key that keeps failure-purpose fixture rows out of the pick. `models.list` stamps the winner; the UI reads the verdict off the wire. |
| `config-path.ts` | Where the live config file is: state-dir and config-file names (legacy included) and the resolution order. Out-of-package copies are source-pinned, with known divergences pinned as divergences. |
| `routing-order-readers.test.ts` | Not a module — the guard pinning the exact population of legacy `agents.defaults.model` readers while the routing store remains the order's owner. |

Adding a fact: one new file owning it, old homes converted to importers or
re-exporters, every unavoidable copy pinned, and the derived views pinned to
the pre-canon behaviour they replace. The plan of record is
`planning/single-source-of-truth/PLAN.md`.
