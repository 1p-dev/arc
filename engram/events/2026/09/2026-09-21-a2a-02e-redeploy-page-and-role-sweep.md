> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A: a redeploying peer's HTML page, and the role sweep that closes the return path

Lane `{02e}`, section 02 chunk C, 2026-09-21. Two landed items: the HTML-under-200 rule (`4204353a9`) and B1's role sweep (`7bd2cad44`).

## A 2xx from a reverse proxy is not an answer from the peer

**The fault, measured on a real deployment rather than imagined.** While a gateway container is recreated behind Traefik, the docker provider briefly has no backend for the priority-10 gateway routers, so the priority-1 single-page-app catch-all answers EVERY path with `200 text/html`: the agent card, `POST /__a2a__/agent/<id>`, its SSE stream and the pairing POSTs. The second instance in this round hit it on its own `/health` and reported it; its readiness loop had passed on that HTML because `curl -sf` accepts any 200. **A readiness check on these routes must assert the content type.**

**What `@a2a-js/sdk` 1.1.0 really does with it, measured against a real socket.** All five conversation paths throw: card discovery, `sendMessage`, `sendMessageStream`, `getTask`, `resubscribeTask`. The JSON-RPC arm dies inside `response.json()`; the SSE arm checks the content type itself and says so. **So there was no live parse defect on the conversation path** -- worth recording, because the obvious assumption is that there was.

**Why the rule is still ours.** `sdk-pin.test.ts` pins the SDK VERSION, not this behaviour, and the SSE half fails in the worst direction if it ever relaxes: a reader that tolerated a non-event body would walk an HTML page, find no frames and end cleanly, and `consumeStream` reports a stream that ended without error as `accepted`. An HTML page would become the peer accepting the message. A property you depend on, owned by somebody else and pinned by nobody, is the same gap `{guard}`'s G11 found in the card resolver.

**Two readings that were terminal and live.** `fetchA2aShareProfile` answered `malformed` ("the other instance sent a card this build cannot read") about an instance that was merely restarting, and `postSigned` answered `malformed_reply` -- which reads to an operator as "that is not a Player One instance" -- with 200 bytes of the peer's HTML quoted in the detail.

**The shape of the fix.** One owner, `runtime/src/a2a/answer-media-type.ts`: a 2xx whose media type is not one the call asked for is refused before its body is read, and the body is cancelled first because the outbound guard releases its dispatcher when a body ends, errors or is cancelled. Consumed by the conversation transport, the share-card fetch and the pairing POST.

**`uncertain`, never `peer_unreachable`, and the reason generalises.** In `conversation/outbound.ts` a REFUSED send settles a terminal `failed` notice -- "that message did not reach the other instance" -- written once and never revisited. The redeploy window is one container restart wide, so that sentence is wrong within seconds. `uncertain` reconciles instead, and the chat lands on `recovered` or `unknown` from what the peer itself says. **The class of a failure is decided by what a caller must DO with it, not by how sure you are that nothing arrived.**

**Lenient about an ABSENT content-type, both halves pinned.** A missing header is a sloppy peer, not evidence of a proxy, and refusing it would newly break an instance that works today on a guess. Nothing is lost by the leniency: a body that is not what the call expects still fails where it is read, into the same retryable class. Only a 2xx is judged; a 4xx is the peer deciding and on the pairing path its body is the peer's own reason.

## B1: a peer can never reach the conversations this instance started

**The mechanism, and why it was latent.** `deliver()` resolves a conversation with `findA2aContext({ grantId, peerContextId })`, which asks nothing about role, and `getTask` was grant-scoped and role-blind. Under an INCOMING grant that is harmless: every row under such a grant was opened by `admitA2aHostedContext` and is server-role. It stops being harmless the moment a context id is threaded to `authorizeA2aRequest`, because its return arm hands a host calling back the IMPORT grant -- and the rows under that grant are the operator's own conversations with that host's agent, in the operator's own chats.

**What an import-grant call reached, per operation.**

| Operation | What it reached |
|---|---|
| `sendMessage`, `sendMessageStream` | a turn of the importer's own budget, the host's words into the operator's chat through the ingress, a task row adopted under the client context, `reply_mark` stamped on it, and on the streaming arm the operator's own chat read from that mark with every assistant row after it projected back |
| `getTask` | the state of one of the importer's own exchanges |
| `resubscribe` | that state, as a frame that crossed BEFORE the reply stream refused |
| `cancelTask` | the stop was guarded; the durable `cancel_requested_at` WRITE was not |

**A third instance of the missing context clause.** `markA2aTaskCancelRequested` keys on `task_key` alone, exactly like the two writes the C1b review's B2 closed. It predates both, the review did not list it, and it is reached from a task id the PEER chose. **It was invisible because nothing reads `cancel_requested_at` on a client-role row -- which is precisely how the other two stayed invisible until the return arm made them reachable.** A peer does not write to this instance's own conversations whether or not anything reads it back.

**Two questions that deserved a decision rather than an omission.**

- **Role alone, or role and still-active?** They are different questions and now have two named functions. `getTask` asks the role alone: refusing on state as well would deny a peer the state of its OWN finished exchange in a chat the operator has since deleted, which is a lifecycle change wearing an authority check's clothes. The stop and the reply stream ask both, because they act on a live conversation.
- **The proactive arm is a separate branch, not a relaxation.** A host speaking first into a conversation the importer opened is a real capability (C2), admitted above this refusal on its own authority (the return origin approved at pairing) and answering with no reply stream, because a hosted reply stream over a client-role conversation is nonsense in all three of the ways listed above.

## Two test doubles were telling a different story from the code

`round-trip.test.ts`'s `admitContext` returned a context OBJECT and stored nothing; `server-handler.projection.test.ts` wrote a task row with no conversation at all. No assertion noticed until a guard asked the store whether the conversation behind a task exists. Production always writes it (`admitA2aHostedContext` to `admitA2aServerContext` to `openA2aContext`), and nothing anywhere deletes a context row -- both verified by reading before the fixtures were changed, because the alternative was to weaken the guard to suit a double.

**The general form: when a new guard reddens a fixture, ask which of the two is lying before you change either.** A guard that fails closed on a task with no conversation is right; a double that fabricates durable state is the thing to fix.

## A mutation harness broke in the one place its own trap did not reach

The battery round-trips every mutation pair against the clean tree BEFORE running anything, so an ambiguous revert is caught while it is still harmless. **That rehearsal sat outside the `try/finally`.** A revert pattern of a six-space line was also a SUBSTRING of an eight-space line elsewhere in the file (the same shape `{guard}`'s M9 hit), `count == 1` correctly refused, `SystemExit` fired, and the mutation was left in the worktree with nothing left to put it back -- the same class as the M8 failure recorded the night before.

Handled by re-applying the exact inverse edit, never `git checkout --`: the file carried uncommitted work, and a checkout would have discarded the change the mutation was applied on top of. Nothing ran on the mutated tree and nothing was committed.

**Two rules worth carrying.** A trap that covers the mutation loop but not the rehearsal covers the cheap half: everything that can make the tree wrong belongs inside it. And anchor a mutation on text that is unique in the FILE, not merely unique-looking -- indentation makes one line a substring of another, and that is now three occurrences in one round.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
