---
date: 2026-11-14
kind: decision
tags: [sidekick, oc_nodes, nodes-tool, input_drag, dragPath, input_type, replace, batched, input_steps, windows.list, owner, enabled, cua, compatibility, update-sidekick, 4.0.29]
topic: The nodes tool mirrors Sidekick's Cua upgrade, and an older Sidekick silently ignores replace, so the tool asks before the first replace
---

# oc_nodes mirrors Sidekick's Cua upgrade (2026-11-14)

Desktop Sidekick's Cua 0.49.10 upgrade added four things to the companion protocol. The `nodes` tool (`runtime/src/agents/tools/nodes-*.ts`) mirrors them:

- **`input.drag` `path`**: the tool's `dragPath`, 2 to 500 `{x, y}` points, numbers only, the whole stroke in place of `from`/`to` (both refused together). `durationMs` is the whole stroke's, above zero and at most 10000, sent as a whole number (the companion reads a `u64`). The old `dragPath` sent waypoints beside `from`/`to`, which no companion ever delivered (v1.0.7 refused it: "path is not delivered").
- **`input.type` `replace: true`**: sets the value (Cua `set_value`); `text: ""` clears. Needs `element` or `find`; refused with `foreground` (including a call-level `foreground` reaching a replace step, which is dropped rather than refused) and on other verbs. A replace with a line break is still a committing step (last only).
- **`batched: true`** on every `input_steps` step but the last. Pacing only, Mac only.
- **`windows.list` `enabled` / `owner`** (Windows only): `windowInFront` (`nodes-steps.windows.ts`) stops a list only for a target with `enabled: false` (naming the owned window in front, else an enabled same-app window, else "disabled" with no dialog) or for a window the target owns (through the owner chain) in front. Without the fields (macOS, older companion) the same-pid rule stands.

## The gotcha: an older Sidekick does not refuse unknown input params

The lane brief assumed an older companion refuses unknown params with `SIDEKICK_INVALID_PARAMS`. **Wrong for the input verbs**: Sidekick's input parameter parser has no `deny_unknown_fields`, at v1.0.7 and on main. So an older companion:

- ignores `batched` (harmless);
- ignores `replace` and **types the text after the field's old value**. On Windows Cua 0.23.2's `type_text` through an element appends to the existing value and reads the joined value back, so it can answer `confirmed`. On a Mac it inserts at the cursor through `AXSelectedText`;
- refuses a path drag (`from is required`, "path is not delivered") and an empty-text type (`text is required`), both `SIDEKICK_INVALID_PARAMS`.

No structured signal tells the versions apart: the commands and caps are the same, the Mac has no `enabled`/`owner`, and the reported `version` of a dev build is `0.2.0-dev` while releases are `1.0.x`, so a version gate would refuse the dev builds the live checks run on.

**What the tool does** (`nodes-sidekick-older.ts`, wired in `invokeSidekickCommand` and `runInputSteps`): before the first replace on a connection it sends `input.type {window, text: "", replace: true}` with no element. Both companions refuse it with `SIDEKICK_INVALID_PARAMS` before ownership or the driver, so nothing is delivered and no prompt appears; the newer one's message names `replace` (needs an element, and its accepts list has it), the older one's cannot. The answer is cached per node for `connectedAtMs|version|coreVersion`, so the reconnect after an update asks again. An older one gets "update Sidekick: ... older than replace ..."; a list with a replace step asks before step 1 and sends nothing. A path refused with `SIDEKICK_INVALID_PARAMS` reads "update Sidekick ... older than dragPath". A computer that has said it takes replace keeps its own words for a later parameter refusal.

The right long-term fix is on Sidekick's side: advertise a capability (a connect cap) for the newer params, or deny unknown input fields, so the probe can go.

## Words

- `SIDEKICK_ACTION_FAILED` with the driver's code first (`<code>: <detail>`, Cua's "Next:" advice stripped by the companion): `element_disabled`, `foreground_unavailable` (Windows drag start covered or the window would not come forward), `option_not_found` each get their own next move (`actionFailedText` in `nodes-control.ts`).
- A check that matched nothing: `unsatisfied` for `element_exists` now says "nothing in the window matches ..."; `unknown` / `target_missing` for the other predicates says the same rather than "could not tell".

## Live check owed, once the new Sidekick is on Frank's PC

On the dev instance, through the agent: `input_type` with `replace: true` and `text: ""` then `"150"` on the deskbench Zoom field (expect one probe `input.type` in the gateway log, then `unverifiable`; a `valueEquals 150` check satisfied); the same against a Sidekick from before the upgrade answers "update Sidekick" and the field is unchanged; `input_drag` with a five-point `dragPath` square on Paint draws it; `input_steps` with a replace step and a click shows `batched: true` on the first leg only; a list sent to a window under a modal stops with "a dialog ... is open over this window".
