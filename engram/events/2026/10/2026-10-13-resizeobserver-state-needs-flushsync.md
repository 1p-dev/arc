> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A ResizeObserver that drives React layout state must update with flushSync (2026-10-13)

## The symptom

Hiding or showing the tabs beside a chat (an internal plan) changes the thread viewport's width. On a long thread the browser painted one frame with the new width and the old layout, then every operator row lost or gained its avatar row (about 20 px) a frame or more later: a second reflow the reader saw as the whole transcript jumping. Beside tabs the late render landed about 120 ms after the width change.

## The cause

The thread decides whether the agent and operator avatars fit outside the reading column from the viewport's measured width (`outboardAvatarRoom` in `ui/src/components/assistant-ui/thread/Thread.tsx`, `hasOutboardAvatarRoom(el.clientWidth)`), because the sidebar and the tabs decide the thread's width, not the window. A `ResizeObserver` set that state. ResizeObserver callbacks run inside the frame after layout and before paint, but a plain `setState` there is scheduled by React like any other update, so on a long thread the render that applies it lands in a later frame. The frame in between paints the new width with the old rows.

## The fix (1fff4face)

```ts
const observer = new ResizeObserver(() => {
  const room = hasOutboardAvatarRoom(el.clientWidth);
  flushSync(() => setOutboardAvatarRoom(room));
});
```

`flushSync` renders and commits the update inside the observer callback, so the frame that shows the new width already has the new layout. The value rarely changes, and setting an unchanged value costs nothing, so the synchronous render is cheap in practice.

## The rule

When a `ResizeObserver` (or any observer that runs before paint) sets React state that changes layout, wrap the set in `flushSync`, or the observed change and its layout response paint in different frames. Do not do this for state that does not change layout, where React's batching is the better default.

## Current retrieval

- [chat thread prepend anchor hold, reveal and layout-phase rules](../../../concepts/projects/chat-thread-prepend-anchor-and-reveal.md)
