import type { MasterManifestV2 } from "./manifest.js";
import type { ImportPlan, PlannedGlobalLink, PlannedMembership } from "./planner.js";

/**
 * A memory connected from an account, in a full restore (operator ruling for
 * the memory space registry lane, 2026-11-20): a full backup carries its places
 * (its project links, its every-project link and its search settings) by its
 * registry id, which its registry row keeps in the `instance` part, and on the
 * target they stay inactive until it is connected again from its account
 * (`memory-space-registry/restore.ts`). It is no entity of its own in the
 * archive, so its links key to the `instance` part: they are planned only when
 * the plan restores that part, and keep the id they had, since the row they
 * name keeps it too. The manifest's `connectedMemories` lists those ids; a link
 * to any other id in the archive is planned as before, by its entity.
 */

/** The registry ids whose links a plan carries as a connected memory's, or none when the plan restores no `instance` part. */
export function connectedMemoryIdsToRestore(manifest: MasterManifestV2, restoresInstance: boolean): Set<string> {
  if (!restoresInstance || !Array.isArray(manifest.connectedMemories)) {
    return new Set();
  }
  return new Set(manifest.connectedMemories.filter((id): id is string => typeof id === "string" && id.trim() !== ""));
}

/** A connected memory's project links and every-project link, planned onto the same id. */
export function plannedConnectedMemoryPlaces(
  manifest: MasterManifestV2,
  ids: ReadonlySet<string>,
  projectIdMap: Readonly<Record<string, string>>,
): { memberships: PlannedMembership[]; globalLinks: PlannedGlobalLink[] } {
  if (ids.size === 0) {
    return { memberships: [], globalLinks: [] };
  }
  const memberships = manifest.memberships.flatMap((membership): PlannedMembership[] => {
    const targetProjectId = Object.hasOwn(projectIdMap, membership.sourceProjectId)
      ? projectIdMap[membership.sourceProjectId]
      : undefined;
    if (membership.entityType !== "memory" || !ids.has(membership.sourceEntityId) || !targetProjectId) {
      return [];
    }
    const access = membership.access === "manage" ? "manage" : "use";
    return [
      {
        sourceProjectId: membership.sourceProjectId,
        targetProjectId,
        entityType: "memory",
        sourceEntityId: membership.sourceEntityId,
        targetEntityId: membership.sourceEntityId,
        mode: "set",
        access,
      },
    ];
  });
  const globalLinks = (manifest.globalLinks ?? []).flatMap((link): PlannedGlobalLink[] =>
    link.entityType === "memory" && ids.has(link.sourceEntityId)
      ? [{ ...link, access: link.access === "manage" ? "manage" : "use", targetEntityId: link.sourceEntityId }]
      : [],
  );
  return { memberships, globalLinks };
}

/** Whether a planned every-project link names a connected memory the plan carries, which its own check leaves alone. */
export function isConnectedMemoryLink(plan: Pick<ImportPlan, "connectedMemoryIds">, entityId: string): boolean {
  return plan.connectedMemoryIds?.includes(entityId) === true;
}
