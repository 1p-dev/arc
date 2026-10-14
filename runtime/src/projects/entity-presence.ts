import { resolveGlobalMap } from "../shared/global-singleton.js";
import { PROJECT_ENTITY_TYPES, type ProjectEntityType } from "./types.js";

/**
 * Answers "does this entity still exist?" for one entity type.
 *
 * Membership rows are runtime-owned, but the entities they point at are not:
 * jobs and contact lists live in the orchestration plugin's database, flows are
 * workspace files, scheduled tasks belong to the cron service. The store
 * therefore cannot check a reference on its own, and the owning subsystem
 * registers a check for the types it is authoritative for.
 */
export type ProjectEntityPresenceCheck = (entityId: string) => boolean;

export type ProjectEntityPresence = "present" | "absent" | "unknown";

// The plugin SDK re-exports this module, so outside a dist runtime jiti
// evaluates it a second time in a registry of its own. Core has to read what
// the plugin registered, so the map lives in one global slot keyed by
// `Symbol.for` -- a module-level `new Map()` would give each copy its own.
const presenceChecks = resolveGlobalMap<ProjectEntityType, ProjectEntityPresenceCheck>(
  Symbol.for("player-one.projects.entityPresenceChecks"),
);

export function registerProjectEntityPresenceCheck(
  entityType: ProjectEntityType,
  check: ProjectEntityPresenceCheck,
): void {
  presenceChecks.set(entityType, check);
}

/** Registrations are process-wide, so tests that add one must drop it again. */
export function clearProjectEntityPresenceChecks(): void {
  presenceChecks.clear();
}

export function projectEntityTypesWithPresenceCheck(): ProjectEntityType[] {
  return PROJECT_ENTITY_TYPES.filter((entityType) => presenceChecks.has(entityType));
}

/**
 * `unknown` whenever nobody owns the answer, which includes a check that
 * throws. Membership stays writable while the owning subsystem is still
 * booting or its store is unavailable: refusing writes there would be a far
 * worse failure than the stale row this guard exists to prevent.
 */
export function projectEntityPresence(entityType: ProjectEntityType, entityId: string): ProjectEntityPresence {
  const check = presenceChecks.get(entityType);
  if (!check) {
    return "unknown";
  }
  try {
    return check(entityId) ? "present" : "absent";
  } catch {
    return "unknown";
  }
}

/** True only when an owner positively reports the entity gone. */
export function isProjectEntityAbsent(entityType: ProjectEntityType, entityId: string): boolean {
  return projectEntityPresence(entityType, entityId) === "absent";
}

export function assertProjectEntityPresent(entityType: ProjectEntityType, entityId: string): void {
  if (isProjectEntityAbsent(entityType, entityId)) {
    throw new Error(`project_entity_not_found:${entityType}:${entityId}`);
  }
}
