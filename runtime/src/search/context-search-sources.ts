/**
 * The `context_search` management actions: `sources`, `sync`, and the three
 * defaults verbs.
 *
 * Not search. These read and write which standalone Fold sources a project
 * carries, and every one of them refuses before it writes -- the rejection
 * prose here is the operator-facing half of the source policy. Split out of
 * `context-search.ts` on 2026-08-30. Bodies verbatim.
 */

import {
  buildSourceAgentIndex,
  ensureSourcesSynced,
  getAgentOwnFoldSourceId,
  getContextSourceResourceSourceIds,
  listSources,
  setProjectSources,
  syncSources,
  type ContextSourceResourceSnapshot,
} from "../context-sources/service.js";
import { getFoldSource, listFoldSourceProjectLinks } from "../context-sources/store.js";
import { type EffectiveContextSources } from "../knowledge/context-source-resolver.js";
import { getProject, listProjectsForEntity } from "../projects/store.js";
import { formatError } from "./context-search-format.js";
import {
  MAX_PROJECT_AUTOMATIC_SOURCES,
  buildProjectContextSearchScope,
  resolveContextSearchSources,
} from "./context-search-scope.js";
import { closestSearchableSource, type SearchableSourceHintCandidate } from "./sources/close-match.js";

// ---------------------------------------------------------------------------
// Management actions
// ---------------------------------------------------------------------------

// Cross-reference appended to the sources / sync output. Agents reach for
// `context_search` source management when asked to change "their searches", but
// memory SYSTEMS are a separate registry with their own ACLs. Without this
// pointer an agent that can't find a memory space here wrongly concludes it
// "doesn't exist" (observed with rhea hunting for an operator KB she couldn't read).
export const MEMORY_SYSTEMS_HINT =
  "\nMemory systems are SEPARATE from these Fold sources. Looking for a memory space / " +
  "knowledge base? `memory_system_list` lists every registered Memory Space. Shared Memory Spaces " +
  "follow project or explicit global scope, while an agent's primary Memory Space follows its owner. " +
  "Use `context_connections` to inspect or change project knowledge; do not create per-agent search subscriptions.";

export function buildProjectSourceManagementSnapshot(agentId: string, projectId: string) {
  const sources = listSources();
  const resourceSourceIds = getContextSourceResourceSourceIds(sources);
  const projectScope = buildProjectContextSearchScope(projectId, agentId);
  // The whole catalogue goes to the policy, which is the one place that knows
  // which of these a project may list: Memory Space and Workspace sources are
  // rejected there as resource-derived, and so is a row on an endpoint this
  // instance no longer registers. Filtering here first is how the instance's
  // own projects went missing.
  const visible = resolveContextSearchSources(agentId, sources, projectScope, {
    kind: "management-visible",
  });
  const visibleIds = new Set(visible.allowedSourceIds);
  return {
    sources,
    resourceSourceIds,
    projectScope,
    visible,
    visibleIds,
    // search-scope-allow: the `sources` MANAGEMENT listing -- which standalone
    // Fold sources this project has connected, ticked against what management
    // may see. Already intersected with the resolver's own answer
    // (`visibleIds`, a `management-visible` resolution), and Memory Spaces are
    // excluded from `customSources` before any of this. Nothing searches it.
    // Direct only: a source the project inherits from a parent is not one of
    // its own connections and does not count against the ceiling here.
    selectedSourceIds: projectScope.directFoldSourceIds.filter((id) => visibleIds.has(id)),
  };
}

