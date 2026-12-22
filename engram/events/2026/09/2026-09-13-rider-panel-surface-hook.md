# The Sidekick panel is its own surface, and one flag must not carry two decisions (2026-09-13)

What went wrong. The composer's arrangement hung on one `isMobile` flag from
`useIsMobile()` (viewport < 768 px). The Sidekick side panel is 460 px, so it
took the phone arrangement: thumb buttons, the effort zone hidden, the context
gauge hidden, bottom-sheet pickers, and the flat edge-to-edge frame. The
operator asked for the desktop controls in the panel ("it's still a desktop
area"), and c718c2f81 set `isMobile = useIsMobile() && !inSidekickPanel` for the
composer. That gave the panel the desktop controls, but the flat frame was
`sidebarHidden || squeezed || isMobile`, so it went with the flag and the panel
grew the main app's rounded pill; the context gauge appeared at its phone size
(`min-w-[44px]` below `sm`) because the panel's CSS scaling only targeted the
model chip row; and the agent avatar beside the model chip stayed on the phone
variant (36 px, chevron hidden below 500 px) because Index.tsx's AgentSelector
asked `useIsMobile()` itself. Nothing site-wide changed: every panel change was
gated on `inSidekickPanel` or scoped under `[data-presentation="sidebar"]`; the
site composer differences the operator saw at the same time were the avatar
strip work (a736591c2 and the ui(avatars) commits after it).

Fix. `ui/src/hooks/use-viewport.ts` holds the width fact (`useIsNarrowViewport`).
`use-mobile.tsx`'s `useIsMobile()` now means "a phone": narrow AND not the
panel, so every existing caller (ModelMenuPopover, AgentPicker, AgentSelector,
Thread, useVoiceShortcut, ...) takes the desktop branch in the panel without
being touched. `use-surface.ts`'s `useSurface()` is the three-way form
(`desktop` | `mobile` | `sidekick-panel`) for a component that treats the panel
differently from both; the composer and Thread use it, and `flat` names the
panel on its own. Panel-only sizes live in index.css under
`[data-presentation="sidebar"] [data-sidekick-chat]` with markers
`data-composer-controls`, `data-composer-model`, `data-composer-gauge`,
`data-composer-actions` set once in composer.tsx.

Rule recorded in dev-skills/ui-design ("Three surfaces, one question").
