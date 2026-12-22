# Sharing: the join wake waits out a running turn and skips when the copies exist; a repeat ask says it is still waiting

Date: 2026-10-27 UTC. Two items the orchestrator handed over after v4.0.14, both noted in an internal plan under "Noted for later" (from the joining chat on dev.example.com). Built in a detached worktree during the release freeze and pushed after the tag.

## The join wake (U8)

- Before: the owner's join send settling took the armed wake (`takeShareJoinWake`) and fired `fireShareJoinWake` at once (`sharing/files/arrival-settle.ts`). With a turn running, `deliverSystemSessionInput` queued the `share-wake` turn behind it; that turn, steered the arrival, took the files in and made the first copies, so the queued wake started a turn with nothing left to do and the agent answered NO_REPLY.
- The session-input queue has no "still wanted?" check at dequeue, so the decision moved into sharing: `sharing/files/join-wake.ts`.
  - `onShareJoinSendSettled` (called from the settle): while a turn runs it holds the wake armed (`evt=share-join-wake-held reason=turn_running`) and returns true, so no arrival card is drawn for the join send, as before; idle, it takes the wake and fires it only when a document is still without a copy.
  - `finishShareJoinWakesOnTurnEnd` (from the lifecycle end hook in `wake-lifecycle.ts`, after `settleShareChatOnTurnEnd`): a wake still armed whose owner join send has landed (`hasArrivedJoinSend` in `sends-queries.ts`: received, reason `join`, state `arrived`, from the owner participant) is taken and fired or skipped. A wake armed before the join send lands is left for the settle.
  - "Has a first copy" is `readCopyHash` succeeding for every document in state `on`: the document row's `path` is assigned at arrival, before any copy exists, so it is not the test. A skip logs `evt=share-wake-skipped reason=taken_in`.
- Gap: a turn end that is never seen (a crash mid-turn) leaves a held wake armed until the next turn end in that chat.
- Pinned in `sharing/files/join-wake.test.ts` (fires idle with no copy; skips and is spent when the copy exists; held through a turn that makes the copy, then skipped; held through a turn that does not, then fired; armed through a turn ending before the join send lands). Two of them failed on the old settle code. `arrival.hostile.test.ts`'s owner-only case now removes the copy first, since its world starts with one.

## A repeat ask (`shares.join`, the share tool's approved ask)

- Before: a second ask for a share already `asked` re-posted to the owner, who answers with the request it already holds; the chat notice is keyed `share-notice:<shareId>:asked:<requestId>`, so nothing new was written and the repeat read as silence.
- Now `askToJoinShare` (`sharing/join.ts`) answers `alreadyAsked: true` when the held row was `asked`, and writes an `asked` notice with the detail `already asked; still waiting for "<host>"` under its own key (`asked-again:<chat>:<now>`). `shares.join` passes `alreadyAsked` through (`rpc.ts`), the approved card's outcome data carries it (`files/share-request-apply.ts`), and Join from a link reads "Already asked. It is still waiting for <host> to let you in" (`ui/src/components/connections/JoinFromLinkSection.tsx`).
- Pinned in `sharing/join.ask-again.test.ts` and `ui/src/test/join-from-link-already-asked.test.tsx`.
