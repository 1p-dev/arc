---
name: webdev-speed-optimiser
parent: frontend-core
description: Diagnose Core Web Vitals by subpart, set enforceable asset budgets, and triage INP with field-attributed evidence rather than Lighthouse guesses.
metadata: {"player-one": {"emoji": "⚡", "always": false}}
disable-model-invocation: true
---

# webdev-speed-optimiser

Lighthouse is lab data on a fast machine — it predicts almost nothing about the 75th-percentile field score Google ranks on. Optimise against CrUX/RUM field data; use Lighthouse only to reproduce a specific known regression. A page can score 95 in Lighthouse and still fail CWV in the field.

## Diagnose by subpart, not by metric

Never "optimise LCP" wholesale — break it into its four parts and fix the dominant one. Healthy split: TTFB ~40%, **resource load delay <10%**, load duration ~40%, **render delay <10%**. The two delay buckets should be near zero; if either is large you have a discovery/priority or render-blocking problem, not a "slow image."
- `loading="lazy"` on the LCP image *guarantees* load delay — never lazy-load it. Add `fetchpriority="high"` instead (on only 1–2 images, or the signal degrades).
- Preload doesn't help if the image is only discoverable from CSS/JS — the preload scanner never sees it. Use preload + `fetchpriority="high"` together, or make it a real `<img>` in the initial HTML.
- Optimising the wrong subpart just shifts saved time to another subpart and LCP doesn't budge — the #1 reason effort produces no movement.

## INP triage with real attribution

INP = input delay + processing duration + presentation delay, at p98 of *all* interactions in the session (not just the first). Don't guess from a Lighthouse trace — attribute it.
- Collect **Long Animation Frames** in RUM: `PerformanceObserver({type:'long-animation-frame'})`. Each entry's `scripts[]` gives `sourceURL`, `sourceFunctionName`, `invoker`, and `blockingDuration` — naming the exact function blocking the frame. LoAF supersedes Long Tasks: it captures the whole frame (many sub-50ms tasks that collectively block) plus the render.
- Yield **after** painting the visual response, not before: do the UI update, then `requestAnimationFrame(() => setTimeout(backgroundWork))` so non-critical work doesn't block the next frame.
- Prefer `scheduler.yield()` over `setTimeout(0)` — its continuation jumps to the *front* of the queue, so your code resumes before other scripts cut in line (Chrome/Firefox; not Baseline, no Safari — feature-detect).
- Presentation-delay killers: oversized DOM (cost is non-linear, not just node count) and client-rendered HTML (you pay JS cost *and* the parser won't yield mid-build, unlike streamed server HTML). `content-visibility:auto` skips offscreen render work.

## Budgets that hold the line

Parse/compile is the real cost, not download: ~1ms main-thread per KB of JS on a mid-tier phone (200KB ≈ 200ms blocked). Budget per third party, not in aggregate: analytics ≤30KB/30ms, ads ≤100KB/100ms, chat widget ≤50KB/50ms. Third parties are typically 30–50% of page JS and 200–1000ms of blocking. Enforce in CI (size-limit / bundlesize) — a budget not wired to a failing build is a wish.

## Caching wins everyone forgets

- **bfcache** = instant back/forward, zero network. A single `unload` listener disqualifies the whole page (use `pagehide`); so did `Cache-Control: no-store` historically (Chrome now relaxes this when safe). Audit via `PerformanceNavigationTiming.notRestoredReasons`.
- **Speculation Rules** prerender the next likely page into a hidden tab → LCP near zero (~50ms) on click. Use `eagerness:"moderate"` (fires on 200ms hover) to avoid prerendering every link. Real case studies: LCP −17.9% to −43%.

Go deeper: web.dev "Optimize INP" and "Optimize LCP" (the canonical subpart breakdowns); Chrome for Developers "Long Animation Frames API" (the attribution workflow).
