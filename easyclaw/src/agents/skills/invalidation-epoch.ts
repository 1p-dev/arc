// Monotonic counter bumped on EVERY skills snapshot-version bump (global or
// workspace-scoped). The shared skill-source caches in workspace.ts key on it:
// each workspace's watcher covers the shared dirs (managed, personal, extra,
// plugin skill dirs) too, so any SKILL.md change lands here within the watch
// debounce, whichever workspace's watcher saw it. Deliberately coarser than
// the per-workspace versions -- over-invalidating a cheap cache is fine,
// missing an invalidation is not.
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
