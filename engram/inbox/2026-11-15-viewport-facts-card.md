# The Viewport card on Development Testing, and what it relies on about iOS

Built 2026-11-15 as phase 1 of the mobile shell (an internal plan, lane 1 of its build plan). Frank reads it on his iPhone to decide where the phone's frame takes its height and which status-bar style ships.

## What it is

- `ui/src/components/settings/ViewportFactsCard.tsx`, first on `/admin/development-testing`. The facts come from `ui/src/lib/viewport-facts.ts` (`readViewportFacts`) and are put in words by `ui/src/lib/viewport-facts-text.ts`, which the rows on screen and the Copy text share.
- The numbers are read with hidden fixed probes appended to `body`: `env(safe-area-inset-*)` as paddings read back through `getComputedStyle`, `100vh`, `svh`, `lvh` and `dvh` as heights (a unit the browser rejects reads as unknown), and a fixed `inset: 0` box. The probes are styled with `style.setProperty`, never a style attribute, so a strict CSP cannot block them. The shell's box is the outermost element under `#root` that holds `<main id="main-content">`; the bottom bar is found by its name, `nav[aria-label="Primary navigation"]`.
- Mark the edges portals a red outline of a fixed `inset: 0` box and dashed lines at the measured insets into `body`, above the status-bar strip, for a screenshot that shows where the page's box ends against the screen.
- The status-bar switch (`StatusBarStyleLook.tsx` over `ui/src/lib/status-bar-style.ts`) points the page's `apple-mobile-web-app-status-bar-style` tag at `default` or `black-translucent` while the card is on screen, and puts the served tag back on leaving.

## What it relies on, not yet seen on a phone

- **Safari reads the live document at Add to Home Screen.** Not proven for the status-bar tag. The app already relies on it for the touch icon (a client-made `data:` PNG) and `apple-mobile-web-app-title`, both set at run time by `ui/src/lib/generate-icon.ts`. If an icon added with `default` chosen still shows a white clock in the light theme, Safari read the served HTML instead, and the plan's own fallback applies: serve `default` from `ui/index.html` in a deploy window and add the icon again.
- **A Home Screen icon has its own storage.** The Development mode cookie (`aa-development-mode`) does not follow into a new icon, so the card's steps say to turn on Development in Admin, Runtime when Development Testing is missing from the menu. The route itself is not gated.

## Worth knowing for the frame (lane 2)

- WebKit bug 301994: in iOS 26.1 a Home Screen app's status bar stayed drawn, `env(safe-area-inset-top)` read 0, and `innerHeight`, `100dvh` and `clientHeight` read 812 on an 874 tall screen, a band drawn above the page and out of its reach. Reported fixed in 26.2, then reopened for the iOS 27 beta. The card's numbers on Frank's phone show whether his iOS has it.
- Lane 2's `safe-area-owners.test.ts` will find `safe-area-inset` in `ui/src/lib/viewport-facts.ts`. It is a measure, not layout, and belongs on that test's list of allowed readers.
- In Chromium with `Emulation.setSafeAreaInsetsOverride` the probes read the insets exactly (59 and 34 on a 430 by 932 window). The gallery `ui/dev-cards/gallery-viewport-facts.html` and its shooter check that.
