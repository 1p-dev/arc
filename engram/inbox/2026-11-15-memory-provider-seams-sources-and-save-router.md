# The two memory seams: context_search's sources and save_memory's router

The first phases of the memory provider design (an internal plan, Frank, 15 November 2026), built 2026-11-15 by the "seams" lane. Both are refactors; the second also changes the wording of `save_memory({})`'s answer, which the design's phase 3 decided.

## Seam 1: context_search's sources (`runtime/src/search/sources/`)

- `types.ts`: `SearchSource` (ref, provider, bucket, limitName, needs, dateFilter, own, billed, deadlineMs, gated, unavailable, search), `SourceKind`, `SearchCaller`, `SourceHit` (today's `UnifiedResult` plus the `bucket` the run stamps).
- `registry.ts`: `SOURCE_KINDS`, in fan-out order: instance-index (fts5), skills, tools, flows, triggers, templates, agents, memory, fold-project.
- `kinds/`: one file per kind, each calling the strand function that already existed in `context-search-providers.ts`. `memory.ts` serves the policy's Fold sources that are Memory Spaces (by `memoryProvenanceByFoldSlug`), `fold-project.ts` the rest; both build their sources with `fold-source.ts`.
- `policy.ts`: the source policy the fan-out always applied (own Spaces first, the pin, the limit of eight, unusable ids), moved verbatim, plus `chatSearchScope`, which the read action's helpers in `context-search-fanout.ts` share.
- `plan.ts`: asks every kind, keeps the policy's order among Fold sources (`inPolicyOrder`), and lists every source it leaves out with its reason in one loop.
- `run.ts`: the settle loop, moved; stamps each hit with its source's bucket.
- `merge.ts`: the query-angle merge (`mergeQueryAngles`, was `mergeRankedBuckets`), the duplicate merge and the budget. The budget groups by the bucket a candidate's source declared; `RANKED_BUCKETS` lost its `sources` lists and the `fold:` prefix test went from the bucket lookup.

**How a new source registers:** one file under `kinds/` exporting a `SourceKind` whose `sources(caller)` returns `SearchSource`s, and one line in `registry.ts` where its rows should sit. It declares its bucket (the budget reads that), its `limitName` (the `providers` entry that sets its rows), what an angle must carry (`needs`) and whether it can bound by date. A source that cannot run in this session sets `unavailable` with the reason, and the plan lists it as not searched.

A candidate builder in `context-search-candidates.ts` must carry the hit's `bucket` onto the candidate (the shared `candidate()` helper and `buildChat` do). A builder that leaves it out puts its rows in the budget's spare places only, with nothing failing to say so.

Proof that nothing changed: `context-search.raw-pin.test.ts` passes unchanged, with the ranked, hydrated and platform context-search suites. One corner reads differently on purpose: a dated search in a session with no workspace lists `flows (this session has no workspace)`, where it said nothing.

Left for later (code map steps 4 and 5): the provider registry (`memory-providers/registry.ts`, `providerFor` replacing `getBackendForSource`), keys set by the adapters for one candidate per thing, the by-turn rule across providers in the memory bucket, per-source caps declared by the source (`rankedSourceCap` still tests `fold:`), and splitting `context-search-providers.ts` into the kinds.

## Seam 2: the save router (`runtime/src/memory-save/`)

- `route.ts`: `saveRoute(caller, facts)` is the one decision about where a save may go: the writable Spaces in the old order (project's own, from projects above nearest first, primary, Global, legacy), each with its description, its when and its system, and the systems in use, each once. Pure: the spaces, the policies and `systemOf` are handed in. `accessCheck` moved here from the tool.
- `save_memory({})` answers in Frank's two parts: `## Memory systems in use` (each system once, with its how line) and `## Memory locations, most specific first` (`1. \`slug\` (system: instance)`, the description, the when). The guarded target left the list; it comes with `save_memory({ target_slug })`, whose guide is unchanged word for word.
- The instance's save entry (`INSTANCE_SAVE_SYSTEM`, a Space's guide and the guide cache) is `runtime/src/memory-providers/fold-community/save-how.ts`; the guarded target resolution is `save-target.ts` beside it.

## Gotchas met

- **The refusal census reads coded errors per agent-tool file.** `agents/tools/tool-refusal.producers.ts` counts a module only if it has `parameters:` and `execute`, and finds its codes through a local `function err(code, ...)` or the shared builders. Moving the skill-notes route into a helper module hid all its codes from the census, so it stays in `save-memory.ts` (design step 7, skill notes to their own file, was not done for that reason). `canon/agent-local-resource-principal.one-owner.test.ts` also names `save-memory.ts` as a file that routes through the principal resolver.
- **`git diff origin/main..HEAD` in a shared clone can include other people's commits reversed.** Another session's fetch moved `origin/main` under the worktree, and a reviewer read a cdp-relay hunk as part of this lane. Diff against the base commit or the merge-base.
- The old `readWriteMd` and `readReadMd` used a bare `require("fs")` in an ESM module; the moved copies import `readFileSync`. Every other module in `src/` that needs `require` builds it with `createRequire`.
