/**
 * context_search -- unified context search tool.
 *
 * Fans out queries to all configured sources in parallel and returns
 * compact, plain-text results the LLM can scan in one pass.
 *
 * Built-in providers (FTS5, skills) always run.
 * Dynamic sources (Fold projects) run based on agent defaults or explicit selection.
 */

import {
  addAgentDefaults,
  buildSourceAgentIndex,
  ensureSourcesSynced,
  getAgentFoldStatus,
  getAgentMemorySystemSourceIds,
  getAgentOwnFoldSourceId,
  getAgentSourceIds,
  getClientForSource,
  getMemorySystemProvenanceByFoldSlug,
  type MemoryProvenance,
  getSource,
  listSources,
  removeAgentDefaults,
  setAgentDefaults,
  syncSources,
  type AgentFoldStatus,
  type ContextSource,
} from "../context-sources.js";
import {
  querySearchIndex,
  type SearchQueryResult,
} from "../events/search-indexer.js";
import { searchSkills, type SearchableSkill } from "../skills-sync.js";
import { formatSearchableSkillLocation } from "../skill-output.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { resolveEffectiveHintedSkills } from "../prompt-config.js";
import { searchTools } from "../tool-registry.js";
import { searchFlows, type SearchableFlow } from "../flowSearch.js";
import {
  searchFlowRuntime,
  type FlowRuntimeHit,
} from "../flowRuntimeSearch.js";
import {
  searchForgeTemplates,
  listForgeTemplatesByCategory,
  renderTemplateSection,
} from "../forge-templates.js";
import {
  getAllAgentProfiles,
  type AgentProfile,
} from "../agent-registry.js";
import { getAgentWorkspaceIdSync, workspaceGetDefault } from "./workspace-manager.js";
import {
  type FoldSearchResult,
} from "./fold-client.js";
import { gateWidthFromEnv, type GateRunOptions } from "../request-gate.js";
import {
  flowProjectEntityId,
  getSessionProjectId,
  listProjectSkills,
  projectMembershipSet,
  readProjectSkillsConfig,
} from "../projects.js";
import { sessionIndexProjectMembershipSet } from "../session-index.js";
import {
  filterSearchHitsForProject,
  type ProjectSearchMembership,
} from "../rpc/search-events.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_FTS5_TIMEOUT_MS = 5000;
/**
 * Fold per-source execution deadline, measured AFTER admission by the
 * per-endpoint gate (see fold-client / request-gate). Post-admission, a
 * gated search competes with at most gate-width-1 others, so 3500ms covers
 * the realistic worst case; the old 2000ms was measured across queue wait
 * and manufactured spurious timeouts under fan-out.
 */
const DEFAULT_FOLD_TIMEOUT_MS = 3500;
/**
 * Max dynamic (Fold) sources one search fans out to, and the ceiling on an
 * agent's stored defaults. Every fold source is one remote request per query
 * per call against a ~0.2-CPU container; 8 sources x 2 queries = 16 remote
 * sub-searches is already generous against the skill's own 3-5 guidance.
 * Pinned `sources:[...]` beyond this fail fast; default-resolved lists are
 * trimmed by priority with a warning (memory-system grants union in at
 * search time, outside the agent's control -- erroring mid-task would teach
 * retry-thrash, not source hygiene).
 */
const MAX_SEARCH_SOURCES = 8;
const DEFAULT_FTS5_LIMIT = 5;
const DEFAULT_SKILLS_LIMIT = 2;
const DEFAULT_FLOWS_LIMIT = 2;
const DEFAULT_TRIGGERS_LIMIT = 2;
const DEFAULT_FOLD_LIMIT = 5;
const DEFAULT_TOOLS_LIMIT = 2;
// Keep template hits a light garnish on regular searches -- the Forge
// matching flow explicitly asks for more (providers.forge_templates 10-20,
// verbose + relaxed).
const DEFAULT_FORGE_TEMPLATES_LIMIT = 3;
// Existing-team-agent hits: capped and overridable like every other provider
// so a regular search can dial them down or off (providers.agents:0). Both
// this and forge_templates default to <=5 to keep regular results low-noise --
// only genuinely-scored matches surface (the primary-field gate stays on).
const DEFAULT_AGENTS_LIMIT = 5;

/** How many results to fetch from Fold before banding trims them */
const FOLD_RAW_FETCH = 10;
/** Score gap that starts a new band (e.g. 0.05 = 5% cosine distance) */
const FOLD_BAND_WIDTH = 0.05;
/** Hard ceiling per source even if banding wants more */
const FOLD_HARD_CEILING = 10;
/**
 * How many grouped same-file sections to list under a hit. Each is just a
 * pointer (line range + score), not a full snippet, so it's cheap -- show all
 * the server gives us (it caps related_sections at 5).
 */
const FOLD_SECTIONS_SHOWN = 5;

/**
 * Per-call admission budget for the remote (gated) providers: a sub-search
 * not admitted to its backend gate within this window is shed and reported
 * as "skipped (search backend at capacity)" -- distinct from a timeout --
 * so a pile-up degrades to partial results instead of a wall of blind
 * timeout errors. CONTEXT_SEARCH_BUDGET_MS overrides; 0 disables shedding.
 */
function searchCallBudgetMs(): number | undefined {
  // gateWidthFromEnv's "<= 0 -> unbounded" sentinel maps to "no deadline" here.
  const v = gateWidthFromEnv("CONTEXT_SEARCH_BUDGET_MS", 12_000);
  return Number.isFinite(v) ? v : undefined;
}

const ALL_FTS5_TYPES = [
  "job",
  "task",
  "session",
  "session_message",
  "workspace_file",
  "agent",
  "skill",
];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ContextSearchParams = {
  query?: string;
  query2?: string;
  keywords?: string;
  sources?: string[];
  limit?: number;
  timeout?: number;
  types?: string[];
  after?: string;
  before?: string;
  providers?: {
    fold?: number;
    fts5?: number;
    skills?: number;
    flows?: number;
    triggers?: number;
    tools?: number;
    forge_templates?: number;
    agents?: number;
  };
  /** Expand forge_templates hits to their full catalogue section (description,
   *  strengths, capabilities, will-nots, skills) instead of a one-line snippet.
   *  The Forge matching flow sets this; regular searches stay compact. */
  verbose?: boolean;
  /** Loosen forge_templates matching (waive the primary-field gate) so weaker
   *  matches surface. The Forge matching flow sets this; regular searches
   *  stay strict -- no match means no result. */
  relaxed?: boolean;
  action?: "sources" | "sync" | "set_defaults" | "add_defaults" | "remove_defaults";
  sourceIds?: string[];
};

type UnifiedResult = {
  provider: string;
  type?: string;
  score?: number;
  path: string;
  snippet: string;
  /**
   * Extra sections of the SAME file that also matched, grouped by Fold under
   * this (best) hit (server >= 0.5.24). Carried through so the agent sees a
   * file matched in several places and can read each span directly, rather
   * than us collapsing them to one line. Each entry is a line range + score.
   */
  sections?: Array<{ range: string; score?: number }>;
};

export type ProjectContextSearchScope = ProjectSearchMembership & {
  projectId: string;
  flows: Set<string>;
};

/** Resolve the current chat's project once, then reuse the same membership
 * snapshot across every entity-backed provider in a context_search call. */
export function buildProjectContextSearchScope(projectId: string): ProjectContextSearchScope {
  return {
    projectId,
    agents: projectMembershipSet(projectId, "agent"),
    workspaces: projectMembershipSet(projectId, "workspace"),
    jobs: projectMembershipSet(projectId, "job"),
    sessions: sessionIndexProjectMembershipSet(projectId),
    flows: projectMembershipSet(projectId, "flow"),
  };
}

export function projectScopeIncludesFlow(
  scope: ProjectContextSearchScope,
  workspaceId: string | undefined,
  flowName: string,
): boolean {
  return typeof workspaceId === "string" &&
    scope.flows.has(flowProjectEntityId(workspaceId, flowName));
}

export function projectScopeIncludesRuntimeHit(
  scope: ProjectContextSearchScope,
  hit: FlowRuntimeHit,
): boolean {
  if (hit.kind === "provider") return scope.workspaces.has(hit.workspaceId);
  return projectScopeIncludesFlow(scope, hit.workspaceId, hit.flowName);
}

