---
created: 2026-03-11
updated: 2026-09-30
---

# Chat Message Metadata

Per-message metadata that travels beside a chat turn without becoming part of it: the model, provider and token usage shown on assistant bubbles, and the delivery-correlation identifier that links an optimistic webchat row to its durable transcript echo.

## Key files

- `ui/src/hooks/useChatSync.ts` -- the single authoritative loader (`chat.history` + WS + poll); owns optimistic rows and metadata preservation across merges.
- `ui/src/lib/message-converter.ts` -- the canonical mapper from raw gateway history records to `RawChatMessage[]`. Moved from `ui/src/components/chat/message-converter.ts`; that path no longer exists.
- `ui/src/components/assistant-ui/thread/AssistantMessageFooterMetadata.tsx` -- renders the model and token footer on assistant bubbles. `ui/src/components/assistant-ui/thread.tsx` is now only a barrel re-exporting `./thread/Thread`, so metadata rendering is no longer there.
- `runtime/src/gateway/chat-history-policy.ts` -- gateway-side display and metadata policy for history rows.
- `runtime/src/sessions/client-message-id.ts` -- normalisation, reading and immutable persisted-message decoration for the webchat correlation ID.
- `runtime/src/utils/message-channel.ts` -- `isWebchatClient` / `isChatUiClient`, the client predicates that gate correlation metadata.

## Assistant model and usage metadata

`sanitizeChatHistoryMessages` in `runtime/src/gateway/chat-history-policy.ts` applies the canonical policy to every history row, and both `chat.history` and `chat.history.page` go through it. Per message it:

- deletes `details` unconditionally (mid-turn record internals never reach the wire);
- deletes `usage` and `cost` on non-assistant roles;
- on assistant roles runs `sanitizeUsage`, which keeps only the known numeric fields `input`, `output`, `totalTokens`, `inputTokens`, `outputTokens`, `cacheRead`, `cacheWrite`, `cache_read_input_tokens`, `cache_creation_input_tokens`, plus a nested `cost.total` via `sanitizeCost`;
- drops hidden assistant messages and silent replies, and truncates over-long text.

`model` and `provider` are left untouched, so they survive to the UI unchanged.

### Superseded: gateway patch

Before 2026-03-23, a compiled-distribution patch reinstated `model`, `provider` and token `usage` that history sanitisation stripped. The source-built runtime now owns that policy in `runtime/src/gateway/chat-history-policy.ts`; no patch or compatibility inventory is part of the current implementation. See [[runtime-fork]].

### Initial messages fetch

Seeded sessions must not stop at the seed. `useChatSync` initialises `serverMessages` from `options.initialMessages` for an instant paint (and starts with `isLoadingHistory` false when a seed exists), then still runs the one authoritative `chat.history` fetch and starts the poll loop, because the seed is lossier. The seed does carry `provider`, `model`, `usage`, `compaction` and `transcriptSeqs` (`ui/src/components/assistant-ui/AgentRuntimeProvider.tsx` maps them into each seeded `RawChatMessage`, and `ui/src/contexts/SessionContext.tsx` documents the carry so the footer model label, copy and overflow menu render on the first paint instead of popping in after the fetch), so the model and usage footer is **not** lost. It is lossier because `SessionMessage.role` is only `user | assistant | system` and it maps no further per-row fields: the seed drops `toolResult` rows plus each row's `usageAccounting` (from `__openclaw.usageLedger`), `clientId`, and the model-change / thinking-change marker metadata (`RawChatMessage.modelChange`), all of which the full `chat.history` mapping restores. The in-code rationale at `ui/src/hooks/useChatSync.ts` still names only the `toolResult` drop, the stale March-2026 reason carried over from the old doc. The seed is deliberately **not** re-applied when `initialMessages` changes later: a deep link mounts with no seed, and a late seed would clobber freshly loaded data and churn the message count.

## Webchat client message ID

The identifier that retires an optimistic local row against its durable transcript echo. It is a webchat delivery-correlation mechanism used by `useChatSync` and the message converter, unrelated to voice.

