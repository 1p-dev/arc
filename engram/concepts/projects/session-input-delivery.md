---
created: 2026-07-24
updated: 2026-09-30
---
# Durable session input delivery

Player One has one gateway-owned path for placing user or typed system input into an *existing* chat and making sure the agent actually processes it: `api.runtime.sessionInput.deliver`. It is a trusted plugin runtime API, not an agent-facing tool. Callers hand over a target session key, a stable idempotency key and either a user entry or a typed system entry; the service owns durability, per-chat ordering, active-run steering, restart reclaim and bounded failure handling so no caller reimplements request-scope or loopback fallbacks. The module is `runtime/src/agents/session-input/` (`types.ts`, `store.ts`, `service.ts`, `gateway.ts`). Full verbatim detail of the founding session is in an internal note (the `durable session input delivery` section).

## Scope and operator decisions

The work was commissioned for Player One tenants alongside the customer-owned Google Workspace design in the 2026-07-19 plan (an internal note, and an internal note). A tenant's own Player One instance guides its administrator through creating an Internal Google app inside that customer's organisation. The customer retains ownership and must sign in, accept Google terms and approve the selected access. Existing rclone and Drive connector work stays separate and consumes the connected credentials later.

The `gws` CLI remains an on-demand, persistent agent installation rather than part of the tenant image. No dedicated agent-facing Workspace tool is required unless the generic `exec` plus vault-binding path proves insufficient. The vault stores the durable OAuth refresh bundle and the trusted projector refreshes and holds short-lived access tokens in gateway memory, so no vault schema or expiry-field change was needed. The shared `gws` skill checks upstream releases at most once per calendar month and records the result in skill notes. New tools should use clear unprefixed names unless a collision or compatibility contract requires a prefix.

The generic `/oauth/*` ingress is deployment plumbing, not proof that an adapter exists; unknown adapter paths keep Player One's plain 404. Workspace setup is driven through the skill and the originating chat, with Google providing its own Cloud and consent pages. Player One needs only a gateway callback and may return a minimal browser completion message. There is no dedicated tenant-admin settings UI requirement, and none of this belongs in an agent tool or in the rclone connector implementation.

## API surface and binding

`PluginRuntime["sessionInput"]` in `runtime/src/plugins/runtime/types.ts` exposes a single method, documented as "Durably queue input for a chat, steering an active turn or starting one when idle":

- `sessionKey` -- canonicalised by the gateway before enqueue.
- `idempotencyKey` -- required, "so callback retries remain harmless".
- `input` -- `{ kind: "user", text, inputProvenance?, teamChat? }` or `{ kind: "system", type, text, severity?, rollupKey?, modelContextLimit?, data?, suppressAssistantDisplay? }`. `type` must be a member of `SYSTEM_ENTRY_TYPE_VALUES`.
- `origin?` -- when supplied, an active run is steered only if its channel origin matches exactly.
- `delivery?` -- preserves an external destination (`deliver`, `channel`, `accountId`, `to`, `threadId`, `groupId`, `groupChannel`, `groupSpace`) when an idle queued turn has to deliver outward.
- `steerMode?` -- `allow` (default), `defer`, or the narrow `interrupt`, open to system inputs and to user input whose provenance is `inter_session` or `remote_peer`. `defer` skips the steer attempt entirely and forces a dedicated queued turn for input that needs its own reply or run identity. `interrupt` may claim its exact item behind an occupied same-chat FIFO head so an authorised hand-back or completion can reach the current run promptly; if it cannot steer, it returns to normal FIFO without spending an attempt.
- `consumeOnClaim?: true` -- at-most-once delivery, accepted only for system inputs. See an internal note, which owns this policy.
- `engramAdmission?: object` -- in-process only, an opaque authority for a coordinator-owned Engram input.

The result is `{ deliveryId, status }` where status is `queued | duplicate | processed | dropped`. A target with no session record raises `SessionInputTargetNotFoundError` ("target chat does not exist"), which callers treat as permanent rather than retryable.

