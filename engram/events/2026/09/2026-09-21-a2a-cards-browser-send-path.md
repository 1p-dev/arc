> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A: the browser could never send to a remote agent, and what stood behind it (2026-09-21, lane `{cards}`)

Branch `lane/a2a-cards`, cut from main `f1f7a4028`. Briefed as three small ui items (delivery lines in chat, a quiet "waiting", truthful peer names). Reading for the second found that the web composer could not send to an imported agent at all.

## The defect, and why nothing saw it

`ui/src/hooks/useChatSync.ts` `performSendMessageNow` sent every ordinary message through the `agent` RPC. `runtime/src/gateway/server-methods/agent.ts` refuses every imported agent, by `agentId` or by the session key's agent, with `direct_chat_only` ("only a chat with it can reach it. This way in is not available yet"), pinned by `agent.a2a-remote-branch.test.ts`. The remote branch lives only in `chat.send`, which answers `{status: "started", sessionKey, contextKey}` with no `runId`. The ui's two `chat.send` callers (slash commands, mid-run steers) both read a missing `runId` as "invalid response" and put the message back. Every two-instance journey (`runtime/test/a2a/*.e2e.test.ts`) drives `chat.send` over RPC, and the one browser journey (`ui/e2e/a2a-pairing.spec.ts`) stops at the roster. So the feature was green everywhere and unusable from the one place a person uses it.

Lesson for a feature that crosses the gateway: a journey over RPC proves the contract, not the page. Ask which RPC the PAGE calls.

## The fix

ui: `UseChatSyncOptions.remoteAgent`, asked by `AgentRuntimeProvider` through `isRemoteAgent` on the SESSION KEY's agent (the one the gateway resolves the send by). `sendToRemoteAgent` in the hook, branched above the slash-command branch because a remote chat has no local command layer. No local run: `isRunning` stays false. The outbox row is left exactly as an idle local send leaves it. The reply arrives on the path the ui already had for words written outside a run: `a2a/conversation/projection-append.ts` appends through `appendAssistantTranscriptMessage` with `broadcastSessionKey`, which emits `emitSessionTranscriptUpdate`, consumed as the `session.message` push in `handleSessionMessage`, with the cursor delta as repair.

Two more defects stood behind it, both in the remote branch of `gateway/server-methods/chat.ts`:

