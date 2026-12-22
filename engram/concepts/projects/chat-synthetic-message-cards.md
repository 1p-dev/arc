---
created: 2026-05-11
updated: 2026-09-30
---
# Chat Synthetic Message Cards

Runtime system entries are model-facing by default, not ordinary user prose. Render only explicitly supported types through purpose-built components; unmatched types show no UI, never raw system text. UI visibility and model-history visibility are separate policies. The legacy text-marker inventory below records compatibility shapes, not the default contract for new producers; see an internal note. These are not the generative UI cards an agent draws with `ui_show`; those are an internal note.

## Command approval card

`ui/src/components/chat/ExecApprovalCard.tsx` renders `exec-approval`; `cards.tsx` dispatches to it. The card asks one short program/target question, offers Once/Always/No (recursive forced deletion only Once/No), and links to `/agents/<id>/advanced/permissions` with the agent's permission-mode icon. No countdown ticks: Expires soon appears only in the last minute and an answered card collapses to one line. `describeExecApprovalQuestion` in `runtime/src/infra/exec-approval-reply.ts` owns wording; `ui/src/lib/execApprovalQuestion.ts` is pinned by the runtime parity test.

`useExecApprovals` exposes `overdue` only after `APPROVAL_QUIET_MS` (two minutes); the bell, sound and notification panel consume that subset while younger cards remain in their chat. One timer targets the next quiet/expiry/hour deadline. Permission-mode requests last 30 minutes, with waitDecision's RPC timeout derived from request expiry. Structured programs, recursiveForceDelete, deleteTargets and permissionMode reach both request/resolution records, and decision persists so reloaded cards remain answered. Command-text hashes are not delete targets. Owner-channel buttons share this question authority; see [[operator-channel]]. Parked cards for unattended runs and the legacy approver-DM delay remain unbuilt, confirmed September 30.

## Legacy marker pattern

1. Plugin emits a tagged user message via `api.runtime.subagent.run({ sessionKey, message, deliver: true })`.
2. `UserMessage` in `ui/src/components/assistant-ui/thread/UserMessage.tsx` detects the prefix before normal text rendering.
3. A React component in `ui/src/components/chat/` renders the visible card.
4. The emitting tool description tells the agent that the marker is internal and it should continue the original task.

Legacy namespaced markers such as `[[oc:<topic>]]` carry JSON after a separating space. New runtime producers use the typed-entry contract instead of adding another text-prefix rule.

Three producer shapes now reach the UI boundary and each must be recognised there:

- a namespaced synthetic user message such as `[[oc:tools-loaded]] {...}`;
- a raw tool-result envelope such as `{"status":"ok","loaded":["task_link_session"]}`, which is a successful `tools_load` result rather than a user message;
- a marker wrapped in a gateway delivery prefix, such as `[Team Chat Message]: [[oc:worker-task-init]] ...`.

Any marker parser must accept a known delivery wrapper while still rejecting arbitrary prose before the marker. If it does not, the first-class team-chat renderer wins and displays a model-facing contract as ordinary teammate content.

## Examples

- `[handoff]` renders `HandoffArrivalCard`.
- `[[oc:tools-loaded]] {...}` renders `ToolsLoadedCard`.
- A successful raw `tools_load` result also renders a collapsed `Load Tools` widget through `ToolsLoadedCard`.
- `[[oc:worker-task-init]]` renders `WorkerTaskInitCard`, built on a shared `WorkerTaskCard` disclosure shell.
- `[[oc:silent-exit-reminder]]` and `[[oc:worker-cancelled]]` render through the same compact worker-card shell.

## Tools-load continuation grouping

The chat UI treats a successful `tools_load` auto-continuation as one assistant run. A persisted run has four relevant records: an assistant message with the `tools_load` call, its tool result, a synthetic user message beginning `[[oc:tools-loaded]]`, and the assistant's automatic continuation. The successful tool result already renders a compact Tools Loaded card inside the assistant activity group, so rendering the synthetic user record separately duplicated the card and split the response into two large groups.

This is a UI-only transform in `message-converter.ts`. It runs after tool results are paired and before consecutive assistant messages are merged. The synthetic row collapses into the preceding assistant group only when all of these hold:

- its marker has a valid JSON payload;
- the immediately preceding visible record is an assistant message;
- that assistant message contains a matching `tools_load` call and result;
- the result is successful and reports `autoBump.scheduled: true`.

Failed or unscheduled loads, malformed marker-like text, markers at a history-window boundary, ordinary user messages, system messages and model-change boundaries stay separate. The collapsed marker sequence is treated as covered history, not as an assistant transcript sequence, so delete, rewind and fork targets continue to describe visible assistant records only.

Tool-result content in stored transcripts can be an array of text blocks rather than a plain string. The detection helper extracts the result with the same rules as the activity renderer. The non-React marker and result parsers now live in `ui/src/lib/tools-loaded.ts`; `ToolsLoadedCard` re-exports them for existing callers.

## Worker runtime message widgets

Worker-only runtime markers must be recognised at the UI boundary rather than falling through to generic renderers. The producers are intentional and stay model-facing. `task_spawn_worker` creates a retained worker session and injects a typed team-chat task contract; the gateway wraps it as `[Team Chat Message]: [[oc:worker-task-init]] ...`; the worker then loads `job-worker` and calls `tools_load` for `task_link_session`. That tool is permitted by worker policy but progressively disclosed, so the raw result only appears when the session did not already have the tool attached, which is why the loader card surfaces intermittently.

