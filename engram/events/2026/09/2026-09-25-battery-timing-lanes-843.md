> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The two battery timing lanes that went red (#843)

2026-09-25, lane {e2e}, branch `lane/e2e-timing-843`. Both lanes were diagnosed from CI only (no e2e run on the dev box), with in-process CPU profiles and traces added to the tests on the lane branch.

## runtime-turn-path: a product regression, the skill-list cache invalidated on the turn path

Symptom: `turn-path-scan-budget.e2e.test.ts` failed its ratio clause (turn's worst gap x3 must be under the control's block), for example 204 against 99. The history of the lane's own report lines across 60 battery runs shows the turn's synchronous prefix at 23 to 36 ms on every run up to 20f878db (2026-09-18), then 89 to 128 ms from acd4c15e (2026-09-22) on. It kept passing for a few days only because the control happened to be slow on those runs (430 to 590 ms); when the control came back to 99 to 195 ms the ratio failed.

Cause, from a 500 us in-process profile of the measured turn: the worst gap (136 ms) was `resolveSkills` -> `resolveEmbeddedRunSkillEntries` -> `loadWorkspaceSkillEntries` -> `loadSkillsUncached`, re-walking the bundled skills root (171 skills: realpath, stat, read and YAML-parse each) synchronously. A trace of `bumpSkillsInvalidationEpoch` showed why the shared list cache missed: four bumps during the warm-up turn, AFTER its skill load, from `buildSkillSections` -> `resolveSkillVisibility` -> `resolveWorkspaceSkillBody` -> `catalogWorkspaceSkillFileByDir` -> `workspaceSource`:

1. the skill catalog's lazy first build (`loadSnapshotAndValidate`, no snapshot on disk, so every source rescanned), and
2. the catalog registering the agent's workspace on first sight (`refreshSource`: an absent root's signature is `md5("absent")`, never `""`, so first sight is always a change).

Both went through wiring's `onChange`, which bumped the epoch and the global snapshot version for ANY source. Before b1ea81599 (#751, 2026-09-20) the bundled root did not resolve at all (the resolver had no `<package root>/assets/skills` rung), so the re-walk after a bump was nearly free; once #751 made the bundled root resolve, every bump cost a 171-skill walk on the next turn of every agent. On a tenant the same applies to the managed root, and a first-seen workspace (an agent or project workspace outside the boot's registration, or any workspace skill change the five-minute sweep finds) invalidated every agent's shared lists.

Fix:

- `SkillCatalog`'s `onChange` now receives the sources that changed, and wiring's `invalidateForCatalogChange` scopes a change confined to workspace sources to those workspaces (`bumpSkillsSnapshotVersion({ workspaceDir, scope: "workspace-local" })`), the rule `refresh.ts` already applied to a watcher event under `<ws>/skills`. Only non-`shareable` loads read a workspace's own `skills/`. Any shared source still bumps both counters. Test: `catalog/wiring.invalidation-scope.test.ts`, red on the old invalidation (epoch 2 -> 4 on first sight of a workspace), with a control that a managed-root change still bumps.
- The test builds the skill catalog before its warm-up turn (`ensureSkillCatalog()`), as the gateway does at boot (`server.impl.ts`: "the catalog's cold build cost never lands inside a user turn"). Without a gateway the build happened lazily inside the warm-up and its one-off bump landed on the measured turn.

Result on CI: syncPrefix 31 ms, control 153 ms, margin 4.9x (run 36115423910, with the diagnostics still in), and 37 ms against 195 ms, 5.3x, on the final branch (run 36117034935, f08f5162d): back to the 2026-09-17 level.

## runtime-concurrency: a harness artefact, the plugin registry torn out between cases

Symptom: "four turns queued on one session lane drain without summing into one block" saw one block of 29 to 30 s at 107 to 111% CPU, naming no lane or section; every probe in the window over 3000 ms. The other three cases pass.

Cause, from a 2 ms profile of the case: 27.5 s under `registerCandidates`, reached from the held turn's `run.ts` -> `ensureRuntimePluginsLoadedForAgent` -> `ensureRuntimePluginsLoaded` -> `loadPlayerOnePlugins` (scope `*`, activate): jiti transpiling and evaluating all 80 plugins from TypeScript, 17.4 s of it `extensions/device-pair/api.ts` -> `plugin-sdk/sandbox` -> `agents/sandbox` -> `browser/*`; 9 s in jiti's `tryStatSync`. `ensureRuntimePluginsLoaded` only loads when the active registry key is null. A setter trap on the registry state's `key` showed who nulled it: `runtime/test/setup.ts:423`, the global `afterEach` that reinstalls the stub registry after any test that changed it. The file boots ONE gateway in `beforeAll` for four cases, so after the first case the live gateway lost its registry, and the queued case's first turn reloaded every plugin. Nothing outside a test clears the key, so no tenant can reach this.

