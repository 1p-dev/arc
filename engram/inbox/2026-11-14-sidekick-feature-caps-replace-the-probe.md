---
date: 2026-11-14
kind: decision
tags: [sidekick, oc_nodes, nodes-tool, feature-caps, sidekick.input, sidekick.windows, replace, dragPath, batched, strict, windows.list, owner, compatibility, update-sidekick, 4.0.30]
topic: The nodes tool reads Sidekick 1.1.0's feature caps, and the replace probe is gone
supersedes: 2026-11-14-sidekick-cua-mirror-older-companion-replace.md (the probe section)
---

# The nodes tool reads Sidekick's feature caps (2026-11-14, 4.0.30)

Sidekick 1.1.0 advertises five caps on connect, in every mode: `sidekick.input:path`, `sidekick.input:replace`, `sidekick.input:batched`, `sidekick.input:strict` and `sidekick.windows:owner` (Windows only). They are constants in `runtime/src/infra/sidekick-contract.ts`, beside `SIDEKICK_INPUT_PARAMS_BY_VERB` and `SIDEKICK_INPUT_COMMON_PARAMS` (what a strict companion accepts), all pinned literally in `gateway/sidekick-contract.test.ts`.

`nodes-sidekick-older.ts` reads them into `SidekickFeatures` on the resolved computer:

- `replace` and `dragPath` go only to a computer that advertises them. Otherwise the answer is "update Sidekick (1.1.0 or later) to set a field's value / to drag along a path", naming the cap, as a result with `status: "unsupported"` (which stops the rest of the turn in `nodes-tool.order.ts`), before anything is sent, the window listing included. A list is refused before its first step.
- `batched` goes only with its cap, and is silently left out otherwise.
- `windowInFront` reads `enabled`/`owner` only under `sidekick.windows:owner`; otherwise the same-app rule holds, even if the rows carry the fields (a dev build between the Cua upgrade and the caps commit sends them without the cap).

The probe (an `input.type` with `replace` and no element before the first replace on a connection), its per-connection cache and the reactive "older than ..." rewording of a `SIDEKICK_INVALID_PARAMS` refusal are deleted. The 2026-11-14 Cua-mirror note's probe section is history now.

## Traps

- `sidekick.input:strict` is not read by the tool: Player One never sends a param outside a verb's set, so there is nothing to adapt. The guard is a test: `nodes-tool.control.test.ts` drives every way the tool builds an input call and fails on any param outside `SIDEKICK_INPUT_PARAMS_BY_VERB`, and on any param in it that no call exercises.
- A click is sent `batched` only before another step, which needs the commit question's model, so that one combination is not exercised through the tool in tests.
- Caps come from `node.list`, which prefers the live connection's caps; `withSidekickAccessCaps` rewrites only the mode and `sidekick.tool:` caps on a mode change, so the feature caps survive it.

## Live check owed (Frank's PC on 1.1.0, a dev instance or dev-host on 4.0.30)

A replace on a field (the deskbench Zoom field: `text: ""` then `"150"`, then a `valueEquals 150` check), a five-point `dragPath` square in Paint, and an `input_steps` list whose gateway log shows `batched: true` on every step but the last. A companion still on 1.0.7 should answer "update Sidekick (1.1.0 or later)" for the replace and the path and send nothing.
