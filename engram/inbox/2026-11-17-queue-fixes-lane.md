# Queue fixes from protocol tests 3 and 4: silent replies, queued turns, team-worker lanes, the operator's mid-turn word (2026-11-17)

Lane "queue fixes" of the Arc coordinator, from `.local/arc-build/protocol-test-3.md` and `protocol-test-4.md`. Four landings. Search terms: `NO_REPLY`, `extractAssistantTextForSilentCheck`, `queued-runs.ts`, `QUEUED_LIFECYCLE_PHASE`, `readQueuedRun`, `sessionTreeState`, `queued`, `turn-lane.ts`, `resolveSessionInputTurnLane`, `isTeamWorkerSession`, `CommandLane.Subagent`, `looksLikeSpawn`, `agent-joins-running-turn.ts`, `chat.send`, `steerMode`, `interrupt`, `defer`.

## 1. A silent reply with reasoning before it stays hidden

`gateway/chat-history-policy.ts` hid an assistant row as a silent reply only when every block was text, so `[thinking, text "NO_REPLY"]` (a model at high effort) showed the literal token. Reasoning blocks (`thinking`, `redacted_thinking`) are now skipped; a tool call or an image still keeps the row. The live stream, the read-only share snapshot and the UI's own a2a-control filter already followed that rule.

## 2. A turn waiting in a lane says it is queued

Test 3: an accepted `agent` message to a finished manager waited 91 s (8 s on its session lane, 82 s on `main`, which is four wide on dev-host and was full with four writer runs). The tree said `done` and `agent.wait` expired with no reason, because a run registers as active only when it starts.

- `agents/pi-embedded-runner/queued-runs.ts` records a run that cannot start at once in its session lane or its global lane (the global enqueue now gets `onQueued` too), emits one `queued` lifecycle event per lane it waits in (`{ lane, queuedAhead, activeCount, queuedAt }`), and forgets it at the run's first lifecycle start or its end. Cleared at start, not when it leaves the lane: between the two the run waits for a turn slot or prepares, and clearing early made it read `done` again (review finding).
- `command-queue.ts`'s onQueued info carries `current()`, the live position, so `agent.wait`'s timeout says behind how many now (`queued: {...}`), and the teammate `wait` action passes it on.
- `sessionTreeState` has `queued` (a live run still reads `running`). arc-manager and arc-stopping read it (a queued session is about to run; a gentle stop goes to it).
- A `queued` event is not progress: `infra/agent-events.ts` names the phase (`isQueuedLifecycleEvent`), and the diagnostic heartbeat and the web chat skip it, or a hung turn's stuck notice would come down when the operator's next message queued behind it (review must-fix).
- Not done, follow-ups: the web chat's session activity counts only the session lane as queued (`server-chat.ts` `queuedRunPending`), so a run waiting on `main` reads idle there after the accept marker's TTL; `subagent-control`, `agent-step`, `server-plugins` and the loopback backend still drop `queued` from their waits; `label-takeover` and `session-branch-stop` still read only `running` as live.

## 3. Team workers' queued turns run on the subagent lane

`agents/session-input/turn-lane.ts` picks a queued session-input turn's lane: Engram, the visitor lane, and `subagent` for a team worker (a chat with a lead, `leadKeyOf`, whose role is not manager and that has started no chat of its own, `childSessionKeys`). The operator's top chat, every chat that leads, scheduled, flow and API runs, coding harnesses, and the operator's own words typed into a worker's chat (a user input with no provenance: only `chat.appendMessage` sends one; every other producer names its provenance) keep `main`.

Checked on the subagent lane:
- The agent handler's load-governor spawn gate read any subagent-lane request without a registry run as a spawn; a team-chat worker never has one, so under shed it would have refused the wake and the queue would drop the teammate's message after its retries. A durable session-input row (the client carrying `allowRemoteAuthorAttribution`) is not a spawn by lane now; the key-shape arm for a new session still applies. The shed reroute to the nested lane skips such rows too (nested is one wide and shared with cron's inner work).
- The lane's default turn timeout is none rather than `agents.defaults.timeoutSeconds` (48 h default, unset on dev-host), as for every subagent-lane turn.
- Width becomes `subagents.maxConcurrent` (8 on dev-host, 15 default) instead of main's 4, and the turns are `background` to the turn budget and the governor.

What the operator's top chat waits behind on `main` now: other top chats and channel chats, the managers (and any chat that has started others), `agent` RPC and `chat.send` turns from any client with no lane (including the operator typing into a worker's chat), and scheduled-run follow-ups that reach `main`. Not the workers.

## 4. The operator's message to a running session joins its turn