Why it only started now: the reset is as old as the lane. A `loadPlayerOnePlugins` trace shows the warm-up turn now makes two scoped provider snapshot loads (scope 1: 17 s and 41 s of jiti in the warm-up, outside every window), where before #824 (b4449f2ab "the models.json build loads only the provider plugins it can use", 37531fab7 "the catalogue hooks ask only the plugins that can carry them") the warm-up loaded all 34 provider plugins, which left the modules compiled for the later reload. Bisect on main with the concurrency lane only (dispatched with `lanes=runtime-concurrency`, `boot_matrix=no`): 44d6f2476 green, queued case worst probe 4 ms (run 36115871674); b4449f2ab red, but in the BURST case, one 13.8 s block at 108% CPU, with the queued case clean (run 36116595610): the models.json build was scoped and the still-unscoped catalogue suppression hook became the first full provider load, after the warm-up; 37531fab7 red in the queued case, 22 s (run 36116188000), once that hook was scoped too and the reload was the only full load left. The earlier green history ends at ac0af52b (run 35935206788).

Fix: the test captures the booted registry and key after the boot and restores them in a `beforeEach` (a file `afterEach` would run before the setup's and be undone: vitest's `sequence.hooks` default is `stack`). The lane's cases now measure the queue, not a plugin reload. Result on CI (run 36117034935, f08f5162d): all four cases green, the queued case `blocks: []` with a worst probe of 7 ms, the burst case's worst probe 226 ms.

## Instruments that worked (reusable)

- An in-process CPU profile inside a vitest e2e case: `node:inspector` `Session`, `Profiler.enable` / `setSamplingInterval` / `start` before, `Profiler.stop` after, summarised with `summariseSampleWindow` from `infra/boot-cpu-profiler.ts` (self time by nearest application frame, "owners" by repository frames on the stack, "other" for GC and internals). Written with `fs.writeSync(1, ...)`, since vitest prints console output only for failing files. The raw `.cpuprofile` written into `$TEST_ALL_OUT` comes back in the `battery-log-<lane>` artifact.
- To slice one gap: record `Date.now()` at the probe tick that saw it and at `Profiler.stop`, and pass `(stop - tickEnd) * 1000` as the window's offset from the profile end, as `describeRecordedBlock` does.
- Who changed a global: `Object.defineProperty` a getter/setter on the `globalThis[Symbol.for(...)]` state object and record `new Error().stack` on each set. A `vi.mock` that spreads the original and wraps one export traces callers of a module function across the whole gateway graph.
- The lane history: download `battery-log-runtime-turn-path` from every run that carried the lane and grep the `[turn-path]` report lines. `gh api repos/<repo>/actions/runs/<id>/jobs` names the lanes a run carried, and the job log's `test-all: <sha>` line names the sha it tested (a dispatch's `headSha` is the workflow's ref, not the tested sha).

## Follow-ups not done here

- From source, a single scoped provider snapshot load in the warm-up costs 17 to 41 s of jiti on a hosted runner: the plugin-SDK aliases lead jiti into the runtime's own `src` graph (the #832 fix covers compiled targets only). It sits outside every measured window, so no lane fails on it, but any dev instance run from source pays it on its first turns.
- A project-source catalog change still bumps the shared epoch globally, though project libraries are loaded fresh (not `shareable`). Same class as the workspace case; left global because there is no per-project snapshot version.
- The bundled root (`assets/skills`, 171 skills) and the managed root (the same skills, synced) are both walked, and the managed copy wins every name. Walking the bundled root when the managed root holds the same tree is duplicate work on every cache miss.

## Curation follow-up

Obvious related nodes: `engram/concepts/workflows/gateway-readiness-and-event-loop-safety.md` (the catalog as a loop hazard; the plugin reload), an internal note (the skill-list cache and its epoch), `engram/events/2026/09/2026-09-06-battery-concurrency-readiness.md` (the lane's design), `dev-skills/testing-isolation/SKILL.md` (updated in this lane with the shared-gateway and no-gateway traps and the profiling recipe).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.

## Current retrieval

- an internal note
- an internal note
