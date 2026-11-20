/**
 * Which index a space that predates the registry made (section 10, "One
 * registry"): the registry had nowhere to say so before it existed, and only
 * an index the instance made is ever deleted from here. Decided once, by the
 * boot migration `migrations/2026-11-20-memory-space-index-made.ts`, never on
 * a register or a first read (`level.ts` records every other row as having
 * made nothing).
 *
 * The instance makes a space's index over exactly the space's own indexed
 * files (`attachFoldToMemorySystem`: `root_path` is `toFoldPath` of
 * `foldIndexedRoot(system_root)`), so a bound project counts as made here only
 * when the root Fold answered for it is that root. A slug proves nothing: the
 * instance's slugs (`memory-space-fold-slugs.ts`) are names anyone can give a
 * project, and a Space bound by `memory_systems.set_fold_project` to a project
 * that happens to carry one is someone else's. The root comes from what
 * discovery recorded when the endpoint listed its projects
 * (`discoveredFoldProjectRoots`), compared in Fold's path space through the
 * canon's mapping, never by statting a path that is Fold's. No recorded root,
 * or any recorded root that differs, counts as not made: it fails closed.
 */

import { toFoldPath } from "../canon/paths.js";
import { discoveredFoldProjectRoots } from "../context-sources/store.js";
import { foldPathEquals } from "../knowledge/fold-path-equals.js";
import { foldIndexedRoot } from "../knowledge/memory-systems.js";
import { INSTANCE_SPACE_PROVIDER_ID } from "../memory-providers/space-providers.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { readStoredMemorySpace, recordInstanceMemorySpace, setStoredMemorySpaceIndexMade } from "./store.js";

type LegacySpace = {
  memory_id: string;
  system_root: string;
  fold_project_id: string | null;
  fold_endpoint_url: string | null;
};

/** The decision, pure: the bound project is made here when every root Fold gave for it is the space's own indexed root. */
export function legacyIndexMade(input: {
  boundProjectId: string | null;
  expectedRoot: string;
  recordedRoots: readonly string[];
}): string | null {
  const projectId = input.boundProjectId?.trim();
  if (!projectId || input.recordedRoots.length === 0) {
    return null;
  }
  return input.recordedRoots.every((root) => foldPathEquals(root, input.expectedRoot)) ? projectId : null;
}

/** A space the migration could not read, and so left as made nowhere. */
export type LegacyIndexMadeSkip = { memoryId: string; reason: string };

/**
 * The spaces whose made index the migration records: each by its registry id,
 * with the project's id. A space whose row cannot be read (an endpoint that is
 * not a URL, a root the path mapping refuses) is one space's fault, never
 * every space's: it is left as made nowhere, the fail-closed answer, and
 * handed to `onSkip` so the run can say so once.
 */
export function legacyIndexMadeUpdates(
  onSkip?: (skip: LegacyIndexMadeSkip) => void,
): Array<{ memoryId: string; indexId: string; recorded: boolean }> {
  const spaces = getOrchestrationDb()
    .prepare("SELECT memory_id, system_root, fold_project_id, fold_endpoint_url FROM memory_systems")
    .all() as LegacySpace[];
  return spaces.flatMap((space) => {
    const stored = readStoredMemorySpace(space.memory_id);
    if (stored?.indexMade || !space.fold_project_id) {
      return [];
    }
    let indexId: string | null;
    try {
      indexId = legacyIndexMade({
        boundProjectId: space.fold_project_id,
        expectedRoot: toFoldPath(foldIndexedRoot(space.system_root)),
        recordedRoots: discoveredFoldProjectRoots(space.fold_project_id, space.fold_endpoint_url),
      });
    } catch (error) {
      onSkip?.({ memoryId: space.memory_id, reason: error instanceof Error ? error.message : "unreadable" });
      return [];
    }
    return indexId ? [{ memoryId: space.memory_id, indexId, recorded: stored !== null }] : [];
  });
}

/** Records each one: on the space's registry row, made here first when the registry did not hold it yet. */
export function recordLegacyIndexMade(updates: ReturnType<typeof legacyIndexMadeUpdates>, now = Date.now()): void {
  for (const update of updates) {
    if (!update.recorded) {
      recordInstanceMemorySpace(update.memoryId, INSTANCE_SPACE_PROVIDER_ID, update.indexId, now);
    } else {
      setStoredMemorySpaceIndexMade(update.memoryId, update.indexId, now);
    }
  }
}
