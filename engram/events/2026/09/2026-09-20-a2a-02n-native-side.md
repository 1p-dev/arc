> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A agent sharing, section 02 chunk B: the native half

Lane `{02n}` of the 2026-09-20 A2A sharing round, on `lane/a2a-sharing` in the `a2a-sharing` worktree. Four of the five items in its brief; the fifth (the projected reply, which edits the A2A ingress) was deliberately left for after lane `{02f}` landed the chunk-A review fixes.

## The transcript-append extraction, and why it was a separate commit

`appendAssistantTranscriptMessage` was private to `runtime/src/gateway/server-methods/chat.ts`, along with `resolveTranscriptPath`, `ensureTranscriptFile` and `appendUserTranscriptMessage`. The A2A adapter needs the assistant one, to write a remote agent's reply into the chat that agent owns.

Exporting it from `chat.ts` would have been the obvious move and the wrong one. `chat.ts` is the gateway's busiest module -- the reply pipeline, the command registry, the channel dispatch and about a hundred imports -- and one edge from the A2A graph into it drags all of that behind. That is the exact shape `src/plugin-sdk/plugin-graph-budget.test.ts` exists to catch, and the 2026-08-13 measurement behind that guard (8,618 modules and 183 s per fork) is what it costs when nobody does.

The four moved to a new `chat-transcript-append.ts` beside `chat-transcript-inject.ts`, which is where the seam already was: that file owns `buildGatewayInjectedAssistantMessage`, the two `appendInjected*ToTranscript` writers and the `GatewayInjectedAbortMeta` / `GatewayInjectedTranscriptAppendResult` types. The moved four are the path-resolving, file-ensuring, idempotency-checking wrapper over exactly those, so this was a move onto an existing seam rather than a new mechanism. The new module is the caller-facing wrapper, the old one is the writer, and neither restates the other.

Two things had to travel with the four, and neither is obvious from the brief:

- `TranscriptAppendResult`, which nothing else in `chat.ts` used.
- `resolveChatSendTranscriptMediaFields`, which the user append calls and which `chat.ts`'s own media-path rewrite also calls. It moved and `chat.ts` imports it back, rather than either file keeping a second copy of how a stored `Media*` field is spelled.

One reuse taken while moving: the `abortMeta` parameter was an inline `{ aborted: true; origin: AbortOrigin; runId: string }`, structurally identical to `GatewayInjectedAbortMeta` in the sibling it is passed straight to. Typing it as that leaves the new module with no dependency on `chat.ts` at all.

**Proving a move is a move.** The compiler verifies it completely, because every call site is typed. The cheap second check that catches a stray edit is `git diff -U2 -- <file> | grep "^+"`: on `chat.ts` it printed eight added lines, of which one is the new import block and three are `oxfmt` rejoining lines that became short enough. Anything else in that list would have been a change smuggled in under a refactor.

## Rendering somebody on another instance, in the UI

The rule from an internal plan is short and absolute: a remote human renders on the LEFT with their own name and avatar through the existing teammate presentation, and "you" is only ever the viewing operator.

The implementation that follows from it:

- A new `ui/src/lib/remoteAuthorPresentation.ts` makes the decision, so no component parses an A2A shape. It is a deliberate copy of the runtime's `TeamChatRemoteAuthor`, in the manner of `agentExecutionKind.ts` and `a2a-connections.ts` -- the UI cannot import across the wire, and restating the logic loses what the original knew. The runtime's TOTALITY is kept: a block missing its peer or its name is refused entirely, because half an attribution rendered beside somebody's words is worse than none.
- A remote human gets their own name and face, no agent-page link (they have no page on this instance) and no `RemoteAgentBadge` -- "Shared with you" is a statement about an agent's controls and says nothing true about a person.
- A remote agent keeps the existing roster-based identity, because the operator imported it and named it, and gains the badge.
- With no author block, the roster's execution kind decides, which is what gives unreadable authorship the honest remote-agent attribution rather than a local-looking one.

### `getAgentAvatarUrl` is not safe for a peer-supplied reference

`ui/src/lib/agentAvatar.ts:64` passes an absolute `http(s):`, `data:` or `blob:` value straight through to an `<img src>`. For a peer-scoped author that is a request to somebody else's host from the operator's browser, and a tracking pixel with it. Any surface that renders a peer-scoped identity must strip those first; `remoteAuthorAvatarSubject` does it once for everybody, keeping only a same-origin path and otherwise falling back to the existing deterministic face.

The fallback seed matters too. It is `a2a:<peerId>:<kind>:<displayName>`, so two people called "Alex" on two instances do not share a face, and a remote author whose name happens to be `main` cannot borrow the lead agent's brand mark.

### A user-role row the local human did not type

`InputProvenance` carries `remoteAuthor` for a `remote_peer` turn, and the stored provenance reaches the client on the ordinary history path the way `provenance.kind` already does for `inter_session`. So the converter can lift `remote_peer` on its own and route the row to the teammate card, with or without a thread record attached.

That is worth keeping separate from the thread-record path in the mind as well as in the code: the record is the richer answer and wins when it arrives, but the provenance lift is what makes the guarantee unconditional. A user-role row that the local human did not type must never take the operator's bubble, whatever else is or is not known about it.

`remote_peer` is deliberately NOT a reuse of `inter_session`: that kind means "another LOCAL agent sent this", and the team-chat context builder and the UI both read it that way.

## The protocol-level harness on a two-instance fixture

`player-one-test-harness` (`dev-skills/test-harness-provider/SKILL.md`) is how a host agent takes a real turn with no provider, no credential and no network.

