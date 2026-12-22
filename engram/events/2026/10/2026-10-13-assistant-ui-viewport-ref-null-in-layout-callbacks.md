> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# assistant-ui's Viewport ref reads null inside layout callbacks within it (2026-10-13)

## The gotcha

The chat thread's scroll viewport is assistant-ui's `ThreadPrimitive.Viewport`. It takes the ref it is given through a callback ref that is a new function on every render. React therefore detaches the old callback (calling it with `null`) during the commit and attaches the new one only after the layout callbacks of the components inside the viewport have run.

So in a layout-phase callback of a component inside the viewport (`componentDidUpdate`, `useLayoutEffect`), `viewportRef.current` can be `null` on a commit that re-rendered the viewport, even though the element is in the document and nothing about it changed. Measured on the live thread on 2026-10-13 while building the prepend hold.

## What to do

Read the element before the commit and keep it, rather than reading the ref again inside the layout callback. `PrependAnchorHold` (`ui/src/components/assistant-ui/thread/prepend-anchor.tsx`) reads `viewportRef.current` in `getSnapshotBeforeUpdate`, stores the element in its snapshot, and uses `snapshot.viewport` in `componentDidUpdate` (guarded by `isConnected`). The class comment above `PrependAnchorHold` records the reason.

Effects (`useEffect`) run after the ref is attached again, so they are not affected; an observer callback set up earlier keeps its own element reference. The trap is specifically the layout phase of a descendant on a commit that re-rendered the viewport.

## Symptom if missed

The hold silently does nothing on exactly the commits that matter (the one that writes the older rows), because its `if (!viewport) return` guard takes the null as "no thread".

## Current retrieval

- [chat thread prepend anchor hold, reveal and layout-phase rules](../../../concepts/projects/chat-thread-prepend-anchor-and-reveal.md)