### Superseded: inline HTML marker

The UI used to append `<!-- clientId:UUID -->` to every outgoing user message. That made the marker part of the user turn the model saw: it consumed context on every replay and added irrelevant syntax to the conversation. An HTML marker containing a UUID is roughly 20 to 30 tokens depending on tokenizer and UUID, so one marker on each of 100 user turns added about 2,000 to 3,000 replayed context tokens near the end of a thread. **Superseded 2026-07-17 by structured metadata.**

Legacy parsing and stripping deliberately remain, for cached browser builds during rollout and for old transcripts:

- `ui/src/lib/message-converter.ts`: `stripHiddenMarkers` and `cleanUserDisplayText` strip `/\n?<!-- clientId:[\w-]+ -->/`, and `legacyClientIdMatch` still reads the marker as a fallback;
- `runtime/src/gateway/server-methods/chat.ts`: `stripWebchatClientIdMarker` removes a trailing marker before command parsing. Without it, `stripStructuralPrefixes` collapses the newline and folds the marker onto the command's argument line, breaking strict-arg parsing (`/fast on` returns "Usage", `/compact` compacts with the marker as an argument).

### Current: structured metadata

The RPC `idempotencyKey` stays the request identity. For chat-UI requests only, the gateway copies it into canonical per-message metadata when the user turn is persisted. Request idempotency and durable message correlation remain separate concepts even though the webchat currently seeds both with the same value.

Field map:

| Layer                                   | Field                        |
| --------------------------------------- | ---------------------------- |
| Stored transcript message               | `message.clientMessageId`    |
| Stored mid-turn custom record           | `details.clientMessageId`    |
| Gateway history and live event envelope | `__openclaw.clientMessageId` |
| UI model                                | `RawChatMessage.clientId`    |

Two readers carry this projection and must stay in sync. `readHistoryPage` in `runtime/src/gateway/chat-history-index.ts` is the indexed reader that serves both `chat.history` (via `server-methods/chat.ts`) and `chat.history.page` (via `server-methods/chat-history-page.ts`); its `attachOpenClawMeta` reads the value via `readClientMessageId`, deletes the stored root `clientMessageId` and re-emits it inside `__openclaw` so the wire message carries it exactly once, and `readHistoryPage` is the single call site of `sanitizeChatHistoryMessages`, which is what makes the "both `chat.history` and `chat.history.page` go through it" claim above true. `attachOpenClawTranscriptMeta` in `runtime/src/gateway/session-utils.fs.ts` is the other, non-indexed reader doing the same delete-and-re-emit. A future change to the wire projection must patch both, or it patches only half the path. Both readers project mid-turn `custom_message` records with `readMidTurnClientMessageId` (`runtime/src/sessions/transcript-records.ts`, which reads `record.details.clientMessageId`) onto the synthetic user row -- necessary because `sanitizeChatHistoryMessage` deletes `details` outright.

The UI now sends the exact user text plus the unchanged `idempotencyKey`. Both `mapRawChatMessages` and the seed-meta reader in `ui/src/lib/message-converter.ts` prefer `__openclaw.clientMessageId`, fall back to a root `msg.clientMessageId`, and only then to the legacy marker, so structured metadata wins over a conflicting marker.

### Cache and model boundary

The identifier is never added to the base prompt, system prompt or message text. Pi's provider adapters rebuild provider requests from recognised message fields such as `role` and `content`, so the stored correlation property is not serialised into OpenAI or Anthropic message payloads. The model receives clean user text and the reusable prompt prefix is unchanged. The field still costs a few bytes in gateway history and live events, which is what UI reconciliation needs and is not LLM input.

`applyClientMessageIdToUserMessage` (`runtime/src/sessions/client-message-id.ts`) returns a new object rather than mutating, only decorates `role: "user"` messages, and is a no-op if the message already carries an ID. It is applied through `transformMessageForPersistence` in `guardSessionManager` (`runtime/src/agents/session-tool-result-guard-wrapper.ts`), so it touches only the persisted copy and never the in-memory message handed to the model.