**The port is the load-bearing fact, and only for a pair.** The provider defaults to `127.0.0.1:19791`. Two instances that both take the default share one server, so they share one scenario space and one capture store: one instance's turn consumes the step the other was scripted to get. Nothing fails loudly, because steps are consumed in arrival order -- the test reads as flaky rather than as wrong. `PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT` must be resolved per instance, and the `test/a2a` fixture's `env` callback form (which receives `{ port, httpUrl, wsUrl }`) is where each instance is told its own.

**It needs a full boot.** The provider registers into the model catalogue during boot, and an agent must be provisioned before `agents.update { agentId, model }` can reach it. A minimal instance can show neither.

### Ready is not idle, and on a full boot the gap is minutes

The most expensive thing this lane found, and it is about the two-instance fixture rather than about A2A.

A full-boot instance answers `/healthz` and finishes provisioning its agents long before the boot's CPU-bound steps are done. `skills-sync` is dispatched fire-and-forget at `runtime/src/gateway/player-one-boot.ts:219`, and the gateway's own boot profiler measured it on this box as:

    [event-loop] blocked for 223173ms (check interval: 200ms; cpu in that window:
    210892ms user + 3528ms system of 223373ms wall (96%);
    boot steps open: skills-sync, skills:sync-files; boot cpu block #3)

A turn sent into that window does not fail. It QUEUES behind a blocked event loop, and the websocket dies of its own ping timeout while it waits. The test then reads `gateway closed (1006)` with a model that was never asked, which looks exactly like a hung provider and is nothing of the kind. Two full runs were spent on that reading before the child's own log was read instead of reasoned about; the gateway's log shows `agent.wait 224598ms` answering successfully, to a client that had gone.

The wait that fixes it is `waitForResponsiveInstance` in `runtime/test/a2a/harness-provider.ts`: poll `/healthz` over plain HTTP, which shares the one event loop, and require three consecutive replies under two seconds. One fast reply is not enough, because the block arrives in bursts. A failed probe resets the streak and says so, so a deadline reached in silence cannot be mistaken for a slow but healthy boot. Any long-lived websocket client is connected after that wait, never before: one opened earlier is already dead by the time the loop comes back.

**And the wait is necessary, not sufficient.** The sync runs in WAVES, so a later one lands in the middle of a turn and kills the socket again. The gateway logged `agent.wait 228324ms` answering successfully, twice, to a client that had already gone. So anything that waits on a turn in this fixture polls the TRANSCRIPT, which is durable, and treats a dead socket as an ordinary retry rather than as an outcome: `waitForAssistantText` in the same module takes a fresh client only after a failure.

That loses `agent.wait`'s `waitExpired: false`, which was the guarantee that a pass is not a disguised sleep. The replacement is stronger rather than weaker: the poll returns only on a string the test scripted into the harness scenario and no model could produce, so the text cannot appear unless the turn genuinely ran and the harness genuinely served it.

The underlying cause is worth someone's attention beyond a test: `skills:sync-files` is skipped only when `<stateDir>/migrations/skills-synced.hash` matches the bundle AND `<configHome>/skills/skill-router` exists on disk (`runtime/src/agents/skills/sync.ts:1631-1658`). Every fresh temp home fails both, so every full-boot fixture instance pays the whole ~270-file sync, and a PAIR pays it twice.

Two smaller facts from the same runs:

- `instance.rpc` on the `test/a2a` fixture cannot pass the gateway client's third argument, so `agent.wait { timeoutMs: 180_000 }` is cut off at the client's own 30 s default. A test that waits on a turn needs `instance.connect()` and an explicit client-side timeout.
- `agents.create` WRITES THE CONFIG, and the watcher answers a config change with a reload. The first run of the harness proof lost a four-minute turn to that. Use a provisioned agent and set the model with `sessions.patch`, which writes the session store only and hands back what it resolved. `config.get` cannot give that confirmation, because it reads the file rather than the running process.

**Prove it alone first.** An unproven harness is the instrument that reports success while telling you nothing: if the provider is not registered, or the model override did not land, or the scenario went to somebody else's port, the turn still ends and `agent.wait` still settles. Only the words differ. So the proof test scripts strings no model could produce, and asserts on the CAPTURE store as well as the transcript -- the transcript says what the chat holds, the capture says a provider was asked and which model served it, and a turn that died before it reached a provider settles much like one that ran.

## A shared pairing helper without touching the test it came from

`{01}`'s `runtime/test/a2a/pairing-journey.e2e.test.ts` performs publish, request, read-code, approve and claim inline with an assertion after each, because it is section 01's acceptance test and those assertions are its point. Every other scenario needs a paired pair before it can begin, and would otherwise copy the sequence and drift from it.

The extraction is `runtime/test/a2a/pairing-steps.ts`, and two things in it are easy to get wrong:

- **The two sides hold different request ids for one pairing**, and `a2a.pair.approve` takes the OWNER's. Finding it by "the only pending row" works until a suite pairs twice; matching on `publicationId` is what makes it correct.
- **A shared helper throws; it does not assert.** A helper that fails as an `expect` shows the reader an assertion they did not write, in a file that is not theirs, about a setup step. What the caller cares about is asserted by the caller, on the ids the helper returns.

There is no shortcut that skips the spoken code, and the helper deliberately does not invent one: a test that paired by writing rows would prove nothing about pairing.

## Round context

Lane `{02f}` was fixing the four chunk-A review defects in the ingress and the session-input seam while this lane worked, which is why the items were taken in the order 1, 3, 4, 5 and the projected reply was left last. By 08:3xZ `{02f}` had landed the first three fixes and had moved `TeamChatRemoteAuthor` / `normalizeTeamChatRemoteAuthor` from `sessions/team-chat.ts` into a new `sessions/remote-author.ts`, which `team-chat.ts` re-exports.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
