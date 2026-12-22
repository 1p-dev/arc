# Agent strip above the composer: overlapping avatars replace the session cards

Date: 2026-09-13. Surface: `ui/src/components/chat/AgentSlider.tsx` (the `aboveComposer` slot in `Thread.tsx`).

## Operator decision

The row of spawned-session cards above the chat composer (avatar, name, session key, count badge, ~72px tall) was too heavy. The operator asked for the jobs page header treatment instead: a list of overlapping agent avatars, with a hover popup in the house style (the nub tooltip) showing the name, the task description and whatever else is needed.

## What shipped

- One 32px round avatar per group member, `-space-x-2` overlap, `border-2 border-card`, hover ring, the same chrome as the jobs page header stack in `pages/Jobs.tsx`.
- The parent chat (when the active session was itself spawned) sits first, separated from the children by a thin divider, and its popup carries a "Parent chat" pill and the line "This chat was started from there."
- Children are newest first. A running child shows the pulsing green dot plus an sr-only ", working" so colour is not the only cue.
- Hover or focus opens the house-style nub tooltip (`TooltipContent arrow`, same as `ComposerActionTooltip`): name, spawn label (or ACP subtitle), the fuller task when it differs, then "Working · 57 messages" style meta. Status wording lives in `memberStatusLabel` (running/done/failed/timeout/killed -> Working/Finished/Failed/Timed out/Stopped).
- Click opens that chat. Past six children the rest fold into a "+N" button that opens a nub popover listing them as clickable rows.
- Strip height animates 0 <-> 40px (was 72px); `Thread.tsx` still re-pins the transcript across that change.

## Removed with the cards

- The hide toggle and the collapsed count pill (`aa:agentSliderHidden`), and the per-session horizontal scroll memory (`agentSlider.scroll.v1`): `ui/src/lib/agentSliderScroll.ts` is deleted. A compact avatar row does not scroll and there is nothing heavy to hide. The earlier regression note (collapse-by-default made ACP child chats look deleted) cannot recur because there is no collapsed state.
- The visible count badge on each card. The count now lives in the popup. `badgeCount` became `memberMessageCount` with the same ACP stopgap rule.
- The old `agent-slider-preference.test.ts` was replaced by `ui/src/test/agent-slider.test.tsx` (rendering, ordering, popup content, navigation, overflow, ACP naming, count and status helpers).

## Verification

`npm run typecheck` in `ui/` clean; `vitest run src/test/agent-slider.test.tsx` 11 passing. Not verified visually in a live chat with spawned agents this session.

## Follow-up the same day

