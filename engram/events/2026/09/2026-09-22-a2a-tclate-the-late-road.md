> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A: the late road. A message the shared agent sends after the other side's request has ended still reaches them

Date: 2026-09-22. Lane `{tclate}`, branch `lane/a2a-tclate` (local, not pushed at the time of writing). Living doc: an internal plan.

## What was wrong

Since a shared chat became a team chat (2026-09-21), the shared agent reaches the other instance only by an explicit `teammate` send, never by its prose. An owner asking their agent to write to the other side does so in a turn of their own, which runs AFTER the other side's request (its A2A task) has ended. That ordinary case had no road: the host answered a finished task's `resubscribe` with its state and nothing more (the K7 rule), the contentless poke fired only while a task was unfinished, and the importer's pull answered `nothing_outstanding`. The sending arm (`runtime/src/agents/team-chat/hosted-peer-send.ts`) refused such a send in words so nothing was lost silently.

## What was built, from existing parts only

- HOST, the send: an accepted send with nothing of theirs unfinished starts the host's one detached watcher (`runtime/src/a2a/transport/late-reply-watch.ts`, `watchForA2aLateReply` with cause `late_send`). It is one per conversation, so it is once per turn: every send of that turn is in the transcript before the one poke. The arm accepts such a send only when the conversation has a kept poke address, and tells the agent what is true and never a promise, because the reply window lives on the importer's session and the host cannot see it. While a request of theirs IS unfinished nothing is started: a poke after every ordinary exchange would arm the importer's brake against the late send that needs it.
- IMPORTER, the pull: with nothing unfinished, `runtime/src/a2a/conversation/reply-poke.ts` asks after the conversation's newest task, newest by CREATION (the host mints one task per message, so the newest task's mark is the latest one still before a late send).
- HOST, the answer: a FINISHED task's `resubscribe` (`runtime/src/a2a/transport/server-handler.ts`) is one bounded read of the sends since that task's mark, each frame carrying the state the task ENDED in, then the stream closes. Nothing is watched, recorded or told to an observer. Only for a `send` chat: a jailed agent's `capture` chat and the open route keep their old answer.
- THE BRAKE: the importer pulls at most once per thirty seconds per conversation and a braked poke is answered 200 (a webhook consumer callback cannot choose a status), so the host never retries it. The brake's own entry now remembers a poke it turned away and ONE pull runs when the interval has passed. It re-reads the conversation's row and meets every brake again.

## Finds worth keeping

- THE IMPORTER'S CLIENT DOES NOT STOP AT A TERMINAL FRAME. `@a2a-js/sdk` 1.1.0's `resubscribeTask` returns early only on an interceptor's `earlyReturn` and Player One registers none; its JSON-RPC stream reads the SSE to the end; Player One's `consumeStream` is a plain `for await`; the SDK's server `JsonRpcTransportHandler` and Player One's route relay every frame. The terminal-state stops in the SDK's server file belong to `DefaultRequestHandler`, which Player One does not use. Proven over a real socket by `runtime/src/a2a/transport/recovery.round-trip.test.ts`. The comment in `reply-stream.ts` that "a peer stops reading at a terminal state" is about a general A2A client.
- THE TASK STORE ALREADY REFUSES TO MOVE A FINISHED TASK. `recordA2aTaskState` (`runtime/src/a2a/store/tasks.ts`) refuses, in its SQL, an update that carries no sequence when the row is terminal, and stream frames carry no sequence. So a stray `working` frame cannot take a finished row back, and the K7 overwrite of `canceled` by `completed` is refused at the store as well as by the handler. What the store cannot protect is the passive observers: a second settle is a second notice.
- `reconcileA2aExchange` ALREADY RESUBSCRIBED WHATEVER `tasks/get` SAID. It needed no change, only a pin, because that is now load-bearing (`runtime/src/a2a/conversation/reconcile.test.ts`, the first suite that module has had).
- ON THE HOST ONLY A REPLY STREAM'S OWN SETTLE WRITES A TERMINAL TASK STATE. The detached watcher projects nothing and settles nothing. So a request whose streams both ended unfinished stays OPEN on the host until somebody's pull settles it, and a send made in that turn is carried by the old road, not the late one.
- "ONE BOUNDED READ" IS THE EXISTING WATCH, told that no turn is in flight and given no start grace (`A2A_FINISHED_TASK_READ` in `reply-source.ts`). It keeps the fallback onto the chat's tail when the mark is out of reach, which for a late send is ordinary: an owner may talk to their agent for more rows than one read walks before asking it to write.
- A GAIN: a task that finished on the host while the importer's stream was lost now gets its own reply back on the pull. It used to get its state alone.

## A fixture fact for two-instance journeys

A harness step can be held for at most a minute (`MAX_DELAY_MS` in `runtime/src/agents/test-harness/scenario.ts`) and a `tool_call` step has no chunk gaps, so a SEND cannot be delayed past about a minute by its own step. To hold a host's turn longer, put held calls to `tools_search` before it: it is in every ordinary agent's kernel (`TOOLS_DISCOVERY_KERNEL`), reads a local catalogue and always answers. Use different arguments per call so no two are identical.

## Named, not built: one cure for three limits

A durable "carried up to" mark on the conversation's row (a schema change) would end all three. (a) If the importer's person writes before the pull has run, the new task's mark sits after the late send, the pull asks after that unfinished task, and the send is never walked. (b) A late send poked while the importer was down is not found by the boot sweep, which looks for unfinished exchanges. (c) Every late pull replays that task's own sends and leans on the entry-id dedupe, which is a scan of the importer's trailing megabyte and not a uniqueness index.

## How it was proved, and what was not

Unit and round-trip pins for each part, run once each; a mutation battery of fourteen, once, all of which bit at the case named for them, by assertion. One paired journey, `runtime/test/a2a/late-reply-poke.e2e.test.ts`, converted to explicit sends and given the late-send case, green on its first and only run (six cases, about twenty minutes): the owner's asked-for send arrived once as the agent's message, the poke waited for the owner's turn to end (which no unit can show, because they all script the watch), and nothing of the owner's talk crossed. NOT proved by that run: that a second late send INSIDE the thirty second brake is carried by the owed pull between two real instances. The case asserted it only if the poke had been braked and printed which road it took; `vitest.e2e.config.ts` is silent unless verbose, so the line was swallowed, and a passing run removes the instances' homes with their logs. A conditional assertion passes either way; the file's own idiom is to fail by name when a run did not exercise the path.

THEN PROVED, by a second run of the same file at `5e748bfda`, alone, green six of six (about seventeen minutes). The case now fires the owner's second message the moment the first poke is seen, so the host's second poke lands inside the brake, and it asserts without condition that since that send the importer turned exactly one poke away (`evt=a2a_reply_poke_owed`) and ran exactly one owed pull (`evt=a2a_reply_poke_owed_pull ... outcome=pulled`), counted rather than merely present so that a line from an earlier case cannot satisfy it. A box too slow for the brake to matter fails there by name. The lines themselves cannot be read afterwards, because a passing run removes the instances' homes; what stands is that an assertion which can fail did not.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
