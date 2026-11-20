import { getTaggedLogger } from "../logging/tagged-log.js";
/**
 * Project membership for the entities the orchestration store owns.
 *
 * Two jobs, and they are different in kind.
 *
 * 1. The ownership guard. `store.ts`'s `ensureEntityLinked` and
 *    `reconcileProjectEntityIds` link whatever they are given. For Workspaces
 *    and Memory Spaces that is not enough: an owner-bound resource follows its
 *    owner's scope, so a generic Project or global edge on one is a leak and is
 *    removed rather than recreated. The two functions here wrap the store's
 *    with `workspace-scope.ts`'s classification and are the only link path
 *    those two entity types may take. The runtime's own RPCs never need them:
 *    `project.entity.created` and `project.entities.reconcile` refuse `memory`
 *    and `workspace` outright (`context_connections_required_for_project_resource`),
 *    so the guard is unreachable from that side.
 *
 * 2. The presence answers. Membership rows live in 1p.db, but jobs, contact
 *    lists and the Workspaces that own flows live in the orchestration store,
 *    so `store.ts` cannot reject a reference to a job that never existed, or
 *    clear one whose job has since been deleted, without being told. These
 *    checks supply that, and the reconciler below sweeps both directions.
 */
import { bringAllInstanceMemorySpacesLevel, listInstanceMemorySpaceIds } from "../memory-space-registry/level.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { registerProjectEntityPresenceCheck } from "./entity-presence.js";
import {
  deleteLinksForEntity,
  ensureEntityLinked,
  purgeAbsentProjectEntityLinks,
  reconcileProjectEntityIds,
} from "./store.js";
import type { ProjectEntityType } from "./types.js";
import { isDirectProjectResourceLinkable, projectWorkspaceOwnershipById } from "./workspace-scope.js";

/**
 * Creation-time Project linking for orchestration-owned entities. Owner-bound
 * Memory Spaces and Workspaces inherit their owner's scope, so any stale
 * generic Project/global edge is removed instead of being recreated.
 */
export function ensureProjectEntityLinked(
  entityType: ProjectEntityType,
  entityId: string,
  projectIds?: string[],
): void {
  if (
    (entityType === "memory" || entityType === "workspace") &&
    !isDirectProjectResourceLinkable(entityType, entityId)
  ) {
    deleteLinksForEntity(entityType, entityId);
    return;
  }
  ensureEntityLinked(entityType, entityId, projectIds);
}

export function reconcileProjectEntityLinks(entityType: ProjectEntityType, entityIds: string[]): number {
  if (entityType !== "memory" && entityType !== "workspace") {
    return reconcileProjectEntityIds(entityType, entityIds);
  }
  const cleanIds = [...new Set(entityIds.map((id) => id.trim()).filter(Boolean))];
  const workspaceOwnership = entityType === "workspace" ? projectWorkspaceOwnershipById() : null;
  const eligibleIds: string[] = [];
  let changed = 0;
  for (const entityId of cleanIds) {
    const eligible = workspaceOwnership
      ? workspaceOwnership.get(entityId)?.standalone === true
      : isDirectProjectResourceLinkable("memory", entityId);
    if (eligible) {
      eligibleIds.push(entityId);
    } else {
      changed += deleteLinksForEntity(entityType, entityId);
    }
  }
  return changed + reconcileProjectEntityIds(entityType, eligibleIds);
}

/**
 * Teach the project store which orchestration-owned entities still exist.
 *
 * Register before the first membership write; until then the store treats
 * these types as unknown and stays permissive.
 */
export function registerOrchestrationEntityPresenceChecks(): void {
  const rowExists = (table: string, entityId: string): boolean =>
    getOrchestrationDb().prepare(`SELECT 1 FROM ${table} WHERE id = ? LIMIT 1`).get(entityId) !== undefined;
  registerProjectEntityPresenceCheck("job", (entityId) => rowExists("jobs", entityId));
  registerProjectEntityPresenceCheck("contact_list", (entityId) => rowExists("contact_lists", entityId));
  // A flow is a file in a Workspace, and its id is `<workspaceId>::<flowName>`.
  // We answer for the Workspace half only. That is what we know for certain,
  // and it clears the rows a deleted Workspace leaves behind. Reading the flow
  // files themselves would make membership depend on whether a FLOW.md parses
  // right now, so a half-saved edit would look like a deleted flow and cost the
  // operator a membership they never touched.
  registerProjectEntityPresenceCheck("flow", (entityId) => {
    const separator = entityId.indexOf("::");
    if (separator <= 0) {
      return false;
    }
    return rowExists("workspaces", entityId.slice(0, separator));
  });
}

/** Backfill orchestration-owned entity tables into the project store. */
export function reconcileOrphanProjectLinks(): number {
  // The sweep below can only remove a row whose type has an owner, so make the
  // dependency explicit rather than positional: boot registers these first
  // anyway, and registration is idempotent, but a reordering that separated the
  // two would otherwise turn this into a silent no-op for every orchestration
  // type.
  registerOrchestrationEntityPresenceChecks();
  const db = getOrchestrationDb();
  let changed = 0;
  const workspaceIds = db.prepare("SELECT id FROM workspaces").all() as Array<{ id: string }>;
  changed += reconcileProjectEntityLinks(
    "workspace",
    workspaceIds.map((row) => row.id),
  );
  // The registry is brought level with the instance's own spaces first, so
  // every link below names a space by its registry id (section 10, "The
  // migration"). Connected spaces are the registry's alone and are not
  // backfilled into a project: one may be used in every project only.
  let level = true;
  try {
    bringAllInstanceMemorySpacesLevel();
  } catch (error) {
    level = false;
    getTaggedLogger("projects").warn(
      { evt: "memory-spaces-level-failed", error: error instanceof Error ? error.message : String(error) },
      "the registry of memory spaces was not brought level at boot; Memory Space memberships wait for the next boot",
    );
  }
  // The backfill links a space with no membership to the Default Project. A
  // space whose links still name it by its slug reads as having none until the
  // level rewrites them, so after a failed level the backfill would widen its
  // access to the Default Project: it waits for the next boot's level instead.
  if (level) {
    changed += reconcileProjectEntityLinks("memory", listInstanceMemorySpaceIds());
  }

  for (const [entityType, table, idColumn] of [
    ["job", "jobs", "id"],
    ["contact_list", "contact_lists", "id"],
  ] as const) {
    const rows = db.prepare(`SELECT ${idColumn} AS id FROM ${table}`).all() as Array<{
      id: string;
    }>;
    changed += reconcileProjectEntityIds(
      entityType,
      rows.map((row) => row.id),
    );
  }
  // Backfill covers entities missing a membership; this covers the reverse --
  // memberships pointing at entities that never existed or have been deleted.
  // Both directions have to run for the project counts to be trustworthy.
  const purged = purgeAbsentProjectEntityLinks();
  if (purged > 0) {
    // Say so rather than cleaning silently. After the first boot on an
    // instance this should always be zero: a later non-zero count means
    // something is still writing memberships for entities that do not exist,
    // and that writer is the bug to find.
    getTaggedLogger("projects").warn(
      { evt: "orphan-membership-purge", removed: purged },
      "removed project memberships whose entity no longer exists",
    );
  }
  return changed + purged;
}

export function reconcileAgentProjectLinks(agentIds: string[]): number {
  return reconcileProjectEntityIds("agent", agentIds);
}