- The operator wanted the avatars connected to the input: the row now hangs 5px over the composer's top border (`OVERHANG_PX`; a half-and-half straddle was judged too low and the operator tuned it by eye, 16 -> 11 -> 8 -> 6 -> 4 -> 5), the strip is `relative z-40` so it paints over the composer root's z-30, and the in-flow height is 31px. The row starts at `left-6` to clear the standalone composer's 40px pill corner.
- Hover was unreliable across the overlapping avatars: the tooltip only appeared after moving right, away from the row. Cause: Radix Tooltip's hoverable-content grace area is provider-wide (`isPointerInTransitRef`), and its polygon is the hull of the 32px trigger and the 240px popup, which covers the neighbouring avatars; a trigger refuses to open while the pointer is "in transit". Fix: `disableHoverableContent` on the strip's `TooltipProvider`. Recorded as a rule in `dev-skills/ui-design/SKILL.md`.
- Third pass, operator request: the avatars now sit BEHIND the input and queue frame and lift on hover. Mechanism: the strip container is `relative` with no z-index (no stacking context); each avatar button is `relative z-20` (above the phone's ribbon band at z-0, below the composer root at z-30, so the composer's frame covers the avatar's lower 5px) and `hover:z-40 hover:scale-125` with a shadow (also on focus-visible and on the "+N" popover's open state). The scale is a transform, so the neighbouring avatars never move. The `isMobile && "relative z-40"` layer on the Thread `aboveComposer` slot was removed: it would have capped the lift, and the avatars' own z-20 already clears the ribbons.
- The parent chat avatar (shown first when the active session was spawned) holds the hover lift permanently: z-40, scale 125%, shadow (`AVATAR_LIFTED_CLASS`). The divider after it widened to `mx-3` for the scale overflow.
- Moved to the right side of the input (`right-6`), mirrored with `flex-row-reverse`: parent chat at the outer right edge, newest child beside it, older ones leftwards, "+N" overflow at the far left (its popover now aligns `start`). DOM order is unchanged, so the tests' ordering assertions still hold.
- Once docked on the right the operator put them back OVER the input: avatars rest at z-40 (above the composer root's z-30), hover/focus/open and the permanently lifted parent go to z-50 so the enlarged one rises above its neighbours. Overhang stays at 5px, later 7px (down 2 after the shadows landed).
- Depth pass: the chrome now lives in `ui/src/lib/avatarStack.ts` (extracted by the rider session, shared with `SidekickHeader.tsx`). Every avatar wears a small all-round shadow at rest; the lifted one (hover, focus, open popover, or the permanently lifted parent) grows, rises 4px (`-translate-y-1`) and gets a longer, softer shadow so it reads as further off the surface. Both surfaces get it from the one string.
- Blur on zoom: a 32px face scaled UP is rasterised at 32px by the compositor and stretched. Fix in `lib/avatarStack.ts`: the button is laid out at its lifted size (40px, `-m-1` so the flow footprint stays 32px) and rests at `scale-[0.8]`; the lift ends at `scale-100`, 1:1 and sharp. Rows use `AVATAR_STACK_ROW_CLASS` (`-space-x-3`) to keep faces 24px apart. The rider header's face went from a fixed 32px to `h-full w-full` to fill the box. The hover rise (`-translate-y-1`) was removed on the operator's ask: the face zooms about its centre and does not move.
- The permanently lifted parent had no zoom left on hover (it already sat at the box's 1:1). The box is now 44px (`-m-1.5`, 32px footprint) with three steps: rest 32px (`scale-[0.727]`), lifted 40px (`scale-[0.909]`), lifted-and-hovered 44px (`scale-100`); every state is at or below 1:1 so nothing blurs. Row overlap is `-space-x-3.5` to keep faces 24px apart. The "+N" text is text-sm so it reads as about 10px at rest.
- The 44px/0.909 attempt made the big face soft AT REST (non-integer downscale resampling). Reverted to the 40px box: the parent rests at exactly 1:1 (crisp) and its hover is a small transient upscale (`hover:scale-110`); children rest at 0.8 and lift to 1:1. Rule learned: the permanently large face must rest pixel-exact; only transient hover states may resample.
- Working agents in the strip now wear the jobs card's rotating border glow (`automation-glow` with `--auto-glow: var(--job)`, as `JobSelector.tsx` sets it), on the operator's ask to reuse the existing effect rather than a new compositor-only ring (one was drafted and dropped). The green pulse dot is gone; the sr-only ", working" text stays as the non-visual cue. `AVATAR_STACK_ACTIVE_CLASS` / `AVATAR_STACK_ACTIVE_STYLE` in `lib/avatarStack.ts` carry the pair for other stacks. Cost note: `automation-glow` animates the `--border-angle` custom property (paint per frame while an agent is running), the same as the jobs list; the rule in ui-design about perpetual animations still stands for new effects.
- Activity glow, final form: `automation-glow` was swapped out again on the operator's ruling ("there'll be sub-agents running a lot, we can't afford to hang the pc, long chats are really common"). `.avatar-activity-ring` in `index.css` spins a static conic ring with a transform (compositor-only), in the job colour. The first transform ring looked like "a box rotating around the avatar" on the operator's machine: its `mask: content-box` cut-out lost its rounding once composited (headless Playwright Chromium, software-rasterised, rendered it round, so this is a GPU-path quirk). The shipped ring uses no mask: a card-coloured radial disc layered over the conic gradient on `::before` at z-index -1 under the face, host `isolation: isolate`. Verified round while spinning, scaled 0.8 and overlapped, via a Playwright screenshot of a scratch page. Rule added to `dev-skills/ui-design/SKILL.md`.
- The mask-free CSS ring ALSO rendered as a rotating square on the operator's GPU: the operator's "look" screenshot showed the 46px box with its border-radius dropped. So the failure is general: a composited layer that both rotates and depends on border-radius or a mask to be round loses its rounding on that GPU path. Final ring is an SVG `<circle>` stroke (half-circumference dash, linear-gradient fade at both ends, job colour via `stop-color: hsl(var(--job))`) inside a span that carries the spin; only the stroke is painted, so nothing is clipped. `<AvatarActivityRing>` in AgentSlider.tsx, per-instance gradient id via useId. Verified via Playwright screenshot at rest scale, overlapped and zoomed.
- The SVG circle ring "did not follow the border": the avatars are SQUIRCLES, not circles. `ui/src/index.css` applies `corner-shape: squircle` to `*, *::before, *::after`, so `rounded-full` (9999px) renders as a superellipse. That is also the common factor in both "rotating square" failures: the rotating layer carried the global squircle corner, and Chrome's GPU path dropped that clip on a rotating composited layer. Final mechanism (`.avatar-activity-ring`): a static wrapper span (`inset: -5px` from the padding box = 3px outside the 2px border, `overflow: hidden`) masked by an explicit SVG `mask-image` of a squircle ring (|x|^4+|y|^4=r^4, r=23 outer, 21 inner, generated as a data URI), containing a `::before` gradient square the size of the diagonal that spins with a transform. Compositor-only, no rounding on anything that rotates. Verified with the real Tailwind build (component markup dumped from a vitest render, CSS built with the tailwind CLI, Playwright screenshot): the ring hugs the squircle and the sweep travels around it. The GPU quirk itself cannot be reproduced here; the operator's screen is the check.
- Ring placement: the operator wanted the glow ON the avatar's white border, not outside it. The wrapper is now `inset: -2px` from the padding box (exactly the border box) and the mask is a 40-unit squircle ring, outer r=20, inner r=18, so the sweep replaces the 2px white border where it passes and the border shows through elsewhere. A z-index -1 child paints after the host's border and before its content, which is what puts the band on top of the border and under the face.
- Blur while the ring animated: the avatar host was scaled 0.8 by a transform; once the ring's child animated, Chrome promoted the host to its own layer, rasterised at 1:1 and shrank it on the GPU. All transforms are now gone from the faces. Structure: the button is a fixed 32px anchor (`AVATAR_STACK_BUTTON_CLASS`, a `group`), the visible face is an absolutely positioned child (`AVATAR_STACK_FACE_CLASS`, `inset-0`, `group-hover:-inset-1` = 40px; the permanently lifted parent `-inset-1` with `group-hover:-inset-1.5` = 44px). Absolute children never affect layout, so neighbours cannot move (a size + negative-margin version jittered them because `-space-x` overrides one side's margin). The rider header adopted the same anchor + face structure. The activity ring lives inside the face.
- Header glows: `.spin-glow-ring` in index.css is the reusable compositor-only replacement for `.search-border-glow` / `.automation-glow`: host stays positioned with its own radius, one empty child span; the span is a static masked band (`border-radius: inherit`, geometry-box mask) whose `::before` is a gradient square ≥ the diagonal (`width: max(200%, 200cqh, 4rem)`, `container-type: size` on the span) spun with a transform. Custom properties: `--spin-glow` (HSL triplet), `--spin-glow-width`, `--spin-glow-offset`, `--spin-glow-period`. Converted: the header's active-jobs badge (`SystemResourcesChip.tsx`, primary colour, 1.5px) and the site-assist launcher (`SiteAssistButton.tsx`). NOT converted, on the operator's word: the topbar search glow (only lit on the search page). Still on the old glow elsewhere: AutomationCard, JobSelector cards, JobTaskBoard, ProgressLog, RoutingSection, composer queue button, voice-playback-active, ai-message-glow. The static-clip mask on a rotating composited child is the part that could still hit the GPU quirk; the operator's screen is the check.

## Later 2026-09-13 / 2026-09-14 refinements

- A working child separates from the overlap and remains clear for five minutes
  after stopping. `arrangeStrip(children, now)` owns visibility, ordering and
  spacing from absolute timestamps: show at most eight in latest-activity order,
  prioritise running children, send activity older than one day to the `+N`
  list, and reuse the same order in that list. The row refreshes every five
  seconds only while it has members.
- Reordering uses FLIP motion in `useFlipRow`; read `offsetLeft`, not a bounding
  rect that includes a current transform. Do not let changing activity reorder a
  face under a pointer or keyboard focus: hold the arrangement until leave or
  blur, then catch up. Reduced motion skips the animation.
- Popups derive "working/finished/started", elapsed runtime and message count
  from the same absolute times. `runtimeMs` comes from the session-group row,
  using live accumulated runtime for a running child and persisted timing after
  it ends.
- The final row reserves no in-flow height (`STRIP_H = 0`) and overhangs the
  transcript at its lower edge. The composer remains untouched; accepting that
  the final transcript line can sit beneath the faces is preferable to adding a
  permanent composer gap.
- Never stash a shared worktree merely to type-check a revision. A stash taken
  for that purpose briefly reverted a Sidekick lane's live edits. Verify a commit
  in a detached worktree instead.
- The final reverse row uses each member's `-mr-2` / `mr-1` overlap rather than
  the shared `AVATAR_STACK_ROW_CLASS`; it must vary by member and remains
  separate from Sidekick header layout. A running status wins any stale `endedAt`,
  and a later stop writes a fresh end time.
- Popup runtime comes from `buildSessionGroupMember`: a running child uses
  `resolveSessionRuntimeMs`'s accumulated live value, otherwise persisted
  session timing. It reuses `formatRelative` and
  `formatDurationSpan(ms, "elapsed")`, so tooltip and overflow rows express the
  same absolute timeline.
- State-dependent tests must rerender the same `stripTree()` shape: a different
  tree remounts the component and loses its held arrangement. RTL/jsdom did not
  deliver `onPointerEnter` reliably; the hold uses mouse enter/leave, which
  browsers also emit for any pointer.