export async function handleSources(agentId: string, projectId?: string): Promise<string> {
  if (!projectId) {
    return formatError("current project is required for source management");
  }
  await ensureSourcesSynced();
  const { sources, resourceSourceIds, visible, visibleIds, selectedSourceIds, projectScope } =
    buildProjectSourceManagementSnapshot(agentId, projectId);
  const selected = new Set(selectedSourceIds);
  const ownership = buildSourceAgentIndex();
  const ownSourceId = getAgentOwnFoldSourceId(agentId);
  // What a search from this chat reaches, by the search's own resolution: a
  // listed source outside it says so rather than read as usable.
  const searchable = new Set(
    resolveContextSearchSources(agentId, sources, projectScope, { kind: "automatic" }).allowedSourceIds,
  );
  const onThisInstance = (sourceId: string) => visible.provenance[sourceId]?.via === "instance_catalogue";

  const lines: string[] = [];
  lines.push(
    `context_search: project sources | ${visible.allowedSourceIds.length} visible | ${selected.size}/${MAX_PROJECT_AUTOMATIC_SOURCES} connected`,
  );
  lines.push("");
  lines.push("Built-in (always active):");
  lines.push(
    "  fts5      | Full-text keyword search: jobs, tasks, sessions, messages, compaction histories, files, agents, skills",
  );
  lines.push(
    "              Types: job, task, session, session_message, compaction_report, workspace_file, agent, skill",
  );
  lines.push("  skills    | Stemmed skill matching by capability description");
  lines.push("  flows     | Stemmed Flowdown flow matching (workspace-local FLOW.md source files)");
  lines.push("  triggers  | Stemmed Flowdown runtime matching: registered event providers + trigger subscriptions");
  lines.push("  forge_templates | Token-match over the Forge gallery catalogue (bundled agent packs)");
  lines.push("  agents    | Live agent profile matching (existing team agents)");
  lines.push("");
  lines.push("Standalone Fold sources (semantic/vector) -- this instance's own projects, and any added by hand:");

  const visibleSources = sources.filter((source) => visibleIds.has(source.id));
  if (visibleSources.length === 0) {
    lines.push("  (none -- index a project on this instance's Fold, or use fold_sources to add another server's)");
  } else {
    for (const s of visibleSources) {
      const marker = selected.has(s.id) ? "* " : "  ";
      const desc = s.description ? ` -- ${s.description}` : "";
      const tags = describeSourceTags(s.id, ownSourceId, ownership, onThisInstance(s.id));
      const reach = searchable.has(s.id) || s.id === ownSourceId ? "" : " (not searched from this chat)";
      lines.push(`  ${marker}${s.id}  | ${s.name}${desc}${tags}${reach}`);
    }
    lines.push("");
    lines.push(
      "Markers: * = connected to this project, (yours) = your agent-workspace's Fold project, " +
        "(on this instance) = a project on this instance's own Fold, connectable with no API key, " +
        "(not searched from this chat) = connect it to this project to search it",
    );
  }

  // A source whose Fold project has gone drops out of the connectable list
  // above, and saying so is the point: silently shorter is how #700's nine
  // rows would have looked to an operator who had just linked one.
  const unavailable = sources.filter((source) => source.availability === "missing");
  if (unavailable.length > 0) {
    lines.push("");
    lines.push("Unavailable -- the Fold project no longer exists on its endpoint, so these cannot be connected:");
    for (const source of unavailable) {
      const reason = source.availabilityReason ? ` -- ${source.availabilityReason}` : "";
      const since = source.availabilityCheckedAt ? ` (since ${source.availabilityCheckedAt})` : "";
      const kept = resourceSourceIds.has(source.id) ? " (kept)" : "";
      lines.push(`    ${source.id}  | ${source.name}${reason}${since}${kept}`);
    }
    lines.push(
      '  Clear them with context_connections({ action: "remove_stale", kind: "sources" }), ' +
        "or re-create the project in Fold. They are removed automatically after seven days. " +
        "One marked (kept) is the index of a Workspace or Memory Space and stays: a Workspace needs nothing, " +
        "and a Memory Space gets a new index with memory_system_attach_fold.",
    );
  }

  lines.push("");
  lines.push("Configure standalone Fold connections for this project (legacy action names):");
  lines.push('  set_defaults    -- replace connections -> { action: "set_defaults", sourceIds: ["fold:..."] }');
  lines.push('  add_defaults    -- append connections  -> { action: "add_defaults", sourceIds: ["fold:..."] }');
  lines.push('  remove_defaults -- drop connections    -> { action: "remove_defaults", sourceIds: ["fold:..."] }');
  lines.push(
    '  sync            -- re-read this instance\'s Fold projects, after indexing a new one -> { action: "sync" }',
  );
  lines.push(MEMORY_SYSTEMS_HINT);

  return lines.join("\n");
}

export function describeSourceTags(
  sourceId: string,
  ownSourceId: string | null,
  ownership: Map<string, { agentId: string; workspaceName: string }>,
  onThisInstance = false,
): string {
  const tags: string[] = [];
  if (sourceId === ownSourceId) {
    tags.push("(yours)");
  } else {
    const owner = ownership.get(sourceId);
    if (owner) {
      tags.push(`(agent: ${owner.agentId})`);
    }
  }
  if (onThisInstance) {
    tags.push("(on this instance)");
  }
  return tags.length > 0 ? `  ${tags.join(" ")}` : "";
}

