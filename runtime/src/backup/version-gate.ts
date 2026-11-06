// Which Player One versions a full restore's `instance` part may come from.
//
// One rule, read twice: by the preview and apply (import-background.ts), which
// block the restore, and by the boot step (boot-restore.ts), which refuses a
// journal that got past them. A leaf, so the boot step stays light.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Versions").

/** Why an archive's version cannot restore here. */
export type ArchiveVersionProblem = "too_new" | "too_old";

/** Minimal semver order; the update gate's comparator, loaded only when needed. */
async function compareReleases(a: string, b: string): Promise<number> {
  const { compareSemver } = await import("../update-gate/semver.js");
  return compareSemver(a, b);
}

/**
 * What stops an `instance` part made by `sourceRuntimeVersion` restoring on
 * `runtimeVersion`: newer than this build, or older than the oldest migration
 * it still registers (one it needs may already be deleted). An archive this
 * very version made is in this version's shape and passes. That is also how an
 * unstamped build (`0.0.0`: a dev checkout, the two-instance test) restores its
 * own backup, which the oldest migration would otherwise call too old; the boot
 * step still re-checks every migration introduced after the archive's version.
 */
export async function archiveVersionProblems(params: {
  sourceRuntimeVersion: string;
  runtimeVersion: string;
  oldestMigrationRelease: string | null;
}): Promise<ArchiveVersionProblem[]> {
  if (params.sourceRuntimeVersion === params.runtimeVersion) {
    return [];
  }
  const problems: ArchiveVersionProblem[] = [];
  if ((await compareReleases(params.sourceRuntimeVersion, params.runtimeVersion)) > 0) {
    problems.push("too_new");
  }
  const oldest = params.oldestMigrationRelease;
  if (oldest && (await compareReleases(params.sourceRuntimeVersion, oldest)) < 0) {
    problems.push("too_old");
  }
  return problems;
}
