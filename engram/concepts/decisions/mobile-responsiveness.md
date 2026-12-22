---
created: 2026-03-15
updated: 2026-10-19
---

# Mobile Responsiveness

Comprehensive mobile fixes applied across four sessions (2026-03-15, 2026-03-23, 2026-07-20 and 2026-08-06). Initial pass fixed viewport bounce, tab overflow, and header widths. Second pass added iOS safe area handling, sidebar drawer behaviour, keyboard dismissal, and layout fixes. Third pass gave the chat composer a reliable direct camera capture path on iOS. Fourth pass fixed unreachable buttons on the setup gates (scroll ownership plus touch-swallowing drag handles) and replaced HTML5 drag-and-drop reordering with a Pointer Events hook that works by finger.

## Key Decisions

- **`100dvh` over `100vh`** for the mobile shell -- `100vh` on mobile includes the area behind the browser address bar; `100dvh` adjusts dynamically. The root Layout container uses `height: calc(100dvh - var(--debug-panel-h, 0px))` with a matching debug-panel margin, while the fixed mobile sidebar drawer uses `h-dvh`.
- **`interactive-widget=resizes-visual`** over `resizes-content` -- prevents layout viewport resize when the on-screen keyboard opens.
- **Horizontal scroll over wrapping** for tab bars -- wrapping causes double-height headers on narrow screens.
- **`viewport-fit=cover` required** for sidebar background to reach physical screen edge; tradeoff is explicit safe area padding everywhere.
- **CSS-level safe area on `html` element** as the global approach; fixed-position elements handle their own offsets via inline styles.
- **FlowingRope in thread component** (not Layout) to share stacking context with composer (z-0 ribbons, z-30 composer).
- **A separate camera input, not `capture` on the general picker** -- iOS only offers reliable direct capture for an image-specific, single-file input carrying `capture`. The generic multi-file picker stays untouched so arbitrary file attachment is unaffected.
- **Mobile paperclip becomes a two-item menu, desktop stays a direct picker** -- the extra tap only exists where camera capture is plausible.
- **Any full-viewport surface rendered outside `PageShell` must own its own scroll** -- the app shell locks `html, body { height: 100%; overflow: hidden }`, so a centred gate is clipped by the body and its buttons become unreachable. Shared `GateScreen` wraps such surfaces.
- **Pointer Events, not HTML5 drag-and-drop, for touch reordering** -- HTML5 DnD is mouse-only (`dragstart` never fires from touch) and a `draggable` row swallows touch scroll on iOS Safari. One `useReorderDrag` hook covers mouse, finger and pen.
- **Only the grip carries `touch-action: none`, never the whole row** -- putting it on the row reintroduces the "cannot scroll past the list" bug.
- **Narrow-container header wrap keys off container width, not viewport** -- reach for `flex-wrap` (or a container query), never a `sm:` viewport breakpoint, because the same card is also embedded narrow inside gates and modals on wide screens.

## Patterns Established

### Viewport stability
- `interactive-widget=resizes-visual`, `maximum-scale=1.0`, `user-scalable=no` on viewport meta (`ui/index.html`).
- `viewport-fit=cover` for edge-to-edge rendering on iOS.
- `overscroll-behavior: none` on html only; body stays at `auto` (`ui/src/index.css`, pinned by `ui/src/test/page-overscroll.test.ts`). `none` on body once sent every sideways swipe in the page's flow to Chrome's back gesture; see "Swipes, edge gestures and overscroll" below.
- `overflow: hidden` on html/body (tried `position: fixed` first but it broke inner scroll containers).

### iOS safe area handling (2026-03-23)
- Safe area padding applied via CSS on the `html` element (`ui/src/index.css`, ~lines 352-357): `padding-top/left/right` only with `env(safe-area-inset-*)` -- there is no `padding-bottom` (`safe-area-inset-bottom` appears nowhere in `index.css`). The bottom inset is applied inline by the composer wrapper instead (`ui/src/components/assistant-ui/thread/composer.tsx` ~line 1081, `paddingBottom: calc(2rem + env(safe-area-inset-bottom, 0px))`).
- `html` background set to `hsl(var(--card))` so notch area matches header colour.
- Fixed elements such as the mobile sidebar drawer and its inset swipe-open rail handle their own safe-area offsets inline.
- `theme-color` meta tags set per colour scheme: white (light), #151921 (dark) to match header.
- `apple-mobile-web-app-status-bar-style` set to `default` (changed from `black-translucent`).
- The current mobile Sidebar uses the shared Radix Sheet overlay as a transparent full-viewport click-catcher with no background tint, so there is nothing to darken the status bar. A gentle semantic shadow on the drawer's right edge provides separation from the undimmed page.

