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
 * name keeps it too.
 *
 * An archive is hostile input, so the manifest's `connectedMemories` list is
 * believed for no id on its own. The plan leaves out an id the archive names
 * as one of its entities, or that one of this instance's own spaces answers
 * to (its registry id or its slug): an agent's own Space never takes the
 * places of a "connected" memory. The apply then keeps the places only of a
 * connected row the archive's own dump holds and the restore admits
 * (`withAdmittedConnectedMemories`), checks every every-project link as it
 * checks any other, and the boot step that writes the rows takes along the
 * links of a row it leaves out, so no link points at nothing.
 */

/** The registry ids whose links a plan carries as a connected memory's, or none when the plan restores no `instance` part. */
export function connectedMemoryIdsToRestore(
  manifest: MasterManifestV2,
  restoresInstance: boolean,
  instanceSpaceNames: ReadonlySet<string> = new Set(),
): Set<string> {
  if (!restoresInstance || !Array.isArray(manifest.connectedMemories)) {
    return new Set();
  }
  const entityIds = new Set(manifest.entities.map((entity) => entity.id.toLowerCase()));
  return new Set(
    manifest.connectedMemories.filter(
      (id): id is string =>
        typeof id === "string" &&
        id.trim() !== "" &&
        !entityIds.has(id.toLowerCase()) &&
        !instanceSpaceNames.has(id.trim().toLowerCase()),
    ),
  );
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

/**
 * The plan as the apply writes the project graph: a connected memory's places
 * only for an id the `instance` part admitted (`PreparedInstanceRestore.
 * connectedMemoryIds`), whose row its boot step brings. A project link to any
 * other id the plan carried as connected is dropped; an every-project link to
 * one is kept for the global-link check, which refuses it as it refuses any
 * link to a space that is not there.
 */
export function withAdmittedConnectedMemories(
  plan: ImportPlan,
  admitted: ReadonlySet<string>,
): { plan: ImportPlan; dropped: PlannedMembership[] } {
  const carried = new Set(plan.connectedMemoryIds ?? []);
  const leftOut = (entityType: string, id: string) => entityType === "memory" && carried.has(id) && !admitted.has(id);
  const dropped = plan.memberships.filter((membership) => leftOut(membership.entityType, membership.targetEntityId));
  const connectedMemoryIds = [...carried].filter((id) => admitted.has(id));
  const { connectedMemoryIds: _carried, ...rest } = plan;
  return {
    plan: {
      ...rest,
      memberships: plan.memberships.filter((membership) => !leftOut(membership.entityType, membership.targetEntityId)),
      ...(connectedMemoryIds.length > 0 ? { connectedMemoryIds } : {}),
    },
    dropped,
  };
}
