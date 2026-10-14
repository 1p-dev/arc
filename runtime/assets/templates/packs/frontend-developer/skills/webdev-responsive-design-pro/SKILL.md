---
name: webdev-responsive-design-pro
parent: frontend-core
description: "Container-query-era responsive CSS: where fluid sizing silently breaks zoom a11y, the auto-fit overflow trap, and viewport/pointer units that actually behave on real devices."
metadata: {"player-one": {"emoji": "📱", "always": false}}
disable-model-invocation: true
---

# Responsive layout — the non-obvious

frontend-core owns the floor (WCAG AA, INP, keyboard, real-device check). This is the layout-specific craft that bites in production.

## Fluid type has a hard a11y ceiling

`clamp()` driven by `vw`/`vi` units **fails WCAG 1.4.4** because viewport units don't grow under browser zoom — only the `rem` part does. At 200% zoom a `vw`-anchored heading may never reach 200% of its rendered size. The rule that keeps you safe: **max font-size ≤ 2.5× the min** (e.g. min 16px → max ≤ 40px). Above that ratio, fix it by *raising the min viewport* or *lowering the max viewport* of the scale, not by adding `!important` overrides. Utopia's calculator now flags the failing viewport range; trust it over eyeballing. Large display headings are the usual offenders.

## auto-fit/minmax overflows below its own minimum

`repeat(auto-fit, minmax(300px, 1fr))` **overflows the container** whenever the container is narrower than 300px (phones, sidebars, split-screen) — tracks can't shrink past their min, so they punch out horizontally. Always write `minmax(min(300px, 100%), 1fr)`. Also set `min-width: 0` on grid/flex children: the default `min-width: auto` lets long words, `<pre>`, and images blow out the track. These two are the most common "why is there a horizontal scrollbar" causes.

## Viewport height: `100vh` is wrong on mobile

`100vh` includes the mobile address bar even when it overlays, so full-height sections get clipped. Default to **`svh`** (smallest, content always visible on load). Use `lvh` for deliberately immersive fills, and `dvh` only when you genuinely want resize-on-scroll — `dvh` causes reflow/jank as chrome shows/hides, so it's the exception, not the default. Ship `100vh` first as a fallback, then the `svh` line.

## Pointer/hover, not screen width

Gate hover affordances on capability, not size: `@media (hover: hover)` for hover states, `@media (any-pointer: coarse)` to enlarge hit areas. Gotcha: `hover`/`pointer` report only the **primary** input — a touchscreen laptop reads as `fine`/`hover`. Use the `any-*` variants when you need "does *any* attached device touch?" A touch target sized off screen width misses big phones and hybrids; size off pointer instead.

## Container vs media — the actual split

Media queries = **macro** (page shell: nav collapse, sidebar drop, column count of the layout). Container queries = **micro** (a card/widget that must adapt wherever it's dropped — main column vs aside). Gotchas: a query container can't style *itself* (need a wrapper), and it needs a resolved size from its parent or it collapses. Use `cqi`/`cqb` over `cqw`/`cqh` so it survives vertical writing modes. Don't reach for container queries on viewport-tied chrome (header/footer) — that's media-query territory.

## Reflexes worth keeping

- Reserve image/embed space with `aspect-ratio` to kill CLS before load.
- Fluid `gap`/padding via `clamp(1rem, 2vw, 1.5rem)` beats stair-stepping spacing at breakpoints.
- Breakpoints follow *content* (where the line breaks ugly), not device catalogs; one `max-width` cap for ultra-wide is usually enough.

Go deeper: Ahmad Shadeed, "The Guide To Responsive Design" (ishadeed.com/article/responsive-design); Smashing Magazine, "Addressing Accessibility Concerns With Using Fluid Type" (the 2.5× rule).
