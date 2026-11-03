import { isEngramAgentId } from "../../engram/runtime-policy.js";

export type AgentSkillsSnapshotResolution<T> = {
  skillsSnapshot: T | undefined;
  needsPersistence: boolean;
};

/** Engram has a runtime-owned prompt and native tool surface, so it must not
 * discover, load, or persist workspace skills. Ordinary agents retain their
 * existing snapshot resolution path. */
export function resolveAgentSkillsSnapshotForRun<T>(params: {
  agentId: string | undefined;
  resolveOrdinarySnapshot: () => AgentSkillsSnapshotResolution<T>;
}): AgentSkillsSnapshotResolution<T> {
  if (isEngramAgentId(params.agentId)) {
    return { skillsSnapshot: undefined, needsPersistence: false };
  }
  return params.resolveOrdinarySnapshot();
}

/** The two facts a persisted `skillsSnapshot` is a cache over. */
export type SkillsSnapshotCacheKey = {
  /** Workspace skills version the snapshot was built at. */
  version?: number;
  /**
   * Key of the project skill scope whose libraries were folded in
   * (`ProjectSkillScope.key`, the active project and every level above it);
   * undefined means none was. The field keeps its stored name: a project with
   * no levels above keys by its id alone, so a stamp written before the scope
   * existed still matches, and re-parenting changes the key.
   */
  projectId?: string;
};

/**
 * Is a persisted `skillsSnapshot` still usable for this run?
 *
 * The snapshot is a cache over two independent facts, and both belong in the
 * key (#657). The workspace `version` covers skill content: catalogue sweeps,
 * write paths and watchers bump it, which is what lets a stale snapshot
 * self-invalidate. It cannot cover a project change, because project skills are
 * deliberately never added to the process-wide skill index -- moving a chat
 * between projects changes which library the snapshot must be built from while
 * every workspace version stays exactly where it was.
 *
 * Keying rather than invalidating is what makes this survive #650's residue: a
 * project change already clears the snapshot, and a lifecycle writer holding a
 * run-start copy writes it straight back afterwards. A cleared value can be
 * restored; a value that names the project it was built for cannot be mistaken
 * for one built for a different project, so a restored copy is simply
 * unreachable and the next read rebuilds.
 *
 * Deliberately free of I/O: this runs on the per-turn path over two values the
 * caller already holds, so an unchanged project costs a string comparison and
 * never a filesystem scan.
 */
export function isSkillsSnapshotStale(params: {
  snapshot: SkillsSnapshotCacheKey | undefined;
  snapshotVersion: number;
  /**
   * Key of the project skill scope the run will build with
   * (`ProjectSkillScope.key`); undefined means it uses no project library.
   */
  projectId: string | undefined;
}): boolean {
  const versionStale = params.snapshotVersion > 0 && (params.snapshot?.version ?? 0) < params.snapshotVersion;
  const builtForAnotherProject = params.snapshot?.projectId !== params.projectId;
  return versionStale || builtForAnotherProject;
}
