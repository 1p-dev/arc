> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A section 02 chunk A: durable routes and execution ownership

Date: 2026-09-20. Lane `{02}` on branch `lane/a2a-sharing`, round `.local/orchestration/2026-09-20-a2a-sharing/`. Feature plan: an internal plan. Ground map: an internal plan.

## What landed

The mapping between a peer's conversation and a local chat, the vocabulary that decides what executes, and the branch every local dispatch path takes before it prepares anything. No transport: chunk A is built against an internal interface of its own and chunk B implements it with `@a2a-js/sdk`.

## The decisions worth keeping

**A remote peer is a fourth `InputProvenance` kind.** `runtime/src/sessions/input-provenance.ts` now carries `remote_peer` beside `external_user`, `inter_session` and `internal_system`. Not a reuse of either neighbour: `external_user` is the flag that suppresses a session's owner-authority inheritance and is also read by the external-user activity index and the auto-titler as "a human typed this into the dashboard", and `inter_session` is read by the UI and the team-chat model-context builder as "another LOCAL agent sent this". A peer is neither, so a fourth kind is the only reading that is right for every consumer rather than right for one by accident. The vocabulary has one owner and the gateway protocol schema imports it, so there is no parity copy to keep.

**Both key grammars are grant-scoped, and that is the whole reciprocal-collision rule.** A peer chooses its own context, task and message ids, and two approved grants may deliberately choose the same ones. `a2a_contexts.context_key` is `<grantId>:<peerContextId>`, `a2a_tasks.task_key` is `<grantId>:<peerTaskId>`, and the session-input idempotency key is `a2a:<kind>:<grantId>:<contextId>:<messageId>`. Two reciprocal conversations cannot collide because of the shape of the key, not because anyone remembered to check. `runtime/src/a2a/conversation/correlation.ts` owns the grammar; a colon inside a peer's own id is harmless because the key is only split at its first colon and a grant id is a UUID.

**There is no A2A message table.** The session-input queue's `UNIQUE (session_key, idempotency_key)` already deduplicates a transport retry and already survives a restart. A second table would be a weaker copy of that guarantee and would drift. Proven against the real queue store, not a fake: `src/a2a/conversation/ingress.test.ts` enqueues twice through `createSessionInputQueueStore` and the second answers `duplicate` with one row in `session_input_queue`.

**The chat's own agent decides whether an inbound message is input or a projection.** This is the reflection-loop guard and it is the finding most likely to be re-derived. In a direct chat with an imported agent the chat's agent IS the remote one, so an inbound message is that agent's own answer: delivering it as input would start a turn for an agent that runs elsewhere and send its reply straight back out as a fresh prompt. In a chat whose agent runs here (a published agent a peer is addressing, or a local agent whose teammate conversation a remote reply returns into) the message is conversational input and the agent is woken. The discriminant is `resolveA2aExecution(context.localAgentId)`, the same resolver the dispatch branch uses, so the two can never disagree about which side of the boundary an agent is on. Nothing reads the text, the author kind or a mention.

**Accepted input goes through `deliverSessionInput` with `steerMode: "interrupt"`, exactly as teammate does, and never through `dispatchInboundMessage`.** The channel path returns before agent dispatch when a flow's `inbound_claim` hook reports handled (`auto-reply/reply/dispatch-from-config.ts`), so routing A2A input through it would let a flow declaring `handling: handle` swallow a message the operator ruled must always interrupt or start a turn. The queue does not traverse that early return, so the hazard is closed by the path taken. The ingress test mocks `auto-reply/dispatch.js` with a throwing `dispatchInboundMessage`, which fails the whole file if anything on the loaded path ever reaches it.

**No `origin` is passed to the queue, and the frozen `delivery` is.** An `origin` is matched EXACTLY against an active run's channel, so passing one for the common case of a dashboard chat would decline the steer and turn an interrupt into a queued turn. The teammate path passes none for the same reason. The frozen return route's `delivery` IS passed, so an idle queued turn answers where the conversation lives rather than wherever the agent last spoke.

