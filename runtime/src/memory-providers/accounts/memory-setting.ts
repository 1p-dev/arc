/**
 * One project's knowledge setting for a memory connected from an account,
 * through `memory_accounts` `update` (the main agent's equivalent of the
 * Knowledge page's search and pass-on controls): how that project's searches
 * use it, whether its sub-projects get it, and the access it takes from a
 * project above. A connected memory's settings change only here and on the
 * pages; `context_connections` refuses them to every other caller.
 */

import { FoldSourcesError } from "../../knowledge/fold-sources/types.js";
import { getProject } from "../../projects/store.js";

export type MemoryKnowledgeSetting = {
  projectId: string;
  searchMode?: "auto" | "named";
  passOn?: boolean;
  access?: "use" | "manage" | "none";
};

/** One project's knowledge setting for the memory, or null when the call names none. */
export function knowledgeSettingOf(input: {
  project?: unknown;
  searchMode?: unknown;
  passOn?: unknown;
  inheritedAccess?: unknown;
}): MemoryKnowledgeSetting | null {
  if (input.searchMode === undefined && input.passOn === undefined && input.inheritedAccess === undefined) {
    return null;
  }
  const projectId = typeof input.project === "string" ? input.project.trim() : "";
  if (!projectId || !getProject(projectId)) {
    throw new FoldSourcesError(
      "project_not_found",
      projectId
        ? `No project has the id ${JSON.stringify(projectId)}, so no setting changed. Find the project's id with project_list.`
        : "A search, pass-on or inherited access setting is one project's: name it with project: <project id>.",
    );
  }
  if (input.searchMode !== undefined && input.searchMode !== "auto" && input.searchMode !== "named") {
    throw new FoldSourcesError(
      "search_mode_invalid",
      'searchMode is "auto" (every search in the project) or "named" (only a search that names it).',
    );
  }
  if (input.passOn !== undefined && typeof input.passOn !== "boolean") {
    throw new FoldSourcesError("pass_on_invalid", "passOn is true or false.");
  }
  if (
    input.inheritedAccess !== undefined &&
    input.inheritedAccess !== "use" &&
    input.inheritedAccess !== "manage" &&
    input.inheritedAccess !== "none"
  ) {
    throw new FoldSourcesError("inherited_access_invalid", 'inheritedAccess is "use", "manage" or "none".');
  }
  return {
    projectId,
    ...(input.searchMode !== undefined ? { searchMode: input.searchMode } : {}),
    ...(input.passOn !== undefined ? { passOn: input.passOn } : {}),
    ...(input.inheritedAccess !== undefined ? { access: input.inheritedAccess } : {}),
  };
}

/** Writes the setting for the memory, by its registry id, and tells the open Knowledge pages. */
export async function applyMemoryKnowledgeSetting(memoryId: string, setting: MemoryKnowledgeSetting): Promise<void> {
  const [
    { updateKnowledgeInheritance },
    { emitContextConnectionsUpdated },
    { withProjectDescendants },
    { projectRefusalAnswer },
    { memorySearchedOnlyWhenNamedByDefault },
  ] = await Promise.all([
    import("../../projects/knowledge-inheritance-update.js"),
    import("../../infra/domain-events/publishers.js"),
    import("../../projects/ancestry.js"),
    import("../../projects/project-refusal.js"),
    import("../../memory-space-registry/repository-search.js"),
  ]);
  let result: ReturnType<typeof updateKnowledgeInheritance>;
  try {
    result = updateKnowledgeInheritance({
      ...setting,
      itemType: "memory",
      itemId: memoryId,
      namedByDefault: memorySearchedOnlyWhenNamedByDefault(memoryId),
    });
  } catch (error) {
    // The knowledge rule's refusal (a project that does not reach it, access above the level above) keeps its code.
    const answer = projectRefusalAnswer(error);
    throw answer ? new FoldSourcesError(answer.error, answer.message) : error;
  }
  emitContextConnectionsUpdated(withProjectDescendants([result.projectId]), {
    action: "inheritance_update",
    itemType: "memory",
    itemId: memoryId,
  });
}
