---
name: dev-frontend
parent: frontend-core
description: "RSC/client boundary mechanics, server-tree data flow, and the state architecture that survives a real app — the non-obvious failure modes."
metadata: {"player-one": {"emoji": "⚛️", "always": false}}
disable-model-invocation: true
---

# Component & framework architecture, state, data flow

frontend-core owns the *gates* (default server, push the boundary down, co-locate state). This branch is the mechanics those gates hide — where the boundary actually lives and how data moves across it.

## The boundary is on the module graph, not the render tree

`'use client'` marks an *entry point*: every module it imports (transitively) joins the client bundle, but a parent/child render relationship does **not** force the same environment. The lever this gives you: a client component can render a **server** component passed as `children`/props — the server tree renders to RSC payload first, the client shell wraps it, and the server half never enters the bundle. So an interactive shell (tabs, accordion, theme provider, a `<Context.Provider>`) stays a thin client wrapper around server-rendered content. Reach for this *before* moving a boundary up the tree — moving it up is what silently re-clients 80%+ of a page.

- Props crossing server→client must be serializable: no functions (except Server Action references), no class instances, no `Date`/`Map`/`Set` assumed round-trip-safe, no symbols. The throw often only fires on a specific data path in prod.
- `useState`/`useEffect`/`window`/`localStorage`/event handlers in a file with no `'use client'` is the real error behind most "RSC broke my app." Server components have no state and no browser globals.
- Enforce direction with the `server-only` / `client-only` poison packages (or `.server.`/`.client.` suffixes in TanStack Start). A `server-only` import that drifts into the client bundle fails the *build*, not prod — this is how you keep DB clients and secrets off the wire.

## Data flows down the server tree, and waterfalls hide in `await`

The default RSC waterfall: a parent `await`s data before rendering children, so independent sibling fetches serialize behind it even with no real dependency. Fixes, in order of preference:
- **Don't lift to await.** Start independent fetches in parallel (`Promise.all` in the parent) only when one component genuinely owns them all.
- **Preload + `cache()`.** Wrap the fetch in React's `cache()` (per-request memo across the whole render), then *call it without `await`* upstream to warm it; the component that needs it awaits the same cached promise. Kills the waterfall **without** prop-drilling or breaking composition. `fetch()` in Next already dedupes per render — use `cache()` for DB/ORM calls. Export an explicit `preloadX()` next to the consumer so the warm-up call doesn't get orphaned in a refactor.
- **Stream, don't block.** A slow fetch behind a narrow `<Suspense>` lets the shell paint now and the slow region stream in; one coarse boundary high up throws that away. Pass an unawaited promise into a client child and read it with `use()` to suspend at the leaf.

## State: server/URL state is not client state

Most "global state" is server cache wearing a costume. Server-fetched data, and anything in the URL, has a source of truth elsewhere — mirroring it into `useState`/a store creates two truths that drift. Keep reads in the server tree or a query cache (TanStack Query dedupes by key + revalidates); keep the URL as the store for filters/tabs/pagination. Only genuinely client-owned, ephemeral state (open/closed, draft input, optimistic entry) belongs in React state.

- **Context is dependency injection, not a state manager.** Every consumer re-renders on any value change — fine for theme/auth/locale (low frequency), a main-thread tax for grids/forms/cursor/real-time. For high-frequency shared state use a store built on `useSyncExternalStore` (Zustand/Jotai/Redux all are) so components subscribe to a *selector*, not the whole value. Default Zustand for module state; Jotai when state is a graph of interdependent atoms.
- **Mutations: Server Actions, not reads.** `useActionState` for form result + pending/error; `useOptimistic` for instant UI with automatic rollback (make the rollback *visible* — silent revert confuses users). After a mutation, `revalidatePath`/`revalidateTag` refreshes server data in the same response; from a route handler or non-action context that signal is lost — you need `router.refresh()`.

Go deeper: Kent C. Dodds, "The Big Server Waterfall Problem with RSCs" (epicreact.dev); React docs — the `'use client'` reference and `cache` reference on react.dev.