export async function handleSync(agentId: string, projectId?: string): Promise<string> {
  if (!projectId) {
    return formatError("current project is required for source management");
  }
  const { synced } = await syncSources();
  const listing = await handleSources(agentId, projectId);
  return `context_search: sync complete | ${synced} sources synced\n\n${listing}`;
}

export async function handleSetDefaults(
  agentId: string,
  projectId: string | undefined,
  sourceIds: string[],
): Promise<string> {
  if (!projectId) {
    return formatError("current project is required for source management");
  }
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }
  if (sourceIds.length > MAX_PROJECT_AUTOMATIC_SOURCES) {
    return formatError(
      `too many sources: ${sourceIds.length} requested, max ${MAX_PROJECT_AUTOMATIC_SOURCES} project connections. ` +
        `Every fold source is one remote request per query per call -- pick the ones that matter, ` +
        `and pin sources:[...] per call for one-off wide searches.`,
    );
  }

  const validation = await validateProjectSourceIds(agentId, projectId, sourceIds);
  if (validation) {
    return validation;
  }

  setProjectSources(projectId, sourceIds);
  return formatProjectSourcesSummary(agentId, projectId, "project connections saved", sourceIds);
}

export async function handleAddDefaults(
  agentId: string,
  projectId: string | undefined,
  sourceIds: string[],
): Promise<string> {
  if (!projectId) {
    return formatError("current project is required for source management");
  }
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  const validation = await validateProjectSourceIds(agentId, projectId, sourceIds);
  if (validation) {
    return validation;
  }

  const before = new Set(buildProjectSourceManagementSnapshot(agentId, projectId).selectedSourceIds);
  const union = new Set([...before, ...sourceIds]);
  if (union.size > MAX_PROJECT_AUTOMATIC_SOURCES) {
    return formatError(
      `too many sources: adding these would make ${union.size} project connections (max ${MAX_PROJECT_AUTOMATIC_SOURCES}). ` +
        `Current: ${[...before].join(", ") || "(none)"}. ` +
        `remove_defaults first, or pin sources:[...] per call for one-off searches.`,
    );
  }
  const after = [...union];
  // Replacing from the filtered management snapshot also clears any stale
  // resource-derived direct edges left by an older build.
  setProjectSources(projectId, after);
  const added = sourceIds.filter((id) => !before.has(id));
  const skipped = sourceIds.filter((id) => before.has(id));

  const heading =
    added.length === 0
      ? `project connections unchanged | ${after.length} selected (all requested already connected)`
      : `project connections updated | added ${added.length} | ${after.length} selected`;
  const note = skipped.length > 0 ? ` (already present: ${skipped.join(", ")})` : "";
  return formatProjectSourcesSummary(agentId, projectId, `${heading}${note}`, after);
}

export async function handleRemoveDefaults(
  agentId: string,
  projectId: string | undefined,
  sourceIds: string[],
): Promise<string> {
  if (!projectId) {
    return formatError("current project is required for source management");
  }
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  const validation = await validateProjectSourceIds(agentId, projectId, sourceIds);
  if (validation) {
    return validation;
  }

  const before = new Set(buildProjectSourceManagementSnapshot(agentId, projectId).selectedSourceIds);
  const removed = sourceIds.filter((id) => before.has(id));
  const after = [...before].filter((id) => !sourceIds.includes(id));
  setProjectSources(projectId, after);

  const heading =
    removed.length === 0
      ? `project connections unchanged | ${after.length} selected (none were connected)`
      : `project connections updated | removed ${removed.length} | ${after.length} selected`;
  return formatProjectSourcesSummary(agentId, projectId, heading, after);
}

export async function validateProjectSourceIds(
  agentId: string,
  projectId: string,
  sourceIds: string[],
): Promise<string | null> {
  await ensureSourcesSynced();
  const snapshot = buildProjectSourceManagementSnapshot(agentId, projectId);
  const sourceById = new Map(snapshot.sources.map((source) => [source.id, source]));
  const rejected = sourceIds.flatMap((sourceId) => {
    const source = sourceById.get(sourceId);
    if (!source) {
      return [`${sourceId} (unknown source)`];
    }
    if (snapshot.resourceSourceIds.has(sourceId)) {
      return [`${sourceId} (resource-derived sources are managed through project Memory Space/Workspace links)`];
    }
    if (!snapshot.visibleIds.has(sourceId)) {
      return [
        `${sourceId} (not an explicitly added custom standalone Fold source, ` +
          `and not a project on this instance's own Fold)`,
      ];
    }
    return [];
  });
  return rejected.length > 0 ? formatError(`sources are unavailable for this project: ${rejected.join(", ")}`) : null;
}

