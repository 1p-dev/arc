# skills_load loads what skills_search reports (old tracker #711)

Date: 2026-09-13. Commit bf738e6c4 on lane/fix-bugs-group2.

`skills_search` and `skills_load` read two different sets: search walks the live workspace two levels deep (`discoverWorkspaceSkills`, 30 s memo gated on the workspace and `skills/` mtimes), while the resolver's workspace leg is a catalog lookup limited to `<workspace>/skills/` and refreshed at boot and on the five-minute sweep. A skill outside `skills/` or newer than the sweep was reported by search and missed by load, and the miss message offered the same name back because the suggestions came from the search set. `skills_refresh` did not help: it rebuilds the search index, not the catalog.

What changed: `SkillResolutionOptions.workspaceRescue` (`runtime/src/agents/skills/resolution.ts`) is passed ONLY by `skills_load` (and `sandbox_skills_load`). On a catalog miss the leg calls `catalogRefreshWorkspaceSource` (one listing of that workspace's `skills/` root, so the entry then exists for every later consumer, including the per-turn force-load of a skill the load pins) and then the search's own walk. The per-turn callers (prompt build in visibility.ts, skill-injections, RPC, save_memory) keep the pure lookup by design: a scan per miss there is the 858 ms defect the catalog was built to remove. Invariant 4 of the skills re-architecture (`<workspace>/skills/` only) still holds for the catalog; the rescue widens the tool, not the catalog.

The miss report (`describeSkillLookup`) names every path the load read, in precedence order, from the same table the resolver walks. A search result carrying the requested name is reported as listed by search but not readable from where it sits. A body loaded from outside `skills/` says so on its source line: a `persistent` pin of it is not rebuilt into the prompt on later turns, and moving it under `skills/` fixes that.

Still open: a `persistent` pin of a stray body outside `skills/` is not force-loaded on later turns (the catalog does not carry it). The correction to the report: the project assignment is not the discriminator; the resolver applies no project filter to workspace skills.