### Sidebar mobile drawer (2026-03-23, replaced 2026-08-12)
- The current `MobileSidebarDrawer` renders the real `Sidebar` once in a Radix left Sheet. Width remains 90vw with no max-width cap; `h-dvh` plus explicit top, left and bottom safe-area padding owns the fixed viewport surface.
- A non-interactive 24px activation region inset 24px from the safe-area edge opens the drawer after a deliberate 50px rightward swipe. A document listener observes starts in that geometry without placing a tap-blocking layer over the page, while the true physical edge remains available for browser/system Back navigation. A 50px leftward swipe across the open drawer closes it.
- The close gesture uses Pointer Events (`useHorizontalSwipeGesture`) with a 10px axis slop, 1.25x horizontal dominance, primary-contact checks, pointer cancellation and `touch-action: pan-y pinch-zoom`; ordinary vertical Sidebar scrolling remains browser-owned. The open gesture reads passive touch events on the document (`useDocumentHorizontalSwipeGesture`), because a region that takes no hits cannot read a horizontal swipe from pointer events in Chrome (below). Since 2026-10-12 both work in Chrome; before that neither did.
- The accessible header Menu button, white 44px Close button, transparent backdrop tap and Escape remain complete non-gesture controls. Focus is trapped while open and restored to Menu on close.
- The drawer omits New chat and Dashboard because the mobile bottom bar already owns those destinations as Chat and Home. Desktop retains both rows.

### Swipes, edge gestures and overscroll (2026-10-12)

Measured in Chrome 153 (headless, touch emulated, raw CDP touch). Dated evidence: [strip overscroll](../../events/2026/10/2026-10-12-strip-overscroll-back-swipe.md), an internal note.