/** Remove lower-scope indexed skills shadowed by the active project's catalogue. */
export function filterProjectSkillShadows(
  hits: Array<Record<string, unknown>>,
  projectSkillNames?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
  if (!projectSkillNames?.size) return hits;
  return hits.filter((hit) =>
    hit.type !== "skill" || !projectSkillNames.has(String(hit.skill_key ?? "")));
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export function createContextSearchTool(
  agentId: string,
  workspaceDir?: string,
  sessionKey?: string,
) {
  return {
    name: "context_search",
    label: "Context Search",
    description:
      "Unified search across all sources: Fold (semantic), FTS5 (jobs, tasks, sessions, messages, files, agents, skills), skill matching, Flowdown flow source matching, Flowdown runtime matching (registered event providers + trigger subscriptions), and Forge gallery templates. Entity-backed results are limited to the current chat's project. One call, all sources, parallel execution.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Natural language query for semantic/vector search (Fold). If keywords is omitted, also used for keyword backends.",
        },
        query2: {
          type: "string",
          description:
            "Optional second query from a GENUINELY DIFFERENT angle. Highest-value use: concrete task + meta/catalogue (\"upload telegram voice note and transcribe\" + \"skill for channel file handling\") -- hits live skill/tool/flow catalogues directly. Also: literal-vs-symptom, implementation-vs-concept, your-phrasing-vs-operator-phrasing. Skip when the first query is the only obvious framing -- do NOT add a paraphrase.",
        },
        keywords: {
          type: "string",
          description:
            "Keywords for text search (FTS5, skills, flows). If omitted, falls back to query. If provided without query, semantic sources are skipped.",
        },
        sources: {
          type: "array",
          items: { type: "string" },
          description:
            "Dynamic source IDs to search (e.g. [\"fold:agency-agent\"]). Overrides agent defaults for this call. Max 8 -- more fails fast.",
        },
        limit: {
          type: "number",
          description: "Total result cap across all providers.",
        },
        timeout: {
          type: "number",
          description:
            "Override all provider timeouts in ms. Defaults: 2000 (in-process providers), 3500 (Fold sources), 5000 (fts5). Fold/fts5 deadlines are measured after backend admission, not queue wait.",
        },
        types: {
          type: "array",
          items: { type: "string" },
          description:
            'FTS5 document types to search. Default: all. Options: "job", "task", "session", "session_message", "workspace_file", "agent", "skill".',
        },
        after: {
          type: "string",
          description:
            "ISO date, e.g. \"2026-04-01\" (a full RFC 3339 datetime also works). Only return results created/updated on or after this date; a bare date is read as 00:00 UTC, so the named day is included. Disables skills search (no timestamps).",
        },
        before: {
          type: "string",
          description:
            "ISO date, e.g. \"2026-04-01\" (a full RFC 3339 datetime also works). Only return results created/updated before this date; a bare date is read as 00:00 UTC, so the named day onward is excluded. Disables skills search (no timestamps).",
        },
        providers: {
          type: "object",
          properties: {
            fold: {
              type: "number",
              description: "Max results per Fold source (0 = skip). Default: 3.",
            },
            fts5: {
              type: "number",
              description: "Max FTS5 results (0 = skip). Default: 5.",
            },
            skills: {
              type: "number",
              description: "Max skill results (0 = skip). Default: 2.",
            },
            flows: {
              type: "number",
              description: "Max Flowdown flow results (0 = skip). Default: 2. Workspace-local only.",
            },
            triggers: {
              type: "number",
              description:
                "Max Flowdown runtime hits (registered event providers + trigger subscriptions) (0 = skip). Default: 2.",
            },
            tools: {
              type: "number",
              description: "Max agent-tool matches (0 = skip). Default: 2.",
            },
            forge_templates: {
              type: "number",
              description:
                "Max Forge gallery template results (0 = skip). Default: 3. " +
                "The Forge matching flow asks for 10-20 together with verbose + relaxed.",
            },
            agents: {
              type: "number",
              description:
                "Max existing-team-agent matches (0 = skip). Default: 5. " +
                "Dial down or set 0 to cut agent-suggestion noise from a regular search.",
            },
          },
          description: "Per-provider result limit overrides.",
        },
        verbose: {
          type: "boolean",
          description:
            "Expand each forge_templates hit to its full catalogue section (description, strengths, " +
            "capabilities, will-nots, skills) instead of a one-line snippet. Use when matching an operator's " +
            "intent to agent templates (the Forge flow); leave off for regular searches.",
        },
        relaxed: {
          type: "boolean",
          description:
            "Loosen forge_templates matching so weaker (secondary-field / synonym-only) matches surface. " +
            "Use with `verbose` in the Forge matching flow; regular searches stay strict.",
        },
        action: {
          type: "string",
          enum: ["sources", "sync", "set_defaults", "add_defaults", "remove_defaults"],
          description:
            "Management action. sources: list available (marks yours/agent owners). sync: re-discover from Fold. set_defaults: replace this agent's selections. add_defaults: append without dropping existing. remove_defaults: drop specific sources.",
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Source IDs for set_defaults / add_defaults / remove_defaults.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const p = params as ContextSearchParams;
      try {
        // context_search is not reachable by sandboxed agents -- they are
        // restricted to a `sandbox_`-prefixed toolset (which excludes this
        // tool) and use the dedicated sandbox_search / sandbox_skills_* tools
        // instead. No in-tool sandbox clamp is needed here.

        // Management actions
        if (p.action === "sources") return handleSources(agentId);
        if (p.action === "sync") return handleSync(agentId);
        if (p.action === "set_defaults")
          return handleSetDefaults(agentId, p.sourceIds ?? []);
        if (p.action === "add_defaults")
          return handleAddDefaults(agentId, p.sourceIds ?? []);
        if (p.action === "remove_defaults")
          return handleRemoveDefaults(agentId, p.sourceIds ?? []);

        // Search mode -- need at least query or keywords
        if (!p.query && !p.keywords) {
          return handleSources(agentId);
        }

        return handleSearch(
          agentId,
          p,
          workspaceDir,
          sessionKey ? getSessionProjectId(sessionKey) : undefined,
        );
      } catch (error) {
        return formatError((error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Management actions
// ---------------------------------------------------------------------------

// Cross-reference appended to the sources / sync output. Agents reach for
// `context_search` source management when asked to change "their searches", but
// memory SYSTEMS are a separate registry with their own ACLs. Without this
// pointer an agent that can't find a memory space here wrongly concludes it
// "doesn't exist" (observed with rhea hunting for an operator KB she couldn't read).
const MEMORY_SYSTEMS_HINT =
  "\nMemory systems are SEPARATE from these Fold sources. Looking for a memory space / " +
  "knowledge base (an operator KB, another agent's memory)? `memory_system_list` lists EVERY " +
  "memory system (title, purpose, owner) — including ones you can't read — then " +
  "`memory_system_search_access({ slug, include: true })` adds one you can read to your search. " +
  "A memory that's in that list but you can't read EXISTS and belongs to another agent: ask the " +
  "operator for read access; don't report it as missing.";

async function handleSources(agentId: string): Promise<string> {
  await ensureSourcesSynced();
  const sources = listSources();
  const defaults = new Set(getAgentSourceIds(agentId));
  const ownership = buildSourceAgentIndex();
  const ownSourceId = getAgentOwnFoldSourceId(agentId);

  const lines: string[] = [];
  lines.push(
    `context_search: sources | ${sources.length} dynamic available | ${defaults.size}/${MAX_SEARCH_SOURCES} selected`,
  );
  lines.push("");
  lines.push("Built-in (always active):");
  lines.push(
    "  fts5      | Full-text keyword search: jobs, tasks, sessions, messages, files, agents, skills",
  );
  lines.push(
    "              Types: job, task, session, session_message, workspace_file, agent, skill",
  );
  lines.push(
    "  skills    | Stemmed skill matching by capability description",
  );
  lines.push(
    "  flows     | Stemmed Flowdown flow matching (workspace-local FLOW.md source files)",
  );
  lines.push(
    "  triggers  | Stemmed Flowdown runtime matching: registered event providers + trigger subscriptions",
  );
  lines.push(
    "  forge_templates | Token-match over the Forge gallery catalogue (bundled agent packs)",
  );
  lines.push(
    "  agents    | Live agent profile matching (existing team agents)",
  );
  lines.push("");
  lines.push("Dynamic (semantic/vector):");

  if (sources.length === 0) {
    lines.push("  (none discovered -- call context_search({ action: \"sync\" }) to discover)");
  } else {
    for (const s of sources) {
      const marker = defaults.has(s.id) ? "* " : "  ";
      const desc = s.description ? ` -- ${s.description}` : "";
      const tags = describeSourceTags(s.id, ownSourceId, ownership);
      lines.push(`  ${marker}${s.id}  | ${s.name}${desc}${tags}`);
    }
    lines.push("");
    lines.push("Markers: * = in this agent's defaults, (yours) = your agent-workspace's Fold project, (agent: <id>) = another agent's project");
  }

  lines.push("");
  lines.push("Configure your defaults:");
  lines.push('  set_defaults    -- replace selections    -> { action: "set_defaults", sourceIds: ["fold:..."] }');
  lines.push('  add_defaults    -- append to selections  -> { action: "add_defaults", sourceIds: ["fold:..."] }');
  lines.push('  remove_defaults -- drop selections       -> { action: "remove_defaults", sourceIds: ["fold:..."] }');
  lines.push(MEMORY_SYSTEMS_HINT);

  return lines.join("\n");
}

function describeSourceTags(
  sourceId: string,
  ownSourceId: string | null,
  ownership: Map<string, { agentId: string; workspaceName: string }>,
): string {
  if (sourceId === ownSourceId) return "  (yours)";
  const owner = ownership.get(sourceId);
  if (owner) return `  (agent: ${owner.agentId})`;
  return "";
}

async function handleSync(agentId: string): Promise<string> {
  const { synced, sources } = await syncSources();
  const defaults = new Set(getAgentSourceIds(agentId));

  const lines: string[] = [];
  lines.push(`context_search: sync complete | ${synced} sources synced`);
  lines.push("");
  for (const s of sources) {
    const marker = defaults.has(s.id) ? "* " : "  ";
    const desc = s.description ? ` -- ${s.description}` : "";
    lines.push(`  ${marker}${s.id}  | ${s.name}${desc}`);
  }
  if (defaults.size > 0) {
    lines.push("");
    lines.push("* = in this agent's defaults");
  }
  lines.push(MEMORY_SYSTEMS_HINT);

  return lines.join("\n");
}

async function handleSetDefaults(
  agentId: string,
  sourceIds: string[],
): Promise<string> {
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }
  if (sourceIds.length > MAX_SEARCH_SOURCES) {
    return formatError(
      `too many sources: ${sourceIds.length} requested, max ${MAX_SEARCH_SOURCES} defaults. ` +
        `Every fold source is one remote request per query per call -- pick the ones that matter, ` +
        `and pin sources:[...] per call for one-off wide searches.`,
    );
  }

  const validation = await validateSourceIds(sourceIds);
  if (validation) return validation;

  setAgentDefaults(agentId, sourceIds);
  return formatDefaultsSummary(agentId, "defaults saved", sourceIds);
}

async function handleAddDefaults(
  agentId: string,
  sourceIds: string[],
): Promise<string> {
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  const validation = await validateSourceIds(sourceIds);
  if (validation) return validation;

  const before = new Set(getAgentSourceIds(agentId));
  const union = new Set([...before, ...sourceIds]);
  if (union.size > MAX_SEARCH_SOURCES) {
    return formatError(
      `too many sources: adding these would make ${union.size} defaults (max ${MAX_SEARCH_SOURCES}). ` +
        `Current: ${[...before].join(", ") || "(none)"}. ` +
        `remove_defaults first, or pin sources:[...] per call for one-off searches.`,
    );
  }
  addAgentDefaults(agentId, sourceIds);
  const after = getAgentSourceIds(agentId);
  const added = sourceIds.filter((id) => !before.has(id));
  const skipped = sourceIds.filter((id) => before.has(id));

  const heading =
    added.length === 0
      ? `defaults unchanged | ${after.length} selected (all requested already in defaults)`
      : `defaults updated | added ${added.length} | ${after.length} selected`;
  const note = skipped.length > 0 ? ` (already present: ${skipped.join(", ")})` : "";
  return formatDefaultsSummary(agentId, `${heading}${note}`, after);
}

async function handleRemoveDefaults(
  agentId: string,
  sourceIds: string[],
): Promise<string> {
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  const before = new Set(getAgentSourceIds(agentId));
  const removed = sourceIds.filter((id) => before.has(id));
  removeAgentDefaults(agentId, sourceIds);
  const after = getAgentSourceIds(agentId);

  const heading =
    removed.length === 0
      ? `defaults unchanged | ${after.length} selected (none of the requested sources were in defaults)`
      : `defaults updated | removed ${removed.length} | ${after.length} selected`;
  return formatDefaultsSummary(agentId, heading, after);
}

async function validateSourceIds(sourceIds: string[]): Promise<string | null> {
  const missing = sourceIds.filter((id) => !getSource(id));
  if (missing.length === 0) return null;

  await ensureSourcesSynced();
  const stillMissing = missing.filter((id) => !getSource(id));
  if (stillMissing.length === 0) return null;

  return `context_search: error | unknown sources: ${stillMissing.join(", ")}`;
}

function formatDefaultsSummary(
  agentId: string,
  heading: string,
  sourceIds: string[],
): string {
  const ownership = buildSourceAgentIndex();
  const ownSourceId = getAgentOwnFoldSourceId(agentId);

  const lines: string[] = [];
  lines.push(`context_search: ${heading}`);
  lines.push("");
  if (sourceIds.length === 0) {
    lines.push("  (no defaults configured)");
    return lines.join("\n");
  }
  for (const id of sourceIds) {
    const s = getSource(id);
    if (!s) continue;
    const desc = s.description ? ` -- ${s.description}` : "";
    const tags = describeSourceTags(s.id, ownSourceId, ownership);
    lines.push(`  * ${s.id}  | ${s.name}${desc}${tags}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export async function handleSearch(
  agentId: string,
  params: ContextSearchParams,
  workspaceDir?: string,
  projectId?: string,
): Promise<string> {
  const startTime = performance.now();
  const firstRun = await ensureSourcesSynced();

  // No configured sources: try to auto-attach the agent's own Fold project
  // (mapped via workspace.foldProjectId). If the workspace has a project
  // attached but it isn't in the source list yet, run one sync and retry --
  // this catches "operator just attached Fold a moment ago" cases. If that
  // still doesn't resolve, block search and explain what to do (often:
  // ask the operator to attach a Fold memory to this agent).
  let autoAttached: string | null = null;
  let agentHasDefaults =
    (params.sources ?? getAgentSourceIds(agentId)).length > 0;
  if (!agentHasDefaults && !params.sources) {
    let status = getAgentFoldStatus(agentId);
    if (status.kind === "fold_attached_unsynced") {
      await syncSources();
      status = getAgentFoldStatus(agentId);
    }
    if (status.kind === "fold_attached_synced") {
      addAgentDefaults(agentId, [status.sourceId]);
      autoAttached = status.sourceId;
      agentHasDefaults = true;
    }
  }
  if (!agentHasDefaults) {
    const elapsed = Math.round(performance.now() - startTime);
    return formatFirstRunSetup(agentId, getAgentFoldStatus(agentId), elapsed, firstRun);
  }

  // Two-query mode: when query2 is set, per-provider defaults halve so total
  // output stays roughly comparable to single-query mode. User-supplied
  // provider caps always win.
  const hasQuery2 = !!params.query2;
  const providerDefaults = hasQuery2
    ? { fts5: 3, skills: 1, tools: 1, flows: 1, triggers: 1, fold: 3, forge_templates: 2, agents: 2 }
    : {
        fts5: DEFAULT_FTS5_LIMIT,
        skills: DEFAULT_SKILLS_LIMIT,
        tools: DEFAULT_TOOLS_LIMIT,
        flows: DEFAULT_FLOWS_LIMIT,
        triggers: DEFAULT_TRIGGERS_LIMIT,
        fold: DEFAULT_FOLD_LIMIT,
        forge_templates: DEFAULT_FORGE_TEMPLATES_LIMIT,
        agents: DEFAULT_AGENTS_LIMIT,
      };

  const timeoutMs = params.timeout ?? DEFAULT_TIMEOUT_MS;
  const limits = {
    fts5: params.providers?.fts5 ?? providerDefaults.fts5,
    skills: params.providers?.skills ?? providerDefaults.skills,
    tools: params.providers?.tools ?? providerDefaults.tools,
    flows: params.providers?.flows ?? providerDefaults.flows,
    triggers: params.providers?.triggers ?? providerDefaults.triggers,
    fold: params.providers?.fold ?? providerDefaults.fold,
    forge_templates:
      params.providers?.forge_templates ?? providerDefaults.forge_templates,
    agents: params.providers?.agents ?? providerDefaults.agents,
  };

  // Time filters
  const after = params.after;
  const before = params.before;
  const hasTimeFilter = !!after || !!before;

  // Resolve FTS5 types
  const types = params.types ?? ALL_FTS5_TYPES;

  // Resolve dynamic sources. When the caller doesn't pin `sources`, the
  // default fan-out is the union of the agent's managed defaults AND every
  // memory system it has marked search-default (`s:true`) — so the Memory
  // toggle on the agent page directly controls what gets searched, with no
  // "tell the agent to use it" step.
  // Memory-system grants come FIRST: they are operator-controlled (the Memory
  // toggle on the agent page), so the MAX_SEARCH_SOURCES trim below must never
  // silently drop them in favour of agent-managed defaults.
  const dynamicSourceIds =
    params.sources ??
    Array.from(new Set([
      ...getAgentMemorySystemSourceIds(agentId, projectId),
      ...getAgentSourceIds(agentId),
    ]));
  const foldSources: ContextSource[] = [];
  for (const id of dynamicSourceIds) {
    const s = getSource(id);
    if (s && s.type === "fold") foldSources.push(s);
  }

  // Source-count ceiling. An explicitly pinned oversized list is the caller's
  // specific request -- fail fast before any promise is created. A
  // default-resolved list (agent defaults, priority-ordered, plus
  // memory-system grants) is trimmed instead: refusing a mid-task search over
  // state the agent may not control teaches retry-thrash, not hygiene.
  let trimmedSources: string[] = [];
  if (foldSources.length > MAX_SEARCH_SOURCES) {
    if (params.sources) {
      return formatError(
        `too many sources: ${foldSources.length} pinned, max ${MAX_SEARCH_SOURCES} -- split into two searches or trim the list`,
      );
    }
    trimmedSources = foldSources.splice(MAX_SEARCH_SOURCES).map((s) => s.id);
  }

  const agentRole = resolveAgentSkillRole(agentId) ?? undefined;
  const projectScope = projectId ? buildProjectContextSearchScope(projectId) : undefined;
  const projectSkillNames = projectId
    ? new Set(
        (await listProjectSkills(projectId).catch(() => []))
          .filter((skill) => skill.library === "skills")
          .map((skill) => skill.name),
      )
    : undefined;

  // Resolve the agent's effective hint list once per call -- searchSkills
  // applies a small nudge to hinted skills so near-tie matches surface the
  // agent's own toolkit first. Cheap: getPromptConfigCached is cached.
  const hintedSkills = await resolveEffectiveHintedSkills(agentId, workspaceDir);
  if (projectId) {
    const projectConfig = await readProjectSkillsConfig(projectId).catch(() => null);
    for (const skillName of projectConfig?.hinted ?? []) hintedSkills.add(skillName);
  }

  // Track skipped providers for time filtering (shared across both queries)
  const skipped: string[] = [];
  if (hasTimeFilter) {
    if (limits.skills > 0) skipped.push("skills (no timestamp support)");
    if (limits.tools > 0) skipped.push("tools (no timestamp support)");
    if (limits.flows > 0 && workspaceDir) skipped.push("flows (no timestamp support)");
    if (limits.triggers > 0) skipped.push("triggers (no timestamp support)");
    if (limits.forge_templates > 0) skipped.push("forge_templates (no timestamp support)");
    if (limits.agents > 0) skipped.push("agents (no timestamp support)");
  }

  // Two query buckets: q1 always runs, q2 runs only when params.query2 is set.
  // Each bucket gets its own result/error set so output can group them under
  // "Angle 1" / "Angle 2" headers. Within a bucket: existing dedup +
  // interleave. Across buckets: no dedup -- a file hitting from two angles
  // is signal, not noise.
  const buckets: Array<{
    query?: string;
    keywords?: string;
    results: UnifiedResult[];
    errors: string[];
  }> = [];

  type TaggedSearch = {
    bucketIdx: number;
    label: string;
    timeoutMs: number;
    /**
     * Remote providers (fold, fts5) enforce their own deadline through the
     * backend gate (post-admission abort) -- they are NOT wrapped in the
     * wall-clock withTimeout race, which would count queue wait against the
     * deadline and leak the request it abandons.
     */
    gated?: boolean;
    promise: Promise<UnifiedResult[]>;
  };
  const searches: TaggedSearch[] = [];
  const admitWithinMs = searchCallBudgetMs();

  const queryInputs: Array<{ query?: string; keywords: string }> = [
    { query: params.query, keywords: params.keywords ?? params.query ?? "" },
  ];
  if (hasQuery2) {
    // query2 is a natural-language angle; reuse it for keyword backends too,
    // mirroring the query -> keywords fallback for query1.
    queryInputs.push({ query: params.query2, keywords: params.query2! });
  }

  for (let idx = 0; idx < queryInputs.length; idx++) {
    const { query, keywords } = queryInputs[idx];
    buckets.push({ query, keywords, results: [], errors: [] });

    if (!query && !keywords) continue;

    if (limits.fts5 > 0 && keywords) {
      const fts5TimeoutMs = params.timeout ?? DEFAULT_FTS5_TIMEOUT_MS;
      searches.push({
        bucketIdx: idx,
        label: "fts5",
        timeoutMs: fts5TimeoutMs,
        gated: true,
        promise: searchFts5(
          keywords,
          types,
          limits.fts5,
          after,
          before,
          { timeoutMs: fts5TimeoutMs, admitWithinMs },
          projectScope,
          projectSkillNames,
        ),
      });
    }

    if (limits.skills > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "skills",
        timeoutMs,
        promise: searchSkillsProvider(
          keywords,
          limits.skills,
          workspaceDir,
          agentRole,
          hintedSkills,
          projectId,
          agentId,
        ),
      });
    }

    if (limits.tools > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "tools",
        timeoutMs,
        promise: searchToolsProvider(keywords, limits.tools),
      });
    }

    if (limits.flows > 0 && keywords && workspaceDir && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "flows",
        timeoutMs,
        promise: searchFlowsProvider(keywords, limits.flows, workspaceDir, agentId, projectScope),
      });
    }

    if (limits.triggers > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "triggers",
        timeoutMs,
        promise: searchTriggersProvider(keywords, limits.triggers, projectScope),
      });
    }

    if (limits.forge_templates > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "forge_templates",
        timeoutMs,
        promise: searchForgeTemplatesProvider(keywords, limits.forge_templates, {
          verbose: params.verbose === true,
          relaxed: params.relaxed === true,
        }),
      });
    }

    if (limits.agents > 0 && keywords && !hasTimeFilter) {
      searches.push({
        bucketIdx: idx,
        label: "agents",
        timeoutMs,
        promise: searchAgentsProvider(keywords, limits.agents, projectScope),
      });
    }

    if (query && limits.fold > 0) {
      const foldTimeoutMs = params.timeout ?? DEFAULT_FOLD_TIMEOUT_MS;
      for (const source of foldSources) {
        searches.push({
          bucketIdx: idx,
          label: source.id,
          timeoutMs: foldTimeoutMs,
          gated: true,
          promise: searchFoldSource(source, query, limits.fold, after, before, {
            timeoutMs: foldTimeoutMs,
            admitWithinMs,
          }),
        });
      }
    }
  }

  // Single fan-out across all buckets' searches. Gated (remote) providers
  // enforce their own post-admission deadline; only in-process providers get
  // the wall-clock race.
  const settled = await Promise.allSettled(
    searches.map(({ promise, timeoutMs: providerTimeoutMs, gated }) =>
      gated ? promise : withTimeout(promise, providerTimeoutMs),
    ),
  );

  let backpressureSkips = 0;
  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    const { bucketIdx, label } = searches[i];
    if (outcome.status === "fulfilled") {
      buckets[bucketIdx].results.push(...outcome.value);
    } else {
      const reason = outcome.reason;
      // Classify by error name, not instanceof: gate errors may cross bundle
      // copies, and an abort can surface as a DOMException (not an Error).
      const name = (reason as { name?: unknown } | null | undefined)?.name;
      if (name === "GateSkippedError") {
        backpressureSkips++;
        buckets[bucketIdx].errors.push(`[${label}] skipped (search backend at capacity)`);
      } else if (name === "TimeoutError" || name === "GateTimeoutError") {
        buckets[bucketIdx].errors.push(`[${label}] timed out (${searches[i].timeoutMs}ms)`);
      } else {
        const msg = reason instanceof Error ? reason.message : String(reason);
        buckets[bucketIdx].errors.push(`[${label}] error: ${msg}`);
      }
    }
  }

  // Per-bucket dedup + interleave + cap. Default total limit scales with
  // fold source count. When the caller PINS explicit provider caps (the Forge
  // matching flow sends forge_templates:20 with the rest 0), honour their SUM
  // so the round-robin interleave can't evict requested results and "ask for
  // 20" silently returns ~17. `agents` runs at its default when not pinned, so
  // add its effective limit as headroom in that case (avoids double-counting
  // when it IS pinned, since then it's already in the sum). Regular searches
  // (no explicit caps) keep the fold-scaled default.
  const explicitProviderCaps = Object.values(params.providers ?? {}).filter(
    (n): n is number => typeof n === "number" && Number.isFinite(n),
  );
  const explicitSum = explicitProviderCaps.reduce((a, b) => a + b, 0);
  const agentsHeadroom =
    params.providers?.agents === undefined ? limits.agents : 0;
  const perBucketLimit =
    params.limit ??
    Math.max(
      7 + foldSources.length * providerDefaults.fold,
      explicitProviderCaps.length > 0 ? explicitSum + agentsHeadroom : 0,
    );
  for (const b of buckets) {
    const deduped = deduplicateResults(b.results);
    b.results = interleaveAndCap(deduped, perBucketLimit);
  }

  const elapsed = Math.round(performance.now() - startTime);

  return formatResults({
    buckets,
    skipped,
    elapsed,
    firstRun,
    agentId,
    agentHasDefaults: dynamicSourceIds.length > 0 || !!params.sources,
    autoAttached,
    backpressureSkips,
    trimmedSources,
  });
}

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

async function searchFts5(
  keywords: string,
  types: string[],
  limit: number,
  after?: string,
  before?: string,
  gateOpts?: GateRunOptions,
  projectScope?: ProjectContextSearchScope,
  projectSkillNames?: ReadonlySet<string>,
): Promise<UnifiedResult[]> {
  // Build filters
  const filterParts: string[] = [];
  if (types.length > 0 && types.length < ALL_FTS5_TYPES.length) {
    const typeClause = types.map((t) => `type = "${t}"`).join(" OR ");
    filterParts.push(types.length > 1 ? `(${typeClause})` : typeClause);
  }
  if (after) filterParts.push(`updated_at >= "${after}"`);
  if (before) filterParts.push(`updated_at <= "${before}"`);

  const filter = filterParts.length > 0 ? filterParts.join(" AND ") : undefined;

  const result: SearchQueryResult = await querySearchIndex(
    {
      q: keywords,
      filter,
      limit: projectScope ? Math.min(Math.max(limit * 4, limit), 200) : limit,
    },
    gateOpts,
  );

  const projectHits = projectScope
    ? filterSearchHitsForProject(result.hits, projectScope)
    : result.hits;
  const unshadowedHits = filterProjectSkillShadows(projectHits, projectSkillNames);
  const hits = unshadowedHits.slice(0, limit);

  return hits
    .map((hit) => {
      const docType = (hit.type as string) ?? "";
      const path = buildFts5Path(hit, docType);
      const snippet = buildFts5Snippet(hit, docType);

      // Skip results with no useful content
      if (!snippet) return null;

      return {
        provider: "fts5",
        type: docType,
        path,
        snippet,
      } as UnifiedResult;
    })
    .filter((r): r is UnifiedResult => r !== null);
}

async function searchSkillsProvider(
  keywords: string,
  limit: number,
  workspaceDir?: string,
  agentRole?: ReturnType<typeof resolveAgentSkillRole>,
  hintedSkills?: Set<string>,
  projectId?: string,
  agentId?: string,
): Promise<UnifiedResult[]> {
  const results = await searchSkills(
    keywords,
    limit,
    workspaceDir,
    agentRole ?? undefined,
    hintedSkills,
    { projectId, workspaceDir, agentId },
  );
  return results.map((s: SearchableSkill) => ({
    provider: "skills",
    path: formatSearchableSkillLocation(s),
    // Skill descriptions are the agent's signal for whether to load the skill --
    // truncating them mid-sentence drops the trigger criteria ("Load when X")
    // and forces a wasteful skills_load round-trip just to read what would
    // have decided the call. Show the full text; whitespace still collapsed.
    snippet: (s.description ?? "").replace(/\s+/g, " ").trim(),
  }));
}

async function searchToolsProvider(
  keywords: string,
  limit: number,
): Promise<UnifiedResult[]> {
  const results = searchTools(keywords, limit);
  return results.map((t) => ({
    provider: "tools",
    type: t.source, // "plugin" | "openclaw"
    path: t.name,
    snippet: truncate(t.description, 200),
  }));
}

async function searchFlowsProvider(
  keywords: string,
  limit: number,
  workspaceDir: string,
  agentId: string,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  // Also search the default workspace's flows as a shared/global library.
  // Agent-local hits get a boost inside searchFlows().
  let globalWorkspacePath: string | undefined;
  let globalWorkspaceId: string | undefined;
  try {
    const defaultWs = await workspaceGetDefault();
    if (defaultWs?.localPath) globalWorkspacePath = defaultWs.localPath;
    if (defaultWs?.id) globalWorkspaceId = defaultWs.id;
  } catch {
    // best effort -- a missing default workspace just means no global flows
  }

  const agentWorkspaceId = getAgentWorkspaceIdSync(agentId) ?? undefined;

  const results = searchFlows(
    keywords,
    {
      agentWorkspacePath: workspaceDir,
      globalWorkspacePath,
      agentWorkspaceId,
      globalWorkspaceId,
    },
    limit,
  );

  return results
    .filter((flow) => !projectScope || projectScopeIncludesFlow(
      projectScope,
      flow.workspaceId,
      flow.name,
    ))
    .map((f: SearchableFlow) => {
    const scope = f.isAgentLocal ? "agent" : "global";
    // Direct-callable flows: surface the call signature in the path
    // so a consuming agent reading the result sees both the flow name
    // AND how to invoke it (no separate flow_describe round-trip just
    // to learn whether it's callable). See plugin/skills/flowdown-invoke
    // for the discover-then-call pattern.
    const callTag = f.entryPointSummary ? ` ▶${f.entryPointSummary}` : "";
    const wsTag = f.workspaceId ? `|ws:${f.workspaceId}` : "";
    const fallbackSnippet = f.entryPointSummary
      ? `direct-callable; use flow_runs_start({flowName, input}) or see flow_describe + flowdown-invoke`
      : `(flow with ${f.stepNames.length} steps; run via Flowdown v2 compile/accept/run)`;
    return {
      provider: "flows",
      type: "flow",
      path: `${f.name}${callTag} [${scope}${wsTag}] -> ${f.path}`,
      snippet: truncate(f.description || fallbackSnippet, 220),
    };
    });
}

async function searchTriggersProvider(
  keywords: string,
  limit: number,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  const rawHits = await searchFlowRuntime(
    keywords,
    {},
    projectScope ? Math.min(Math.max(limit * 4, limit), 200) : limit,
  );
  const hits = rawHits.filter((hit) => {
    if (!projectScope) return true;
    return projectScopeIncludesRuntimeHit(projectScope, hit);
  }).slice(0, limit);
  return hits.map((h: FlowRuntimeHit) => {
    // Full workspaceId rather than an 8-char prefix -- agents reading the
    // hit often need it verbatim for follow-up calls (flow_describe,
    // flow_runs_start, provider lifecycle RPCs). The `*` sentinel for
    // workspace-agnostic providers is preserved.
    const wsTag = h.workspaceId === "*" ? "ws:*" : `ws:${h.workspaceId}`;
    if (h.kind === "provider") {
      const errTag = h.lastError ? ` ⚠ ${truncate(h.lastError, 60)}` : "";
      const snippet = truncate(
        h.description || `(${h.providerKind} provider, ${h.state}, no description)`,
        220,
      );
      return {
        provider: "triggers",
        type: "provider",
        score: h.score,
        path: `provider:${h.name} [${h.providerKind}|${h.state}|${wsTag}]${errTag}`,
        snippet,
      };
    }
    // trigger subscription
    const errTag = h.lastError ? ` ⚠ ${truncate(h.lastError, 60)}` : "";
    const fireTag = h.fireCount > 0 ? ` fired:${h.fireCount}` : "";
    const snippet = `${h.triggerType} -> ${truncate(h.binding, 120)}`;
    return {
      provider: "triggers",
      type: "trigger",
      score: h.score,
      path: `trigger:${h.flowName} [${h.state}|${wsTag}]${fireTag}${errTag}`,
      snippet,
    };
  });
}

async function searchAgentsProvider(
  keywords: string,
  limit: number,
  projectScope?: ProjectContextSearchScope,
): Promise<UnifiedResult[]> {
  const { tokenise, SYNONYMS, scoreAgent } = await import("../forge-templates.js");
  const { isAgentSandboxed } = await import("../agent-sandbox.js");
  const profiles = getAllAgentProfiles();
  if (profiles.length === 0) return [];

  const tokens = tokenise(keywords);
  if (tokens.length === 0) return [];

  const scored: Array<{ profile: AgentProfile; score: number }> = [];
  for (const p of profiles) {
    if (projectScope && !projectScope.agents.has(p.agentId)) continue;
    // Don't surface coordinators/orchestrators as work targets.
    if (p.role === "coordinator" || p.role === "orchestrator") continue;
    // Don't surface sandboxed (public/customer-facing) agents as work
    // targets either. They run with a tight exclusive allowlist (no
    // shell, no workspace browse) -- assigning them produces an
    // immediate fail. The signal is still visible in `agent_inspect`
    // (full profile) so the operator can configure them, but routing
    // searches treat them as "not an option".
    if (isAgentSandboxed(p.agentId)) continue;
    const score = scoreAgent(p, tokens, SYNONYMS);
    if (score > 0) scored.push({ profile: p, score });
  }
  scored.sort((a, b) => b.score - a.score || a.profile.agentId.localeCompare(b.profile.agentId));

  return scored.slice(0, Math.max(1, limit)).map(({ profile: p, score }) => {
    const label = p.name || p.agentId;
    const domain = p.domain ? `[${p.domain}]` : "";
    const desc = truncate(p.strengths || p.description || "", 220);
    return {
      provider: "agents",
      type: "agent",
      score,
      path: `${label} ${domain} (${p.agentId})`,
      snippet: desc,
    };
  });
}

async function searchForgeTemplatesProvider(
  keywords: string,
  limit: number,
  options: { verbose?: boolean; relaxed?: boolean } = {},
): Promise<UnifiedResult[]> {
  const results = await searchForgeTemplates(keywords, limit, { relaxed: options.relaxed });

  // Verbose zero-hit fallback: return the compact all-templates listing so
  // the Forge matching flow always has a next move (reason over the full id
  // list, re-search with different words, or offer build-from-scratch).
  // Regular (non-verbose) searches stay strict: no match, no result.
  if (results.length === 0 && options.verbose) {
    const byCategory = await listForgeTemplatesByCategory();
    if (byCategory.size === 0) return [];
    const lines: string[] = [
      "No template matched those keywords. Full catalogue below -- reason over it, re-search with different words, or offer build-from-scratch.",
    ];
    for (const cat of [...byCategory.keys()].sort()) {
      const entries = byCategory
        .get(cat)!
        .map((t) => `\`${t.id}\`${t.name ? ` (${t.name})` : ""}`)
        .join(", ");
      lines.push(`- **${cat}**: ${entries}`);
    }
    return [
      {
        provider: "forge_templates",
        type: "template",
        path: `Forge templates -- no match for "${truncate(keywords, 80)}"`,
        snippet: lines.join("\n"),
      },
    ];
  }

  return results.map(({ template: t, score }) => {
    const namePart = t.name && t.name !== t.title ? `${t.name}, ${t.title}` : (t.title || t.name);
    const path = t.category ? `${namePart} (${t.category.toLowerCase()})` : namePart;

    // Verbose: the full catalogue section (multi-line markdown) -- the Forge
    // matching flow reasons over these instead of a retired CATALOGUE.md read.
    if (options.verbose) {
      return {
        provider: "forge_templates",
        type: "template",
        score,
        path: truncate(path, 120),
        snippet: renderTemplateSection(t),
      };
    }

    const domainPrefix = t.domain ? `${t.domain} -- ` : "";
    const sentence = firstSentence(t.description || "");
    const body = truncate(`${domainPrefix}${sentence}`, 220);

    const topSkills = [
      ...(t.skills?.forceLoaded ?? []),
      ...(t.skills?.hinted ?? []),
    ].slice(0, 3);
    const payload = { id: t.id, category: t.category, topSkills };

    const snippet = `${body} | ${JSON.stringify(payload)}`;
    return {
      provider: "forge_templates",
      type: "template",
      score,
      path: truncate(path, 120),
      snippet: truncate(snippet, 380),
    };
  });
}

/**
 * Normalise a caller-supplied date filter to a full RFC 3339 datetime for Fold's search API,
 * which 422s on a bare date or a timezone-less datetime. The tool advertises bare ISO dates,
 * so we expand them here rather than push the friction onto callers.
 *
 * Boundary semantics: a bare date maps to start-of-day UTC (T00:00:00Z). So
 * `after: "2026-06-09"` includes that day onward, and `before: "2026-06-09"` excludes that
 * day and anything later (the literal "before midnight on the 9th" reading). A full RFC 3339
 * value is passed through unchanged; null/undefined is omitted by the caller.
 */
function toRfc3339(value?: string): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (!v) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return `${v}T00:00:00Z`;                    // date-only -> start of day UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v)) return `${v}Z`; // datetime without tz -> assume UTC
  if (/^\d+$/.test(v)) {                                                          // unix epoch (seconds or ms)
    const n = Number(v);
    return new Date(v.length > 10 ? n : n * 1000).toISOString();
  }
  return v;                                                                       // already RFC 3339 (or unknown) -> pass through
}

function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const dot = clean.search(/[.!?](\s|$)/);
  if (dot === -1) return clean;
  return clean.slice(0, dot + 1);
}

/** Format a Fold hit's line span as a `:start-end` (or `:start`) suffix. */
function foldLineRange(r: { line_start?: number; line_end?: number }): string {
  if (r.line_start != null && r.line_end != null) return `:${r.line_start}-${r.line_end}`;
  if (r.line_start != null) return `:${r.line_start}`;
  return "";
}

async function searchFoldSource(
  source: ContextSource,
  query: string,
  softCap: number,
  after?: string,
  before?: string,
  gateOpts?: GateRunOptions,
): Promise<UnifiedResult[]> {
  const client = getClientForSource(source);
  if (!client) return [];
  const slug = (source.config as { slug?: string }).slug ?? "";

  // Fetch generously, then band-trim
  const fetchLimit = Math.max(FOLD_RAW_FETCH, softCap);
  const searchParams: { query: string; limit: number; after?: string; before?: string } = { query, limit: fetchLimit };
  // Fold's search API requires RFC 3339 datetimes; a bare date 422s. Normalise here (the
  // FTS5 path handles bare dates itself, so it is left untouched).
  const foldAfter = toRfc3339(after);
  const foldBefore = toRfc3339(before);
  if (foldAfter) searchParams.after = foldAfter;
  if (foldBefore) searchParams.before = foldBefore;

  const { results } = await client.search(slug, searchParams, gateOpts);
  const mapped = results.map((r: FoldSearchResult): UnifiedResult => {
    const filePath = (r.metadata?.file_path as string) ?? "";
    const path = filePath ? `${filePath}${foldLineRange(r)}` : r.title ?? "";
    const snippet = truncate(
      r.snippet || r.content || r.title || "",
      220,
    );

    // Same-file sibling sections the server grouped under this best hit
    // (Fold >= 0.5.24). Don't dedupe them away -- surface each span so the
    // agent knows the file matched in several places and can read them
    // directly. Field is absent on older servers, so this is a safe no-op.
    const sections = (r.related_sections ?? [])
      .map((s) => ({
        range: foldLineRange(s) || (s.title ? `(${truncate(s.title, 40)})` : ""),
        score: s.combined_score ?? s.score,
      }))
      .filter((s) => s.range);

    return {
      provider: `fold:${slug}`,
      score: r.combined_score ?? r.score,
      path,
      snippet,
      ...(sections.length > 0 ? { sections } : {}),
    };
  });

  return bandTrim(mapped, softCap);
}

// ---------------------------------------------------------------------------
// FTS5 path + snippet builders
// ---------------------------------------------------------------------------

function stripHighlight(s: string): string {
  return s.replace(/<\/?mark>/g, "");
}

function buildFts5Path(hit: Record<string, unknown>, docType: string): string {
  const title = (hit.title as string) ?? "";
  const wsId = (hit.workspace_id as string) ?? "";
  // Full UUIDs throughout -- the consumer often needs the id verbatim for
  // follow-up tool calls (job_get, task_get, workspace_file fetches, etc.).
  // Truncation saved a few visual chars but cost the consumer an extra
  // lookup round-trip per follow-up.
  const wsPrefix = wsId ? `ws:${wsId} ` : "";

  switch (docType) {
    case "job": {
      const id = (hit.source_id as string) ?? (hit.job_id as string) ?? "";
      return `job:${id}`;
    }
    case "task": {
      const id = (hit.source_id as string) ?? (hit.task_id as string) ?? "";
      const jobId = (hit.job_id as string) ?? "";
      return jobId ? `task:${id} (job:${jobId})` : `task:${id}`;
    }
    case "session": {
      const agentId = (hit.agent_id as string) ?? "";
      const sessionKey = (hit.session_key as string) ?? "";
      const sessionTitle = (hit.session_title as string) ?? title;
      const ref = sessionKey ? `session:${sessionKey}` : "session";
      const label = agentId || sessionTitle.slice(0, 40);
      return label ? `${ref} (${label})` : ref;
    }
    case "session_message": {
      const agentId = (hit.agent_id as string) ?? "";
      const sessionKey = (hit.session_key as string) ?? "";
      const role = (hit.message_role as string) ?? "";
      const idx = hit.message_index;
      const ref = sessionKey
        ? `session:${sessionKey}${idx != null ? `#${idx}` : ""}`
        : "message";
      const labels = [agentId, role].filter(Boolean).join("|");
      return labels ? `${ref} (${labels})` : ref;
    }
    case "workspace_file": {
      const wsPath = (hit.workspace_path as string) ?? "";
      return `${wsPrefix}${wsPath || title}`;
    }
    case "agent": {
      const id = (hit.source_id as string) ?? (hit.agent_id as string) ?? "";
      return `agent:${id}`;
    }
    case "skill": {
      const key = (hit.skill_key as string) ?? "";
      return `skill:${key}`;
    }
    default:
      return title || ((hit.source_id as string) ?? "");
  }
}

function buildFts5Snippet(hit: Record<string, unknown>, docType: string): string {
  // The search-indexer returns the match-centred, highlighted snippet under `_formatted`
  // (e.g. `_formatted.body` from SQLite snippet()), NOT a top-level `hl_body`. Prefer that
  // snippet so the agent sees text AROUND the match (a couple of lines), not the first chars
  // of the raw body. Fall back to a legacy top-level `hl_body`, then the raw fields.
  const formatted = (hit._formatted as Record<string, unknown> | undefined) ?? {};
  const hlBody = stripHighlight((hit.hl_body as string) ?? (formatted.body as string) ?? "");
  const hlSessionTitle = stripHighlight((hit.hl_session_title as string) ?? (formatted.session_title as string) ?? "");
  const title = (hit.title as string) ?? "";
  const body = (hit.body as string) ?? "";
  const sessionTitle = (hit.session_title as string) ?? "";

  switch (docType) {
    case "job":
      return truncate(title || hlBody || body, 180);
    case "task": {
      const agentId = (hit.agent_id as string) ?? "";
      const desc = truncate(title || hlBody || body, 160);
      return agentId ? `${desc} (agent: ${agentId})` : desc;
    }
    case "session":
      return truncate(hlSessionTitle || sessionTitle || title || hlBody, 160);
    case "session_message": {
      // Skip tool result messages -- intermediate computation, not knowledge
      const role = (hit.message_role as string) ?? "";
      if (/^tool/i.test(role)) return "";

      const content = hlBody || body;
      if (!content || content.length < 10) return "";

      const trimmed = content.trim();
      // Skip tool result noise patterns
      if (/^toolResult\s#/i.test(trimmed)) return "";
      if (/^(assistant|user)\s#\d+\s\(agent:/i.test(trimmed)) return "";
      // Skip framing/injection prefixes (chat context, subagent context, timestamps)
      if (/^\[(Chat messages|Subagent Context|Current message|Sat|Sun|Mon|Tue|Wed|Thu|Fri)\b/i.test(trimmed)) return "";

      // A couple of lines of context around the match (not just one line).
      return truncate(trimmed, 240);
    }
    case "workspace_file":
      return truncate(title || hlBody || body, 160);
    case "agent":
      return truncate(hlBody || body || title, 180);
    case "skill":
      return truncate(hlBody || body || title, 180);
    default:
      return truncate(title || hlBody || body, 180);
  }
}

// ---------------------------------------------------------------------------
// First-run setup (no search, force configuration)
// ---------------------------------------------------------------------------

function formatFirstRunSetup(
  _agentId: string,
  status: AgentFoldStatus,
  elapsed: number,
  firstRun: boolean,
): string {
  const sources = listSources();
  const ownership = buildSourceAgentIndex();
  const ownSourceId =
    status.kind === "fold_attached_synced" ? status.sourceId : null;
  const lines: string[] = [];

  const header = firstRun
    ? `context_search: first run | sources synced | ${elapsed}ms`
    : `context_search: setup required | ${elapsed}ms`;
  lines.push(header);
  lines.push("");
  lines.push("IMMEDIATE ACTION REQUIRED -- check your own instructions to see why this matters.");
  lines.push("You MUST configure sources now before searching.");
  lines.push("Read the `context-sources` skill -- it covers how to list, attach, and detach Fold sources (your own or another agent's).");
  lines.push("");

  // Status-specific guidance.
  if (status.kind === "no_fold_attached") {
    lines.push(
      `Your agent-workspace "${status.workspaceName}" has no Fold memory attached. Ask the operator in chat whether they'd like a Fold memory set up for you -- it's their call, not a tool call.`,
    );
    lines.push("");
  } else if (status.kind === "fold_attached_unsynced") {
    lines.push(
      `Your workspace has a Fold project (${status.foldProjectId}) but it isn't in the source list. The id may be stale; mention this to the operator so they can re-attach or clear it.`,
    );
    lines.push("");
  }

  if (sources.length > 0) {
    lines.push("Available sources (semantic/vector):");
    for (const s of sources) {
      const desc = s.description ? ` -- ${s.description}` : "";
      const tags = describeSourceTags(s.id, ownSourceId, ownership);
      lines.push(`  ${s.id}  | ${s.name}${desc}${tags}`);
    }
    lines.push("");
    lines.push("Markers: (yours) = your agent-workspace's Fold project, (agent: <id>) = another agent's project");
    lines.push("");
    if (ownSourceId) {
      lines.push("Set yours as the default:");
      lines.push(`  context_search({ action: "set_defaults", sourceIds: ["${ownSourceId}"] })`);
    } else {
      lines.push("Pick from the list above and set your defaults (you can attach another agent's Fold while you wait for your own):");
      lines.push(`  context_search({ action: "set_defaults", sourceIds: ["${sources[0].id}"] })`);
    }
    lines.push("");
    lines.push('Add another agent\'s source later: context_search({ action: "add_defaults", sourceIds: ["fold:..."] })');
  } else {
    lines.push("No sources discovered.");
    lines.push("");
    lines.push("Fold endpoints are configured via env.vars:");
    lines.push("  FOLD_URL + FOLD_TOKEN -- default/local Fold instance");
    lines.push('  FOLD_ENDPOINTS -- JSON array for remotes: [{ "url": "...", "tokenVar": "FOLD_REMOTE_TOKEN" }]');
    lines.push("");
    lines.push("If endpoints are configured, sync to discover projects:");
    lines.push('  context_search({ action: "sync" })');
  }

  lines.push("");
  lines.push("Then re-run your search.");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

function formatResults(opts: {
  buckets: Array<{
    query?: string;
    keywords?: string;
    results: UnifiedResult[];
    errors: string[];
  }>;
  skipped: string[];
  elapsed: number;
  firstRun: boolean;
  agentId: string;
  agentHasDefaults: boolean;
  autoAttached?: string | null;
  /** Sub-searches shed by gate admission deadline (backend at capacity). */
  backpressureSkips?: number;
  /** Source ids dropped by the MAX_SEARCH_SOURCES priority trim. */
  trimmedSources?: string[];
}): string {
  const lines: string[] = [];
  const multi = opts.buckets.length > 1;

  // Header summarises all buckets
  const queryStr = opts.buckets
    .map((b) => {
      const parts: string[] = [];
      if (b.query) parts.push(`"${b.query}"`);
      if (b.keywords && b.keywords !== b.query) parts.push(`kw:"${b.keywords}"`);
      return parts.join(" + ");
    })
    .filter(Boolean)
    .join(" | ");

  const totalResults = opts.buckets.reduce((n, b) => n + b.results.length, 0);
  const totalErrors = opts.buckets.reduce((n, b) => n + b.errors.length, 0);

  const flags: string[] = [];
  if (opts.firstRun) flags.push("first run", "sources synced");
  flags.push(`${opts.elapsed}ms`);
  if (multi) flags.push(`${opts.buckets.length} queries`);
  flags.push(`${totalResults} results`);
  if (totalErrors > 0) flags.push(`${totalErrors} error(s)`);
  if (opts.backpressureSkips) flags.push(`${opts.backpressureSkips} skipped (backpressure)`);

  lines.push(`context_search: ${queryStr} | ${flags.join(" | ")}`);
  lines.push("");

  if (opts.trimmedSources && opts.trimmedSources.length > 0) {
    const searched = MAX_SEARCH_SOURCES;
    const total = searched + opts.trimmedSources.length;
    lines.push(
      `⚠️ SOURCES TRIMMED: searched ${searched}/${total} by priority; skipped ${opts.trimmedSources.join(", ")}. ` +
        `Trim your defaults (remove_defaults) or pin sources:[...] for a one-off wide search.`,
    );
    lines.push("");
  }

  if (opts.autoAttached) {
    lines.push(
      `Auto-attached your agent-workspace's Fold project: ${opts.autoAttached}.`,
    );
    lines.push(
      "Read the `context-sources` skill now -- it covers how to list, attach, and detach Fold sources (your own or another agent's).",
    );
    lines.push("");
  }

  // Specialist nudge: if agent or template results are present, remind the
  // model to route the work to a matching specialist (delegate/spawn) before
  // doing it itself. Placed in the tool result (not the system prompt) so it
  // lands in the model's immediate context.
  const allResults = opts.buckets.flatMap((b) => b.results);
  const hasLiveAgentHits = allResults.some(
    (r) => r.provider === "agents",
  );
  const hasFts5AgentHits = allResults.some(
    (r) => r.provider === "fts5" && r.type === "agent",
  );
  const hasTemplateHits = allResults.some(
    (r) => r.provider === "forge_templates",
  );
  if (hasLiveAgentHits || hasFts5AgentHits || hasTemplateHits) {
    const parts: string[] = [];
    if (hasLiveAgentHits || hasFts5AgentHits) parts.push("[agents] existing team agents");
    if (hasTemplateHits) parts.push("[forge_templates] gallery templates");
    lines.push(`⚠️ SPECIALIST CHECK: ${parts.join(" and ")} found. Before loading skills and doing this yourself, consider delegating the work to a matching specialist -- spawn them as a background helper (see nano-delegate) -- or forge one if only a template fits.`);
    lines.push("");
  }

  // Skill-loading nudge: any skill hit (from the skills provider or an FTS5
  // skill doc) must be loaded with `skills_load`, never with the file-reading
  // tool. Non-project hits retain a debug path breadcrumb; project hits expose
  // only logical ownership metadata.
  const skillHits = allResults.filter(
    (r) => r.provider === "skills" || (r.provider === "fts5" && r.type === "skill") || r.provider.startsWith("skills+") || r.provider.includes("+skills"),
  );
  if (skillHits.length > 0) {
    const names = skillHits
      .map((r) => {
        // skills provider: "name -> path" or "name [project/...]";
        // fts5:skill: "skill:key".
        if (r.provider === "fts5" && r.type === "skill") return r.path.replace(/^skill:/, "");
        return r.path.split(" -> ")[0].replace(/ \[project\/.*$/, "");
      })
      .filter((n, i, a) => n && a.indexOf(n) === i);
    const loadCall =
      names.length === 1
        ? `skills_load({ skill: "${names[0]}" })`
        : `skills_load({ skills: [${names.slice(0, 5).map((n) => `"${n}"`).join(", ")}${names.length > 5 ? ", ..." : ""}] })`;
    lines.push(
      `⚠️ SKILL LOAD: ${skillHits.length} skill hit(s) -- load with \`skills_load\` by name (NEVER use the file tool). This preserves routed entries and skill notes. Batch many in one call: ${loadCall}. See \`nano-skill-loading\`.`,
    );
    lines.push("");
  }

  // Memory-system provenance — ONE light line, and only when it adds info:
  // a hit from another agent's memory, a shared system, or a PUBLIC one (trust
  // boundary). Skip the agent's own internal memory (obvious) so this stays
  // cheap on a heavily-used tool. Keyed to the `[fold:<slug>]` result tags.
  const provenance = getMemorySystemProvenanceByFoldSlug();
  if (provenance.size > 0) {
    const seen = new Map<string, MemoryProvenance>();
    for (const r of allResults) {
      const m = /fold:([^\s+]+)/.exec(r.provider);
      if (!m) continue;
      const info = provenance.get(m[1]);
      if (!info) continue;
      const ownInternal = info.audience === "internal" && info.owners.includes(opts.agentId);
      if (!ownInternal) seen.set(info.slug, info);
    }
    if (seen.size > 0) {
      const labels = [...seen.values()].map(
        (info) => `[fold:${info.foldProject}] ${info.title ?? info.slug} (${info.audience})${info.summary ? ` — ${info.summary}` : ""}`,
      );
      lines.push(`Memory sources: ${labels.join(" · ")}`);
      lines.push("");
    }
  }

  for (let i = 0; i < opts.buckets.length; i++) {
    const b = opts.buckets[i];

    if (multi) {
      const label = b.query ?? b.keywords ?? "";
      lines.push(`--- Angle ${i + 1}: "${label}" (${b.results.length} results) ---`);
      lines.push("");
    }

    for (const r of b.results) {
      const providerTag =
        r.type && r.provider === "fts5"
          ? `${r.provider}:${r.type}`
          : r.provider;
      const scoreStr = r.score != null ? ` ${r.score.toFixed(2)}` : "";
      lines.push(`[${providerTag}]${scoreStr} | ${r.path}`);
      if (r.snippet.includes("\n")) {
        // Multi-line snippet (verbose template sections, catalogue listings):
        // render as an indented block so the markdown structure survives.
        for (const snippetLine of r.snippet.split("\n")) {
          lines.push(snippetLine ? `  ${snippetLine}` : "");
        }
      } else {
        lines.push(`  ${r.snippet}`);
      }
      // Same-file sections Fold grouped under this hit: list the extra spans so
      // the agent can read each directly instead of re-searching the file.
      // Most relevant first, trimmed to a few; note the overflow so the agent
      // knows more exist without us flooding the result line.
      if (r.sections && r.sections.length > 0) {
        const ordered = [...r.sections].sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
        const shown = ordered.slice(0, FOLD_SECTIONS_SHOWN);
        const spans = shown
          .map((s) => `${s.range}${s.score != null ? ` ${s.score.toFixed(2)}` : ""}`)
          .join(", ");
        const overflow =
          ordered.length > shown.length ? ` (+${ordered.length - shown.length} more)` : "";
        lines.push(`  ↳ also in this file: ${spans}${overflow}`);
      }
      lines.push("");
    }

    for (const e of b.errors) {
      lines.push(e);
      lines.push("");
    }
  }

  // Skipped providers (shared across buckets)
  if (opts.skipped.length > 0) {
    lines.push(`Skipped: ${opts.skipped.join(", ")}`);
    lines.push("");
  }

  // First-run setup block
  if (opts.firstRun || !opts.agentHasDefaults) {
    const sources = listSources();
    if (sources.length > 0 || opts.firstRun) {
      lines.push("---");
      lines.push("");
      if (!opts.agentHasDefaults) {
        lines.push("ACTION REQUIRED: No dynamic sources configured for this agent.");
        lines.push("You must call set_defaults now to enable semantic search.");
        lines.push("");
      }
      if (sources.length > 0) {
        lines.push("Available dynamic sources (semantic/vector):");
        for (const s of sources) {
          const desc = s.description ? ` -- ${s.description}` : "";
          lines.push(`  ${s.id}  | ${s.name}${desc}`);
        }
        lines.push("");
        lines.push("To select your defaults:");
        lines.push(
          `  context_search({ action: "set_defaults", sourceIds: ["${sources[0].id}"] })`,
        );
      } else {
        lines.push("No dynamic sources discovered. If Fold is configured, run:");
        lines.push('  context_search({ action: "sync" })');
      }
      lines.push("");
      lines.push("Other actions:");
      lines.push(
        '  context_search({ action: "sources" })          -- full list with descriptions, marks (yours) and (agent: ...)',
      );
      lines.push(
        '  context_search({ action: "sync" })             -- re-discover sources from Fold',
      );
      lines.push(
        '  context_search({ action: "add_defaults", sourceIds: ["fold:..."] })    -- append to defaults',
      );
      lines.push(
        '  context_search({ action: "remove_defaults", sourceIds: ["fold:..."] }) -- drop from defaults',
      );
      lines.push("");
      lines.push("Query modes:");
      lines.push(
        "  query     -- natural language for semantic search (Fold)",
      );
      lines.push(
        "  keywords  -- keywords for text search (FTS5, skills)",
      );
      lines.push(
        "  query2    -- optional second angle (concrete + meta/catalogue, literal + symptom, etc.)",
      );
      lines.push(
        "              Skip when the first query is the only framing. Do NOT add paraphrases.",
      );
      lines.push("");
      lines.push("Override per-call:");
      lines.push(
        "  sources: [...]              -- search specific dynamic sources (ignores defaults)",
      );
      lines.push(
        "  limit: 20                   -- total result cap",
      );
      lines.push(
        "  timeout: 5000               -- override all provider timeouts in ms (defaults: 2000; fold 3500; fts5 5000)",
      );
      lines.push(
        '  types: ["job", "task"]      -- restrict FTS5 to specific document types',
      );
      lines.push(
        "  providers: { fold: 5 }     -- per-provider result limit (0 = skip)",
      );
    }
  }

  return lines.join("\n").trimEnd();
}

function formatError(message: string): string {
  return `context_search: error | ${message}`;
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

function deduplicateResults(results: UnifiedResult[]): UnifiedResult[] {
  const seen = new Map<string, UnifiedResult>();
  const snippetSeen = new Map<string, UnifiedResult>();

  for (const r of results) {
    // Normalise path for dedup (strip line ranges)
    const normPath = r.path.replace(/:\d+(-\d+)?$/, "").trim();
    // Normalise snippet for content-based dedup (first 60 chars, lowercase, no whitespace variance)
    const snippetKey = r.snippet
      ? r.snippet.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 60)
      : "";

    // Snippet-based dedup: catches the "same content embedded in N different docs" case
    if (snippetKey && snippetKey.length >= 30) {
      const dup = snippetSeen.get(snippetKey);
      if (dup) {
        // Drop this result -- same content already seen from another path
        continue;
      }
      snippetSeen.set(snippetKey, r);
    }

    if (!normPath) {
      // No path to dedup on -- keep as is
      seen.set(`__nopath_${seen.size}`, r);
      continue;
    }

    const existing = seen.get(normPath);
    if (!existing) {
      seen.set(normPath, r);
    } else {
      // Keep the result with the higher score, or the one with a score if the other lacks one
      const existingScore = existing.score ?? -1;
      const newScore = r.score ?? -1;
      if (newScore > existingScore) {
        // Tag with both providers
        const mergedProvider =
          existing.provider !== r.provider
            ? `${r.provider}+${existing.provider}`
            : r.provider;
        seen.set(normPath, {
          ...r,
          provider: mergedProvider,
          snippet:
            r.snippet.length >= existing.snippet.length
              ? r.snippet
              : existing.snippet,
        });
      } else if (existing.provider !== r.provider) {
        // Existing wins but tag both providers
        existing.provider = `${existing.provider}+${r.provider}`;
      }
    }
  }

  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// Interleaving -- round-robin across providers for diversity
// ---------------------------------------------------------------------------

function interleaveAndCap(
  results: UnifiedResult[],
  limit: number,
): UnifiedResult[] {
  // Group by base provider (fold:x -> fold, fts5:session -> fts5, etc.)
  const groups = new Map<string, UnifiedResult[]>();
  for (const r of results) {
    const base = r.provider.split("+")[0].split(":")[0];
    const group = groups.get(base) ?? [];
    group.push(r);
    groups.set(base, group);
  }

  // Sort each group by score descending
  for (const group of groups.values()) {
    group.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
  }

  // Round-robin
  const out: UnifiedResult[] = [];
  const groupArrays = [...groups.values()];
  let idx = 0;
  while (out.length < limit && groupArrays.some((g) => g.length > 0)) {
    const group = groupArrays[idx % groupArrays.length];
    if (group.length > 0) {
      out.push(group.shift()!);
    }
    idx++;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Timeout helper
// ---------------------------------------------------------------------------

class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms}ms`);
    this.name = "TimeoutError";
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(ms)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Score banding -- dynamic result trimming based on score distribution
// ---------------------------------------------------------------------------

/**
 * Group results into bands by score proximity, then return complete bands
 * until the soft cap is reached. Never splits a band mid-way -- if adding
 * the next band exceeds the cap, include it anyway and stop.
 *
 * Results without scores are placed in their own band at the end.
 */
function bandTrim(results: UnifiedResult[], softCap: number): UnifiedResult[] {
  if (results.length === 0) return results;

  // Separate scored from unscored
  const scored = results.filter((r) => r.score != null);
  const unscored = results.filter((r) => r.score == null);

  // Sort scored descending
  scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (scored.length === 0) {
    return unscored.slice(0, Math.min(softCap, FOLD_HARD_CEILING));
  }

  // Group into bands: new band when gap > FOLD_BAND_WIDTH
  const bands: UnifiedResult[][] = [];
  let currentBand: UnifiedResult[] = [scored[0]];

  for (let i = 1; i < scored.length; i++) {
    const gap = (currentBand[0].score ?? 0) - (scored[i].score ?? 0);
    if (gap > FOLD_BAND_WIDTH) {
      bands.push(currentBand);
      currentBand = [scored[i]];
    } else {
      currentBand.push(scored[i]);
    }
  }
  bands.push(currentBand);

  // Return complete bands until soft cap, never splitting a band
  const out: UnifiedResult[] = [];
  for (const band of bands) {
    if (out.length >= softCap) break;
    out.push(...band);
    if (out.length >= FOLD_HARD_CEILING) break;
  }

  // Append unscored up to ceiling
  const remaining = FOLD_HARD_CEILING - out.length;
  if (remaining > 0 && unscored.length > 0) {
    out.push(...unscored.slice(0, remaining));
  }

  return out;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function truncate(str: string, maxLen: number): string {
  if (!str) return "";
  const clean = str.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 3) + "...";
}
