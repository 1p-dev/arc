# Arc lane E: a stopped run reads as stopped, frees its session at once, and the teammate reply route names replyTo

Round: the arc basic build, 2026-11-10. The live test of lane A's branch stop on dev-host (`.local/arc-build/test-dev-host.md`, "Observations") found three faults in older code that the stop reuses. Lane E fixed two and wrote up the third. Commits: `3f8aabe563` (replyTo), `cdc8ef76a3` (the gateway stop and `manager_stop`), `2403bb31d7` (the teardown bound), on main after lane D (`74109cf002`).

## What the dev-host journal showed

Helper A1 was polling `exec sleep 120` with `process poll` when its manager's branch stop reached it. Journal for run `f11719dd`, session `7a629eff` (times UTC):

- 03:09:57.7 `embedded run tool start ... tool=process`, never followed by a tool end.
- 03:10:21.194 `aborting run` (from `abortEmbeddedPiRun`), then within 20 ms: prompt end, `compaction wait aborted`, `run cleanup ... aborted=true`, `session state ... new=idle`, `run cleared`.
- 03:10:51.217 `embedded run done ... aborted=true`, exactly 30.0 s after `run cleared`; then `lane task done` and `[chat-lifecycle] run error`.

The 30 s is `DEFAULT_WAIT_FOR_IDLE_TIMEOUT_MS` in `agents/pi-embedded-runner/wait-for-idle-before-flush.ts`: the attempt's teardown (`run/attempt.ts`, outer finally) waits for pi's loop to go idle, and the `process` poll ignores its abort signal (`bash-tools.process.ts`, the poll loop sleeps to its own `timeout`, up to 120 s). The session lane stays held, and `chat.activity` reads "running" from the gateway's `chatAbortControllers`, which only lets go when `agentCommand` returns.

