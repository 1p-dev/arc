---
date: 2026-06-29
topic: context_search now prints a memory-system provenance legend (names the systems behind results); and the decision to ship the whole memory-systems-2 in-place feature set WITHOUT relocation/migration — migration becomes a separate later update
---

# Memory provenance legend + ship-without-migration rollout

Follows an internal note. Two things this increment: a provenance legend in `context_search`, and the rollout decision.

## Provenance legend in context_search results

When `context_search` results include hits from a memory system's Fold project, `formatResults` now prepends a short legend naming each contributing system **once**, with audience (and summary when set), keyed to the `[fold:<slug>]` tags the result lines already carry:

```
Memory systems in these results:
  [fold:general] General Engram (internal)

[fold:general] 0.65 | engram/memory.md:1-71
  ...
```

So an agent knows the **source + trust level** of a recalled memory (the user's original "surface a short description of which memory space this came from"). `getMemorySystemProvenanceByFoldSlug()` ([context-sources.ts](../../../../plugin/src/context-sources.ts)) maps each system's `fold_project` slug → `{title, summary, audience}`; [context-search.ts](../../../../plugin/src/tools/context-search.ts) `formatResults` scans `allResults` for `fold:<slug>` providers and emits the legend. Title falls back to the slug when unset; summary is appended only when present. Best-effort (never throws). **Verified live on dev-host** (`engram` → `[fold:dev-host] engram (internal)`, `general-engram` → `[fold:general] General Engram (internal)`). Committed 659eda3d.

Detail: only **memory systems** appear (the map is built from `listMemorySystems()`), so an agent's own working-corpus Fold project (`fold:<agent>`) is correctly excluded — only registry-backed memory systems get a provenance line.

## Decision: ship the in-place system first; migration is a separate later update

**The entire memory-systems-2 feature set built so far operates on existing systems IN PLACE** — it reads registry rows + contract files (titles from README, the `s` flag from access.json, provenance from the registry, self-serve via `update_access`, the router skills). **Nothing moves a folder.** So the agreed rollout is:

1. Ship the in-place system (titles/summaries, per-agent search-context + `s`-flag consumption, self-serve `memory_system_search_access`, `memory-router` + nano wiring, the context_search cross-reference, the provenance legend, and the upcoming **zones** + **create-skill/template** updates — all in-place) to **a batch of instances**.
2. Verify it all behaves on real instances.
3. **THEN** do the **placement refactor** (shared `Memory-systems` workspace + agent `<ws>/memory`) **+ the agent-driven migration** as its **own separate update**, preserving Fold bindings (the `register`-RPC-nulls-the-UUID gotcha).

This is the plan's "Rollout: features decouple from physical migration" principle (an internal plan). New systems keep being created the current way (own `mem-*` workspace) until the migration update lands — no half-state. The placement+migration work is deferred, not dropped.

## Dev-loop note (already-documented conventions, reconfirmed this session)

- Plugin typecheck = **`runtime/node_modules/.bin/tsgo -p plugin/tsconfig.json`** (esbuild strips types; the build does not typecheck) — confirmed working on this machine. Don't use ad-hoc `ui` `tsc` + symlink. See [router-testing](../../../../dev-skills/router-testing/SKILL.md).
- Scoped commit on the shared tree = **`git commit --only -- <paths>`** ([git-discipline](../../../../dev-skills/git-discipline/SKILL.md)). The **remote-build deploy** (`deploy-remote.sh`) builds from `origin/<ref>`, so **push before deploying** (per the gitignored `.local/local-dev.md`).