Two boundaries used to leak model-facing text:

- `parseWorkerTaskInitMarker` required the marker at character zero, but the real message begins with the team-chat delivery prefix, so the generic team-chat renderer won and showed the model-facing contract. It now accepts the exact `[Team Chat Message]:` wrapper, and `UserMessage` checks the specialised worker card before generic typed team chat.
- `activity.tsx` sent every successful tool result through the generic diagnostic renderer, so the original `tools_load` result did not use `ToolsLoadedCard`. Both grouped activity and the standalone tool-part fallback now render the collapsed `Load Tools` widget; failures and foreign shapes still use the raw diagnostic renderer.

`WorkerTaskInitCard`, `[[oc:silent-exit-reminder]]` and `[[oc:worker-cancelled]]` share the `WorkerTaskCard` shell: a compact summary plus task link, the useful brief collapsed by default, and the model-only setup, recovery or cancellation instructions discarded rather than shown verbatim.

## Marker coverage audit

A full producer-to-renderer audit fixed the current UI treatment of every runtime record. The 2026-07-14 work touched five rows, in three different ways:

- `[[oc:worker-task-init]]` already had a card, but was leaking: its parser required the marker at character zero, so the generic team-chat renderer won. The parser was fixed by this work (see above); it was not already handled.
- `[[oc:silent-exit-reminder]]`, `[[oc:worker-cancelled]]` and the successful `tools_load` result are newly handled.
- `[[oc:tools-loaded]]` already had a `ToolsLoadedCard`; only its grouping changed.

The rest of the table was already handled.

| Runtime record | Current UI treatment |
|---|---|
| `[[oc:worker-task-init]]` | Collapsed task-assignment card |
| `[[oc:silent-exit-reminder]]` | Collapsed task follow-up card |
| `[[oc:worker-cancelled]]` | Collapsed worker-cancellation card |
| successful `tools_load` result | Collapsed tool-loader detail using `ToolsLoadedCard` |
| `[[oc:tools-loaded]]` | Loaded-tools continuation card |
| `[[oc:task-event]]` | Task outcome card |
| `[[oc:job-cancelled]]` | Job-cancelled card |
| `[[oc:gateway-restart]]` | Gateway-restart card |
| `[[e:job-needs-input]]` | Operator-attention card |
| `[[e:inbound-flow-message]]` | Inbound message/email card |
| `[[e:web-page-reply]]` | Hosted-page reply card |
| `[[oc:voice-warmup]]` | Intentionally hidden runtime directive |
| `[[oc:hidden-kickoff]]` | Intentionally removed by message conversion |
| internal task-completion envelope | Completion card before legacy inter-session rendering |
| `[[e:say]]`, `[[e:voice-interrupt]]` | Voice display parsing |
| `[[oc:compacting]]` | Transient compaction indicator, not a persisted user record |
| `[[e:page-event]]` | No active producer; legacy/example references only |

Existing synthetic user-role producers must remain covered at the operator-engagement and UI boundaries. The July audit predates current typed-entry dispatch; future producers use the current typed contract, not the historical proposal to replace prefixes later.

## Gotchas

- Detection helpers must read tool-result content that may be an array of text blocks, using the same extraction rules as the activity renderer, not a plain-string assumption.
- On a Windows checkout, PowerShell has no `sed`; run this repo's LF normalisation through `bash -lc` before committing every touched text file.
- Browser reproduction can stop at the local sign-in boundary and the packaged transcript helper can time out; a read-only SQLite session-store lookup plus direct transcript inspection establishes the producer sequence without mutating the development instance.

## Related

- [[ui-message-format-contracts]]
- [[tools-load]]
- [[operator-engagement-gate]]
- Full session detail: an internal note.

## History

- 2026-05-11: Pattern recorded after `tools_promote` introduced automatic continuation messages.
- 2026-07-16: Folded in the 2026-07-14 tools-load grouping and worker-runtime widget work: the `message-converter.ts` collapse of `[[oc:tools-loaded]]` into its assistant group with the four-condition guard, `ToolsLoadedCard` normalising raw `tools_load` result envelopes, the shared `WorkerTaskCard` shell for `[[oc:worker-task-init]]` / `[[oc:silent-exit-reminder]]` / `[[oc:worker-cancelled]]`, the gateway `[Team Chat Message]:` wrapper handling in `parseWorkerTaskInitMarker`, the parser move to `ui/src/lib/tools-loaded.ts`, and the full marker coverage audit.
- 2026-07-16: Corrected the marker coverage audit summary, which had contradicted this doc's own account of the worker-task-init leak. Verified against the tree: `WorkerTaskInitCard` has existed since commit 9e090c133 (2026-05-22) and `ToolsLoadedCard` since ea6fa9052 (2026-05-11), so neither marker was new on 2026-07-14. Commit 394362aa7 replaced `text.startsWith(MARKER)` with a prefix-tolerant check in `parseWorkerTaskInitMarker` (the leak fix) and newly handled `[[oc:silent-exit-reminder]]`, `[[oc:worker-cancelled]]` and the successful `tools_load` result in `activity.tsx`; bb2f41e38 changed only the grouping of `[[oc:tools-loaded]]`.
- 2026-07-16: Fixed a stale pre-existing pointer in the Pattern section: `UserMessage` lives in `ui/src/components/assistant-ui/thread/UserMessage.tsx`; there is no `thread.tsx` (the sibling is `Thread.tsx`, which does not hold this detection).