"LLM request failed" and `run error`: `killSubagentRun` (`agents/subagent-control.ts`) stopped the run with `abortEmbeddedPiRun(sessionId)`, no reason (the run's signal reason is a bare DOMException, `abortReason` reads `unknown`) and without the gateway's abort marker. `server-chat.ts` treats a run's terminal frame as a stop only when `chatAbortedRuns` holds it (`isAborted`); otherwise an `error` frame goes through `emitChatFinal` and writes the run-incomplete entry. The operator's Stop never showed this because `chat.abort` goes through `abortChatRunById` (`gateway/chat-abort.ts`), which sets that marker, removes the run from `chatAbortControllers` and broadcasts `aborted`.

Not found: which code emitted the `error` phase itself. Two probes (an attempt result `aborted: true, abortReason: "unknown", stopReason: "toolUse"` through `runEmbeddedPiAgent` with the run.overflow-compaction harness, and the same result through `agentCommand` with `commands/agent.test.ts`'s harness) both end with `phase: "end", aborted: true` and no error. `agentCommand` prints `[agent] run <id> ended with stopReason=...` on that branch, and the journal has no such line for this run, so its deferred terminal error was flushed instead; the emitter was not identified. The fix does not depend on it: with the run marked, server-chat records either phase as a stop.

## What was fixed

- `teammate`'s reply route (`sessions/team-chat.ts`, `buildTeamChatInboundSystemContext`) said `Optional correlation: replyId="..."`; agents copied it into the call and the argument check refused it. It now says `To link your reply to this message, add replyTo=["<id>"].` Test in `agents/tools/teammate-tool.test.ts` reads every `name=` the route carries and fails on any the schema does not declare. After review, the job-task branch offers no correlation at all: `task_complete`, `task_fail` and `task_drop` take neither `replyId` nor `replyTo`.
- New abort reason `manager_stop` (`agents/abort-reason.ts`): "Stopped by the session that manages it." It is not an operator stop, so `operator-engagement.ts` and the jobs terminal release do not read it as one.
- `gateway/session-run-stop.ts`: `registerSessionRunStop` / `stopGatewaySessionRuns`. The gateway registers at boot (`server.impl.ts`, beside the disk safeguard) a stop that calls `abortChatRunsForSessionKey` with its own maps, and releases it on close. Without a gateway it stops nothing. `killSubagentRun` calls it before its embedded abort, with `manager_stop`, so a stopped session's run ends with a reason, is marked stopped for server-chat, leaves "running" at once and the chat hears `aborted`. This covers every caller of `killSubagentRun`: the subagents tool, kill-all, `/subagents kill`, the HTTP session kill and the branch sweep.
- `resolveTeardownIdleWaitMs` (`wait-for-idle-before-flush.ts`): a run its manager stopped (`manager_stop`, read from the run's own abort signal; the attempt only hands over its run's facts) waits only the settle bound a yield has (2 s, 250 ms under `PLAYER_ONE_TEST_FAST`) before clearing tool calls a tool never answered. The late tool result is not written: `AgentSession.dispose()` disconnects from the agent right after, as on the yield path.
- The first version gave the short wait to every abort that was not a timeout, and review caught two faults. It changed the operator's Stop: a tool that ignores the stop can still land its work (a channel send 3 s later), and clearing its call leaves the next turn a missing result for a send that happened, which invites a second send. So the operator's Stop and every other abort keep the full 30 s. And it broke 10 attempt tests: the shared harness (`run/attempt.spawn-workspace.test-support.ts`) mocks `wait-for-idle-before-flush.js` and had no `resolveTeardownIdleWaitMs`. A mocked module a source file newly imports from needs the new export in every `vi.mock` of it; run the tests of every file that mocks it (`git grep -l 'wait-for-idle-before-flush' -- '*.test*'`).
- Review also found that a killed run's own end, `phase: "end", aborted: true`, lifted the registry's kill suppression (`subagent-registry.ts`, the late-completion recovery) and announced the killed child as "timed out" to the manager that stopped it. agent.wait reads that end as "timeout" too (`gateway/server-methods/agent-job.ts`), and the registry's wait-based completion did the same thing. Both paths now leave a killed run's record alone unless the completion is a clean "ok" (`isKilledRunsOwnEnd`), and `killSubagentRun` marks the run killed before it stops it, so the end always finds the mark.
- The shared attempt harness (`attempt.spawn-workspace.test-support.ts`) only drives runs that stop early: its full-run helpers are unused and a whole attempt through it needs more mocks (`getEntries` on the session manager, `isPlayerOneManagedCompactionMode` on pi-settings, and on). A rule wired inside `runEmbeddedAttempt` is pinned more cheaply by moving the whole condition into a pure function the attempt hands its raw facts to.
- The UI's copy of the abort-reason descriptions (`ui/src/lib/llm-error-classifier.ts`) lacked `manager_stop` and three older reasons; `agents/abort-reason.ui-parity.test.ts` now runs the UI over `ABORT_REASONS`. `gateway/server.session-run-stop.test.ts` pins that a booted gateway registers the stop and releases it on close.

## Left, with the fix it would take: commands a stopped run started

A foreground `exec` is already killed when the run stops (its tool-call abort calls `run.kill()`). A backgrounded one survives by design (`bash-tools.exec.ts`, "Tool-call abort should not kill backgrounded sessions"), and nothing ties a command to the run that started it: `ProcessSession` (`bash-process-registry.ts`) has `sessionKey` and `scopeKey`, no `runId`.

The fix: record `runId` on the session in `runExecProcess` (`bash-tools.exec-runtime.ts`; the exec tool's defaults already carry the attempt's `runId`); a small module that cancels a run's running sessions through the supervisor (`supervisor.cancel(id, "manual-cancel")`, the same tree-and-group kill `process kill` uses); called from the attempt's `abortRun` only for `user_stop`, `stop_command` and `manager_stop`. Never for `sessions_yield`, a timeout (`candidate_timeout` continues the same run on another model) or a shutdown drain (the durable exec-wake ledger re-arms commands still alive after a restart).

Why it was not built: it changes what the operator's Stop does to background commands, and it needs the exit wake suppressed. A backgrounded command in a web chat registers an interactive exit callback (`registerExecCompletionCallback`, `bash-tools.exec-runtime.ts`); killing it would deliver an `exec-event` into the chat that was just stopped and start a new turn. That needs a change to the callback and the durable wake ledger (`bash-tools.exec-wake.ts`) as well. Subagent and teammate sessions cannot register the callback, so arc's own case does not have the wake problem. A decision for Frank: should Stop end the background commands its run started?

Also small and left: `process poll` could stop waiting when its abort signal fires (`bash-tools.process.ts`, the poll loop). That would end the 30 s hold for the operator's Stop too, without clearing a call whose tool might still land.

## Lane F: a halt that holds (after arc run 1 on dev-host)

Arc run 1 (`.local/arc-build/arc-run-1.md`, "What did not work" 1 and 2): a branch stop ended the running worker in 0.03 s, but ten minutes later the halted manager's own timer woke it, the tree said its worker had timed out, and it replaced the worker and finished the cancelled work.

- **Why the row said `timeout`.** The gateway persists a run's end onto the session row in `gateway/session-lifecycle-state.ts`; an aborted end was "timeout" unless the model's own stop reason was "aborted". A run stopped in the middle of a tool ends with `stopReason: "toolUse"`, so a stop read as a timeout, and `abortedLastRun` was written false over `killSubagentRun`'s true. The registry's record (`5d853fc04d`) is a different writer and did not cover the row. Now an aborted end with `abortReason: "manager_stop"` reads `killed`, `abortedLastRun` true. The operator's Stop keeps the old mapping (a stop mid-tool still reads "timeout" there; left, not asked for).
- **Why the timer survived.** The halted manager was idle. `killSubagentRun` returns at once for a run that has ended, so the stop reached nothing of an idle session. The halt is now a separate step after the stop (`agents/session-branch-halt.ts`): every session in the branch, idle ones included, loses its wakes and gets one notice, whether or not it had a run.
- **What a wake is** (`agents/session-wakes.ts`): a `timer` (a `sessionInput` cron job; the timer tool binds it to the caller's own key) and a one-shot task (`schedule.kind: "at"`) bound to the session. `oc_cron` stamps `job.sessionKey` from the creating session unless the call names one, so for tasks the binding is the creator in practice, not by proof; the store has no other creator field (`createdBy` is the channel identity, for elevation). Recurring tasks bound to the session are left. Matching is exact: a thread key is another session.
- **The notice** is a new typed entry, `manager-stop`, queued with `appendSystemEntryInSessionLane` behind the stopped run so it is in the transcript before the next model call; it starts no turn. It converts like `pinned-files` (`agents/system-message-context.ts`): plain user-role context, no "[System message]" label, no wire stamp, so it is never promoted to the system role. Text: "Your manager, <label>, stopped this session and everything below it at <ISO time>. Do nothing more on the work that was stopped until your manager tells you to resume. A message from your manager resumes you; a timer or callback that wakes you does not." A typed entry tells an agent what to do; it is not a lock (`dev-skills/system-entry-turns`): a recurring task or another session's message can still wake it.
- **Wiring.** The gateway's boot-registered stopper (`gateway/session-run-stop.ts`, `registerSessionStopper`) now has `stopRuns`, `cancelWakes` (cron list and remove) and `recordStop`; `agents/` never imports the gateway hub. The halt runs after `killControlledSubagentRun`, kill-all and the HTTP admin kill (named "the operator"). Left for a later round: the skills' advice from the run (halt with `kill` alone, journal the halt, move the halted tasks back), and `oc_subagents steer` restarting a session mid-run.

### Lane F review fixes

- **Only the session's own wakes.** A wake is a one-shot job (`schedule.kind: "at"`) bound to the session with no `createdBy`. `createdBy` is the person behind the job: the gateway stamps the dashboard's identity on `cron.add`, and `oc_cron` stamps the turn's sender when there is one; the timer tool stamps none. Recurring jobs, timers that repeat included, are never removed.
- **Kill all halts what it stopped.** It used to halt every session below the controller, finished helpers included. The kill paths now pass an `onStopped` callback through `cascadeKillChildren` and the branch sweep, and kill-all halts the subtrees of those sessions only, each session once (a shared `alreadyHalted` set). A targeted kill still halts the target's whole branch, idle ones included: that is the run-1 case. Every kill reports `wakesRemoved`.
- **Who stopped it, who resumes it.** The notice names the stopper as "above you" and the session's own manager (its parent in the listing; the stopped session's from its run's controller or `spawnedBy`) as the one whose message resumes it. Names are quoted with `JSON.stringify` after control characters are removed and the length capped at 80, since a label is the model's choice.
- **Queued input is dropped** (`dropQueuedSessionInputsForSession`, `agents/session-input/store.ts`): rows queued for the session before the halt, with `dropped` receipts so a producer retrying a key is told so; rows queued at or after the halt are kept, and a leased row is left. It shares one implementation with the by-job drop.
- **One unread notice** (`gateway/manager-stop-notice.ts`): in the lane, under the transcript lock, the tail is read, and a manager-stop entry with no assistant reply after it vetoes a new one. `appendSystemEntryInSessionLane` turns a throw from `beforeTranscriptWrite` into `{ ok: false, error }`, so the veto is recognised by its message, not its class.
- **Inbound refusal**: `RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES` (`manager-stop`, `pinned-files`) are refused by the agent RPC schema and by the session-input validator (`INBOUND_SYSTEM_ENTRY_TYPE_VALUES`).

### The halt on the row (after arc run 2)

Run 2 (`.local/arc-build/arc-run-2.md`, "What did not work" 1): the halt held, but the idle halted manager read `done`, `abortedLastRun` false, and the tree showed it done. A halt is now recorded beside the status, not in it, so a worker that finished cleanly keeps `done`:

- `SessionEntry.haltedAt` / `haltedBy` (the stopper's key, "operator" for the operator's own kill), written by the halt (`markHalted` dep of `haltSessionBranch`, implemented in `subagent-control.ts` with `SessionStore.update`) on every session it halts, idle or running.
- The tree: the group member (`gateway/session-utils.ts`) carries the two fields, `SessionTreeNode.halted` is set from them, and the view prints `[subagent, done, halted]`, only when set.
- The resume: `server-chat` persists a run's start with `turnFrom`, the sender of the incoming teammate message on the run context, and `derivePersistedSessionLifecyclePatch` clears the halt only when `turnFrom` is the session's own manager (`spawnedBy`, else `parentSessionKey`). The clear relies on the store merge being a spread, so an `undefined` field is dropped on save.
- The label takeover's `holderHasEnded` counts a recorded halt as an end.

### Re-check fixes

- A timer the session set is its own whatever its schedule: a `sessionInput` job bound to it with no `createdBy`. Counting only one-shot jobs let a halted manager's repeating timer wake it.
- Kill all halts each top-level child of the controller whose subtree held a run it stopped, with everything below it, from one read of the branch (`subtreesHolding` in `haltSessionBranch`). Halting only the subtrees under the stopped runs left an idle manager above a stopped worker awake.
- A manager that halted its own branch is its direct children's own manager, so its later message lifts their halt; pinned in `session-lifecycle-state.test.ts`.

### The deploy that failed the type-check (5968d31964)

dev-host's deploy of `5968d31964` failed the gateway type-check: `agents/tools/subagents-tool.ts` read `result.label` and `result.text` off `killControlledSubagentRun`'s inferred result, and `adfef925da` had spread `wakesRemoved` into some of its return literals only when above zero, which stopped TypeScript normalising the union. Every scoped check passed because they covered only the files I had changed, and the subagents tool was not one. Fixed with an explicit `ControlledKillResult` (every outcome carries every field; `forbidden` has its `error`, the others their `label` and `text`), and the changed files of lanes E and F with their 557 importers were type-checked clean with `oxlint --type-aware --type-check`. Rule added to `dev-skills/router-testing`.

### Halt polish after arc run 3

- **A halt marks only what the stop reached** (`agents/session-branch-halt.ts`): a session whose run it stopped, one with such a run below it, or one whose own wake or queued input the halt removed. Any other session in the branch keeps its plain status and gets no notice. Run 3 had marked seven long-finished run-2 sessions `halted` for good. Every kill path passes `stopped` (the sessions whose live run it ended); quiet runs first, so the halt knows whether anything was pending.
- **The kill text says "timers and scheduled tasks"**, not "one-shot timers and tasks": a session's own repeating timers are removed too, and the main chat in run 3 spent a turn checking.
- **What lifts a halt** (`gateway/session-lifecycle-state.ts`, `liftsHalt`): the operator's own message, or a message from the session's own manager when that manager is not itself halted. Three doors: a run's start (`turnFrom` from the team-chat record or an `inter_session` provenance, `resolveTurnSenderSession`); `chat.send` for the operator, on the connection arm of owner authority (a write-scoped internal caller never reaches it); and a manager's message steered into a running turn (`agents/session-input/gateway.ts`). `oc_subagents` steer and send now declare `inter_session` provenance naming the caller; before, the gateway defaulted them to `external_user`/webchat, the operator's.
- Not covered: the operator's message through the `agent` RPC or a hosted owner turn, and a row with no `spawnedBy` or `parentSessionKey` (only the operator lifts that one).

### The brake ends background commands (Frank, 2026-11-10)

"manager's halt should end background commands yes." The halt (`oc_subagents kill`, any path through `haltStoppedBranch`) now ends the running background commands of every session in the branch it halts, idle ones included (`agents/bash-process-halt.ts`, called from the halt loop in `session-branch-halt.ts` beside `quiet`). The operator's Stop is unchanged: a dev server left running on purpose is the case against.
- The starting chat was already on every process: `ProcessSession.sessionKey`, set by all three exec hosts whether or not the run reports its exit. Only its doc comment was missing.
- A run is stamped `endedByHalt` before it is killed. A local run goes through `supervisor.cancel` (its own process group, as `process kill` does). A paired-computer run goes through its `remoteKill`, which ends the whole Sidekick shell. A pid with no supervisor record goes through `killProcessTree`. The kills are sent, not awaited.
- Its exit notice is suppressed and its durable wake record is forgotten (`registerExecCompletionCallback`), so it neither wakes the session nor replays after a restart. `markExited` records it as `killed` with `exitFailure.kind: "branch-halt"` and the reason "Ended when its session was halted by <key> at <time>", whatever the exit looked like.
- A command still running counts as pending work: a session that finished before the stop but still had a command running is halted too.
- The kill text adds "Ended N background commands the stopped sessions had started.", and the result has `commandsEnded`.

### Review of the background-command halt (`.local/arc-build/review-bg-halt.md`)

- **Only what really ended is counted.** `endBackgroundCommandsOfSession` now returns `{ ended, notEnded }` asynchronously. A local command counts when its run settles within 3 s of the supervisor's group kill. A daemon that left the group (`setsid`, `nohup`) keeps the run's output open, so the run never settles and the command is reported not ended. A paired-computer command counts only when its kill answers `ok`. When that kill fails or times out, the halt mark is cleared and the record kept, so the real exit still reaches the chat. A command the halt already marked is never signalled again, because its pid may have been reused.
- **The saved exit record goes when the halt ends the command.** For a local run that is when the kill is sent; for a remote run, when the kill answers `ok`. Before, the record went only when the run settled. `forgetExecExitWakeOf` checks the record's chat and pid. Exec ids also skip slugs a kept record holds (`isExecWakeIdTaken`), so a new command after a restart never takes an old record's key.
- **The halt marks first.** The halt loop marks every branch session's commands in one pass, before any session is quieted, so an exit during the halt wakes nothing.
- **What the halted session is told.** The notice names the ended commands. The kill text says which commands could not be ended.
- **Kill-all** also halts the subtree of a session with a running background command (`sessionsWithRunningCommands`).
- **The exit record shows how the command really ended.** `markExited` records the halt only for an exit the kill caused: `killed`, a signal, or `manual-cancel`. A natural exit keeps its own status.
- **Commands from before a gateway restart.** The halted chat's leftover exit records are dropped, and a pid that `/proc` start time still proves is the same process is killed.
- **Approved gateway commands.** No follow-up is sent when a halt ended the command. A run exec classes as failed is reported failed, so a killed approved run no longer reads "exited with code 0". The second fix also covers `process kill`.
- **Test gotchas:**
  - In a test, `vi.mock` of `session-input/system-delivery.js` with `importOriginal` loads exec through the session-input runtime before the stand-in exists, so exec kept the real delivery. Stand in for the module whole.
  - Importing exec (`bash-tools.exec*.js`) into `subagent-control.branch-stop.test.ts` breaks its stop counts. Spawn through the supervisor there.
- **Left for Frank:** the operator's own `/bash` jobs in a halted chat are ended too (`CHAT_BASH_SCOPE_KEY`).

### Re-check of the halt fixes (N1 to N8)

- **The halt now runs in three passes** (`session-branch-halt.ts`):
  1. Mark every session's commands (`markBackgroundCommandsOfSession`, synchronous).
  2. Quiet every session and mark it halted.
  3. End the commands and wait for them, then write the notices.

  Before, one session's 3 s wait delayed the next session's quiet (N2).
- **Kills go one per event-loop turn** (`setImmediate` between them), because each `killProcessTree` reads the whole `/proc` table (N1). Halting 30 commands on WSL2 (about 210 processes) blocked the loop for 169 to 195 ms before, and at most 15 to 20 ms now; marking takes about 1.4 ms. Total time went from 194–221 ms to 268–300 ms.
- **A paired-computer kill still unanswered at the bound** is reported not ended, but its mark stays until the kill answers. That answer settles the record, as killed or with the mark cleared (N3).
- **Smaller fixes:**
  - A live pre-restart command with an unproven start time is reported not ended (N4).
  - A command that finished by itself as the halt marked it is in neither list (N5).
  - A late `markExited` from the computer no longer turns the halt's record into a failure (N6).
  - The halt drops the exits a chat's wake budget held back for its summary (N7).
  - The halt line moved from arc-management to `skill-data/arc-stopping` while this was in flight (85b150daeb). It now says the halted sessions' commands are ended, kill-all also halts a session with a running command, and a command from before a restart can survive (N8).
- **Test fix:** `subagent-control.branch-stop.test.ts` now mocks `config/config.js` itself, hoisted. The shared harness's mock missed modules that exec's imports had already loaded, the session-lineage stamp among them. Its end-to-end case now uses real exec.

### Kill-all halts everything below (arc skills review, must-fix 1)

- **What was wrong:** `killAllControlledSubagentRuns` passed `subtreesHolding`, so the halt reached only subtrees where a run was stopped or a command was running. An idle manager waiting on its own timer was missed, and the timer woke it later: run 1's failure again.
- **The fix removed code:** `subtreesHolding`, `coveredSubtrees` and `sessionsWithRunningCommands` are gone. A kill-all now walks everything below its caller in one read. The halt's per-session rule decides who is halted: a session whose run it stopped and everything above it, or a session with its own wake, queued input or background command. A helper that ended with nothing pending is still left unmarked and untold (lane F finding 1). Cost: a quiet call (cron scan plus a queue delete) for every session below, idle ones included.
- **The `oc_subagents` kill result** for both a targeted kill and a kill-all now carries `wakesRemoved`, `commandsEnded` and `commandsNotEnded` as fields. Kill-all's text now names the halt as a targeted kill's does (`describeHalt`, exported).

### Re-check 2 follow-ups: one termination path, owed exits, cost at scale

- **One termination path** (`agents/bash-process-end.ts`, `endProcessSession` and `endPid`). `process kill`, `process remove` and the halt now end a run the same way:
  1. the paired computer's kill;
  2. the supervisor's cancel, then a wait until the run exits;
  3. otherwise its pid's tree, then a wait until the pid is gone.

  A run already exiting is waited on and never signalled again, because its pid may already be reaped and reused; this applies to `process kill` too. There is one wait for every caller, `PROCESS_END_CONFIRM_MS` = 5 s, `process kill`'s own. The halt's 3 s bound is gone: since N2 the halt quiets and marks every session before it waits, so a longer wait only delays the kill's answer and the notices, and a shorter one reported commands as not ended that `process kill` would have seen end. The pid liveness check is now `shared/pid-alive` `isPidAlive`, which reads a zombie as gone. Before, `process kill` used kill 0.
- **Owed exits are dropped only for halted sessions.** These are exit records whose process is already over, and the summary the wake budget holds back. The halt calls `dropOwedExits` right after it marks a session halted, so a session it leaves keeps them. Records of commands the halt ends, or reports as unproven, still go at marking.
- **Cost at scale:**
  - One wake-ledger read per halt (`markerForOneHalt`).
  - A `setImmediate` per session in the quiet pass.
  - One `cron.list` per halt in the gateway's `quiet`, cached by the halt's time.
- **Net source lines:** −26 with the new 100-line module (the process tool lost 110 lines, the halt module 32). Tests: +66.

### Arc run 4 follow-ups: the kill result names the halted sessions; EPERM

- **The halted sessions are named.** In arc run 4 the main chat could not tell from the kill result that the idle manager was halted, and told the operator the removed timer was the writer's. The `oc_subagents` kill and kill-all results now carry `halted: [{ label, why, wakesRemoved }]`. `why` is any of `running`, `run below`, `timer`, `command` and `queued input`. The text gives the same list, at most 8 sessions: `Halted "lead" (1 wake removed); "writer" (running, command).` The halt records the reasons (`haltedSessions` on `BranchHaltResult`) in the same pass that decides to halt.
- **EPERM counts as still running.** `endPid` now reads EPERM as a process still there: a command that exec'd into `sudo` was reported ended while it ran on. A zombie still reads as gone. Test: pid 1 where it belongs to another user.

### The operator's Stop is recorded as a stop (arc run 5)

- **What was wrong:** an operator's Stop in a worker's own chat recorded the worker's row as `timeout`, `abortedLastRun: 0`. Managers and the main chat read it as timed out, and that row drove detection.
- **The fix reuses the `manager_stop` path:**
  - `isStopAbortReason` (`user_stop`, `stop_command`, `manager_stop`) in `abort-reason.ts`.
  - The gateway's lifecycle writer records any stop as `killed` with `abortedLastRun` set.
  - The subagent registry records an operator's stop as outcome `stopped`. The row reads `killed`, the `subagent_ended` hook gets `killed`, and the completion relay to the manager says "stopped by the operator", not "timed out". The `agent.wait` fallback does not overwrite a recorded stop.
- **What everyone sees:** the tree text now shows `killed` as "stopped", the dashboard's word: `[subagent, stopped]` for the operator's Stop, `[subagent, stopped, halted]` for a manager's halt. The UI already labels `killed` "Stopped".
- **The Stop itself is unchanged:** no halt, no notice, no commands ended. One effect: the chat's next message now gets the reply pipeline's "the previous agent run was aborted by the user" hint, because `abortedLastRun` is set, as `/stop` already did.
- **Test note:** `*.e2e.test.ts` files run only under `vitest.e2e.config.ts`. The default config excludes them.

### Review of the operator's Stop (`.local/arc-build/review-operator-stop.md`)

- **The relay was refused.** The gateway `agent` schema (`gateway/protocol/schema/agent.ts`, `AgentInternalEventSchema.status`) allowed only `ok`, `timeout`, `error` and `unknown`. The "stopped by the operator" relay was refused as `INVALID_REQUEST`, and the announce retry treats that as permanent, so an idle manager heard nothing. `stopped` is now in the enum. The relay format e2e test now runs every captured `agent` call's params through the real `validateAgentParams`. **Lesson:** a new value in an outcome vocabulary must be added to the wire schema too, and tests that mock `callGateway` never see the schema.
- **Jobs stuck claims (#502) came back.** The `subagent_ended` hook had said `killed` for an operator's Stop, and Jobs maps `killed` to `cancelled` (the coordinator's own kill), so it never released the task as the operator's stop. `resolveLifecycleOutcomeFromRunOutcome` now maps `stopped` to `timeout`, the hook's outcome before the change. Only the row, the registry, the relay and the tree say stopped. A new A3 test on the real claim-release harness drives the outcome through that mapping.
- **One helper:** `isOperatorStopAbortReason` (now taking any string) replaced Jobs' `OPERATOR_STOP_REASONS` set and the inline check in `sessions/operator-engagement.ts`. Behaviour unchanged.
