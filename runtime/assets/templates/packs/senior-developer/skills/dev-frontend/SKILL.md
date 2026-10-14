---
name: dev-frontend
parent: dev-core
description: "Frontend reality for 2025/26 — kill needless effects/renders, fix INP/CLS at the source, split server vs client state, ship a11y that actually works."
metadata: {"player-one": {"emoji": "⚛️", "always": false}}
disable-model-invocation: true
---

# Frontend

## Effects are the smell, not the tool

Most `useEffect` you see is wrong. Before writing one, exhaust these:
- **Derived state**: compute during render (`const full = a + b`). Never `setState` in an effect from props/state — that double-renders and desyncs.
- **Reset on prop change**: use `<Comp key={id}>`, not an effect that clears state.
- **Adjust state when a prop changes**: set state *during render* with a `prevX` guard (`if (x !== prevX) { setPrevX(x); setSel(null) }`) — React retries before painting. Better: derive instead of store.
- **User action → request/notify**: put it in the event handler, not an effect keyed on a flag. Effects fire on *display*, not on *intent* — that's the source of spurious toasts and double-POSTs.
- **Effect chains** (effect sets state that triggers another effect): collapse into one event handler.
Effects that legitimately stay: subscribing to external stores (prefer `useSyncExternalStore`), analytics-on-mount, imperative DOM sync. For fetches in an effect, use an `ignore` flag in cleanup or out-of-order responses clobber fresh data.

## Rendering: stop hand-memoizing, target the real cost

React Compiler shipped 1.0 (Oct 2025) and auto-memoizes — drop defensive `useMemo`/`useCallback`. Keep them only as escape hatches: stabilizing identity for effect deps, or interop with libs that compare by reference (virtualization, map layers). For lists/filters that recompute on unrelated keystrokes, wrap the *input* in `useDeferredValue` and the heavy compute in `useMemo(…, [deferredValue])` so typing stays responsive.

## INP/LCP/CLS — fix the cause, not the score

INP is the most-failed vital (~43% of sites miss 200ms). Any task >50ms blocks input.
- **INP**: shorten event callbacks; `await scheduler.yield()` to break long tasks while keeping queue position (superior to `setTimeout(0)`). Defer third-party scripts — they're usually the killer. `content-visibility: auto` to skip off-screen layout.
- **LCP**: the LCP image must be in initial HTML (real `src`, not `data-src`/JS-injected), with `fetchpriority="high"` and **never** `loading="lazy"`. Client-side delay, not TTFB, is usually >50% of LCP now.
- **CLS**: always set `width`/`height` or `aspect-ratio` on media; reserve space with `min-height`. Animate only `transform`/`opacity` (compositor) — animating `margin`/`top`/`width` forces layout and tanks CLS. Keep `bfcache` eligible: no `unload` listeners, no `Cache-Control: no-store`.

## State: server state is not client state

Let a query lib (TanStack Query) own server data — caching, staleness, dedup, background refetch. That removes ~80% of "global state." For genuinely-client state: prefer local/colocated; lift only as far as needed. Context re-renders **every** consumer on any value change and can't select — for that, move state down, pass JSX via `children` (composition) so siblings don't re-render, or split one context into stable vs volatile providers. Reach for Zustand/Jotai (selector subscriptions, re-render only on the slice that changed) over Context for hot, frequently-updated global state.

## Accessibility that survives a real screen reader

- Modal: `aria-modal="true"` does **nothing** on its own. You must move focus in, trap it, `Esc` to close, **return focus to the trigger**, and make the rest of the page `inert` (one attribute — replaces hand-managing `aria-hidden`/`tabindex`).
- Use the native `<dialog>` element and real `<button>`s. A `<div role="button">` needs manual `tabindex`, `Enter`/`Space`, and focus styles — you'll miss one.
- `aria-live` regions must exist in the DOM *before* you write to them, or the announcement is dropped.

## Modern CSS defaults (Baseline 2025, no polyfills)

Components should adapt to their container, not the viewport: `@container` size queries over media queries for reusable components. `:has()` for parent/stateful styling. `subgrid` to keep nested children aligned to the parent track. `dvh`/`svh` (not `vh`) for mobile full-height — `vh` ignores the collapsing URL bar. Tokens as CSS custom properties so theming overrides via the cascade.

Go deeper: react.dev "You Might Not Need an Effect"; web.dev "The most effective ways to improve Core Web Vitals" (top-cwv).