1. The durable user row carried no `clientMessageId`. The hook retires its outbox copy ONLY when a sequenced transcript row carries `clientMessageId === pending.id` (`acknowledgePendingSendsFromMessages`; the pump's own comment calls the durable row "the only delivery acknowledgement"). The local turn stamps it (`clientMessageId = chatUiClient ? clientRunId : undefined`); the remote branch passed only `idempotencyKey` to `sendA2aConversationMessage`, which already accepted `clientMessageId` and had no caller passing it. Without it the optimistic row would sit beside the durable one for ever and the queue behind it never move. Rejected: dropping the outbox row on the `started` answer. It breaks that invariant, flashes a duplicate or a gap depending on push order, and a reload between request and answer re-sends to the peer.
2. Typed stop never reached its handler. The remote branch returns on every path, and `isChatStopCommandText` is tested and handled several hundred lines below it, so `/stop` in a remote chat crossed to the other instance as a sentence and stopped nothing. `chat.stop-remote-half.test.ts` could not see it: its "remote chat" is the key `"main"`, a local agent's, which never takes the branch (that door still matters for a local agent whose teammate is remote). Now handled inside the branch before the send. The ui does not restate the matcher (`isAbortRequestText` is multi-form and the runtime owns it): an accepted answer WITHOUT `status: "started"` retires the outbox row at once, because the gateway wrote nothing that could acknowledge it.

## Why the quiet "waiting" needs the reply window

Waiting cannot be derived from the transcript alone. Stop leaves NOTHING in the chat: `chat.abort` calls `cancelA2aDirectChatTurns`, which closes the reply window and asks the peer to cancel, and `canceled` is one of the two states the runtime deliberately says nothing about. Nothing fires at expiry either (operator ruling). So "the person's row is last, no reply, no failed line" stays true after Stop and for ever on an old unanswered chat. `a2aRepliesAllowedUntil` is now on `resolveChatActivitySnapshot` (so `chat.activity` and `sessions.messages.open`) and on the `chat.history` answer. The ui compares it with now and arms one timer on the deadline (`hooks/useRemoteReplyWaiting.ts`).

After Stop the hook CLEARS its copy and does not re-read: `chat.abort` answers before `closeA2aReplyWindow`'s session-store write is sure to have landed, because the cancel is fire-and-forget, and a read that raced it would bring the waiting line back.

Waiting is never `thread.isRunning`. A wait can last an hour: no ribbons, no queue mode, no animation (idle surfaces stay render-idle). Stop is offered from the wait; the cancel primitive works with no run because `canCancel` is "an `onCancel` exists", and `cancelRunCore` sends `chat.abort {sessionKey}` with no run id.

## What the delivery entry really is

`a2a-delivery-failed` carries its state as `data.a2aDelivery`, a string, and no reason token in `data`; the runtime's detail is only in the entry's text after a colon and can be a socket error. Before this lane the ui drew NOTHING for the type: an unmatched type returns null in `SystemNoticeCard`. The comment in `a2a/conversation/delivery-state.ts` that the chat renders it "as the generic system entry it always was" is wrong about the ui. If a reason is ever wanted in a person's words (`grant_revoked` would be worth saying), it has to go into `data` at `noteA2aDeliveryState`.

## Peer names: the rows named ourselves

The grantee of an IMPORT is this installation (`pairing/outgoing.ts` writes `granteePeerId: self.peer.peerId` on the request and the grant), and every peer list the page receives includes the self row. `GrantsSection` (import direction) and `OutgoingRequestRow` looked the name up by `granteePeerId`, so "Instance 1a2b3c4d" under "Access you have been given" was this installation's own key. The page test's fixtures gave an import the other side as its grantee, which the runtime never writes, so the test agreed with the defect. `counterpartPeerId` in `ui/src/lib/a2a-connections.ts` now names the publication's host for an import.

Names, in order: a given label, the host, the start of the key. Hosts come only from what the lists already carry: a hosting installation from its publication's `cardUrl` (host only, the path names the owner's private agent id) and an asking one from `returnOrigin` on its pending request.

Open, not fixed:

- An installation we APPROVED falls back to its key once its request is answered: the grant stores `returnOrigin` but the gateway's `grantRow` does not carry it (and its schema has `additionalProperties: false`).
- A pairing-wire defect. The asking form's "Your name for them" is sent as `label` in the pairing request (`pairing/outgoing.ts`), and the host stores it as the REQUESTER's label (`http/pairing-route.ts` to `pairing/incoming.ts`). The host therefore sees the asking installation under the asker's nickname for the host.
- No real name for an installation exists on the wire. The share card's name is the agent's.

## Test traps met

- `pnpm test -- --maxWorkers=2 <files>` from `runtime/` dies with `Expected a single value for option "--maxWorkers"`: `scripts/test-parallel.mjs` passes its own. Set `VITEST_MAX_WORKERS` instead.
- A ui test that mocks `@/components/assistant-ui/AgentRuntimeProvider` with a closed factory and renders the composer needs every hook the composer reads; one that mounts the real provider with `@/monitors/projects` mocked narrowly needs `@/monitors/hooks` mocked too, because `monitors/instances.ts` constructs a `ProjectsMonitor` at import.
- The Playwright pairing fixture cannot answer a chat turn: `runtime/test/a2a/pairing-ui-journey.harness.ts` gives each instance a keyless `ollama` stanza only to pass the onboarding gate.

## Current retrieval

- an internal note
- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