Test 4: spoken over `agent` in a worker's chat 16 s into its run, the message waited 86 s, past five tool-call seams. Where the paths differ:
- A teammate's message: session-input `steerMode: "interrupt"` (`team-chat/runtime-thread.ts`), steered by `steerQueuedSessionInputIntoActiveRun` / `steerIntoActiveRun`, back to its place in line when the run cannot take it.
- The web chat mid-turn: `chat.send` (`useChatSync.ts`), `midTurnSteer` in `chat.ts`, steer or a deferred follow-up (`auto-reply/reply/agent-runner.ts`).
- `agent`: straight to the run queue, no steer anywhere (`agent.ts` `dispatchAgentRunFromGateway`, then `run.ts`'s session lane).

`gateway/server-methods/agent-joins-running-turn.ts`: a request carrying only the operator's words (an allowlist: message, agentId, sessionKey, idempotencyKey, deliver false), from a non-internal connection, to a session with a run going, goes to the `chat.send` handler; a coding harness's chat and the passthrough agent's keep their own turns. The answer is chat.send's (`status: "started"`), stored as the request's own `agent:<id>` dedupe entry, so a retry is answered from the agent method's usual idempotency check rather than starting a second turn once the run has ended. `agent.wait` answers ok once a steered message is taken into the run.

Gotcha from the first try at the retry: treating any `chat:<id>` record as "handed off before" sent a fresh agent request to chat.send whenever a stale chat record shared its id, which `server.chat.gateway-server-chat.test.ts` ("agent.wait ignores stale chat dedupe when an agent run with the same runId is in flight") pins against. Keep the record under the agent method's own key.

Gotcha: session-input `interrupt` is refused at delivery for a user input with no provenance (`service.ts` `isInterruptEligibleInput`, pinned by `service.test.ts` "rejects interrupt mode for user input"), so `chat.appendMessage`'s ordinary row cannot simply switch from `defer` (the first try did, and its mocked test passed while production would have thrown). Those rows carry attachments anyway, which `trySteer` refuses. A voice note or attachment sent to a running session still waits for the run to end: open.

Also open: the UI's job-coordinator prompts (`ui/src/gateway/jobsApi.ts`) match the allowlist and now join a running coordinator turn; a steer the operator then stops is dropped for a non-UI caller.

## Live checks on dev-host (test project, 2026-11-17 ~00:40 to 00:46 UTC)

- Fix 1, at 91302c8d71 and later: `chat.history` of test 3's replacement manager (`agent:coordinator:subagent:a2a-67c61636-...`) shows no `NO_REPLY` row (82 rows); test 3's own dump of it held `[thinking, text "NO_REPLY"]` rows.
- Fix 2, at 9c84417004 (contains f846bd22d0): two `agent` messages to test 4's validator; the second waits on the session lane behind the first. Its lifecycle stream carries `{ phase: "queued", lane: "session:<key>", queuedAhead: 0, activeCount: 1 }`, and `agent.wait` on it with a 200 ms timeout answers `timeout` with `queued: { lane, queuedAhead: 0, activeCount: 1, queuedAt }`; it then starts and ends ok. A first try waited 2.2 s on a two-second turn and saw no `queued`, rightly: the turn had started by then. A first try without ordering also showed the race that test 3 may have hit: the second message's turn reached the session lane first. Only the session lane was exercised; filling `main` needs four concurrent turns.
- Fix 3: test 4's manager sent its Part 1 writer one teammate message; the gateway journal shows `lane dequeue: lane=subagent` for the writer's wake (4 s) and `lane=main` for the manager's turn. The diagnostic lines `lane dequeue` / `lane task done` name the lane and are the cheap way to see it.

- Fix 4, at 64a454e928 (another lane's roll, contains eef9a956d9): an `agent` message sent to test 4's validator while it ran a 20 s `sleep` answered `{ status: "started" }` (chat.send's), started no run of its own, entered the running turn after the tool result, and the turn's answer carried it ("DONE TWO").

## Follow-up (one commit after fix 4)

- The web chat's activity counts the run's own queued record (`server-chat.ts` `hasQueuedTurn`, `chat.ts` `resolveQueuedRunPending`, by key and session id), and a run that starts waiting sends one `sessions.changed` frame with the queued activity, which the chat shows as a turn under way. A compaction-only run records no wait: it never emits a lifecycle start, so its record would have stood for the whole compaction (review must-fix), and the UI's queued branch now skips a compacting activity, as its snapshot path did.
- `agent.wait`'s `queued` reaches the plugin runtime's wait in process and over the loopback (one parser, `gateway/agent-wait-result.ts`), and `/subagents send` says a message is waiting for a free slot. `agents/tools/agent-step.ts` `runAgentStep` has no callers.
- A typed stop over `agent` (or over chat.send mid-reply) is answered `{ ok: true, aborted, runIds }` with no `runId`; the web chat took that as a failed send and put the message back. `ui/src/lib/stop-command-answer.ts` reads it as a send that went through, in both send paths.
- The jobs page's prompts to a running coordinator join its turn on purpose: the job's own task events reach it that way (session-input's default steer).
- Left, from the review: a queued run cleared or refused before it starts sends no closing frame (the watchdog settles the chat in seconds); a turn's own start frame still carries `queuedRunPending` (harmless; the UI ignores it); the chat's end handler does not keep a turn running when the end frame says the next one is queued (it flickers idle until the next reconcile, about 1 s, as it already did for the session lane).

## Test and runner gotchas

- `run-on.sh` reads the sha before taking the lock but pushes `HEAD` when it gets it: amending a worktree while its run waits tests the new commit under the old name. One worktree per fix.
- A test that `vi.mock`s `infra/agent-events.js` with a fixed object loses any export added later; `agent.test.ts` failed on `QUEUED_LIFECYCLE_PHASE` until its mock took it from `importOriginal`. `pnpm test` stops after the first failing group, so the files in later groups did not run that time.