Binding is late and explicit. `createPluginRuntime({ allowGatewaySessionInputBinding: true })` returns a proxy that resolves the process-global runtime set by `setGatewaySessionInputRuntime` (cleared by `clearGatewaySessionInputRuntime`); without the opt-in, callers get `createUnavailableSessionInputRuntime`, whose `deliver` throws "Plugin runtime session input is only available while the gateway is running." `runtime/src/plugins/loader.ts` records the choice as `runtimeSessionInputMode` (`gateway-bindable`, `explicit` or `default`).

`runtime/src/gateway/server.impl.ts` builds the service with `createGatewaySessionInputDeliveryService({ subagent, logger, beforeRunTurn: registerGatewayRestartRecoveryRun })` before plugin services start, publishes it, awaits `recoverInterruptedRuns(deliver)`, and only then calls `sessionInputService.start()`. Cron start is deliberately sequenced after that, so cron catch-up cannot race an unbound delivery runtime.

## Canonical target resolution

The gateway wrapper's `deliver` in `session-input/gateway.ts` loads the session entry first. A missing `sessionId` throws `SessionInputTargetNotFoundError` rather than recreating a deleted chat, and the delivery is then rewritten onto `loaded.canonicalKey` so that aliases of one chat share one FIFO instead of advancing as apparently separate queues. Engram admissions are preflighted and reserved against the resolved agent ID at the same point, and released again if the enqueue throws or returns a non-`queued` status.

## Queue, ordering and concurrency

Storage is the tenant's persistent `1p.db` (`runtime/src/player-one-db/schema.ts`), with two tables:

- `session_input_queue` -- `delivery_id` primary key, `session_key`, `idempotency_key`, `input_kind` (`user`/`system` check), `payload_json` (`json_valid` check), `attempts`, `available_at`, `lease_owner`, `lease_expires_at`, `last_error`, `created_at`, `updated_at`, `UNIQUE (session_key, idempotency_key)`.
- `session_input_receipts` -- `PRIMARY KEY (session_key, idempotency_key)` with `delivery_id`, `outcome` (`processed`/`dropped` check) and `completed_at`.

One database can hold many independent chat queues. Ordering is strict FIFO by SQLite insertion order within each canonical session key: `claimReadyHeads` selects rows with no earlier `rowid` for the same `session_key` and orders by `rowid`. Only one head item per chat can be in flight; the service tracks `inFlightSessions` and passes them as `excludeSessionKeys`, so removing an at-most-once row early cannot expose the next row for the same chat.