### Client identity boundary

`runtime/src/utils/message-channel.ts` draws the line:

- `isWebchatClient` -- `mode === GATEWAY_CLIENT_MODES.WEBCHAT` or `client.id === GATEWAY_CLIENT_IDS.WEBCHAT_UI` (`"webchat-ui"`).
- `isChatUiClient` -- webchat plus `client.id === GATEWAY_CLIENT_IDS.CONTROL_UI` (`"openclaw-control-ui"`). This is the predicate used for correlation metadata.

The browser connects as `client.id = "openclaw-control-ui"` with `mode = "backend"` (`ui/src/gateway/client.ts`, both the device-auth payload and the connect params). So `isChatUiClient(controlUi)` is true while `isWebchatClient(controlUi)` is false: the correlation boundary is deliberately wider than the narrower webchat-permission predicate, and it does not widen webchat permissions. Browser-authenticated probes must also send an allowed `Origin` header.

Derivation sites:

- `runtime/src/gateway/server-methods/chat.ts`: `const clientMessageId = isChatUiClient(client?.connect?.client) ? clientRunId : undefined`, where `clientRunId` is `p.idempotencyKey`. The same value seeds the durable failure row's `provenance: { kind: "external_user", sourceChannel: "webchat" }`.
- `runtime/src/gateway/server-methods/agent.ts`: chat-UI clients get the idempotency key; other callers may pass `request.clientMessageId` explicitly, but it is grouped with `inputSystemEntry` and `suppressAssistantDisplay` behind the `allowInternalSystemEntry` gate, so an unauthorised caller sending it is rejected with "internal system-entry turns are not authorized for this caller."

### Implementation map

- `runtime/src/sessions/client-message-id.ts` -- `normalizeClientMessageId`, `readClientMessageId` (root first, then `__openclaw`), `applyClientMessageIdToUserMessage`.
- `runtime/src/agents/session-tool-result-guard-wrapper.ts` -- attaches the ID to the persisted user-message copy only.
- Agent command, auto-reply, queued follow-up and steering paths thread the value without changing prompt text (`runtime/src/agents/agent-command.ts`, `runtime/src/auto-reply/reply/*`, `runtime/src/agents/steering.ts`, `runtime/src/agents/session-input/gateway.ts`).
- `runtime/src/agents/pi-embedded-runner/run.ts` -- passes `params.clientMessageId` into the attempt; `run/params.ts` documents it as "browser-generated identity attached only to the persisted user-message copy".
- `runtime/src/gateway/chat-request-failure.ts` and `runtime/src/commands/agent/failed-turn-persistence.ts` -- failed turns keep the ID so the optimistic row still retires.
- `ui/src/hooks/useChatSync.ts` -- appends no marker; the pending row's `id` doubles as the `idempotencyKey` for both `chat.send` and `agent`, which is also what makes crash-restored rows deliver exactly once.

### Verification and the live-probe gap

Local coverage proves direct and steered UI sends carry clean text with their idempotency key intact; webchat ingress carries the ID outside `Body` and `RawBody`; normal, failed, queued and mid-turn persistence paths preserve it; history and live projections expose one `__openclaw.clientMessageId` with no stored root duplicate; optimistic rows retire against structured metadata; structured metadata beats a conflicting legacy marker; and the in-memory user message is not mutated.

The gotcha worth remembering: the first live probe found command turns retained the value while ordinary `chat.send` and direct embedded `agent` turns did not. The outer embedded runner accepted `clientMessageId` but omitted it when constructing the attempt parameters. That hand-off now has a dedicated regression test: `runEmbeddedPiAgent` > 'forwards client correlation metadata to the embedded attempt' in `runtime/src/agents/pi-embedded-runner.e2e.test.ts` asserts `runEmbeddedAttemptMock` was called with `expect.objectContaining({ clientMessageId })`. The separate `runtime/src/agents/pi-embedded-runner.guard.test.ts` test ('persists client correlation metadata without changing message text') covers the `guardSessionManager` guarantee instead: the persisted copy carries the ID and the incoming in-memory message is not mutated. The final dedicated-project live probe passed both command and embedded-agent paths, confirming the stored root field, the single wire projection, exact visible user text, no legacy marker, clean provider input and an unchanged base prompt.

