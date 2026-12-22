---
created: 2026-07-12
updated: 2026-11-18
---

# Mid-turn steering (channel cut-through)

Steering lets text sent **during** an active run reach the running agent instead of
queuing behind it. The webchat-only path worked, but extending it to external
channels (Telegram first) exposed several ordering and safety problems. Full
detail: an internal note (`mid turn steering
channel cut through review`) and an internal note
(RPC handoff, channel router and gateway-owned delivery acknowledgement).

## Direct chat does not prove same origin

`session.dmScope` can map several providers or recipients to one session, so an
external direct message must **not** steer solely because `chatType` is `direct`.
The active embedded-run handle records provider, account, destination and thread,
and user steering **fails closed** unless all four incoming values match. Without
this, a Telegram message could enter a Slack-originated run and the final answer be
delivered to Slack.

## One transcript writer at the drain seam

Do not open a second transcript writer while pi's live `SessionManager` is still
writing; appending the clean visible turn with `appendInjectedUserMessageToTranscript`
can create a sibling branch (the live manager keeps its cached leaf and never learns
about the second manager's append). The corrected record is **one pi-owned
`custom_message`** (stored type `openclaw.mid_turn_message`):

- `content` is the model-facing steering envelope plus inbound context;
- `details.displayText` is the clean user text;
- `display:false` keeps the raw content out of pi's own TUI and export display;
- Player One's core and paged transcript readers project the known custom type as a normal
  user message.

Because the projected record is visible history it occupies one shared message
sequence slot, so the plugin sequence classifier, byte-offset index and
transcript-tree mutation resolver had to change together — the **offset index schema
bumped to v3**. AgentSession notifies subscribers of `message_end` immediately
**before** it persists a custom message, so the steering drain callback moved from
`message_start` to a microtask scheduled from `message_end`; a history refresh
triggered by the callback then sees the pi-owned record.

## RPC-owned follow-ups at the completion race

The single-writer rule has a second failure mode at the completion race, separate
from the drain seam. Operators in the shared `agent:main:main` webchat session
repeatedly had to tell the agent to continue: a message sent just as the agent
finished its turn was ignored, the current answer completed, no replacement run
started, and the agent only responded after another manual nudge. Live inspection on
the bare-metal dev gateway (procedure in `.local/local-dev.md`) showed the active run
had a **Telegram delivery origin** while the new message arrived through webchat, so
the log recorded `steer custom failed` with `reason=origin_mismatch`. That was the
correct fail-closed decision; do **not** weaken the exact-origin guard to fix this.

Root cause was the RPC-to-follow-up ownership boundary. When steering was rejected,
`runReplyAgent` called `enqueueFollowupRun` and returned immediately. The original
`chat.send` dispatch then observed that no agent run had started and no steer had been
accepted, treated the message as a command-style turn, persisted it directly through
the gateway transcript writer, and closed the client run — the direct append created
the sibling record (the late user message and the continuing assistant output hung as
siblings off the same earlier tool result, so the assistant never saw the instruction).
The queued turn also no longer owned the original RPC lifecycle; its queue restart flag
was false because the old design expected the active run to drain the queue, so at the
completion race the message was stranded until another inbound dispatch restarted
processing. Accepted steering had a related final-seam race: if pi accepted the custom
message but the active run ended before its next tool boundary, `onLost` requeued the
message after the original `chat.send` path had already returned, so the replacement
could not keep the original run ID, cancellation or client callbacks.

The correction lets RPC-owned follow-ups carry `deferredDispatch` metadata through the
follow-up queue: the original client run ID, the original abort signal, the original
`onAgentRunStart` callback and a settlement callback.

- For an origin-mismatch fallback, `runReplyAgent` creates the deferred descriptor,
  enqueues with an **idle restart**, and awaits completion.
- For an accepted steer lost at the natural final seam, `onLost` creates the same
  deferred replacement and the original steer settlement waits for it to finish.
- `createFollowupRunner` reuses the client run ID, calls `onAgentRunStart` before the
  first embedded attempt, passes through cancellation, and settles the owner after
  reply delivery. A deferred error rejects the owning RPC path while still letting the
  queue runner clean up and continue.
- Channel-origin follow-ups remain fire-and-forget and do **not** carry this descriptor.

This preserves the single-writer rule: pi writes the user turn when the replacement run
begins, while `chat.ts` no longer mistakes a waiting follow-up for a command and appends
a sibling.

## Channel skill router lives in the prompt builder

The operator also suspected a router for channel-specific skills. The router that
matters here is the **prompt builder**, not the configuration skill router. It
previously inferred the channel only from the session key. That works for a key such as
`agent:main:telegram:<conversation>`, but not for the shared `agent:main:main` session.
The prompt hook already receives the live `channelId` and `messageProvider`, so channel
resolution now prefers those live fields and retains session-key inference as fallback.

Consequences:

- a webchat message in the shared main session force-loads `channel-webchat` and
  `ui-assistant`;
- an external-channel message in the same shared session loads its matching `channel-*`
  skill;
- the compact runtime footer reports the current source and channel rather than the
  ambiguous session-key bucket;
- `channel-webchat` now tells the agent to treat mid-turn input as the newest
  instruction and never ask the operator for a manual "continue".

## Telegram has two ordering layers

1. The shared `createInboundDebouncer` reserves a keyed promise chain; a buffered
   flush occupies it until the whole run and reply delivery finish. It now supports
   `shouldBypassKeyChain(items)`: a safe flush runs alongside the active task while a
   no-op placeholder holds the ordinary chain. Telegram enables this only for
   private, text-only, steer-enabled input whose active run has the exact same
   origin.
2. Configured inbound debounce can be zero, in which case grammY's own sequential
   conversation lane used to wait for the entire first handler, so the second update
   never reached the debouncer. Plain direct text now gets a per-message grammY lane;
   `shouldSerializeImmediate(item)` puts its actual processing on the debouncer's
   conversation chain, preserving normal ordering while letting only an eligible steer
   cut through. Commands, stop requests, media, groups and non-steer modes keep their
   existing grammY lane.

A fire-and-forget immediate dispatch was **rejected**: it resolved handler promises
before pairing/typing/dedup finished, leaked tasks across test boundaries and made
adapter lifecycle semantics unclear. Independent ingress lanes plus an awaited shared
keyed chain give the concurrency without detached work.

## Abort ownership differs by surface

Webchat retains an accepted-but-undrained send in its paused client queue on Stop;
external channels have no client-owned copy, so an **aborted channel steer must be
requeued, not dropped**. Two queue-policy gaps remain: accepted pi steers bypass the
configured queue cap/drop policy, and attempt teardown still combines explicit abort
and timeout when settling pending steers (timeout/retry must not be treated as a user
Stop).

## Gateway owns delivery acknowledgement

The gateway-owned history change exposed two different transcript event contracts as
though they were the same thing. `chat.send` emitted an **id-less synthetic user
message** when a run started or a steer settled; the new targeted `session.message`
feed painted that notification as a durable row; pi later persisted the real mid-turn
custom record with a different identity, so the UI retained both rows while its local
queue still showed the first item as delivering. The body painted first was not a
persisted message at all — this was not WebSocket text traffic delaying a control frame.

The ownership decision:

- the browser owns editable and offline queue items until the gateway accepts them;
- an idle send stays optimistic and visible before the `agent` RPC returns, preserving
  immediate normal-chat feedback;
- once a queued or steered item is accepted, **only its persisted gateway transcript
  record acknowledges delivery**;
- a `chat` event with state `steered` is a routing/reconciliation signal, **not** a
  durability receipt (a natural run end may emit it before the deferred follow-up is
  persisted);
- the gateway transcript and cursor remain authoritative; the plugin is not involved in
  history, delivery acknowledgement or queue convergence;
- a fully gateway-persisted editable outbox would be a separate feature — moving the
  pre-accept browser queue without an edit/reorder/offline API would remove current UX
  guarantees rather than improve correctness.

Implementation: removed the synthetic `chat.send` transcript body emits; required a
stable message ID before gateway WebSocket or HTTP history streams publish a direct
message body (id-less transcript notifications remain invalidations); added a durable
clean user projection when pi appends a displayed mid-turn custom record, using the
persisted record ID and never exposing the private model-facing envelope; centralised
displayed mid-turn record parsing so sequence classification, paged history and live
projection share one rule; reused the existing webchat client ID correlation for
`chat.send` including the deferred follow-up fallback. The UI retires delivering rows
when the matching durable record arrives by targeted push, full sync or cursor delta,
and does not drop or overtake an accepted delivering row merely because the run became
idle; a dropped targeted push is repaired by the bounded cursor delta triggered from
the lightweight steer-routing event.

### Known open item: five red directive-tag expectations

Five expectations for **user transcript events** in
`runtime/src/gateway/server-methods/chat.directive-tags.test.ts` remain **red**. They went
**unattributed** until this entry: an internal note
clears the trace work of causing them (the opt-in `chat-trace` calls do not change those
emission branches) but never says what does, so nobody had claimed them.

They are fallout of the synthetic-emit removal decided above. Confirmed on 2026-07-16 by
inspection **and** by re-running the file (30 tests: 25 passed, exactly these five failed,
each with `expected undefined to match object`):

- on the branches these tests exercise — agent-run start, steer settle, and plain
  non-command sends — `chat.ts` no longer emits a transcript update, so nothing populates
  the mock's `emittedTranscriptUpdates` with a user row;
- this is **not** "chat.ts never emits". `persistInboundUserTurn` still writes a durable
  user turn through `appendInjectedUserMessageToTranscript` (which emits) for recognised
  slash commands (`chat.ts:1739`), the non-steered post-dispatch fallback (`:1844`) and
  the error path (`:1958`). Those emits are live and load-bearing — do not delete them
  while rewriting these tests;
- exactly five assertion sites read that array (lines 1140, 1192, 1331, 1384, 1451),
  matching the five reds one for one;
- each resolves `undefined` and the following assertion fails: four `toMatchObject` sites,
  plus `toBeDefined` at line 1384.

The five tests are "emits a user transcript update when chat.send starts an agent run",
"adds persisted media paths to the user transcript update", "skips transcript media notes
for ACP bridge clients", "waits for the user transcript update before final broadcast on
non-agent attachment sends", and "emits a user transcript update when chat.send completes
without an agent run".

Treat these as **expected fallout of an intentional decision, not a regression** — but not
as closed. They still encode the retired contract (id-less synthetic body emitted by
`chat.send`) and must be rewritten against the durable clean user projection or deleted.
Until then, anyone running this suite meets five reds with no way to separate intended
fallout from real breakage, and a genuine regression in these branches would hide among
them.

## Sequence-gated delivery

Live tracing exposed a second contract error. A targeted `session.message` push could
carry the matching client ID **before** it carried a durable transcript sequence. The
UI treated that provisional push as delivery, removed the Delivering row and painted the
message; a later cursor read then supplied the real sequenced row, causing duplicate and
ordering churn. The missing sequence came from the **first flush of a disk-backed Pi
session**: pi buffers the initial user row until the first assistant row, then writes the
header and buffered rows together, and the transcript sequence tracker could only prove
single-line appends. It marked this multi-row flush unreliable and never recovered, so
later persisted rows also lacked live sequence metadata.

The corrected contract:

- a pending send is acknowledged **only** by a matching row with a positive durable
  transcript sequence;
- a matching unsequenced push stays in Delivering and is not painted into the transcript;
- that provisional push schedules one bounded cursor delta, which promotes the row once
  history returns its sequence;
- the gateway sequence tracker rebuilds once from the stable transcript after the initial
  multi-row flush, so subsequent live rows carry their exact sequence without relying on
  client repair;
- external transcript gaps remain conservative and do not trigger repeated rebuilds.

## Live activity boundary splits at durability

The durable transcript already splits assistant and tool activity correctly around a
mid-turn user record, but the live browser overlay did not: its text and tool
accumulators covered the whole run. When the sequenced user row arrived, the merge path
appended that cumulative overlay after the user, temporarily making pre-interruption
reasoning and tool calls look like post-interruption work; the next durable assistant row
eventually removed the stale overlay, which caused another visible reorder. The overlay
must split at the **same durability boundary as the user message**, not when routing
accepts the steer — acceptance alone does not prove where the model will observe the
message. When a Delivering row is acknowledged by its sequenced transcript record, the UI
now cancels the old text animation and clears only the live text/tool accumulators; the
run remains active, and the next assistant or tool frame starts a fresh post-interruption
activity block. This also handles delivery repaired by a cursor delta, because the split
lives in the shared durable-acknowledgement path.

## Correlated delivery trace

An opt-in timeline follows both regular and queued sends through the gateway and browser
without logging message bodies.

- Set `OPENCLAW_CHAT_TRACE=1` on the gateway and search logs for the `chat-trace`
  subsystem; each line is JSON with an ISO timestamp and Unix milliseconds.
- In the browser, run `window.__chatDebug.enable()` or set `localStorage.chatDebug = "1"`
  and reload; the debug panel shows absolute time and copies the complete trace as JSONL.
- Regular sends correlate through `agent.send.received` and `agent.send.acknowledged`;
  queued mid-turn sends use `chat.send.*` and `chat.steer.*`.
- Persistence and delivery use `transcript.custom.persisted`, `transcript.update` and
  `session.message.publish`.
- The shared keys are `sessionKey`, client/send ID, run ID, durable `messageId` and
  `messageSeq`, making gateway-to-browser delay and sequence-less append behaviour
  directly comparable by timestamp.

## Gotchas

- `extensions/telegram/src/bot-handlers.runtime.ts` is the active handler.
  `bot-handlers.buffers.ts` is currently unused and is **not** the place to fix this
  path.
- Other channel adapters must opt into the shared hooks only after resolving their
  exact session id and delivery origin.
- When live-probing a replacement run, do **not** trust the UI's synthetic
  `steered`/`final` acknowledgement as an assistant completion (an early probe
  disconnected on it). Poll transcript history for the unique assistant marker instead.
- A message sent after a tool result can still enter pi's active steering queue; the
  lifecycle-end event is the deterministic way to exercise the replacement boundary from
  an external client.

## Follow-up

The **replacement handoff and channel router are live-verified** (2026-07-13). Three
fresh main-agent sessions separated the settlement paths on the bare-metal dev host:

1. **Ordinary in-run steer** — a webchat message before a required tool seam was stored
   once as `openclaw.mid_turn_message`, the matching reply descended directly from it,
   no orphan parents.
2. **Run-end boundary** — a webchat message sent as the first run emitted its
   lifecycle-end event started an automatic replacement run with no further nudge; the
   raw transcript held one normal user record, no mid-turn custom record for that
   message, one matching assistant reply and a valid ancestor chain.
3. **Cross-surface origin mismatch** — a non-delivering run given a Telegram origin
   logged `reason=origin_mismatch`; the original run kept its channel and completed, the
   queued webchat run began as soon as the session lane freed and preserved the original
   webchat client run ID, again with one user record and a valid ancestor chain.

Prompt logs confirmed the runtime channel router over session-key guessing: the
simulated external run force-loaded `channel-telegram` while the webchat replacement in
the same three-part session force-loaded `channel-webchat` and `ui-assistant`.

Still outstanding: **same-origin Telegram debouncer cut-through** (confirm two messages
steer during a tool-heavy run, each appears once with clean display text, and the custom
record is an ancestor of later assistant output — repeat near the final seam and during
Stop), the **burst-cap / queue drop policy** for accepted pi steers, and **Stop vs
timeout separation** at attempt teardown. The five red `chat.directive-tags` user
transcript expectations recorded above are also still open: they need rewriting against
the durable projection or deleting.

## History

- 2026-07-16: Folded in the 2026-07-13 RPC handoff and channel-router fix (deferred
  follow-up ownership at the completion race, prompt-builder channel resolution, live
  verification result) and the gateway-owned chat delivery acknowledgement work
  (transcript event-contract ownership, sequence-gated delivery via the disk-backed Pi
  multi-row flush, live activity-boundary split at durability, and the `chat-trace`
  correlated timeline). Updated Follow-up to record that the handoff and router are now
  live-verified while the Telegram debouncer cut-through, burst-cap and Stop/timeout
  work remain open.
- 2026-07-16: Recorded the previously undocumented open item of five red
  `chat.directive-tags` user transcript expectations, attributing them to the deliberate
  synthetic-emit removal rather than to the trace work, which the 2026-07-13 note had only
  ruled out without naming a cause. Re-run of the file confirmed the count and the exact
  five test names; corrected an over-broad first draft that claimed `chat.ts` no longer
  emits any transcript update (the command, post-dispatch fallback and error paths still
  do).

## Related

- an internal note, an internal note
- an internal note, [[transcript-tool-call-hygiene]]
- an internal note, [[ui-message-format-contracts]], [[session-jsonl-stream-rewrites]]
- an internal note, [[session-scoped-prompts]]

## Which runs take a steer

A run handle accepts mid-turn steers only while it is streaming and not closed to steering. Code is in `runtime/src/agents/pi-embedded-runner/run/queue-handle.ts`; `run/queue-handle.real-pi.test.ts` drives a real pi session with the real handle, run registry and armed queue (fake sessions in other tests need `hasQueuedMessages: () => false`).

- **Two streaming flags.** pi keeps `AgentSession.isStreaming` (set only by `_runAgentPrompt`, the `AgentSession.prompt` path, retries and compaction continuations included) and `agent.state.isStreaming` (set by `Agent.runWithLifecycle` for every run). `continueFailedTurn` (`run/fallback-continuation.ts`) and `runInputSystemEntryTurn` and `runInputSystemEntryBatchTurn` (`run/input-system-entry.ts`) call `session.agent.continue()` directly, so the session flag stayed false for the whole run and the handle, which read only it, refused every steer `not_streaming`: teammate replies were armed, expired after the 120 s max wait and arrived as turns of their own, about 14 minutes late. `createEmbeddedRunQueueHandle` and `isAgentSessionStreaming(session)` now treat a run as streaming when either flag is set. Everything that asks `isEmbeddedPiRunStreaming` sees these runs as streaming too (`get-reply-run.ts` choosing steer over follow-up for webchat, Telegram's `isEmbeddedPiRunSteerEligible`).
- **A continue run must drain its own queue.** `AgentSession.prompt` re-runs the agent while `agent.hasQueuedMessages()`; `agent.continue()` callers did not, and pi's run loop returns on `stopReason` `error` or `aborted` without polling the steering queue again. A steer accepted during a continuation's final model call that errored was left in the disposed session's queue. Drain-tracked steers (user, inter-session) settle lost and are requeued by their `onLost`, but untracked runtime steers (`disk-safeguard.ts`, `subagent-announce.ts`, which returns `steered` with no fallback) were silently dropped, so opening continue runs to steers had turned a late delivery into a loss. `continueAgentRun` (`run/continue-agent-run.ts`) runs `agent.continue()` and again while the queue is non-empty, as the tail of pi's `_handlePostAgentRun` does; `continueFailedTurn` and both system-entry turns call it.
- **An aborted run must not drain.** The loop stops once the run's abort signal has fired (`runAbortController.signal`, passed to all three callers), with the last message's `stopReason: "aborted"` as a second guard. The signal is the real check because the OpenAI WebSocket stream (`agents/openai-ws-stream.ts`) rejects with `Error("aborted")` on Stop or a run timeout and ends the message with `stopReason: "error"`. The attempt wraps `agent.streamFunction` so that after abort every provider call gets a synthetic aborted message (`run/run-abort-stream-guard.ts`, `guardStreamAfterRunAbort`), so the harm is not a second paid call but a swallowed steer: pi drains it into an empty aborted turn and it settles `drained`, so webchat's Stop path (the message back in the paused queue, `onLost` in `gateway/server-methods/chat.ts`) and an external channel's requeue (`onLost` in `auto-reply/reply/agent-runner.ts`) never ran. With the signal check it settles `lost` with reason `aborted` and stays queued. Test a steer behind the guard, with a tracked webchat steer, and check what the user gets (settlement, queue, transcript, call count); a probe without the guard overstates the damage.
- **The operator's message waits first** (#224b, 24 Nov 2026). While a run marked operator waits in the chat's lane, `steerEmbeddedPiMessages` refuses every steer `operator_waiting`, a timing refusal: it arms for the next run (the operator's) or queues as its own turn. On dev-host at 12:08 that day the operator's first message landed between a turn's start and its streaming, queued, and waited 105 s while five later messages were steered in. Harness chats (`acp/harness-steer.ts`) are not covered: a refused harness steer falls back to cancel and send, which #232 had just stopped.
- **Closed runs.** `resolveRunSteeringClosure` closes a run to steering with a reason: `owner-turn`, `scheduled-task` (a cron job bound to a chat, see [scheduling and webhooks](../projects/scheduling-and-webhooks.md)) and `passive-system-entry` (typed system-entry turns that run without tools through `resolveSystemEntryToolDisable`, and display-suppressed ones such as the voice prime). A closed run refuses a steer as an authority refusal (`origin_mismatch`), so each input takes its own turn. Fallback continuations of ordinary turns stay open. Opening continue runs to steers without this closure let a webchat message be answered with no tools into a hidden, undelivered reply, and a work-bearing timer callback lose its tools.

Open: a runtime steer accepted into a run that is then aborted is lost, for continue runs and ordinary prompt runs alike (the aborted session is torn down); pi's `_handlePostAgentRun` re-runs the agent for ordinary `session.prompt` runs without checking for an abort, so a webchat message accepted just before Stop may be swallowed rather than returned to the paused queue (not verified against the attempt's real teardown order); and `waitForRetry`, which `continueFailedTurn` and `input-system-entry.ts` call when present, does not exist in pi 0.82.0, so a continue run gets no automatic retry. A Telegram message cutting through on an exact origin match into a `deliver: false` system turn was read from the code only. Dated record: [continue runs take mid-turn steers (2026-10-18)](../../events/2026/10/2026-10-18-continue-runs-take-mid-turn-steers.md).

## Withdrawing a steer before the agent reads it

A webchat message handed to the running turn can be taken back until pi drains it at the next tool-call seam, and not after (#20; Frank, 2026-11-18, asked whether a message already handed to the running turn should still be withdrawable: "yes, if that's possible"). Before the drain the steer is only on pi's steering queue: nothing of it is in the model's context and nothing in the transcript, since pi writes the `openclaw.mid_turn_message` record at the drain's `message_end`. After the drain the model has it.

- **The primitive.** pi 0.82.0 has no selective unsteer, but its queue is a private `PendingMessageQueue` whose `messages` array `drain()` empties synchronously, and a custom or agent message pushed through `agent.steer` (both steer methods of the queue handle) has no second record in pi: `AgentSession._steeringMessages` holds only the text `session.steer` queues. `run/unsteer.ts` takes a batch out of that array by identity, all of it or none, in one synchronous step, so JavaScript's run-to-completion puts it wholly before or wholly after a drain: never both read and withdrawn. It reads the queue as a shape and answers `unavailable` if pi moves it; `run/queue-handle.withdraw.real-pi.test.ts` drives the real pi session and fails when that happens. The earlier objection (clearing the queue and rebuilding it from Player One's registry drops other writers and strands pi's bookkeeping) was right about clear-and-rebuild and does not apply to a selective splice: other writers' messages stay where they were.
- **The registries.** `steerEmbeddedPiMessages` records which handle took each ref (`runs.ts`, a WeakMap), so a withdrawal reaches that run and never a replacement. `withdrawPendingMidTurnSteer` (`steering-pending.ts`) looks the steer up, withdraws and unregisters it in one step and settles it through `onWithdrawn`, after which neither `onDrained` nor `onLost` fires. It remembers the last 512 drained steer ids, so a Remove that arrives just after the drain answers `read`. Answers: `withdrawn`, `read`, `stopping` (Stop cleared the queue; the steer comes back as lost "aborted", to the paused queue), `unavailable`, `unknown`.
- **The door.** `chat.deliveryCancel` tries the durable session-input queue first; with no durable row it calls `withdrawChatSendMessage` (`gateway/server-methods/chat-withdraw.ts`): the requester must own the `chat.send` run as for Stop, then the steer is withdrawn, else the next-turn follow-up is cancelled (`cancelPendingFollowupRuns`), else `started`. A withdrawn webchat steer ends its `chat.send` dispatch with `QueuedFollowupCancelledError("cancelled")` (`agent-runner.ts`), so chat.ts records it cancelled and broadcasts `cancelled`, writing no user row. A durable user delivery steered into a turn is withdrawn the same way on cancel (`withdrawSteer` in the service deps); typed system input is not. The UI's Remove uses this one method for every delivering row, and no longer `chat.abort` with a run id, which stopped a message whose turn had started and paused the rest of the queue.
- **No agent tool.** Taking back a message is the person's own input, the consent boundary in AGENTS.md: the receiving agent cannot see an unread message, and another agent retracting the operator's words would override them. The `player-one-ui` skill tells the agent to point the person to the row's X.