/**
 * Name the two Projects a cross-project rejection is actually about. The flat
 * "outside the current project" text sent the 2026-08-16 shakedown
 * investigation chasing a broken recall path: a Memory Space created with an
 * explicit project_id from a chat sitting in another Project recalled nothing,
 * and the refusal named neither Project nor a route. Mirrors
 * describeInaccessibleWorkspace (workspace-access.ts); the access decision is
 * unchanged, only the wording. Naming the owning Project confirms the
 * resource's existence to a caller who cannot search it, the same deliberate
 * trade as the Workspace refusal on a single-operator platform.
 */
export function describeOutOfProjectRejection(
  entry: EffectiveContextSources["rejected"][number],
  context: { projectId?: string; snapshot?: ContextSourceResourceSnapshot },
): string | null {
  const memory = entry.reason === "memory_not_in_project";
  const memoryBinding = memory
    ? context.snapshot?.memories.find((binding) => binding.sourceId === entry.sourceId)
    : undefined;
  const entityId = memory
    ? memoryBinding?.memoryId
    : context.snapshot?.workspaces.find((binding) => binding.sourceId === entry.sourceId)?.workspaceId;
  if (!entityId) {
    return null;
  }
  // A memory space is linked by its registry id and named by what people call it.
  const shownAs = memoryBinding?.name ?? entityId;
  try {
    const kind = memory ? "Memory Space" : "Workspace";
    const owners = listProjectsForEntity(memory ? "memory" : "workspace", entityId);
    const currentProject = context.projectId ? getProject(context.projectId) : null;
    const here = currentProject ? `this chat is in project "${currentProject.name}"` : "this chat has no project";
    const owns =
      owners.length === 0
        ? `backing ${kind} '${shownAs}' is linked to no project`
        : `backing ${kind} '${shownAs}' belongs to project ${owners.map((project) => `"${project.name}"`).join(", ")}`;
    return `${owns}; ${here}. Switch with project_current, or search from a chat in that project.`;
  } catch {
    return null;
  }
}

/**
 * Name the Projects an ordinary Fold source IS connected to when a chat in a
 * different Project selects it. This is the 2026-08-23 sibling of the Memory
 * Space finding above: the flat "not connected to the current project" told
 * the operator's agent nothing, because the source WAS connected -- to three
 * Projects the agent belongs to (Home, Player One, Mai development testing) -- while
 * the chat had fallen open to Default Project with no session_projects row. The
 * agent could not see the mismatch and wrote a false "platform bug" memory.
 *
 * Same deliberate trade as describeOutOfProjectRejection: the access decision
 * is unchanged, only the wording. Confirming an ordinary source's existence to
 * a caller who cannot search it is acceptable on a single-operator platform,
 * and naming the owning Projects plus a route is what turns an unactionable
 * refusal into a fixable one.
 */
export function describeUnconnectedSourceRejection(
  entry: EffectiveContextSources["rejected"][number],
  context: { projectId?: string },
): string | null {
  try {
    const source = getFoldSource(entry.sourceId);
    if (!source) {
      return null;
    }
    const currentProject = context.projectId ? getProject(context.projectId) : null;
    const here = currentProject ? `this chat is in project "${currentProject.name}"` : "this chat has no project";
    const owners = listFoldSourceProjectLinks(entry.sourceId)
      .map((link) => getProject(link.projectId)?.name)
      .filter((name): name is string => Boolean(name));
    if (owners.length === 0) {
      return (
        `source "${source.name}" is registered but connected to no project; ${here}. ` +
        "Connect it to this project to search it here"
      );
    }
    const ownerText = owners.map((name) => `"${name}"`).join(", ");
    return (
      `source "${source.name}" is connected to project ${ownerText}; ${here}. ` +
      "Switch with project_current, or connect the source to this project"
    );
  } catch {
    return null;
  }
}

/** How many searchable sources the unreachable-sources note names. */
const SEARCHABLE_LISTED = 8;

/**
 * The one line a search with unreachable pinned sources starts with (operator
 * ruling): which were ignored and why, in the refusal's own words, and what
 * this chat can search, the first eight and a count of the rest.
 */