Two pre-existing test failures were noted and are unrelated: the legacy `chat.directive-tags` file has older transcript-update expectations that no longer match the runner-owned persistence path, and a certified-append history stress assertion failed once under a concurrent run while passing in focused runs.

## Local-source and contact attribution

User role does not mean operator. `runtime/src/sessions/remote-author.ts` owns model tags, and `sessions/input-provenance.ts` supplies the shared readers. Shared-token `/v1` turns carry external_user provenance with openai-http/openresponses-http source and draw as An app via the API; this changes attribution, not authority. A registry-confirmed live operator voice call is exempt; a caller-supplied voice header is not proof. No new API-key admission or reach restriction was introduced.

Flow injection carries internal_system provenance with sourceChannel flow and structured name/runId. UI and mid-turn steering label the flow rather than the operator, while continuation and history readers retain the row as actionable input. Titles, previews and external-user activity intentionally keep platform-input treatment. `ui/src/lib/localSources.ts` vocabulary is pinned against runtime by `local-source-rows.test.tsx`.

A2A rows carry a locally resolved contactId on remoteAuthor (and remoteRecipient for a send), not peer-asserted wire authority. Same-connection participant validation precedes contact-first UI lookup, with author-key fallback, so distinct same-named speakers stay distinct. See [[contacts-directory]]. `runtime/src/sessions/message-speaker.ts` now owns labels for history, digest, reminders and memory; User is reserved for the operator and typed/system/team input must not be mistaken for their words.

Typed system entries may share a turn correlation ID but must never claim its UI message identity: they key on sequence. Matching leading entries become timelineBefore on the first user row, preserving optimistic-to-durable identity; see [[chat-rendering-and-audio]].

## Related

- an internal note
- an internal note
- [[ui-message-format-contracts]]
- [[runtime-fork]]

## History

- 2026-03-11: Chat metadata display implemented with gateway patch.
- 2026-03-23: `gateway-chat-history-metadata` patch dropped when the openclaw fork rebased on v2026.3.13-1, which already has `sanitizeUsage()`. Recorded retrospectively on 2026-07-24; full detail in an internal note.
- 2026-07-24: Folded in the 2026-07-17 webchat client-message-ID session -- the `<!-- clientId:UUID -->` marker removed from model-visible text and replaced by structured `clientMessageId` metadata (`message.clientMessageId` / `details.clientMessageId` / `__openclaw.clientMessageId` / `RawChatMessage.clientId`), the `isChatUiClient` boundary and `openclaw-control-ui` identity, the `allowInternalSystemEntry` gate on the `agent` RPC, retained legacy parsing, and the embedded runner-to-attempt hand-off bug. Corrected the stale `ui/src/components/chat/message-converter.ts` and `thread.tsx` paths and the superseded gateway patch. Full verbatim detail in an internal note (`webchat client message id metadata`).
- 2026-07-24: Corrected three code-review findings. The initial-messages seed carries `provider`/`model`/`usage`/`compaction`/`transcriptSeqs` for first paint, so it does not drop model/usage; it drops `toolResult` rows, `usageAccounting` (`__openclaw.usageLedger`), `clientId` and `modelChange` markers instead. Repointed the embedded runner-to-attempt hand-off test to `pi-embedded-runner.e2e.test.ts` ('forwards client correlation metadata to the embedded attempt'), keeping `pi-embedded-runner.guard.test.ts` cited for the persisted-copy / no-mutation coverage. Named both wire-projection readers that must stay in sync -- `readHistoryPage` in `chat-history-index.ts` (the indexed reader for `chat.history` and `chat.history.page`, single call site of `sanitizeChatHistoryMessages`) alongside `attachOpenClawTranscriptMeta` in `session-utils.fs.ts`.
