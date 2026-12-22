---
created: 2026-05-11
updated: 2026-10-17
---
# tools_load: live attachment and honest load-and-call records

`tools_load` attaches permitted tool schemas or toolsets to the live run and persists the loaded set for the session. The model keeps its current turn and can use the new tools immediately. Anthropic uses deferred entries to preserve the cached prefix. Re-loading an already-loaded tool is a no-op.

## Ownership and policy

The factory lives beside its policy in `runtime/src/agents/tools/policy/tools-load.ts`; session state is owned by `session-loaded-tools.ts` over `SessionEntry.loadedTools`. Registration can expose that runtime factory through the plugin seam without moving policy back into a plugin. Hard exclusions, per-agent allowlists and owner-only declarations have one runtime owner.

Both permission and discoverability must hold. Loading a toolset clamps it to the agent's allowlist; a catalogue entry alone is not permission. Owner-only names return a terminal `owner_only` refusal for non-owners rather than persisting an unusable load and inducing a loop. “Loaded but not callable” calls for comparing the registered executable/schema with what search and prompt attachment report.

## Calls

```ts
tools_load({ toolsets: ["job-admin"], tools: ["site_admin"] })
tools_load({ tools: ["write"], call: { path: "example.txt", content: "example" } })
```

A load takes as many tools and toolsets as the work needs, in one call. The optional `call` is a shortcut for exactly one tool: beside one name and no toolsets, live attach executes the carried arguments once the tool is attached and returns that tool's result. `runtime/src/canon/tools-load-call.ts` owns this shape, and its `readToolsLoadCall` is the one verdict on whether a call runs. Every reader of a recorded call asks the same verdict through `readCarriedToolCall`: the card rebuild (`runtime/src/ui-cards/rebuild.ts`) and the chat UI's `unwrapToolsLoadCall`, which imports the canon file by path (operator ruling 2026-11-09, after the rebuild's outer-name match deleted every card the guard carried: an internal note). The progressive-disclosure guard writes the same shape when a model calls a permitted unloaded tool, so the transcript records what actually ran.

Beside several names or any toolset, `call` names no single tool to run. The load goes through exactly as it would without `call` (same exclusions, allowlist, owner-only gate, aliases and unknown-name notes), every name it accepted attaches live, nothing runs, and the result carries a NOTE (`callNotRunNote` in `tools-load.ts`) saying the call did not run, why, that loading several at once is right, and to call the intended tool by its own name in the same turn without calling `tools_load` for it again (a one-tool retry with `call` would work, since the live attach replays it even on a no-op, but it wastes a step). A non-object `call` is refused with `invalid_argument`, and a load naming nothing is `missing_argument`, `call` or not. The shape is accepted rather than refused because a model reads a refusal there as "a load takes one tool" and then loads each tool on its own. Transcript repair redacts `sessions_spawn` attachments in a carried call whenever `sessions_spawn` is among the names, run or not, because the call is persisted and resent either way; the UI's `unwrapToolsLoadCall` shows the several-names shape as a plain load. The operator chose this over running several calls (2026-10-17): the earlier refusal made an agent read "a load takes one tool" and spend one call per tool. Pins: `live-tool-attach.call-beside-many.test.ts` (real `tools_load`, adapter and live attach), `already-present-load-dispatch.test.ts`, and `platform-tests/unit/tools-load-contract.test.ts`, which pins the note text literally. Dated record: [tools_load call beside several tools (2026-10-17)](../../events/2026/10/2026-10-17-tools-load-call-beside-many.md).

The former rewrite paired `tools_load(write)` with a write result while retaining the original arguments only in memory. Real files consequently looked like foreign writes and were needlessly quarantined/recreated. Durable `call` replaces that map; transcript repair redacts nested `sessions_spawn` attachments, and the UI's `unwrapToolsLoadCall` presents the carried operation. Pi compaction's file-operation extractor still keys on the outer tool name, so the honest record does not by itself put autoloaded writes into its modified-files list. [Diagnosis, decision and initial build evidence](../../events/2026/09/2026-09-24-transparent-autoload-orphan-write-result.md).

## Loaded state survives lifecycle writes

`loadedTools` and `loadedSkills` are live row state. Partial load/unload updates own intentional changes; a stale whole-session snapshot from lifecycle, compaction or other writers must preserve the live loaded sets. The persistence chokepoint provides that default, with explicit opt-in for unload/reset shrink. See an internal note and an internal note.

## Retired continuation design

The current source explicitly removes the `[[oc:tools-loaded]]` wake-up, `NO_REPLY` ceremony, sessions-yield auto-bump and bump budget. They are not current advice for making a tool callable, and no synthetic continuation is scheduled by this loader. The earlier races, correlation rationale, provider-abort gotchas and original verification recipes remain in an internal note. This reconciliation inspected source; it did not run a new live acceptance test.
