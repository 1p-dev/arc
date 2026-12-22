# Titles: positive provenance (`titleSource`) -- unknown means untouchable

## The incident that forced this
The provenance flags shipped earlier ([auto-titler robust trigger and idempotency](01-auto-titler-robust-trigger-and-idempotency.md))
defaulted every pre-existing row to `titleSetByUser = 0`. That encodes the wrong
assumption: "no flag" was treated as "not user-named", when for every thread
renamed *before the flag existed* it actually means "we don't know". First time
an operator continued an old, manually-named thread, the LLM auto-titler saw
`0/0`, concluded the title was fair game, and overwrote a name the operator had
set long ago. Negative provenance cannot protect history that predates it.

## The scheme (supersedes the two boolean flags)
One TEXT column `session_index.titleSource`, positively stamped by every writer:

| value | writer | may be replaced by machine writers? |
|---|---|---|
| `'user'` | explicit human rename (RPC default) | never |
| `'auto'` | LLM auto-titler | never (keeps at-most-once) |
| `'derived'` | cheap titles: first-message derivation, humanised channel key | yes |
| `'system'` | placeholder seeds ("New Agent", "Edit: <flow>", fork copies) | yes |
| `NULL` | **unknown/legacy** | **never** |

Write rule in `sessionIndexSetTitle`: a machine write (`auto`/`system`) lands
only `WHERE title IS NULL OR title = '' OR titleSource IN ('derived','system')`.
A `user` write always lands; non-blank stamps `'user'`, blank clears title AND
provenance (the "clear the markers" reset -- the thread becomes fresh for
derived + LLM titling again). The cheap-title hooks (`sessionIndexOnStart`
humanised seed, `sessionIndexOnMessage` derivation) stamp `'derived'` exactly
when their candidate lands, and the derivation additionally skips
`titleSource = 'user'` rows even when the title trips `isBadTitle`.

Backfill (meta-keyed, one-time): `titleSetByUser=1 -> 'user'`,
`titleSetByAuto=1 -> 'auto'`, known placeholder strings -> `'system'`,
**everything else stays NULL** -- so every legacy thread keeps whatever title it
has until the user explicitly renames or blanks it. The boolean columns remain
in the schema but are no longer written; `SessionIndexRow.titleSetByUser/-Auto`
are now derived from `titleSource` for compatibility.

UI (`useAutoTitle`): the pre-check is now positive eligibility -- proceed only
when there is no title or `titleSource` is `'derived'`/`'system'`; on a
transient fetch error it may proceed because the gateway enforces the same rule
on write.

## The general lesson (stronger form of the earlier one)
[title provenance default note](01-title-provenance-default-must-be-auto.md) said: a lock flag's default must be
the non-locking value. This incident shows the dual requirement for *destructive*
automatic actions: **absence of provenance must read as "unknown", and unknown
must mean "do not touch"**. A boolean can't express that -- 0 conflates "safe to
replace" with "predates the flag". Use a nullable positive marker: act only on
states you positively stamped yourself; treat NULL as someone else's property.

## Status
Shipped in c86359a5 (plugin + UI) and **live-verified end-to-end** on the dev
gateway via paired-device RPC (`debug/openclaw-test/rpc-debug.mjs`) against
throwaway index rows: an `"auto"` write onto a NULL-provenance (legacy) title
was refused (`changed:false`); onto a `'derived'` title it landed and stamped
`'auto'`; a second `"auto"` write was refused (at-most-once); a user rename on
the legacy row landed and locked. Backfill on the live DB left ~7k legacy rows
NULL = protected. Note for testers: mutation RPCs need `operator.write` -- the
shared-token `ws-rpc.cjs` silently lacks it; use the paired-device runner.

Related: [auto-titler robust trigger and idempotency](01-auto-titler-robust-trigger-and-idempotency.md), [title provenance default note](01-title-provenance-default-must-be-auto.md), auto-title-never-overwrites-user-title, and [session index](../../../concepts/projects/session-index.md).
