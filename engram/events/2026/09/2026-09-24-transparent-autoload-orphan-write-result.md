> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Transparent autoload records an unloaded tool call as tools_load (#807)

2026-09-24, investigation lane ghost for a80.

## Symptom

Main and the browser canvas helper on dev-host each saw a `Successfully wrote N bytes to <path>` tool result with no write call behind it, and the file was really on disk (`videos/local-explainer/make.py` at 10:58:33Z, `videos/compare/canvas/scene.html` at 12:43:18Z). Both agents took the files for foreign writes; the helper quarantined its own 25 KB page and wrote it again.

## Cause

Not a retry, fallback, stall, compaction, context guard, transcript repair, concurrent run or test harness. It is transparent autoload working as designed:

1. `run/attempt.progressive-tools.ts` (`wrapStreamFnAutoLoadUnloadedToolCalls` -> `rewriteBlockToToolsLoad`) rewrites the model's call to an unloaded but permitted tool IN PLACE into `tools_load({"tools":["write"]})`. That mutated message is what pi persists at `message_end` and what the model reads next turn. The original arguments survive only in the in-memory `autoLoadPending` map.
2. `live-tool-attach.ts` (`wrapTools`, "transparent autoload") runs the original call and returns its result under the same id, recorded with `toolName: "tools_load"`.

So the record pairs `tools_load(write)` with write's result, and the path and content appear nowhere. The rewrite predates transparent autoload (`ac83e578c`, 2026-07-26, v0.3.110); before that the model got the load result and called again, which was honest.

## How to spot it

- Gateway: `progressive tools: rewriting unloaded tool call to tools_load ... tool=<name>` followed within ~100 ms by `transparent autoload: <name> loaded and executed in place.` with the same runId.
- Transcript: an assistant message whose only call is `tools_load({"tools":["X"]})` but whose `usage.output` minus `usage.reasoning` is thousands of tokens, followed by a toolResult with `toolName: tools_load` and X's output.
- dev-host logged 18 autoloads from 2026-08-31 to 2026-09-24 (`workspace_write_file` 7, `write` 6, `process` 2, `workspace_read_file` 2, `task_log` 1). All five video-comparison helpers hit it on their first `write`.

## Open decision

The rewrite exists because pi dispatches only names in the turn's tool array, and on Anthropic's declared deferred universe a call recorded before its reveal forces the tool immediate (a full re-cache). Options in #807: keep the arguments on the rewritten call (a `call` field on tools_load), annotate the replayed result and store the original call on the record, stop replaying, or record the real call and pay the re-cache.

## Outcome (same day)

The operator chose option 1. Built on `lane/autoload-honest-record` at `e0de2af34` (not merged or deployed): the guard writes `tools_load({ tools: [name], call: <original arguments> })`, and `runtime/src/agents/tools/policy/tools-load-call.ts` owns that shape. `tools_load` declares `call` as an open object and refuses it beside anything but one tool name. Live attach replays from `call`, so the old `autoLoadPending` map is gone. A model may also write the shape itself to load and call in one step. Transcript repair redacts `sessions_spawn` attachments inside `call`. The UI (`unwrapToolsLoadCall` in `ui/src/lib/tools-loaded.ts`) shows the carried call as the tool that ran. Known gap: pi's compaction file-op list (`extractFileOpsFromMessage` in pi-coding-agent) keys on tool names, so autoloaded writes are still missing from a checkpoint's "modified files". It would need a pi patch.

## Current retrieval

- an internal note