export function unreachableSourcesNote(
  resolution: Pick<EffectiveContextSources, "rejected">,
  searchable: readonly string[],
  context?: RejectionContext,
): string {
  const listed = searchable.slice(0, SEARCHABLE_LISTED);
  const more = searchable.length - listed.length;
  const here =
    listed.length === 0
      ? "Nothing else is searchable here."
      : `Searchable here: ${listed.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
  return `Not searchable from this chat: ${describeSourceRejections(resolution, context)}. ${here}`;
}

export function formatSourceRejections(
  heading: string,
  resolution: Pick<EffectiveContextSources, "rejected">,
  context?: { projectId?: string; snapshot?: ContextSourceResourceSnapshot },
): string {
  return formatError(`${heading}: ${describeSourceRejections(resolution, context)}`);
}

type RejectionContext = {
  projectId?: string;
  snapshot?: ContextSourceResourceSnapshot;
  /** The name a search shows a source id by (`foldSourceRef`). */
  shownAs?: (sourceId: string) => string;
  /**
   * Sources this chat is already authorised to search (automatic + named-only),
   * used only to append a bounded close-match hint on `unknown_source` rejections.
   * Never widens access and never auto-searches.
   */
  hintCandidates?: readonly SearchableSourceHintCandidate[];
};

/** Each rejected source with its reason: `fold:x (reason), fold:y (reason)`. */
function describeSourceRejections(
  resolution: Pick<EffectiveContextSources, "rejected">,
  context?: RejectionContext,
): string {
  const reasonText: Record<EffectiveContextSources["rejected"][number]["reason"], string> = {
    unknown_source: "unknown source",
    unsupported_source_type: "unsupported source type",
    source_not_manageable:
      "a Fold project on a server this instance does not register; add it with fold_sources, with a key",
    memory_not_in_project: "backing Memory Space is outside the current project",
    memory_auto_access_denied: "Memory Space is not enabled for automatic search",
    memory_owned_by_another_agent:
      "Memory Space belongs to another agent; automatic search covers shared Spaces only, pin it by name to search it",
    memory_read_access_denied: "no read access to the backing Memory Space",
    workspace_not_in_project: "backing Workspace is outside the current project",
    resource_source_derived: "resource-derived sources are managed through project Memory Space/Workspace links",
    source_unavailable:
      "its Fold project no longer exists on its endpoint; clear it with " +
      "context_connections(action: remove_stale, kind: sources), or re-create the project in Fold",
    source_not_connected_to_project: "ordinary source is not connected to the current project",
  };
  const details = resolution.rejected
    .map((entry) => {
      const crossProject = entry.reason === "memory_not_in_project" || entry.reason === "workspace_not_in_project";
      const described =
        crossProject && context
          ? describeOutOfProjectRejection(entry, context)
          : entry.reason === "source_not_connected_to_project" && context
            ? describeUnconnectedSourceRejection(entry, context)
            : null;
      const shown = context?.shownAs?.(entry.sourceId) ?? entry.sourceId;
      const closeMatch =
        entry.reason === "unknown_source" && context?.hintCandidates?.length
          ? closestSearchableSource(shown, context.hintCandidates)
          : null;
      const closeMatchText = closeMatch
        ? `unknown source; did you mean ${closeMatch.ref}${closeMatch.slug && closeMatch.slug !== closeMatch.ref ? ` (slug: ${closeMatch.slug})` : ""}?`
        : null;
      const text = described ?? closeMatchText ?? reasonText[entry.reason];
      return `${shown} (${text})`;
    })
    .join(", ");
  return details;
}

export function formatProjectSourcesSummary(
  agentId: string,
  projectId: string,
  heading: string,
  sourceIds: string[],
): string {
  const ownership = buildSourceAgentIndex();
  const ownSourceId = getAgentOwnFoldSourceId(agentId);
  const { sources, visible, visibleIds } = buildProjectSourceManagementSnapshot(agentId, projectId);

  const lines: string[] = [];
  lines.push(`context_search: ${heading}`);
  lines.push("");
  const visibleSourceIds = sourceIds.filter((id) => visibleIds.has(id));
  if (visibleSourceIds.length === 0) {
    lines.push("  (no custom standalone Fold sources connected to this project)");
    return lines.join("\n");
  }
  for (const id of visibleSourceIds) {
    const s = sources.find((source) => source.id === id);
    if (!s) {
      continue;
    }
    const desc = s.description ? ` -- ${s.description}` : "";
    const tags = describeSourceTags(
      s.id,
      ownSourceId,
      ownership,
      visible.provenance[s.id]?.via === "instance_catalogue",
    );
    lines.push(`  * ${s.id}  | ${s.name}${desc}${tags}`);
  }
  return lines.join("\n");
}
