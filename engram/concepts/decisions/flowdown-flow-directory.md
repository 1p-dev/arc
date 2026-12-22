---
created: 2026-04-11
updated: 2026-04-11
---

# Flowdown flow directory: `flows/`, enforced by the engine resolver

## Decision

Flowdown files live in `<workspace>/flows/`. The engine's resolver (`flowdown/lib/resolver.ts`) indexes only this directory. All tooling -- the skill, the UI, and the engine -- must agree on this path.

## What went wrong before

`plugin/skills/flowdown/SKILL.md` said `flowdown/` in 5 places. This was an early-prototype habit that was never corrected against the spec. The engine always used `flows/`. As a result, the LLM wrote flows to `flowdown/`, the visualiser could show them, but the engine refused to run them -- they never agreed on location.

Separately, `FlowdownPane.handleRunFlow` was a stub that built sub-flow paths by string-appending `${dir}/${flowName}.flow.md` instead of calling the resolver. A comment said "Later, a flow management layer will provide a real resolver" -- the layer existed (`flowdown/lib/resolver.ts`) but the UI was never wired to it.

## Fix (2026-04-11, commit ae7c883)

**Skill rewrite:** `plugin/skills/flowdown/SKILL.md` now says `flows/` in all 5 places, with an explicit IMPORTANT callout that the execution engine's flow registry only looks there. Spec reference bumped from v1.2 to v1.6.

**Gateway methods added to `plugin/index.ts`:**
- `flowdown.resolveFlow({ workspaceId, name })` -- wraps `resolveFlow()` from `flowdown/lib/resolver.ts`; returns `{ path, name, filename, modifiedAt, workspaceId, absolutePath }` where `path` is workspace-relative. Uses `workspaceGet()` to resolve `workspaceId -> localPath`.
- `flowdown.invalidateFlowIndex({ workspaceId })` -- drops the registry cache for a workspace (useful after writing a new flow if the UI wants to refresh before the 60s TTL).

**UI rewrite:** `FlowdownPane.handleRunFlow` now calls `gateway.request("flowdown.resolveFlow", { workspaceId, name })`. On failure shows a toast. Resolves by the flow's `# Flow:` header (spec-correct) instead of filename guesswork. Works for sub-directories.

## Rule

> The visualiser must call `flowdown.resolveFlow` -- never guess paths. The resolver is the single source of truth for where flows live.

The resolver caches per-workspace with a 60s TTL. `flowdown.invalidateFlowIndex` is available but not yet called from the UI's file-write path (not urgent -- 60s TTL is fine for most flows).

## Related

- [Flowdown project](../projects/flowdown.md)
- [Flowdown engine architecture v1](flowdown-engine-architecture-v1.md)
