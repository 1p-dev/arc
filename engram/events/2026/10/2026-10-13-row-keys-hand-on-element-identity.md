> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A thread row's DOM element can change message: check the row's id, not only the element (2026-10-13)

## The mechanism

`ui/src/components/assistant-ui/thread/row-keys.ts` (`assignRowKeys`) gives each thread row a React key by message id, with one exception: a row whose message vanished and was replaced in the same slot (right after the same row as before) with the same role hands its key to the replacement. It exists for the running reply, whose id changes in place three times (assistant-ui's placeholder id, the streaming overlay's `msg-<index>`, then the durable `msg-seq-<n>`); pure id keys would remount the reply at each step. Background: `engram/inbox/2026-10-08-cards-thread.md`.

Because the key carries over, React keeps the DOM element too. After a commit, an element captured before it can be showing a different message.

## Where it bit

The prepend hold (`prepend-anchor.tsx`, 1fff4face) captures the first rows on screen before older history is written and finds them again after. On chat <chat-id> at 390 wide, loading an older page made the reply the opening page ended on take in its own earlier entries and come back under an older id. Its element went, by the hand-on rule, to the 34 px row above it. The hold measured that element as if it were still the reply and scrolled 1,174 px the wrong way.

## The rule

Code that keeps a row's element across renders must also check that the element still carries the same message: compare `element.dataset.messageId` with the id it expects, and look the row up again when it does not. `locateRow` in `prepend-anchor.tsx` does this: it resolves the expected id (by the row's newest transcript seq first, since a row can come back under an older id), accepts the old element only while it is connected and still carries that id, and otherwise queries `[data-message-id="<id>"]`.

## Current retrieval

- [chat thread prepend anchor hold, reveal and layout-phase rules](../../../concepts/projects/chat-thread-prepend-anchor-and-reveal.md)
