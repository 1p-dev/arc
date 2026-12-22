> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A2A chunk C, part 1: a lost answer is chased, and the card stops being invalid

Lane `{02c}`, 2026-09-20. Worktree `player-one-lanes/a2a-02c`, branch `lane/a2a-02c`, cut from main `f167b829e`. Source of the work: finding F5 of the independent review of section 02 chunk B (`.local/orchestration/2026-09-20-a2a-sharing/lanes/02br-review-chunk-b.md`).

## The defect, and why every test was green for it

Three paths ended with the person's message in the chat and nothing else, for ever: a send whose response was lost (`A2aSendResult`'s `uncertain` arm fell through `conversation/outbound.ts` and called nothing), a host turn that outlived the peer's deadline, and a stream that dropped mid-answer. `noteUndeliverable` and the `a2a-delivery-failed` typed entry already existed; two of the three cases simply never reached them.

The reason it hid: **`accepted` is about the REQUEST, and whether the exchange FINISHED is a different fact.** The host deliberately ends a stream it gave up on with nothing terminal (saying `completed` because it stopped listening would be the HTTP-write optimism `docs/conversations.md` forbids), and a broken connection ends the same way. The client reported both as `accepted`, which is true, and the conversation layer had nothing else to read.

## The discriminant, which is runtime state and not wording

`isTerminalA2aTaskState(result.taskState)`. A stream that ended with a non-terminal state, or with no state at all, did not finish. `uncertain` joins it. Both write a `pending` notice and then reconcile. A refused send stays `failed` as before.

## Four states, and why the fourth is not decoration

`pending`, `unknown`, `failed`, `recovered` (`a2a/conversation/delivery-state.ts`). Honest `pending` and `unknown` become their own kind of lie if nothing ever closes them: a chat whose last word is "this may not have arrived" is wrong the moment it did. So the notices are a SEQUENCE -- the idempotency key carries the state as well as the message id, so a later state writes a second row rather than being discarded as a duplicate of the first.

One typed entry, not four. `a2a-delivery-failed` is the type the seam proposal ruled for this fact and it is in durable transcripts already, so it keeps its name and carries the state in `data.a2aDelivery`. The name is now narrower than what it holds; renaming would rewrite the meaning of rows on disk.

## `resubscribe` is a fifth transport operation, and it is what makes the design's own claim true

The design recorded that "a reconnect that reconciles from the transcript gives the same answer as the lost stream". It was not true in either direction:

- The IMPORTER had nothing to reconcile with. `fetchTask` can only ever say what state a task is in, and `fetchTask` and `cancel` had no production caller at all.
- The HOST's `resubscribe` yielded the task's current state and returned. A peer whose stream dropped could learn its task was `completed` and never learn what the agent had said, with the reply sitting finished in the host's transcript the whole time.

Both halves are closed. `A2aTransport.resubscribe` names a task the peer already has and sends nothing, so a reconnect can never duplicate a turn on the other machine; the host's `resubscribe` now streams the conversation's replies through the same projection and the same reply source the live stream uses.

**Exactly once comes from machinery that already existed**, which is why nothing new was invented for it: a reply's message id IS the host's transcript entry id, and `a2aCorrelationKey` deliberately leaves the task id out, so the same row arriving under a second task id is one idempotency key and `appendAssistantTranscriptMessage` appends it once.

## Two rules worth carrying forward

- **A reconnect asks for the conversation's TAIL, not a mark.** The mark a live stream uses is taken when the message is admitted and lives in that stream's closure; a reconnect arrives with nothing but a task id. Reading the bounded tail is safe for the same reason `{02y}`'s resynchronisation is: the hosted-chat door keeps that chat to one writer, so the worst case is a row this peer already had, and it is appended once.
- **A reconnect spends NO causal hop.** The turn spent its hop when the live stream sent its first row. Charging again for the same answer arriving by a second route would let a flaky network shorten a conversation's life, which is F1's hosting-side ratchet coming back through another door. `reattachChain` takes the conversation's current chain as it stands; a conversation with no chain has had no reply cross, so the first one still costs a hop.

## Cancellation: `transport.cancel` had no caller, so Stop did nothing

A person pressing Stop in a chat with an imported agent has nothing local to abort -- no run, no abort controller, no session lane -- so both branches of `chat.abort` did nothing and the host ran to completion, spending the other operator's money on an answer nobody wanted.

- Importer: `a2a/conversation/cancel.ts`, called once from `chat.abort` before its branches (it is about the session, not about a run) and not awaited. **Who may ask:** a remote turn has no local run and therefore no run owner, so the ownership test the local abort applies has nothing to compare; the rule is that whoever may SEND into this chat may stop what that send started, and sending is strictly the more powerful of the two.
- Host: `cancelTask` stops the run. The hook is INJECTED from `gateway/player-one-http/routes.ts` (`stopLocalTurn`), never imported inside the feature: the only thing that can stop a turn is the embedded runner, and importing it into the A2A graph would drag the agent execution graph into every process that merely answers A2A. With no hook the cancel is still recorded, which is the honest degradation.

Requested is still not stopped: the state column is untouched and the request is stamped beside it, so a late completion stays visible.

## The card was invalid, and the fix could not be a skill list

`skills: []` breaks A2A 1.0 section 5.7 (a required array is non-empty), so a strict client may refuse the card outright. The entry cannot describe the agent: that is the per-agent fact the card keeps off an unauthenticated surface, and one card per publication is the enumeration oracle section 01 closed on the pairing route, rebuilt. So the one skill describes the ENDPOINT -- every Player One publication offers the same one thing over A2A, a conversation -- in bytes that are constants of the module.

**`@a2a-js/sdk` 1.1.0 ships no JSON schema and no `validateAgentCard`.** The card test therefore runs the card through the SDK's own generated codec (which is what a peer reads it with) and then asserts the one structural rule the codec does not express, enumerated over the card's required arrays. Said in the test, so nobody later reads it as "validated against the published schema".

## The reply direction's privacy can now be asserted at all

`{02q}` recorded honestly that the paired e2e could not settle it: the harness ECHOES the text its model was handed, which is what makes a sentinel proof that the message crossed, and an echo also repeats the host's own system entries. `scriptHostReply` in `test/a2a/paired-conversation.ts` posts a `text` step to the host's harness, so the reply's bytes are the fixture's and nothing of the ask is in them. A forbidden word on the importer's side is then the projection and nothing else.

## What is NOT proved on two full instances, and why

- **The ten-minute deadline.** Pinned over a real socket in `src/a2a/transport/recovery.round-trip.test.ts` instead. Forcing it in a paired suite costs ten minutes of wall clock for a fact already held.
- **A stream dropped mid-flight between two live instances.** There is no way to cut one without interposing a proxy, and the key binding correctly refuses a pairing through one (measured by `{02q}`, control both ways). The paired file kills the host instead, which produces the same observable and is a fault you cannot fake in process.

## Current retrieval

- [a2a conversations](../../../concepts/projects/a2a-conversations.md)
- an internal note
