> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# tools_load: a `call` beside several tools loads them all instead of refusing

Operator request, 2026-10-17. A Player One agent reported: "My first load failed because I tried to load several tools with one call. A call runs only one tool, so I loaded each tool separately instead." `tools_load` always loaded several tools at once through `tools: [...]`; what failed was the `call` shortcut (`tools_load({ tools: ["<name>"], call: {...} })`, which loads one tool and runs it in the same step). With several names, or any toolset, plus `call`, the tool refused with `invalid_argument` "`call` runs one tool: name exactly one in `tools` and no `toolsets`...". The agent read that as "a load takes one tool" and spent a call per tool from then on.

## Decision

The operator chose the simple fix and explicitly not multi-call execution:

- A `call` beside several names or a toolset no longer refuses. The load goes through exactly as a load without `call` (hard exclusions, allowlist, owner-only gate, `oc_` aliases, unknown-name notes are all unchanged), every accepted name attaches live, and nothing runs.
- The result carries a NOTE (`callNotRunNote` in `runtime/src/agents/tools/policy/tools-load.ts`): the call did not run because `call` runs only when `tools` names exactly one tool and no `toolsets` are given; loading several tools in one call is right; every tool this load attached is live now, so call the one meant by its own name in the same turn, and do not call `tools_load` for it again. When nothing the load named attached, those last sentences are left out, so the note never points at a tool the model does not have.
- The "do not call `tools_load` for it again" sentence came from review. Without it the note's first sentence reads as a recipe for making `call` run, and a model can retry as a one-tool load with `call` for a tool that is already live. That works, because the live attach replays a single-tool call even on a no-op and the identical no-op guard exempts a load carrying a runnable call, so there is no loop, but it spends the step the note exists to save. The repeated no-op guard in `live-tool-attach.ts` already ends the same way ("Do not call tools_load for them again").
- The tool description and the `call` and `tools` parameter descriptions now say that one call loads every tool needed and that `call` is an optional shortcut for exactly one. The old closing line ("To load one tool and call it in one step...") was the other half of the misreading.
- Kept as they were: a non-object `call` is `invalid_argument`. A load naming nothing is `missing_argument`; the one input whose answer changed is a `call` with no `tools` and no `toolsets`, which used to get the misleading "`call` runs one tool" refusal and now gets the ordinary `missing_argument` one, because what is missing is the names.

## How the consumers line up

- `readToolsLoadCall` (`tools-load-call.ts`) is the one verdict on whether a call runs. The live attach (`pi-embedded-runner/live-tool-attach.ts`) replays only what it returns, and `tools_load` now reads the same function to decide the note, so the two cannot disagree. A repeated name (`tools: ["write", "write"]`) counts as two in both: everything loads, nothing runs, the note says so.
- The live attach needed no logic change: it already attached every added or already-present name and replayed nothing when `readToolsLoadCall` returned undefined. The identical no-op guard still applies to such loads, because they carry no runnable call.
- The progressive-disclosure guard (`run/attempt.progressive-tools.ts`) only ever writes the single-tool shape, so it is unaffected.
- Transcript repair (`session-transcript-repair.ts`) used to redact `sessions_spawn` attachments in a carried call only for the single-tool shape. A call beside several names never runs but is still persisted and resent every turn, so the redaction now applies whenever `sessions_spawn` is among the names.
- The UI's `unwrapToolsLoadCall` (`ui/src/lib/tools-loaded.ts`) already shows the several-names shape as a plain `tools_load` card, pinned by `ui/src/test/tools-load-call-unwrap.test.ts`; no change.

## Tests

- `runtime/src/agents/pi-embedded-runner/live-tool-attach.call-beside-many.test.ts` (new): real `tools_load`, real adapter, real live attach, with loads that add tools. Several names plus `call` attach every name and run none; a toolset plus `call`, and one name plus a toolset plus `call`, likewise; a repeated name runs nothing; one name plus `call` still runs the call and returns that tool's result with no note.
- `already-present-load-dispatch.test.ts`: the two refusal pins became pins of the new behaviour on the already-loaded path (names back on the dispatch surface, note present, nothing run; a non-object `call` still refused).
- `platform-tests/unit/tools-load-contract.test.ts`: the note text is pinned literally, plus the toolset, nothing-attached, one-tool and refusal cases; the definition snapshot carries the new description.
- `platform-tests/unit/tools-load-live-attach.test.ts`: pins the new description and parameter wording.
- `session-transcript-repair.test.ts`: a call beside several names including `sessions_spawn` is redacted; one beside other names is left alone.

## Current retrieval

- [tools_load](../../../concepts/tools/tools-load.md)
- an internal note
- Corrected in the same change outside engram: `docs/technical/runtime/tools.md` (the rule added to the `tools_load` paragraph) and `runtime/assets/skill-data/nano-tool-naming/SKILL.md` (the recovery line names every missing tool in one load).
