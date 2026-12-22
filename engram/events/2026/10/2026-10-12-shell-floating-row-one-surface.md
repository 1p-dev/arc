> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The floating row's one surface, and the strip behind the chat input (2026-10-12)

Workflow step "floating-row" of the shell rework (an internal plan). Nothing staged or committed by the step.

## What changed

- **`.shell-float`** in `ui/src/index.css`, inside `@layer components`: `@apply relative isolate h-8 rounded-full bg-card shadow-raised` plus a `::before` square backing inset 10px with `background-color: inherit` (the `.shell-backed` recipe). It sits in the components layer on purpose: a round item's `w-8`, an alert's `bg-destructive` and `shadow-sm`, `hover:shadow-floating` and `absolute` are utilities and must win. `.shell-backed` stays (unlayered) for the hosts that still use it (`SidebarToggle`, which other tests pin).
- Wearers: the search pill and its round fallback (`ShellSearch.tsx`, `SHELL_PILL_CLASS`, so `ShellSearchField` and `PageFilterInput` follow), the corner's pill (`CORNER_PILL_CLASS`), the corner's round items (`OperatorInbox`, `NotesButton`, `SystemResourcesChip` and `ProviderStatusIndicator` in their round forms, each `"shell-float w-8"`), and the chat controls' container (`ChatHeaderControls`, not the `flat` Sidekick form).
- The chat controls are the mock's `.chat-controls`: `shell-float flex items-center gap-1 px-1`, buttons `h-[26px] w-[26px] rounded-full [corner-shape:round]`, hover and open in the accent (Hover) tone, glyphs h-4 at stroke 1.75, and a `ShellTouchReach` of `-top-[9px] -bottom-[9px] -left-0.5 -right-0.5` (44px tall, half the gap sideways so neighbours never overlap). The old container was `rounded-xl border bg-background/90 shadow-sm backdrop-blur-sm`, which broke ruling 4.
- 10px top for all three: `Thread.tsx` top-left wrapper `top-2` to `top-2.5`, Layout's search layer `top-2` to `top-2.5`; the corner was already `right-3 top-2.5`. The chat controls' left (`left-3` pinned, `left-[50px]` hidden or peeking) was already driven by `useSidebarCollapse().hidden || overrideHidden`; `hidden` is true while peeking.
- `SelectContent`'s viewport padding `p-1` to `p-1.5` (B36's 6px).
- `dev-cards/gallery-shell-phone.tsx` (its copy of the controls) and `dev-cards/gallery-shell.tsx` (its copy of Layout's pill row) follow.

## The strip behind the chat input (operator, "a container behind the chat-input")

Cause found from the operator's screenshot (`images/7.png` in the shell session) and the code: it is not the composer's wrapper. While an opened chat settles, `Thread.tsx` mounts `OpenedChatLoadingState overlay` over the transcript region, and that overlay painted `bg-background`. `pages/Index.tsx` wears `.page-backdrop`, whose bottom-left radial wash then showed only in the composer's row, under the overlay's flat edge: a darker band from just above the composer to the bottom, from the sidebar's edge fading to the right. Pixel trace of the screenshot: flat `#fbfbf9` above y=395, `#f5f5f3` to `#f2f2f0` dithered gradient below it.

Fix: the overlay variant paints no fill (the route's full-page fallback keeps `bg-background`), and the transcript's viewport is `invisible` while `openedChatPending`, so whatever the overlay used to hide (the welcome or hint in a chat without `voiceSessionKey`, such as the site-assist panel) stays hidden. The overlay still takes presses. The composer pill's own `.composer-root` backing is untouched. Not seen live: the local Vite needs a dev-host login and the Playwright MCP had no Chrome; the galleries do not mount the loading state.

## The gap left of the sidebar

Already fixed by step G (the desktop toggle had been in the shell row's flow, 32px in front of the aside). Measured in `gallery-shell.html` at 1280 and 1440: the aside at x=0, width 260, the toggle holder absolute at 12,10. Pinned by a new `header-geometry` test (the shell row's exact classes, nothing positional on the pinned aside).

## Verified, no change needed

- B35: the bell is not a widget, not in `DEFAULT_ITEMS`, dropped by coercion, rendered fixed before the chevron and alone off the chat pages; `shell-corner.test.tsx` already covers each.
- B36 on the primitives was done by the corner polish pass (dropdown, sub-content, context menu, menubar, select, popover, hover card: `rounded-[14px] border-0 shadow-floating`, menus `p-1.5`). Checked live in both themes: the corner menu, the account menu, the project picker and a `Select` rendered from the real primitive.

## Left open (operator calls)

1. `PopoverContent` keeps `p-4`: popovers hold panels and forms (35 call sites, several relying on the default), not menu rows; 6px would cramp them.
2. The project picker overrides its padding to `p-0` (full-width rows and dividers); B36 asks 6px. A restyle of its rows, in a file other lanes are editing.
3. The arrow nubs of dropdowns and popovers still stroke their two sides in `--border` while the body has no border ring.
4. The phone's corner band is now 44px tall (was 58px): the controls are the 32px pill instead of the 46px card. The band's behaviour is unchanged; `ui/e2e/mobile-thread-bands.spec.ts` was not rerun.
5. The mock puts the pinned chat controls 16px in (`.app.page-chat .chat-controls { left: 16px; }`); B34 and the brief say 12px, which is what is built.

## Tests

`header-geometry.test.tsx` gains "the floating row's one surface (B34)" (the CSS rule, its three wearers and the round items, the three 10px positions, the pinned aside at the row's edge). `chat-header-controls.test.tsx` pins the pill and the flat form; `thread-phone-bands.test.tsx` pins `top-2.5` and the hidden-sidebar `left-[50px]` through the real `SidebarCollapseProvider`; `opened-chat-loading-state.test.tsx` pins the fill-less overlay and the hidden viewport. Shell-search, shell-corner, page-filter-input, system-resources-chip and operator-inbox-site-assist follow the class.

## Current retrieval

- [UI shell rework rulings](../../../concepts/decisions/ui-shell-rework-rulings.md)
- an internal note
- [chat header controls](../../../concepts/projects/chat-header-controls.md)