**The return route reuses the session-input service's own shapes.** `A2aReturnRoute` is a `SessionInputRunDelivery` plus an optional `SessionInputOrigin`, frozen when the conversation opens and stored as JSON on the row. A third route type would have had to be translated into those two at delivery time anyway. A route that cannot be parsed reads as no route rather than as a default: a default would send somebody's reply wherever the defaulting happened to point.

**A peer is never asked whether a context is still live.** {07} measured it: a peer restarted at the same URL keeps its address and loses every task, and continuing by `contextId` SUCCEEDS there on a new and empty task, so continuation looks like it worked. Player One carries the mapping itself and reads its own rows first.

**Everything Player One-specific on the wire is versioned under one key.** `player-one.a2a` in the A2A metadata bag, carrying `{ v, author, contextId? }`, plus a versioned agent-card extension URI `https://1p.dev/a2a/ext/conversation/v1`. One key rather than a scatter of top-level fields, because a scatter cannot be versioned as a whole and a half-understood envelope becomes possible. Two degrade policies, deliberately different: attribution degrades to an honest remote agent (never an invented human, never the local operator) and anything whose meaning changes behaviour refuses instead. Instances upgrade independently, so this is not speculative.

**The peer's identity is not on the wire.** The envelope carries only what a person is called and whether they are a person. The peer id and the grant are stamped on this side from the authenticated request, which is what keeps a remote human label from ever travelling as a permission.

**A requested cancellation is a separate column from the observed state.** `a2a_tasks.cancel_requested_at` beside `a2a_tasks.state`. The two facts disagree for as long as the peer takes to answer, and a late completion or a refused cancellation has to stay visible; one column could only record whichever was written last.

## Traps and corrections

**The seam proposal's `a2a_tasks` sketch had a `UNIQUE (grant_id, peer_task_id)` and no `grant_id` column.** Added. Without it the reciprocal-collision rule holds for contexts and not for tasks.

**`role` is on the conversation, not on the task.** A task's role is its context's role, so restating it per task would be a second owner that can disagree.

**Pre-existing type-aware lint errors in section 01's A2A files**, which make the `runtime-lint` lane red independently of this work: two unused type imports in `src/a2a/store/rows.ts` (fixed here, since the file was being edited anyway), plus `no-base-to-string` in `pairing/peer-client.ts:166` and `no-unnecessary-type-assertion` in `a2a.test-helpers.ts:85,93`, `local-execution-refusal.test.ts:12`, `request-auth.test.ts:40,41` and `pairing/incoming.test.ts:125`. Not touched: they belong to `{01}`.

**A full-boot instance is the only place `<stateDir>/1p.db` is a real file.** A minimal instance inherits the runner's test markers and `resolvePlayerOneDbPath()` answers `":memory:"`, so a durability assertion against a minimal instance proves nothing. `test/a2a/conversation-mapping.e2e.test.ts` reads the schema version with a raw read-only connection BEFORE opening the shared handle, because `getPlayerOneDb()` migrates on open and would otherwise report the migration the test process just ran rather than the one the boot did.

## What chunk B and section 03/05/06 inherit

- `A2aTransport` (`src/a2a/transport/types.ts`): `send`, `stream`, `cancel`, `fetchTask`, all taking a correlation so a transport can never act outside its grant. `setA2aTransport` is the one binding; a null transport is why a refusal says `no_transport`.
- `A2aExchangeState` and the observer registry (`src/a2a/conversation/native-state.ts`): passive by construction. Nothing there wakes an agent; the one path that does is the ingress, and only for a return input.
- The two system-entry types (`a2a-delivery-failed`, `a2a-transfer`) are chunk B's single edit to `src/sessions/system-entry.ts`, per the coordinator's ruling. Chunk A does not touch that file.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
- an internal note
