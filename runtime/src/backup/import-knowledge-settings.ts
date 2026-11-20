import { getTaggedLogger } from "../logging/tagged-log.js";
import { searchModeCarried } from "../projects/knowledge-inheritance-rule.js";
import type { ProjectGraphApplyKnowledgeSetting, ProjectGraphDroppedKnowledgeSetting } from "../projects/types.js";
import type { ManifestKnowledgeSetting } from "./manifest.js";
import type { ImportPlan } from "./planner.js";

/**
 * Knowledge-inheritance settings on a portable import
 * (private-repo/1p/plans/projects/sections/07-project-parents.md C4). Each is mapped like a membership:
 * its project through the archive's own project map, a Memory Space or
 * Workspace through the plan's entity map, and a Fold source through the Fold
 * project's durable UUID to the source the plan connects here. One whose
 * project or item did not make it across is dropped and reported, never
 * applied; `applyProjectGraph` then drops any whose item is still absent after
 * the entities are written.
 *
 * Only a project this import creates takes the archive's settings. A project
 * that already exists here keeps its own, as it keeps its own parent
 * (`import-project-parents.ts`): the archive's settings were made for the
 * source instance's tree, and writing them over this one's could switch a
 * pass-on back on or bring back an item a sub-project removed.
 */

const ENTITY_KEY_PREFIX = { memory: "memorySystem", workspace: "workspace" } as const;

export function mapImportedKnowledgeSettings(
  settings: readonly ManifestKnowledgeSetting[],
  plan: Pick<ImportPlan, "projectIdMap" | "entities" | "foldSourceConnections" | "connectedMemoryIds">,
  projects: ReadonlyArray<{ targetId: string; create: boolean }>,
): { settings: ProjectGraphApplyKnowledgeSetting[]; dropped: ProjectGraphDroppedKnowledgeSetting[] } {
  const createdProjectIds = new Set(projects.filter((project) => project.create).map((project) => project.targetId));
  const keptProjectIds = new Set(projects.filter((project) => !project.create).map((project) => project.targetId));
  const plannedByKey = new Map(plan.entities.map((entity) => [entity.sourceKey, entity]));
  const sourceByFoldProject = new Map(
    plan.foldSourceConnections.map((connection) => [
      connection.foldProjectId.toLocaleLowerCase(),
      connection.targetSourceId,
    ]),
  );
  const mapped: ProjectGraphApplyKnowledgeSetting[] = [];
  const dropped: ProjectGraphDroppedKnowledgeSetting[] = [];
  for (const setting of settings) {
    const targetProjectId = Object.hasOwn(plan.projectIdMap, setting.sourceProjectId)
      ? plan.projectIdMap[setting.sourceProjectId]
      : undefined;
    let targetItemId: string | undefined;
    if (setting.itemType === "source") {
      targetItemId = sourceByFoldProject.get(setting.sourceItemId.toLocaleLowerCase());
    } else if (setting.itemType === "memory" && plan.connectedMemoryIds?.includes(setting.sourceItemId)) {
      // A connected memory keeps its registry id (`import-connected-memories.ts`).
      targetItemId = setting.sourceItemId;
    } else {
      const planned = plannedByKey.get(`${ENTITY_KEY_PREFIX[setting.itemType]}:${setting.sourceItemId}`);
      targetItemId = planned && planned.operation !== "skip" ? planned.targetId : undefined;
    }
    if (targetProjectId && keptProjectIds.has(targetProjectId)) {
      continue;
    }
    if (!targetProjectId || !createdProjectIds.has(targetProjectId) || !targetItemId) {
      dropped.push({
        projectId: targetProjectId ?? setting.sourceProjectId,
        itemType: setting.itemType,
        itemId: setting.sourceItemId,
      });
      continue;
    }
    mapped.push({
      targetProjectId,
      itemType: setting.itemType,
      targetItemId,
      passOn: setting.passOn,
      inheritedAccess: setting.inheritedAccess,
      ...searchModeCarried(setting.searchMode),
    });
  }
  return { settings: mapped, dropped };
}

/** A dropped setting is worth a line, never worth failing the import. Ids only. */
export function reportDroppedKnowledgeSettings(dropped: ReadonlyArray<ProjectGraphDroppedKnowledgeSetting>): void {
  if (dropped.length === 0) {
    return;
  }
  getTaggedLogger("backup-import").warn(
    {
      evt: "project-knowledge-setting-dropped",
      count: dropped.length,
      settings: dropped
        .slice(0, 10)
        .map((setting) => `${setting.projectId}:${setting.itemType}:${setting.itemId}`)
        .join(","),
    },
    "skipped knowledge settings whose project or item did not arrive",
  );
}
