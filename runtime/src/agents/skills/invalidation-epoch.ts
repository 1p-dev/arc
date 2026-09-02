// Monotonic counter bumped on every skills snapshot-version bump EXCEPT those
// proven workspace-local (every changed path inside `<ws>/skills` or
// `<ws>/.agents/skills` -- see isWorkspaceLocalSkillPath in refresh.ts). The
// shared skill-source caches in workspace.ts key on it: each workspace's
// watcher covers the shared dirs (managed, personal, extra, plugin skill
// dirs) too, so any shared SKILL.md change lands here within the watch
// debounce, whichever workspace's watcher saw it. Workspace-local paths are
// excluded because only non-`shareable` sources read them, and sandboxed run
// preparation rewrites `<ws>/skills` on every run -- counting those bursts
// here invalidated the shared caches process-wide many times a minute on
// many-agent tenants. For everything else the rule stands: over-invalidating
// a cheap cache is fine, missing an invalidation is not.
//
// Lives in its own dependency-free module (not refresh.ts) so workspace.ts can
// read it without pulling chokidar into its import graph -- refresh.ts inside
// the test-setup graph would break every vi.mock("chokidar") suite (the
// documented pre-evaluated-module mock-bypass class).

let invalidationEpoch = 0;

/** Coarse invalidation signal for the shared skill-source caches. */
export function getSkillsInvalidationEpoch(): number {
  return invalidationEpoch;
}

/** Called by refresh.ts on every snapshot-version bump. */
export function bumpSkillsInvalidationEpoch(): void {
  invalidationEpoch += 1;
}
