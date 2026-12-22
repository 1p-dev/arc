---
date: 2026-11-15
kind: decision
tags: [ui, admin, admin-search, search-admin, section-hub, admin-overview, cmdk, combobox, fuzzy-match, nav-tree, keywords, ctrl-k]
topic: The Admin search at the top of the Overview and every hub
---

# Admin search on the Overview and the hubs (2026-11-15)

Frank: "a search in the top of all summary admin pages that searches the menu items and their descriptions (quick access to any setting etc)", then "just a simple wildcard search / fuzzy etc" and "this is user search - it should find what they're looking for simply - they just type account or machine and it finds fuzzy matches" (so no wildcard syntax: plain words, forgiving).

## What it is

- `ui/src/pages/admin/hub/AdminMenuSearch.tsx`, mounted at the top of `AdminOverview.tsx` and `AdminSectionHub.tsx`. It wraps the page body: while a query is typed the body is hidden (a `hidden`/`contents` wrapper, not unmounted, so the tiles' live hints are not asked again) and the results show in its place, in the hub list's look, each with its section ("Admin" for the Overview and the hubs) and its line.
- Matching is `ui/src/lib/admin-search.ts`, which was an orphan: the old header box's menu search, no longer drawn since the top bar went, kept alive only by tests. It now takes the gated tree (`useAdminNavTree`), not gates, so it can never disagree with the menu. Tiers: the name as typed, its start, inside it, every query word in the name, then section and `keywords`, then the line (`description`, or a section's `summary`); menu order within a tier.
- Forgiveness reuses `lib/fuzzy-match.ts` (the Agents, Skills and Activity filter): partial words, plurals (its stemmer), any word order. Typos are forgiven only when nothing matches as typed (`fuzzyMatch(..., { typos: false })` first): with typos always on, "api" pulled in every AI Providers page through "ai". The edit distance now counts two swapped letters as one typo (optimal string alignment), so "vioce" finds Voice.
- `NavNode.keywords` (nav-tree.ts), optional and never shown: the words people type that a page's name and line lack ("machine" on Installation, Resources and Runtime; "account" on User, MCP and Messaging). Add a word there, never in a second list.
- Keyboard: cmdk's combobox (`shouldFilter={false}`, our own order), so arrows, Home/End, Enter and click come from cmdk; Escape clearing is ours (it stops propagation only when it cleared something). Ctrl K reaches it through the shell's existing `data-shell-search-target`; nothing focuses it on arrival. "/" is no shortcut anywhere in the app, so none was added.
- `ShellSearchField` was split: `ShellSearchFrame` (the pill: label, touch layer, glyph) plus `SHELL_SEARCH_INPUT_CLASS`, so a search whose input is someone else's (cmdk's) wears the same pill.

## Gotchas

- **cmdk's `vimBindings` default is true**: its root reads Ctrl K, N, P and J as arrow keys and calls `preventDefault`, and `useShellSearch` skips a prevented event, so Ctrl K inside the field moved the selection instead of selecting the query. Pass `vimBindings={false}` on any cmdk root that sits on a Ctrl K target.
- **cmdk hard-codes `aria-expanded="true"`** on its input after the props spread, so it cannot be overridden; the list is kept mounted (hidden) so `aria-controls` always resolves.
- **A heading inside `role="listbox"`** is invalid; the Results heading and the status live outside `CommandList`.
- **Tailwind `contents` beats the `[hidden]` attribute** (preflight's `[hidden]` sits in `:where()`), so a hidden wrapper toggles the `hidden` class, not the attribute.
- **Punctuation alone** (`-`, `/`) tokenises to nothing and `fuzzyMatch` returns true for no tokens; `searchAdminPages` returns nothing unless the query has a letter or digit.
- **The hubs share one component across their routes** (same element type at the same place in `Routes`), so the query resets at render time on a pathname change.

## Not done

Tabs inside a page (the MCP page's five, Agent Models' Routing and Simulate) are not results: the tree does not name them and each page keeps its own tab list, so it needs a mechanism (for example an optional `tabs` on a node fed from each page's tab table).

## Checking it

`ui/src/test/admin-search.test.ts` (what it holds, the gates, "account", "machine", "key", "voice", "memory", plurals, partial words, word order, typos, punctuation, the order), `admin-menu-search.test.tsx` (both pages, Ctrl K from outside and inside, no caret on arrival, results, arrows and Enter, click, Escape, no match, Advanced), `fuzzy-match.test.ts`. Shots: `gallery-admin-hubs.shoot.mjs` states `overview-search`, `hub-search`, `hub-search-none` (`SHOT_ONLY=search`), kept locally in `.local/arc-build/shots/admin-search/`.
