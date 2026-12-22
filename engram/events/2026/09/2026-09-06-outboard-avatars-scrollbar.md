# The horizontal scrollbar under a narrow thread was the outboard avatar

Operator, 2026-09-06, with a screenshot of a horizontal scrollbar between the thread and the composer: "im getting a horizontal bar - this is very bad" ... "you need to open the side drawer to see it".

## Cause

The reading column is 720 px wide at most and the avatars sit 44 px outside it on desktop (`hidden md:block -ml-11` on the assistant, `-mr-11` on the operator). Tailwind's `md:` looks at the window, not the thread: with the sidebar open on a laptop the window is past 768 px while the thread's viewport is 550 to 600 px, so the operator avatar on the right runs 30 to 56 px past the viewport's edge and the viewport (overflow-y auto, so overflow-x auto too) grows a horizontal scrollbar. Reproduced headlessly at 860 x 640: viewport scrollWidth 600 against clientWidth 569, the wide element `IMG ... animate-avatar-pop` at right=875. The progress line and the ribbons were innocent; the bar only looked tied to activity because the avatar pop-in and the running reply arrive together.

## Fix (lane/fix-outboard-avatar-overflow)

`OutboardAvatarsContext` in thread/contexts.ts: Thread measures its viewport with a ResizeObserver and publishes `hasOutboardAvatarRoom(clientWidth)` (816 px: 720 + 2 x 44, with margin for the pop-in scale). Below it the four cards that draw outboard avatars (AssistantMessage, UserMessage, TeamChatMessageCard, CallerEntryBubble) use their in-row header (avatar beside the name, the phone layout) at every window size, and the desktop name block is not shown. Default true, so standalone renders and tests keep the wide layout. Verified live at 860 px: the viewport no longer overflows; at 1280 px the avatars stay outboard.

## Lesson

A `md:` breakpoint is the wrong gate for anything that depends on the thread's own width; the sidebar and the preview panes decide that. Measure the viewport.