The gateway passes `maxConcurrent` as a function, read at every drain (`session-input/gateway.ts`): under the one turn limit (`agents.defaults.turnLimitMode` "global", the default) it is the limit itself (`oneLimitWidth()` in `process/turn-budget.ts`, Frank's ruling of 24 Nov 2026), so dispatch advances as many *different* chat queues at once as turns may run; each turn then still waits for a turn slot, so nothing is counted twice. Under "lanes" it falls back to `DEFAULT_MAX_CONCURRENT = 2` in `service.ts`: at most two chats being processed gateway-wide, not two stored queues and not two messages per chat. Every other chat waits durably for a slot.

Defaults in `service.ts`: `DEFAULT_LEASE_MS = 30_000`, `DEFAULT_POLL_MS = 1_000`, `DEFAULT_MAX_ATTEMPTS = 3`, `DEFAULT_RECEIPT_RETENTION_MS = 90` days, `DEFAULT_DEAD_LETTER_TIMEOUT_MS = 10_000`, `RECEIPT_PRUNE_INTERVAL_MS = 24` hours. Each claim holds a renewable 30-second lease, heartbeat-extended at `leaseMs / 3`. `deliver` also fires a `setImmediate` kick so a fresh item does not wait for the next poll tick.

A clean `stop()` clears the poll timer, the receipt timer, the pending kick and every heartbeat, and aborts in-flight delivery controllers. After a crash or restart the new gateway simply reclaims the item once the old lease expires, because `claimReadyHeads` treats `lease_expires_at <= now` as claimable.

## Durable proof before replay

Before replaying an item, `transcriptHasSessionInputDelivery` in `session-input/gateway.ts` reads at most the final `TRANSCRIPT_IDENTITY_TAIL_BYTES = 1 MiB` of the transcript (discarding the first partial line) and looks for the stable system `idempotencyKey`, the direct user `clientMessageId` (`readClientMessageId`) or the active-steer `clientMessageId` (`readMidTurnClientMessageId`). This closes the crash window where the transcript write succeeded but queue cleanup did not, without loading an unbounded chat into memory. An unreadable transcript cannot prove consumption, so it fails open into normal delivery.

The same check runs twice: as a preflight before any delivery attempt, and again after a queued turn throws. If the turn already entered transcript history the item settles as `processed`, because retrying would duplicate user input even though the provider later failed.

## Delivery paths

When the target has a streaming, non-compacting run and `steerMode` is not `defer`, the fast path is mid-turn steering ([[mid-turn-steering]]):

- User input goes through `steerIntoActiveRun` with `steerId: deliveryId`, `clientMessageId: idempotencyKey`, `displayText`, and any `inputProvenance`, `teamChat.record` and `origin`.
- Typed system input goes through `steerSystemEntryIntoActiveRun` with `toInputSystemEntry(input, idempotencyKey)`, so it lands as the same canonical typed entry an idle system turn would write (a `role: "user"` message carrying `SYSTEM_ENTRY_PROVENANCE`, `{ kind: "internal_system" }`, from `runtime/src/sessions/system-entry.ts`) rather than a legacy runtime custom message.

Both retain a drain identity. The queue item is consumed only when pi reports the message drained into the run (`onDrained`). `onLost("ended")` and `onLost("aborted")` both release the item into the ordinary bounded retry path; unlike the webchat steering convention, session input does not treat `aborted` as a do-not-requeue outcome, it simply spends an attempt.

When steering is not safe or is not accepted, the dispatcher starts an ordinary queued agent turn through the existing per-session lane: `subagent.run` with `idempotencyKey` used as both `idempotencyKey` and `clientMessageId`, the stored `delivery` fields, `lane: "engram"` when an admission is present, and `inputSystemEntry` plus `suppressAssistantDisplay` for system inputs. It then waits for the terminal result in 30-second slices (`WAIT_SLICE_MS`) via `subagent.waitForRun`, looping on `timeout`. A `summarise_file` provenance additionally calls `getEngramCoordinator().adoptSessionInputRun(sessionKey, runId)` and throws `engram_continuation_adoption_lost` if adoption fails ([[summarise-file]]).

## Failure handling and cleanup

Delivery failures retry at most three times. `defaultRetryDelayMs` is 1 second after the first attempt and 5 seconds after the second, and the third attempt is terminal; the function's 30-second third branch is only reachable if a caller raises `maxAttempts`.

A terminal item gets one best-effort typed `session-input-failed` transcript notice through `appendSystemEntryInSessionLane`, severity `warn`, text "An automatic update could not be processed and was skipped so later updates can continue.", `data: { source: "session-input", deliveryId, inputKind, attempts }` and its own `${deliveryId}:delivery-failed` idempotency key. The notice is bounded by `deadLetterTimeoutMs` and the item is discarded regardless of whether the notice writer succeeds, so poison input can neither block later items nor spin forever.

Successful and dropped rows lose their raw payload immediately: `settleClaimed` upserts the compact receipt and deletes the queue row in one transaction. The `processed` or `dropped` receipt then survives 90 days for deduplication and is pruned at `start()` and every 24 hours. A stored payload that no longer validates is failed rather than executed. `consumeOnClaim` normally never retries, with one narrow exception: a typed `SessionWriteLockTimeoutError` before transcript persistence creates one delayed copy with suffix `:lock-retry`, available after 30 seconds. Persisted input settles as processed first; the retry cannot create another retry. Recovery registration strips that suffix to preserve the restart chain and count. See an internal note.

## Attributed peers, MCP and command authority

`deliverAttributedPeerSessionInput` in `runtime/src/gateway/session-input-runtime.ts` is the shared trusted peer door. MCP requires exactly `sourceChannel: "mcp"` and `peerId: "mcp:<keyId>"`; A2A cannot carry that namespace. API-key `chat.send` branches before operator handling, requires an existing canonical `agent:` chat (no alias-to-main fallback), refuses hosted/imported-agent targets, records the harness participant and queues as `remote_peer`. Default delivery defers; a live `mcp.owner` delegation interrupts and resolves owner authority at dispatch without stamping it onto the session, so revocation covers queued input too. Speaker labels resolve the same live delegation and never call the harness the operator.

`inputProvenanceAllowsCommands` in `runtime/src/sessions/input-provenance.ts` denies command interpretation for every `remote_peer`, not only MCP. The agent method skips `/new` and `/reset` and disables inline directives; attempt prompt options disable Pi template/skill slash expansion. Already-steered peer text is content too. Hosted owners remain `external_user` and retain command intent, though their `/reset` through the write-scoped queue still has an unresolved admin-scope refusal. Private internal dispatch must not inherit an ambient client carrying `internal.apiKeyCaller`, whose narrowed method allowlist belongs to ingress, not the queue's synthetic agent call.

## Operator answers and delegated device boundaries

Authenticated `remote_peer` is a distinct fourth provenance and is interrupt-eligible, but direct imported-agent replies are transcript projections, not local turns. The approved hosted-owner door queues validated authority for one owner's turn only; it is never sticky, is stripped from ambient dispatch clients, and a run it starts is `closedToSteering`. An owner joining a guest run does not upgrade that run; later platform continuations without the original stamp remain a limitation. Transfer status entries are passive; any separate peer-triggered wake keeps low authority and must not use the trusted system-input door. See [[a2a-conversations]], an internal note and an internal note.

Operator-request callbacks return `answered` input to the asking `source.sessionKey` as an interrupting, tool-capable `operator-request` turn, except while the tool is still waiting inline or the reply already came from that chat. Agent asks default to 24 hours with a 60-second expiry sweep. Delivery rows retain channel conversation and expiry; native replies to unexpired questions answer them, while replies to notices, bells or settled questions relay words to the source. Plain messages stay in the channel chat, whose open-question tail supports `operator_answer` only for questions delivered there. Sent/routed notices are passive, settlement edits all delivered copies, and expiry also returns to the asking chat. See [[operator-channel]] for choices, channel capabilities and presentation.

Owner-channel exec approval buttons are an explicit inbound-claim exception to the old observer-only rule: `exa:<decision>:<id>` is claimed first and counts only from that channel's operator; unauthorized presses are claimed and ignored. Explicit channel/account approval settings still decide legacy handling or disabling. English question/button labels, unbuilt parked cards and the legacy approver-DM delay remain gaps; source tests were not live channel proof.

`resolveOperatorDeviceDenial` is the shared local-device boundary. Hosted chats are denied even for the owner's private turn; denial follows durable team-chat causal chains, immutable helper/ACP session stamps and job records that retain the first denial across resume. Non-local agents, passed-on work, non-owner phone callers and channel strangers cannot obtain paired devices. Phone turns arrive as webchat, so `telephonyTurn` plus the caller verdict closes the earlier channel-only gap. Owner helpers are evaluated by lineage, not their false owner flag. The same facts gate tools and Sidekick transcript writing/reading; A2A rebuilds the causal hop so the local denial stamp does not cross instances. See [[paired-device-identity]].

API attribution is not a new permission boundary: shared-token `/v1` turns carry app provenance, but an active voice-registry call retains operator attribution (never infer it from a spoofable routing header). Flow injection retains `internal_system` provenance with its flow name/runId, yet remains actionable conversation for fallback and history; its mid-turn steer says a flow sent it. A2A row contact IDs are ingress-resolved and participant-checked, not trusted peer claims; speaker readers share an internal note.

## Browser steering evidence limit

Session-input delivery can arm a `nextRun` steer while the session lane already holds work. Browser `chat.send` still tests `shouldSteer && isStreaming` on arrival: during compaction or another non-streaming gap it can enqueue a follow-up that waits out the whole next turn. The 2026-09-22 investigation established this existing gap, not a new regression or a fixed path. An empty browser outbox is not evidence of no queue: after gateway acceptance the queued indicator may come from its steer-state broadcast.

## Callers

`flow.runtime.injectIntoSession` was the first migrated caller and is still the reference shape: `injectMessageIntoSession` in `runtime/src/gateway/player-one-registrations/flowRuntimeGateway.ts` records a `session_inject` runtime event, calls `deliver` with a `kind: "user"` entry carrying flow provenance and returns `{ ok, deliveredRunId: null, deliveryId, status, sessionKey }`. Its durable acknowledgement means the payload is stored, not that a run was attempted. askHuman's session-inject delivery mode shares the same helper.

The current production caller set is much wider:

- `runtime/src/gateway/server-methods/chat-append.ts` -- the voice/start-turn path; a `dropped` receipt raises "The voice message could not be queued for the agent".
- `plugin/src/rpc/workspace.ts` -- passes `deliver` into `connectGoogleDriveForWorkspace`.
- `plugin/src/register-agent-tools.ts` -- `sessionInputForWake` for `task_complete`, `task_fail` and `task_drop`, plus `createRunCompleteTool`.
- `plugin/src/boot/init.ts` -- `createOrchestrationService({ sessionInputDeliver })`.
- `runtime/src/gateway/server-cron.ts` -- `timer-callback` entries keyed `timer:<job-id>:<occurrence>`, see [[scheduling-and-webhooks]].
- `runtime/src/gateway/active-runs.ts` -- restart continuations with `consumeOnClaim: true`, see an internal note.
- `runtime/src/connections/google-workspace-callback.ts` -- `connection-status` entries, see an internal note.
- `runtime/src/browser/human-login.ts` -- `browser-handback` entries, see an internal note.
- `runtime/src/agents/tools/summarise-file-tool.ts` -- chunk summaries keyed `summarise-file:<jobId>:chunk:<n>`, see [[summarise-file]].
- `runtime/src/engram/runtime-adapter.ts` -- health-check injection with `consumeOnClaim: true`, `modelContextLimit: 1` and `suppressAssistantDisplay: true`.
- `runtime/src/agents/team-chat/runtime.ts` and `runtime-thread.ts` -- teammate wake-ups, see an internal note.

Turn-starting typed system entries are tool-free unless deliberately classified by `ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES` in `runtime/src/engram/runtime-policy.ts`; callbacks that must act on an answer or approval retain the ordinary role-scoped tools. Consult that owner rather than treating an older list of five types as exhaustive. A typed entry steered into an already-running turn does not replace its tool surface.

## UI treatment

`ui/src/components/assistant-ui/thread/cards.tsx` gives two of these entries explicit treatment inside `SystemNoticeCard`:

- `connection-status` renders `ConnectionStatusCard`, which derives its headline from `data.provider` (falling back to `data.service`, then "Connection") and `data.status`, exposes `data-connection-status`, and colours the left border by connected / waiting (`pending`, `waiting`, `authorising`) / failed. The detail line is suppressed when the text merely repeats the headline.
- `session-input-failed` renders the shared `SystemNoticeStrip` with severity `warn`, the fixed headline "Automatic update skipped" and the entry text as detail -- not a bespoke card.

Coverage sits in `ui/src/test/system-connection-card.test.tsx` and `ui/src/test/system-notice-visibility.test.tsx`. See an internal note for the wider typed-entry contract.

## Workspace completion boundary

As of 2026-07-20 the delivery foundations were testable but the customer Workspace journey was not: skill-driven setup orchestration, OAuth state tied to the originating session, the Google callback handler, code exchange, the durable bundle write and a real browser-to-Google-to-chat acceptance test all remained. That gap has since closed. `runtime/src/connections/google-workspace-callback.ts` exists, `1p.db` has a `connection_oauth_intents` table for gateway-owned OAuth state (codes, client material and tokens never enter `1p.db`), and both success and failure deliver a `connection-status` system entry with idempotency key `google-workspace:<intent-id>:<status>`, `rollupKey: "connection:google-workspace"` and the stored `origin`. The original boundary decisions held: no new Player One settings screen, no new agent tool and no separate delivery proxy -- the callback just calls `deliver` after storing the bundle, and the vault compatibility proxy remains the execution path for later brokered `gws` API calls. an internal note owns that story.

## Gotchas

FIFO ordering must use SQLite insertion order. Ordering by `created_at` plus a random delivery ID can reverse two inputs created in the same millisecond, so the store uses the hidden `rowid`. The regression test in `store.test.ts` ("preserves insertion order when two inputs have the same timestamp") enqueues `z-delivery` before `a-delivery` at the same `now`, so a lexical tiebreak would fail it. Note that the two schema indexes (`idx_session_input_queue_ready` and `idx_session_input_queue_session_order`) are still declared over `created_at, delivery_id`; they are access-path hints only and the ordering guarantee comes from the query's `rowid` predicate.

Running the repository-root formatter against the UI card file without the UI's intended formatting context produced a large formatting-only diff. The file was rebuilt from `HEAD` plus the intended semantic additions and all scoped text files were normalised to LF. Format from the relevant package, or with its explicit configuration.

## Verification

The focused checks run on 2026-07-20 were:

```text
cd runtime
pnpm tsgo
pnpm vitest run src/player-one-db/schema.test.ts src/agents/session-input/store.test.ts src/agents/session-input/service.test.ts src/agents/session-input/gateway.test.ts src/agents/steering.test.ts src/plugins/runtime/index.test.ts src/gateway/server-plugins.test.ts src/gateway/server-methods/agent.test.ts src/gateway/server-close.test.ts
pnpm plugin-sdk:api:check

cd ../ui
pnpm typecheck
pnpm test -- src/test/system-connection-card.test.tsx src/test/system-notice-visibility.test.tsx
```

That pass gave 106 passing gateway tests, 15 passing UI tests, clean gateway and UI type-checks and clean plugin SDK API validation. `cd plugin && pnpm exec tsc -p tsconfig.json --noEmit` still stopped on unrelated pre-existing `moonshot` and `kimi` catalogue errors in `extensions/player-one-models/index.ts` and a `null` versus `undefined` error in `src/tools/oc-vault-manage.ts`, and reported no error in the migrated flow or the runtime declaration. The module has since grown `src/agents/session-input/engram-health.test.ts` for continuation admission and adoption.

## Related

- [[mid-turn-steering]] -- the steering primitives this service drives, the one-transcript-writer rule and the origin fail-closed check.
- an internal note -- `consumeOnClaim` at-most-once policy, `beforeRunTurn`, boot ordering and the restart idempotency key.
- [[scheduling-and-webhooks]] -- the `timer` tool's cron-backed `sessionInput` callbacks and the cron start/stop ordering around this service.
- an internal note -- the Google Workspace OAuth callback that enqueues `connection-status`.
- [[summarise-file]] -- chunk summaries injected through this path and the Engram run adoption special case.
- an internal note -- `browser-handback` delivery through the same queue.
- an internal note -- teammate wake-ups delivered as `inter_session` user input.
- an internal note -- the typed system-entry catalogue, including `session-input-failed` and `connection-status`.
- [[chat-metadata]] -- `clientMessageId` handling that makes the transcript-tail proof work.

## History

- 2026-07-24: Created from the 2026-07-20 `durable session input delivery` session. Recorded the operator scope decisions (customer-owned Workspace app, on-demand `gws` CLI, vault-held refresh bundle with in-memory access tokens, monthly release check, unprefixed tool names, plain 404 for unknown `/oauth/*` adapters, no tenant-admin settings UI), the `api.runtime.sessionInput.deliver` contract, `1p.db` queue and receipt tables, `rowid` FIFO with one in-flight head per chat, the two-chat gateway-wide concurrency limit, the 30-second renewable lease and restart reclaim, the 1 MiB transcript-tail identity proof, the steer-then-queued-turn dispatch, three-attempt retry with 1s/5s delays, the `session-input-failed` dead-letter notice, 90-day receipts pruned daily, and the `rowid` and root-formatter gotchas. Full verbatim detail in an internal note.
- 2026-07-24: Reconciled the note against the tree at fold time. The note's "the customer Workspace integration is not complete" list is superseded: `runtime/src/connections/google-workspace-callback.ts` and the `connection_oauth_intents` table now exist and deliver `connection-status` through this service. Corrected the note's "explicit cards for `connection-status` and terminal `session-input-failed`": only `connection-status` has a bespoke `ConnectionStatusCard`; `session-input-failed` reuses `SystemNoticeStrip` with the fixed "Automatic update skipped" headline. Added detail the note predates or omitted: `steerMode: "allow" | "defer"`, `consumeOnClaim`, `engramAdmission`, the late-binding `allowGatewaySessionInputBinding` runtime and its unavailable fallback, `SessionInputTargetNotFoundError`, the `inFlightSessions` / `excludeSessionKeys` serialisation, the exact service defaults, the double `hasPersisted` check, the unreachable 30-second third retry delay, and the current caller set beyond `flow.runtime.injectIntoSession`.

## Late-July delivery convergence

Browser chat now owns a durable local outbox. A send remains pending until the transcript contains its stable `clientMessageId` at a positive sequence; RPC acceptance, run start, routing events and unsequenced pushes are not durability proof. Provisional rows stay outside canonical server history so an assistant row cannot reorder or duplicate a pending user turn. A changed `gateway.snapshot.bootedAtMs` releases only old-boot in-flight rows that still lack transcript proof, allowing retry after restart without disturbing same-boot reconnects or rows created on the new boot.

`steerMode: "interrupt"` was added for browser hand-back as a typed-system-input capability. It may claim an exact item behind an occupied same-chat FIFO head, but an unsteerable interrupt returns to normal FIFO without spending an attempt. Its eligibility has widened twice since, each time for the same reason -- a reply queued behind the head is not looked at until the receiver is idle: to `inter_session` user input on 2026-09-06 (a teammate's reply), and to `remote_peer` user input on 2026-09-20 (an authenticated A2A peer's message). Operator input still cannot request it, because the browser's own steer has its own acknowledgement contract. Authenticated browser input is now allowed to steer the canonical session even when a previous external-channel turn supplied different delivery metadata. Stable run authority and mutable outbound routing remain separate, preserving cross-channel isolation without trapping legitimate operator input behind `origin_mismatch`.

The same durable path now owns teammate delivery, browser hand-back, job completion and cancellation, connection callbacks, timer callbacks and queued post delivery. Team-chat guidance is persisted as a decision on the accepted delivery and the strict agent schema includes `replyGuidance`; idle, active and post paths append the visible typed message before any selected hidden guidance entry. Cancellation uses a typed `job-cancelled` input with durable reason, notification timestamp and idempotent restart retry, matching the completion callback model.

Interactive exec completion is another narrow caller: its live promise callback is process-local, but registration also persists in the durable wake ledger for bounded restart recovery. At the short yield boundary it delivers a typed `exec-event` with `steerMode: "interrupt"` and an `exec-completion:<session-id>` idempotency key. Cron and subagent sessions cannot register this callback; their runs retain shell-completion ownership. See an internal note.

Related terminal-wait code must distinguish a wait slice expiring from the observed target being terminal. `agent.wait` now exposes `waitExpired`; terminal snapshots are terminal even if their status text is `timeout`, preventing the tight microtask loop that previously saturated the gateway after a parent abort. Full incident chronology, false starts and acceptance evidence are in an internal note.

## August delivery corrections

- A nonblank direct-message peer always produces the account-scoped canonical sender key; an explicitly blank ingress peer receives a fresh unidentified id, and only a truly absent non-ingress peer keeps legacy lookup. Bindings may choose another agent but cannot replace sender identity, whose opaque tail may contain delimiters. Existing mixed transcripts are not migrated because last-recipient metadata cannot prove full ownership.
- `sessions.messages.open` subscribes before history and keeps that subscription when a not-yet-created chat returns `sessionPending`. The UI treats it as a valid empty snapshot. If a connection-wide run end/error arrives while the cursor is still null, one full reconcile heals a missed push and retires durable outbox rows.
- Notification kickoff state is one-shot route input. The route latches per path, removes the history-state field, preserves the auto-send identity until its timer fires, and counts durable outbox rows in `onlyWhenEmpty`, so reload cannot enqueue the kickoff again.
- Once Pi accepts a steer, Player One has no safe selective retraction. Pi exposes only clear-all while its queue mixes Player One-tracked and untracked writers with private pending bookkeeping; rebuilding would lose entries and strand state. A future upstream `unsteer(ref)` must update both. Raw HTTP inputs wait on the session lane and are not steers.
- Internal timer callbacks preserve only authority already owned by the session; accepting the typed entry suppresses the synthetic client's `external_user` default without creating owner authority.

See an internal note, an internal note, and an internal note events.
