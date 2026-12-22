> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Top bar to 52px, and the floating header-controls panel that was dropped

**Date:** 2026-09-23 **Area:** `ui/src/styles/figma-tokens.css`, `ui/src/lib/header-popover.ts`, `ui/src/components/HeaderSelectedCaret.tsx`, `ui/src/components/ProjectSelector.tsx`, `ui/src/components/OperatorInbox.tsx`, `ui/src/components/system-resources/SystemResourcesChip.tsx` **Type:** decision, reference

## What changed

The operator asked for a shorter top bar: `--topbar-height` went from 64px to 52px. Everything that hangs off the bar was checked in Chromium (1440px and 430px, the lane Vite against dev-host) and follows the token:

- The header, the header scrim (`HeaderMenuScrim`), the mobile drawer's swipe edge, the site-assist panel and its mobile tabs already read `var(--topbar-height)` and needed no change. Measured: header 52px, scrim and assist panel start at y=52.
- The 40px icon buttons (Notes, alerts, provider status, resources) sit at 5.5 to 45.5; the 44px phone pills (menu, project) at 3.5 to 47.5. Vertical centring holds.
- `HEADER_POPOVER_SIDE_OFFSET` was a literal 12, the gutter below a 40px icon in the 64px bar. It is now derived from `TOPBAR_HEIGHT_PX` (a JS mirror of the token, pinned by `ui/src/test/header-geometry.test.tsx`): 6px. Every icon popover starts at y=52.
- The project picker's popover carries the nub, and Radix adds the nub's height (measured about 8px) to the offset. Its old fixed `sideOffset={4}` left the panel 6px below the new bar. It now uses `headerNubPopoverSideOffset(triggerPx)`: -2 for the 40px desktop pill, -4 for the 44px phone pill (the phone case had also sat 2px low at 64px). Both measured flush.
- The white selected caret was copied four times with a 13px length (gutter plus one). It is now one component, `HeaderSelectedCaret`, whose length is `calc((var(--topbar-height) - 2.5rem)/2 + 1px)`, 7px at 52.
- Two count badges overhung their buttons by 8px, which at 52px put their tops 2.5px above the shell, and the shell root is `overflow-hidden`, so they were clipped. The inbox badge moved from `-top-2` to `-top-1`, and the active-jobs badge's 32px hit area from `-top-3.5` to `-top-2.5`, keeping the two pills aligned with each other (both 4px above their buttons, 1.5px inside the bar).

## The floating panel, and why it was dropped

The operator also asked for a compact panel at the top right holding the header's right-side controls (Search, Notes, alerts, status, resources) while the header is scrolled out of view, disappearing when it returns.

The header never scrolls out of view in today's shell, on any surface. The shell root in `Layout.tsx` is `flex flex-col overflow-hidden` at a fixed `100dvh`; the header is a `shrink-0` row; `<main>` is `overflow-hidden`; every page scrolls inside its own container below the header (PageShell's `h-full overflow-auto`, the chat's thread viewport, and a handful of custom `h-full overflow-auto` pages). Admin paths render no header at all (since `959eba276`, 2026-08-14), so the `.topbar-admin` styles in `index.css` are unreachable. The only time the header leaves the screen is the mobile fullscreen Preview slide-up.

Letting the header scroll away would mean making the shell the scroll root: header in flow, sidebar sticky with a viewport height, PageShell no longer its own scroller, full-height app pages (chat, job detail, workspace files) kept on a definite height, and every PageShell `scrollRef` consumer, scroll listener and infinite-scroll observer root re-pointed. That is a large app-shell change.

The coordinator then proposed a cheaper route: collapse the header with the Preview slide-up's negative `margin-top`, driven by a PageShell page's own scroll container, behind one "header collapsed" signal, with the panel shown while collapsed (not during Preview). The operator ruled to drop the panel altogether and ship only the 52px bar. No panel code was written.

If it comes back: the design notes worked out before the ruling were (1) render the control group once through a React portal into a persistent container element and move that element between the header slot and the panel, so each control keeps one instance and its state, re-focusing the active element after the move because a DOM move blurs it; (2) put the panel before the scrim as a sibling carrying `peer/header` and `group/header`, so the existing scrim and group styles keep working; (3) with the margin-collapse route, adjust the container's `scrollTop` by the header height in the same frame so the content does not jump, which on iOS interrupts momentum scrolling, so phones would stay out.

## Verification

- `ui/src/test/header-geometry.test.tsx` (7 tests): token is 52 and matches the JS mirror; the header, scrim, drawer and assist surfaces read the token; the offsets (6, -2, -4); the caret is derived from the token and is the one caret every trigger uses. A control run killed three mutations: token back to 64 (2 red), the picker back to a fixed 4 (1 red), a local 13px caret in `NotesButton` (1 red); baseline and restore 7/7.
- Pins updated: `system-resources-chip.test.tsx` (`-top-2.5`) and `operator-inbox-site-assist.test.tsx` (`-top-1`, still aligned with the resources count).

## Current retrieval

- an internal note
- an internal note
- [ui density and page conventions](../../../concepts/preferences/ui-density-and-page-conventions.md)
