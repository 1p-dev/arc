---
created: 2026-09-30
updated: 2026-09-30
---

# A2A conversations, hosted sends and late replies

An A2A conversation is durable and scoped to a directional grant; tasks are operations inside it. The importer owns initiation and whether the conversation remains open for replies. A host cannot create an unsolicited importer chat, resurrect a deleted chat, or redirect an existing conversation from peer-provided metadata. See an internal note.

## Ingress and execution

Paired protocol uses the official SDK JSON-RPC transport with Player One's custom request handler and durable store. GET serves a generic protocol card; POST executes protocol methods. The versioned Player One envelope is required for paired traffic, but not for an internal note. Surface protocol failures as `A2AError` before choosing HTTP/SSE output. Limit oversized request reads without destroying the socket before the refusal can be sent.

The store freezes conversation ownership and delivery context when created. Local state, not the newest remote envelope, authorises all later dispatch. Hosted and imported contexts have distinct server/client roles: server-only operations must never sweep or mutate importer contexts. Revocation is an authoritative store sweep. Admission can create the deterministic hosted catalogue context before resolving target-agent availability; temporary agent/admission failure is not proof the session was deleted. Terminal tasks cannot regress, and cancellation-requested remains distinct from terminal cancellation.

Authenticated local-recipient input enters the central durable queue as `remote_peer`, distinct from `external_user` and `inter_session`. It is interrupt-eligible, including through routes that previously returned early for flows, and has no misleading local-browser origin. `remoteAuthor` identifies the verified remote speaker on first provider input and later replay; it is not an invented local team member. Schema acceptance alone is not authority: only the internal A2A ingress capability permits that provenance. Direct results for an imported remote-agent chat are transcript projections, not local input and not a reason to start another model run.

Remote-human messages render on the remote/left side with their own locally cached identity, never as the local operator or with arbitrary external avatar requests. Ingress resolves `remoteAuthor.contactId` locally; it is not a peer-supplied wire identity. A row's contact is trusted only when the chat's participant on the same connection confirms it, with kind/name/connection fallback for older rows; the outgoing `remoteRecipient` uses the same local resolution. See [message attribution](../../events/2026/09/2026-09-24-who-wrote-a-message-api-flow-contact.md).

All readers should use `runtime/src/sessions/message-speaker.ts` (`userSpeakerLabel`, `isOperatorMessage`) rather than independently interpreting every user-role row as the operator. September 29 also excludes `isTeamChatOutgoingMirror` rows from model history through `sanitizeSessionHistory` at attempt and compaction boundaries: these remain visible transcript/UI records, but the original send-tool call already tells the model what it sent. Captured assistant replies are not those outgoing mirrors.

## What is sent

For a paired, non-jailed hosted agent, this is TEAM CHAT: `remote-agent-writing` is forced for the hosted turn and a tail reminder reinforces it, even when skills loading is unavailable. The agent sends to the peer explicitly through the teammate tool using the hosted conversation's self-key. Ordinary assistant prose and local-owner private work stay local. There are no hidden whispers or reply-tracking protocol. A sandboxed/jailed host is the deliberate exception: captured assistant output is its single writer, without an owner door. The hosted registry checks server-role contexts fail closed rather than inferring hosting from a transient task state.

Remote teammate continuation resolves the imported `agentId`; ambiguous combinations with local selectors are rejected. File references must be included in the actual send, not merely mentioned in surrounding prose. Browser imported-chat sends use `chat.send`, not the local `agent` RPC. `clientMessageId` acknowledges sequencing, not completion, and lack of a local `runId` is valid. Stop can cancel remote work without any local model run and closes the reply window; stop-before-send must be respected.

Acceptance is not completion. Network uncertainty, unknown response shape or a proxy's 200 HTML produces visible nonterminal/reconcilable state, not false success, permanent refusal or an automatic second send. Persist the send idempotency key and task reply mark, then reconcile/resubscribe the original task. Durable queue dedupe and bounded transcript-tail checks reduce replay; they are not an exactly-once guarantee across arbitrary old history.

## Late reachback and restart

Proactive signed-return message delivery was cut. The host instead sends a contentless webhook poke; the importer performs a signed pull of the original task. The webhook target is pinned to the approved return origin and current grant. Standard task-push configuration is used, the consumer is registered statically and rearmed on boot, and webhook receipt is not acknowledgement that chat content was delivered. A callback registry is not a substitute for a durable webhook subscription.

The importer keeps a configurable reply window (default one day; `wait` accepts 0–168 hours). Expiry is checked on use without requiring a scheduled expiry event, and Stop closes it. A host watch is detached and bounded to one per conversation. A later explicit send can trigger a pull after the original task is finished: bounded resubscription can return late material without reopening or re-settling the task. Importer lookup chooses the latest task by creation order, not a timestamp whose meaning changes with later updates.

Schema 56 closes the September 22 in-memory recovery gaps with `carried_up_to`, `received_reply_ids` (last 64), `pull_owed_at` and `late_mark_at`. The 30-second pull brake records an owed pull durably. Boot resumes owed pulls, then unfinished tasks, then finished tasks whose reply window remains open. End paths clear the state, and weekly maintenance bounds leftovers. Host carried marks guide reachback only: without a peer receipt they must never suppress content. The importer records a reply id only after accepted delivery or a confirmed duplicate. This is bounded replay suppression, not unlimited exactly-once delivery.

An in-flight host mark follows the newest actual run-owned entry, including assistant output, tool results and explicit sends, rather than an injected side-branch tail row. Causal chains advance once per turn, not per transcript row, and a fresh local-human conversation chain resets its budget. Open visitors also start a fresh chain per send, avoiding a conversation-lifetime hop limit.

## Transcript and catalogue consistency

Imported chats have no local model loop to incidentally index them. Every successful append therefore calls the shared `indexTranscriptMessage` hook and schedules auto-title work only when it actually wrote a new message. Typed system notices do not count as conversational messages. The September 23 fix heals a stale zero-count catalogue on the next append; it is not a startup bulk backfill and `session_index.reindex` is not that repair. A lightweight transcript-append seam avoids importing the entire gateway chat handler into A2A.

Transfer status is typed passive transcript data; any agent wake is separately delivered with low-authority peer provenance. It must not use the trusted system-input door. Message ordering gives the real user turn a bounded opportunity to appear before its transfer notice; this is a bounded hold, not permanent blocking. See the transport concept for set and receipt semantics.

## Evidence and outstanding limits

The [route/ownership decision](../../events/2026/09/2026-09-20-a2a-02a-routes-and-ownership.md), [restart task marks](../../events/2026/09/2026-09-20-a2a-02d-restart-and-the-mark.md), [ingress fixes](../../events/2026/09/2026-09-20-a2a-02f-ingress-review-fixes.md), [webhook late replies](../../events/2026/09/2026-09-21-a2a-02h-late-replies-by-webhook.md), [explicit-send ruling](../../events/2026/09/2026-09-22-a2a-round-docs-made-true.md), [late-road design](../../events/2026/09/2026-09-22-a2a-tclate-the-late-road.md), [catalogue fix](../../events/2026/09/2026-09-23-a2a-imported-chat-catalogue.md), [durable recovery](../../events/2026/09/2026-09-26-dfr-conv.md) and an internal note establish the current sequence. The final recovery note does not claim a new paired live rerun; retain the plan's unrecorded browser/live matrix as a verification gap. Dead chat-receipt protocol remnants remain cleanup work, not an active delivery guarantee. Owner-turn continuation authority limits are recorded in an internal note.