- **Refuse the browser's overscroll on html only.** A sideways swipe that scrolls nothing is the browser's back or forward swipe unless the page says no, and the page says so only when the swipe reaches the root, where html's `overscroll-behavior-x: none` refuses it. A scroll container on the way whose `overscroll-behavior-x` is `contain` or `none` stops the swipe short of the root, the page reports nothing and Chrome goes back. An `overflow: auto` or `hidden` box counts even with nothing to scroll, and `body { overscroll-behavior-x: none }` alone does not stop it. So leave every scroller's x overscroll at `auto` (`auto contain` for one that scrolls up and down).
- **body was the shell's culprit.** html and body both have `overflow: hidden`, so body is a scroll container of its own and its `overscroll-behavior: none` stopped every swipe in the page's flow (thread, composer, top bar, settings pages) before html. Fixed by html `none`, body `auto` (ruling 97). Fixed elements (the bottom tab bar, dialogs, the cards' overlay) skip body. While a Radix dialog is open its scroll lock sets `overscroll-behavior: contain` on body, which does not matter because the dialogs are fixed.
- **The installed app's `html.installed-app #root`** (#873) is a fixed scroller on every swipe's way to html, so its `overscroll-behavior: none` did what body's did (8 or 9 of 9 shell probes went back); with `auto none` (x auto, y none) 0 of 9 at 320, 390 and 430, vertical still refused.
- **In the cards**, the strip (`overscroll-behavior-x: auto`), the opened card (`auto contain`, the fan's rule) and the Segmented or Tabs track (`.ui-card .uc-track-row`) follow the same rule (`CardStack.strip.test.tsx`, "a swipe past either end stays in the chat").
- **The browser keeps the last answer it was given**, across gestures and reloads of a tab: a swipe that reached the root earlier keeps a later one in the page. A test must give each case a new tab, or the first case decides the rest.
- **An edge region that takes no hits cannot read a horizontal swipe from pointer events.** `MobileSidebarDrawer.tsx`'s left-edge region is `pointer-events-none` on purpose, so taps and vertical scrolls reach the page under it; Chrome then takes the horizontal pan for itself and fires `pointercancel` after the first move, while touch events keep coming (uncancelable) and `touchend`'s `changedTouches` has the finger's last place. So `useDocumentHorizontalSwipeGesture` (`ui/src/hooks/useHorizontalSwipeGesture.ts`) reads passive touch events on the document (0 of 4 edge swipes opened the drawer before, 4 of 4 after). It ignores a touch outside the region's own tree under body (a portal such as a Radix menu or dialog, the cards' overlay), a touch inside `[role=dialog]` or `[aria-modal]`, and a swipe that something on the way handles itself (`handlesSidewaysSwipe`: a computed `touch-action` with no horizontal pan, or an `overflow-x: auto|scroll` box that can still scroll that way). jsdom has no `touch-action`, so tests mock `getComputedStyle` (the hook reads it through `ownerDocument.defaultView`).
- **`touch-action: pan-y` on a hit-less region does nothing** (it is read from the element the touch hits). Making the region take hits with `pan-y` keeps the pointer stream but a tap in it no longer reaches the button under it and a vertical swipe on a fixed element scrolls the root, not the thread under it. `pan-y` on the thread's own scroller works but would be needed on every page's scroller.
- **A swipe that takes pointer capture must ignore a bubbled `lostpointercapture`.** Chrome captures a touch implicitly to the element it lands on (a chat row); `useHorizontalSwipeGesture` captures to its own element on the horizontal lock, the row's `lostpointercapture` bubbles up with the same pointerId, and reading it as its own ended every close swipe one move after the lock (0 of 4 closed). The guard is `if (event.target !== event.currentTarget) return;`. Any hook that captures on a parent and listens for `onLostPointerCapture` has the same trap.
- Checking: `ui/dev-cards/gallery-shell-phone.html?drawer=1` mounts the real toggle, drawer and sidebar (`?app=installed` puts the installed app's class on html); `ui/e2e/mobile-drawer-swipe.spec.ts` (Playwright `mobile` project, CDP touch because Playwright's touchscreen only taps) runs `PLAYWRIGHT_BASE_URL=<vite> PLAYWRIGHT_NO_WEB_SERVER=1 npx playwright test --project=mobile mobile-drawer-swipe.spec.ts`; unit tests are `horizontal-swipe-gesture.test.tsx` (touch events through `fireEvent.touchStart` with plain `{ identifier, clientX, clientY }` touches), `mobile-sidebar-drawer.test.tsx`, `page-overscroll.test.ts` and `installed-app-shell.test.tsx`. `scripts/lock.sh run` takes its flags before the resource (`run --for 4 test-runner "<reason>" -- <cmd>`); `--for` after the reason is run as the command.
- Not seen on a real phone: Android Chrome's back gesture and edge stretch, and iOS Safari's edge swipe (a system gesture no page refuses, starting at the screen edge 24 px left of the region).

### Keyboard dismissal (2026-03-23)
- Composer Send button: `onClick` blurs active element.
- Composer Input: `onKeyDown` Enter (non-shift) blurs via `requestAnimationFrame`.
- Agent selector (`AgentPicker`): the open effect bails out of auto-focusing the search input on mobile (`if (isMobile) return;` at `ui/src/components/AgentPicker.tsx:88`, comment "Don't auto-focus search on mobile -- it opens the keyboard"), so opening it does not raise the keyboard. (Superseded: there is no `readOnly` trick; the only `readOnly` on the homepage is the unrelated `readOnlyEngramSession` flag at `Index.tsx:1323`.)
- Search page (mobile): `type="search"` + `enterKeyHint="search"` + blur on Enter.

### Chat camera attachments on iOS (2026-07-20)

The composer could always attach a photo already in the library, but had no dependable way to take a new one. The old new-chat Photo shortcut used an `image/*` input and deliberately omitted `capture`, trusting the browser to offer a camera action; iOS does not do that reliably.

- Shared constant `CAMERA_INPUT_PROPS = { accept: "image/*", capture: "environment" }` in `ui/src/components/assistant-ui/thread/composer.tsx` (rear camera, single file). Both camera entry points spread it, so the attributes cannot drift apart.
- `ComposerAddAttachmentButton` (exported from the same file) always renders the original hidden `<input type="file" multiple>`. On mobile (`useIsMobile` from `@/hooks/use-mobile`) it additionally renders the hidden camera input and wraps the paperclip in a `DropdownMenu` with two items: **Take photo** (Camera icon, targets the camera input) and **Choose files** (Paperclip icon, targets the multi-file input). Menu opens `side="top"`, `align="end"`.
- Desktop keeps the plain paperclip button that clicks the multi-file input directly, still wrapped in `ComposerActionTooltip`.
- `openInput` sets `input.value = ""` before `input.click()`, so re-picking the same photo still fires `change`. It also no-ops when the composer is not editing.
- New-chat home shortcut (the big round Photo button in the mobile `homeQuickActions` row) uses its own `homePhotoInputRef` with the same `CAMERA_INPUT_PROPS`. Button `aria-label="Take a photo"`, visible label `Photo`.
- Both paths end at `aui.composer().addAttachment(file)`, so the existing assistant-ui attachment and workspace upload pipeline is unchanged.
- Touch targets: paperclip trigger `h-11 w-11`, each menu item `min-h-11`.
- Gotcha: the two paths report upload failures differently. The home shortcut surfaces `describeChatAttachmentUploadError(err)` from `@/lib/chat-attachment-store`; `ComposerAddAttachmentButton.handleChange` still emits a raw `Failed to add attachment: <message>` toast.
- Covered by `ui/src/test/composer-camera-attachment.test.tsx`: mobile renders exactly two file inputs, one `multiple`, one `image/*` + `capture="environment"` + not multiple, and the `Take photo` menu item clicks the camera one. Landed as commit `607a9b63a fix(chat): add direct iOS camera capture`.

### Setup gate scroll ownership (2026-08-06)

Reported by the operator: Settings -> Model Providers on iOS Safari squeezed into a vertical strip and could not be scrolled at all, so the provider buttons were unreachable. There were two independent causes, which is why the onboarding gate was worse than Settings.

- **Cause 1: no scroll container on the gates.** The setup gates render OUTSIDE `PageShell` (which is `h-full overflow-auto` and owns scroll for ordinary pages). They were `min-h-screen flex items-center justify-center`, so anything taller than the viewport was clipped by the locked body, and flex cross-axis centring cropped it at BOTH ends. On iOS the `100vh` in `min-h-screen` also includes the address-bar area.
- Fix: shared `ui/src/components/setup/GateScreen.tsx`. Container is `flex h-dvh justify-center overflow-y-auto overscroll-contain bg-background p-4`; content wrapper is `my-auto w-full`. Two details are load-bearing: `h-dvh` not `h-screen` (matches the `Layout.tsx` house rule), and `my-auto` on the content not `items-center` on the container -- auto margins collapse to 0 once content overflows, so a tall gate scrolls from its top instead of cropping both ends. Swapping `my-auto` back for `items-center` silently reintroduces the bug on tall content only.
- Applied to `OnboardingGate` (renders the whole `ProvidersSection`) and `ProviderSetupScreen`. `BootstrapGate`'s "Starting up" card and `PairingPrompt` share the old pattern but their content is a short fixed card that never overflows, so they were left alone. `SetupForm` is a split layout, unrelated.
- Known and deliberate: `html` carries `padding-top: env(safe-area-inset-top)`, so a `100dvh` child ends that many pixels below the visible bottom. `Layout.tsx` has the identical off-by-inset; `GateScreen` matches it rather than inventing a second formula. Content is scrollable either way.
- **Cause 2 (the main one): touch-swallowing drag handles.** Every provider card carried `draggable` and the cards cover the whole list area. On iOS Safari, touching a `draggable` element begins a drag lift instead of scrolling, so there was almost no surface left to swipe. This is why Settings was broken too, even though its `PageShell` scroll container was fine. See the reorder-drag section below for the fix.

Full detail: an internal note.

### Touch drag-to-reorder (2026-08-06)

- Superseded intermediate fix (2026-08-06, same session): `draggable`/`onDragStart` were first moved onto the `GripVertical` handle only, with `dataTransfer.setDragImage(card, ...)` so the desktop preview stayed the whole row. That restored scroll but kept HTML5 DnD, which is mouse-only -- touch reordering still did not work.
- Current: HTML5 drag-and-drop dropped entirely for Pointer Events in `ui/src/hooks/useReorderDrag.ts`. One code path for mouse, finger and pen; removes the mouse-only limitation rather than working around it. Both `ProvidersSection` (`useReorderDrag` at ~line 620) and `ModelRoutingEditor` (Settings -> Models, `useReorderDrag` at ~line 116) share it; `ModelRoutingEditor` lost its own `dragging`/`overIdx`/`dragSrc` state and four handlers.
- Design points easy to lose:
  - Only the grip gets `handleProps`, which carries `touch-action: none`. The rest of the row stays ordinary scrollable surface (see Key Decision above).
  - Drop target resolved via `document.elementFromPoint` against a `data-reorder-item` index attribute (`ITEM_ATTR`), so the hook does not care how rows are nested. Pointer capture redirects events but not hit testing, so `elementFromPoint` still reports the row under the finger.
  - 4px movement threshold (`DRAG_THRESHOLD_PX`) so a tap on the grip is a tap.
  - Auto-scroll when the pointer nears the scroll container's edge (`AUTOSCROLL_EDGE_PX` 48, `AUTOSCROLL_STEP_PX` 12); the scroll container is found by walking up for a computed `overflow-y` of auto/scroll/overlay with real overflow. Without it a list taller than the screen cannot be reordered on a phone.
- Covered by `ui/src/test/reorder-drag.test.tsx` (5 cases: reorder, tap, sub-threshold wobble, drop back on source, right-click ignored). The JSDOM PointerEvent trap is recorded in `dev-skills/router-testing`.
- Still unverified on a real iOS device; the original fault was iOS-specific and cannot be reproduced from the dev box. Both Settings -> Providers and Settings -> Models need a phone check before release.

### Narrow-container header wrap (2026-08-06)

`ProvidersSection`'s header was `flex items-center justify-between` with a `shrink-0` actions block of a fixed ~250px (the `whitespace-nowrap` "Watch: adding a provider" pill from `ProviderHelpVideo` plus a 36px lightbulb tip button). On a 360px phone inside a `p-6` card the title column was starved to ~60px and the heading wrapped into a vertical strip.

- Superseded first attempt: keyed the wrap to the `sm:` viewport breakpoint. Wrong axis -- the card is also narrow on a wide screen when embedded in the onboarding gate and both provider modals.
- Current: `flex flex-wrap items-center justify-between gap-x-4 gap-y-3` with a `min-w-0 flex-1 basis-72` text column, so the actions drop to a second row based on CONTAINER width. Fixed once in `ProvidersSection`, covering all four mount points (Settings -> Providers, `OnboardingGate`, `BootstrapGate`'s ProviderFixModal, `UpdateGate`'s ManageProvidersModal). Tailwind 3 has no core container queries, and `flex-wrap` needs none.

### Scrollable tab bars (global)
- `.scrollbar-none` CSS utility in `ui/src/index.css` (hides scrollbar, keeps scrollability).
- Applied to Jobs, AgentDetail, Settings, Workspaces tabs, and the shadcn `TabsList` base component (`ui/src/components/ui/tabs.tsx`) with `overflow-x-auto scrollbar-none max-w-full`.
- Search scope pills in Layout header: horizontal scroll replaces `flex-wrap`.

### Chat state on resize (2026-03-23)
- `threadEmpty` defaults based on `centerOnEmpty` prop, not always `true`.
- When URL indicates active chat (`centerOnEmpty=false`), composer stays at bottom on resize.

### Mobile-specific hiding
- WorkspaceSelector and Workspaces pages: "Connect storage" and full "New workspace" hidden on mobile; compact `+` icon button shown instead.
- Workspace selector: "New workspace" button hidden on mobile via `hidden md:inline-flex`.
- Fold panel: stats row `flex-wrap`; "semantic indexing" label and "Attach all" text hidden on small screens.
- Chat home: the "Recent chats" panel (`ui/src/components/dashboard/RecentChatsList.tsx`, which replaced the old operator-inbox "Recent Messages" list) shows a fixed default of `limit = 6` with no mobile branch, called as `<RecentChatsList limit={6} />` from `dashboard/DashboardHome.tsx:37`. (Superseded: the earlier "2 items on mobile" slice no longer exists anywhere in `ui/src`.)
- Chat history link: `mt-1` on mobile, `-mt-6` on desktop (prevents composer overlap).

### Header / navigation
- Mobile menu trigger: a 44px header button with a vertical-dots icon, immediately before the project-name selector.
- Mobile search icon: right-aligned (next to bell/inbox), not absolute-centred.
- Search page (mobile): inline search input replaces "Search" title.

### Dev server
- Vite dev server: `host: "0.0.0.0"` with `VITE_NO_HTTPS` env var for local mobile testing.

## Related

- [[flowing-rope-virtual-height]] -- the ribbon layer the composer shares a stacking context with
- [[workspace-upload-indexing]] -- what happens to an attachment after `addAttachment`
- [[assistant-media-rendering]] -- how the attached image comes back in the transcript
- [[typography-centralisation]] -- sibling UI-wide convention doc
- an internal note -- the cards' own phone rules (the 440 px container width, the swipeable deck strip, fitted 44 px press layers, the 320 px bar checks) are in its nodes

## History
- 2026-03-15: Initial mobile responsiveness overhaul (viewport, tabs, hiding, headers)
- 2026-03-23: iOS safe area handling, sidebar drawer, keyboard dismiss, FlowingRope repositioning, chat resize state
- 2026-07-20: Direct iOS camera capture in chat -- dedicated `capture="environment"` input, mobile paperclip menu, new-chat Photo shortcut aligned. Full detail: an internal note "ios chat camera attachments"
- 2026-07-24: Corrected five pre-existing stale claims against current code -- root height is an inline `calc(100dvh - var(--debug-panel-h, 0px))`, not an `h-dvh` class; the homepage agent selector suppresses the keyboard via an `isMobile` auto-focus guard in `AgentPicker`, not a `readOnly` attribute; "Recent chats" is a fixed `limit=6` panel (`RecentChatsList`) with no mobile slice; the mobile sidebar backdrop is a transparent click-catcher with no status-bar tint or offset; and the `html` safe-area rule has no `padding-bottom` (the composer applies the bottom inset inline).
- 2026-08-06: Setup gates could not be scrolled on iOS Safari, so provider buttons were unreachable. Two independent causes: no scroll container outside `PageShell` (fixed with shared `GateScreen`, `h-dvh` + `my-auto`), and touch-swallowing `draggable` provider cards. Replaced HTML5 drag-and-drop reordering with the `useReorderDrag` Pointer Events hook (shared by `ProvidersSection` and `ModelRoutingEditor`), and reworked the `ProvidersSection` header to wrap on container width (`flex-wrap` + `basis-72`) rather than a `sm:` viewport breakpoint. Not yet confirmed on a real iOS device. Full detail: an internal note.
- 2026-08-12: Mobile navigation returned to a 90vw left drawer while keeping the four-slot bottom bar. The drawer reuses the real Sidebar, uses a transparent backdrop and gentle edge shadow, opens from an inset rightward swipe, closes on a leftward swipe, and removes New chat/Dashboard duplicates from its presentation. Full focused capture: an internal note.
- 2026-10-19: Folded in the 2026-10-12 swipe work: html alone refuses overscroll (body `auto`, scrollers' x overscroll `auto`), the installed app's `#root`, the drawer's touch-event edge swipe and the pointer-capture trap. The phone thread's bands and footers are in [[chat-thread-phone-layout]].

## Shared mobile Sidebar

The phone drawer renders the canonical Sidebar in a 90vw left Sheet instead of maintaining a second navigation catalogue. It keeps desktop state separate, closes synchronously on navigation, provides safe areas and 44px targets, and omits New chat and Dashboard because the four-slot bottom bar already exposes them.

An inset direction-locked Pointer Events gesture avoids occupying the physical system-back edge; buttons remain the accessible controls and vertical scroll, pinch zoom and reduced motion remain supported. Real-device Safari and Android acceptance remains useful. See an internal note.
