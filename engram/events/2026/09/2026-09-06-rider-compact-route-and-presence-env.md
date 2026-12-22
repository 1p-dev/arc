# Sidekick: the compact presentation route, presence env, and framing (2026-09-06)

Player One-side items 2 and 3 of an internal plan, plus the scoped CSP change an internal plan asked for. Built in this repository; nothing deployed.

## The compact presentation is a query flag, not a second entry

`?presentation=compact` on the existing chat routes (`/chat/<agentId>`, `/chat/<sessionPath>`), decided once for both Sidekick surfaces. A separate entry route would have forked the chat's deep links, which the sidebar, the agents and the desktop shortcuts all write; the flag leaves `chat-routes.ts` as the only place that builds a chat URL.

- `ui/src/lib/presentation.ts` owns the rule and the parsing: the flag, the `surface` id (only `sidekick-desktop` or `sidekick-browser` are honoured, so a URL cannot register the window as the site-assist panel or a channel), and the seven environment identifiers, each trimmed and capped at 64 characters.
- `ui/src/components/CompactLayout.tsx` is the shell: no topbar, no sidebar, no bottom bar, no admin rail, keeping the sidebar-collapse context and the `--mobile-fab-bottom` variable the chat's floating controls need. `Layout` chooses between it and the full shell by rendering a different component, so every hook in the app shell stays unconditional and none of its polling runs in a Sidekick window.
- `AgentRuntimeProvider` replaces only the DEFAULT `webchat` presence surface with the window's own. A panel that named its surface (site-assist, forge) keeps it: that is a viewer inside the window, not the window.
- The flag applies to `/chat...` paths only, and deliberately NOT to `/`, even though `/` is a chat route: the gateway matches the same narrow prefix when it decides the response's `frame-ancestors`, and the two must agree exactly.

## surface.presence now takes env and meta

Both optional, both identifiers, both static for the life of the attachment, both capped at 64 characters per value (`runtime/src/sessions/surface-presence.ts`):

- `env`: allowlisted `os, osVersion, device, app, appVersion, browser, browserVersion`; unknown keys dropped. Rendered as ONE extra line under the surface fragment through the `extraLines` slot voice already uses: `[Sidekick desktop 1.2.0 on Windows 11, dev-pc]`, `[Sidekick extension 0.4 in Chrome 140 on Windows 11]`. A version with no name beside it is dropped; the device is appended after a comma.
- `meta`: the one value a descriptor folds into its own label. `sidekick-desktop (native chat window on dev-pc)`, `sidekick-browser (Sidekick extension, attached to https://...)`. With no `meta` the device from `env` fills the slot, which is what the companion's window relies on; the extension sends the attached page's origin explicitly.

Descriptors `sidekick-desktop` and `sidekick-browser` added, both entry-worthy (one window or one panel is a long-lived viewer, unlike the site-assist remount storm), and the never-called `sidekick` id removed. `RPC_ATTACHABLE_SURFACES` is now `webchat, site-assist, sidekick-desktop, sidekick-browser, forge`.

Why the env line is cheap: it changes only on transitions, so it costs one prompt-prefix rebuild per attach rather than per-turn churn. That is the same trade voice makes.

## Framing is opened for one route only

`ui.frameAncestors` (string array, default empty) applies ONLY to a compact presentation response; every other Control UI response keeps `frame-ancestors 'none'`. Where the list is in play the response also stops sending `X-Frame-Options: DENY`, which has no origin-list form and would only contradict the policy. Values carrying whitespace, `;` or `,` are dropped rather than escaped: one such value would end the directive and start another, and no real origin contains them.

The gateway needs its own copy of the compact-route rule (`isCompactPresentationRequest` in `runtime/src/gateway/control-ui-routing.ts`) because the header has to be right before any JavaScript runs. It is one contract split by the wire, noted in both files.

## Tests

- `runtime/src/sessions/surface-presence.test.ts`: both Sidekick descriptors and their meta labels, the transition entries carrying the meta, the two worked env examples, dropped unknown keys, the cap, non-object env, and the line rendered under the fragment.
- `platform-tests/unit/platform-surface-rpc.test.ts`: the RPC end of the same, including an explicit `meta` beating the device and the env surviving the refresh heartbeat.
- `runtime/src/gateway/control-ui-routing.test.ts`, `control-ui-csp.test.ts`, `control-ui.http.test.ts`: which requests are compact, the directive, the dropped values, and that a configured origin never leaks onto another route.
- `ui/src/lib/presentation.test.ts`, `ui/src/test/compact-presentation-layout.test.tsx`, `ui/src/test/surface-presence-env.test.tsx`.

## Open

The companion's URL shape is settled (`https://<instance>/chat/<agentId>?presentation=compact&surface=sidekick-desktop&os=..&osVersion=..&device=..&app=..&appVersion=..`), but nothing has run in a real WebView2 yet: uploads, downloads, the native file picker, audio permission and `target="_blank"` all need the stage 1 chat-window check on Windows.
