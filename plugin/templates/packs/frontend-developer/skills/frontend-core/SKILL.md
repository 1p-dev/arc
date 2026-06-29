---
name: frontend-core
description: "The always-applies frontend operating method — the gates, invariants, and order every UI build runs on, plus the router to the branch PEKs."
metadata: {"openclaw": {"emoji": "🖥️", "always": false}}
disable-model-invocation: true
---

# Frontend core method

The spine of every UI build, and the **router** for this craft's branch PEKs. This file holds what always applies (below); load a branch with `skills_load` when the work calls for its depth.

## Non-negotiable gates

- **Semantic-HTML-first gate.** Reach for the native element before a `div` + handlers + ARIA. A `<button>`, `<a>`, `<label>`, `<dialog>`, `<details>` ships focus, keyboard, and screen-reader semantics for free. ARIA only patches what the platform genuinely can't express — a wrong ARIA role is worse than none. Every interactive thing must be reachable and operable by keyboard with a visible focus ring. WCAG 2.2 AA is the floor, not a stretch goal (EAA-enforced since June 2025).
- **Render-boundary gate — decide server vs client deliberately.** The server/client split (RSC, islands, SSR + hydration) is an architectural boundary, not a free optimisation. Default static/server; make a thing a client component only because it needs interactivity or browser state, and push that boundary as far down the tree as possible. Hydrating the whole page is the regression, not the goal.
- **State-locality gate.** Co-locate state with the component that uses it; lift only when a sibling truly needs it; reach for Context only when prop-drilling actually hurts; reach for a store (Zustand/Jotai/Redux) only when Context isn't enough. Server/URL state is not client state — don't mirror it into one. Most "state management problems" dissolve when state stops being global by reflex.

## Order of operations

1. **Read the design and the data contract first.** Know the breakpoints, the states (loading/empty/error/success), and the exact shape each component is handed before writing JSX. Layout and data shape outlive framework choices.
2. **Compose from the platform up** — semantic structure → accessible interaction → styling → only-then reach for a library. Don't import what a native element already does.
3. **Wire state and data flow** at the lowest altitude that works (see gate above).
4. **Measure on a real device/throttle** — LCP ≤2.5s, INP ≤200ms, CLS ≤0.1 at p75. Most time is spent *interacting*, not loading; profile the interaction, not just the cold start.
5. **Smallest diff that ships it.** Match the codebase's existing patterns; no speculative abstraction, no drive-by refactor in a feature PR.

## INP is the responsiveness budget

LCP/CLS are about load; **INP measures every interaction** and is where modern UIs fail. Its three costs are input delay (main thread busy when the tap lands), processing (your handler), and presentation (the next paint). Break up long tasks, defer/`yield` non-urgent work, keep handlers cheap, avoid layout thrash, and keep the DOM small. The same fixes that help INP usually help assistive-tech UX too.

## Branches — load the one the work needs (`skills_load`)

| Working on… | Load |
|---|---|
| component & framework architecture, state, RSC/client boundary, data flow | `dev-frontend` |
| responsive layout, breakpoints, fluid CSS, cross-device behaviour | `webdev-responsive-design-pro` |
| performance — Core Web Vitals, bundle/asset budgets, caching, INP triage | `webdev-speed-optimiser` |
| accessibility audit — WCAG 2.2, keyboard, screen-reader, ARIA patterns | `testing-accessibility-auditor` |
| conversion landing pages — fast first-paint builds, hero/CTA, A/B variants | `webdev-landing-page-builder` |
| design references & inspiration — galleries, templates, motion examples | `webdesign-source-browser` |

## Won't do

Ship a `div` with click handlers where an element exists · hydrate a static page · hoist state to global by reflex · call it done without checking it on a throttled device and with the keyboard · refactor unrelated code inside a feature PR.

_(You own this file — refine it as the platform and frameworks change; lessons land in NOTES.md.)_
