> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# In a Thread-level vitest the new messages arrive a microtask after the render (2026-10-13)

## The gotcha

A UI test that renders the real `Thread` (`ui/src/components/assistant-ui/thread`) over assistant-ui's `useExternalStoreRuntime` and changes the messages with `view.rerender(tree(newMessages))` does not get the new rows in that render. The runtime hands the thread the new message list a microtask after the render, so the commit that adds or replaces the rows has not happened when `rerender` returns.

- An assertion straight after `rerender` reads the old rows.
- A test of something that runs in that commit (a layout effect, `getSnapshotBeforeUpdate` and `componentDidUpdate`) measures nothing, or measures the wrong commit.

## The fix

Flush the microtask after every rerender:

```ts
view.rerender(tree(queryClient, messages));
await act(async () => {});
```

No animation frame passes, so a test that drives the browser's frame by hand (the commit, then what happens before the frame's resize callbacks, then the resize callback) stays in control of the order. The pattern is `land` inside `openChat` in `ui/src/components/assistant-ui/thread/prepend-anchor.thread.test.tsx`, written for the prepend hold in 1fff4face.

## Where it is recorded

Added as a bullet to `dev-skills/testing-runner/SKILL.md` ("Focused gates that actually focus", beside the other jsdom and UI harness gotchas) on 2026-10-13.

## Current retrieval

- [chat thread prepend anchor hold, reveal and layout-phase rules](../../../concepts/projects/chat-thread-prepend-anchor-and-reveal.md)
