---
created: 2026-08-21
updated: 2026-08-21
---
# A flat tool schema cannot say "this field only with that action", so the refusal has to

Fixed in `dcb4271f5`, shipped in v0.3.166. Reported as "the `teammate` tool rejects the documented `label` field on `action: start`".

## The premise was wrong, and checking it was the valuable part

**Nothing documents `label` on start.** The tool description, the `label` schema description, and every platform skill showing a start call all pair start with `agentId` alone. A repo-wide search for any doc pairing them returns nothing.

Start rejecting `label` is deliberate and recorded. `482841d33` added `label` for `action=send` because a spawner's only handle on an ACP child is its label. **`label` resolves an existing session**: `target.ts` enforces "either sessionKey or label, not both", `runtime-thread.ts` rejects it on start independently, and `set-label` is the action that names a session. Start could not carry it without inventing create-and-name semantics that duplicate `set-label` and contradict the resolution rule.

So neither side was wrong and there was no schema/docs mismatch to fix. **Saying so before building mattered more than the fix**: a release freeze was being held open for it, and it could have been dropped from the release on that finding alone.

## What was actually wrong

**A correct refusal that sent the agent nowhere.** `"start does not accept label."` names no alternative, so every agent that reaches for the field pays the same toll and writes the same private workaround note, which is exactly what happened.

Both misplaced-field refusals now **name the action that would accept the field**, and the `label` description leads with being send-only and points at `set-label`.

## The durable shape, which is not specific to `teammate`

`TeammateToolSchema` is one flat object covering two actions. **Nothing structural stops an optional field being offered to an action that rejects it**: `agentId` is start-only, `label` is send-only, `sessionKey` legitimately takes both, and the only things holding that contract are prose in the field descriptions and the runtime validator. Until now nothing tested that those two agreed, so they could drift silently, and a model reading the parameter list sees a plausible optional field with no machine-readable constraint.

**The guard is a parity test pinning each optional field to its owning action in both the descriptions and the refusal strings**, so shortening an error back to a bare "does not accept" fails with a reason. Verified to bite by reverting to the unfixed source and watching exactly the two refusal assertions fail.

**Other multi-action agent tools share this shape and are worth the same guard.**

## Related

- [A check that answers about a subset](../problems/checks-that-answer-about-a-subset.md) -- the bite check that proves a guard is real.
