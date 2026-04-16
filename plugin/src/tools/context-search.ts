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
  ensureSourcesSynced,
  getAgentSourceIds,
  getClientForSource,
  getSource,
  listSources,
  setAgentDefaults,
  syncSources,
  type ContextSource,
} from "../context-sources.js";
import {
  querySearchIndex,
  type SearchQueryResult,
} from "../events/search-indexer.js";
import { searchSkills, type SearchableSkill } from "../skills-sync.js";
import { resolveAgentSkillRole } from "../agent-role.js";
import { searchTools } from "../tool-registry.js";
import { searchFlows, type SearchableFlow } from "../flowSearch.js";
import { workspaceGetDefault } from "./workspace-manager.js";
import {
  type FoldSearchResult,
} from "./fold-client.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_FTS5_LIMIT = 5;
const DEFAULT_SKILLS_LIMIT = 2;
const DEFAULT_FLOWS_LIMIT = 2;
const DEFAULT_FOLD_LIMIT = 5;
const DEFAULT_TOOLS_LIMIT = 2;

/** How many results to fetch from Fold before banding trims them */
const FOLD_RAW_FETCH = 10;
/** Score gap that starts a new band (e.g. 0.05 = 5% cosine distance) */
const FOLD_BAND_WIDTH = 0.05;
/** Hard ceiling per source even if banding wants more */
const FOLD_HARD_CEILING = 10;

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

type ContextSearchParams = {
  query?: string;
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
  };
  action?: "sources" | "sync" | "set_defaults";
  sourceIds?: string[];
  /** Internal: sandbox clamp injected by the entry guard. Never set by callers. */
  sandbox?: { filter: string };
};

type UnifiedResult = {
  provider: string;
  type?: string;
  score?: number;
  path: string;
  snippet: string;
};

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

export function createContextSearchTool(
  agentId: string,
  workspaceDir?: string,
) {
  return {
    name: "context_search",
    label: "Context Search",
    description:
      "Unified search across all sources: Fold (semantic), FTS5 (jobs, tasks, sessions, messages, files, agents, skills), skill matching, and Flowdown flow matching. One call, all sources, parallel execution.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Natural language query for semantic/vector search (Fold). If keywords is omitted, also used for keyword backends.",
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
            "Dynamic source IDs to search (e.g. [\"fold:agency-agent\"]). Overrides agent defaults for this call.",
        },
        limit: {
          type: "number",
          description: "Total result cap across all providers.",
        },
        timeout: {
          type: "number",
          description:
            "Per-provider timeout in ms (default: 2000). Lower for fast answers, higher for completeness.",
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
            "ISO date. Only return results created/updated after this date. Disables skills search (no timestamps). E.g. \"2026-04-01\".",
        },
        before: {
          type: "string",
          description:
            "ISO date. Only return results created/updated before this date. Disables skills search (no timestamps).",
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
          },
          description: "Per-provider result limit overrides.",
        },
        action: {
          type: "string",
          enum: ["sources", "sync", "set_defaults"],
          description:
            "Management action. sources: list available. sync: re-discover from Fold. set_defaults: save agent source selections.",
        },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description:
            "Source IDs for set_defaults action.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const p = params as ContextSearchParams;
      try {
        // Sandbox clamp: before anything else, check whether this caller is a
        // sandboxed agent. If so: no management actions, no Fold, no skills,
        // no flows, no tools search. FTS5 only, restricted to workspace_file
        // type, filtered to the agent's own workspace plus any explicitly-
        // shared workspaces. This is the structural boundary that keeps
        // customer-facing agents from searching platform internals.
        try {
          const { isAgentSandboxed } = await import("../agent-sandbox.js");
          if (isAgentSandboxed(agentId)) {
            if (p.action) return formatError("management actions are not available to sandboxed agents");
            if (!p.query && !p.keywords) return formatError("provide query or keywords");
            const { listSharesForAgent } = await import("../sandbox-workspaces.js");
            const { getAgentWorkspaceIdSync } = await import("./workspace-manager.js");
            const ownWsId = getAgentWorkspaceIdSync(agentId);
            const shared = listSharesForAgent(agentId).map((s) => s.workspaceId);
            const allowed = Array.from(new Set([...(ownWsId ? [ownWsId] : []), ...shared]));
            if (allowed.length === 0) {
              return formatError("no workspaces to search");
            }
            // Force FTS5-only, workspace_file type, filtered to allowed workspaces.
            const filterClause = allowed.map((id) => `workspaceId = "${id}"`).join(" OR ");
            const clamped: ContextSearchParams = {
              ...p,
              types: ["workspace_file"],
              sources: [],
              providers: { fts5: p.providers?.fts5 ?? DEFAULT_FTS5_LIMIT, fold: 0, skills: 0, flows: 0 },
              sandbox: { filter: filterClause },
            } as ContextSearchParams & { sandbox?: { filter: string } };
            return handleSearch(agentId, clamped, workspaceDir);
          }
        } catch {
          // If the sandbox check fails we fall through to default behaviour.
          // The real security boundary is the OS-level isolation -- this
          // clamp is a defence-in-depth.
        }

        // Management actions
        if (p.action === "sources") return handleSources(agentId);
        if (p.action === "sync") return handleSync(agentId);
        if (p.action === "set_defaults")
          return handleSetDefaults(agentId, p.sourceIds ?? []);

        // Search mode -- need at least query or keywords
        if (!p.query && !p.keywords) {
          return handleSources(agentId);
        }

        return handleSearch(agentId, p, workspaceDir);
      } catch (error) {
        return formatError((error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Management actions
// ---------------------------------------------------------------------------

async function handleSources(agentId: string): Promise<string> {
  await ensureSourcesSynced();
  const sources = listSources();
  const defaults = new Set(getAgentSourceIds(agentId));

  const lines: string[] = [];
  lines.push(
    `context_search: sources | ${sources.length} dynamic available | ${defaults.size} selected`,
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
    "  flows     | Stemmed Flowdown flow matching (workspace-local *.flow.md)",
  );
  lines.push("");
  lines.push("Dynamic (semantic/vector):");

  if (sources.length === 0) {
    lines.push("  (none discovered -- call context_search({ action: \"sync\" }) to discover)");
  } else {
    for (const s of sources) {
      const marker = defaults.has(s.id) ? "* " : "  ";
      const desc = s.description ? ` -- ${s.description}` : "";
      lines.push(`  ${marker}${s.id}  | ${s.name}${desc}`);
    }
    lines.push("");
    lines.push("* = in this agent's defaults");
  }

  lines.push("");
  lines.push(
    'To configure: context_search({ action: "set_defaults", sourceIds: ["fold:agency-agent"] })',
  );

  return lines.join("\n");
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

  return lines.join("\n");
}

async function handleSetDefaults(
  agentId: string,
  sourceIds: string[],
): Promise<string> {
  if (sourceIds.length === 0) {
    return "context_search: error | sourceIds must be a non-empty array";
  }

  // Validate all source IDs exist
  const missing = sourceIds.filter((id) => !getSource(id));
  if (missing.length > 0) {
    await ensureSourcesSynced();
    const stillMissing = missing.filter((id) => !getSource(id));
    if (stillMissing.length > 0) {
      return `context_search: error | unknown sources: ${stillMissing.join(", ")}`;
    }
  }

  setAgentDefaults(agentId, sourceIds);

  const lines: string[] = [];
  lines.push(
    `context_search: defaults saved | ${sourceIds.length} sources selected`,
  );
  lines.push("");
  for (const id of sourceIds) {
    const s = getSource(id);
    if (s) {
      const desc = s.description ? ` -- ${s.description}` : "";
      lines.push(`  * ${s.id}  | ${s.name}${desc}`);
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

async function handleSearch(
  agentId: string,
  params: ContextSearchParams,
  workspaceDir?: string,
): Promise<string> {
  const startTime = performance.now();
  const firstRun = await ensureSourcesSynced();

  // No configured sources: block search, force configuration.
  // Applies whenever the agent has no defaults AND no explicit sources override.
  const agentHasDefaults = (params.sources ?? getAgentSourceIds(agentId)).length > 0;
  if (!agentHasDefaults) {
    const elapsed = Math.round(performance.now() - startTime);
    return formatFirstRunSetup(agentId, elapsed, firstRun);
  }

  const query = params.query;
  const keywords = params.keywords ?? params.query ?? "";
  const timeoutMs = params.timeout ?? DEFAULT_TIMEOUT_MS;
  const fts5Limit =
    params.providers?.fts5 ?? DEFAULT_FTS5_LIMIT;
  const skillsLimit =
    params.providers?.skills ?? DEFAULT_SKILLS_LIMIT;
  const toolsLimit =
    params.providers?.tools ?? DEFAULT_TOOLS_LIMIT;
  const flowsLimit =
    params.providers?.flows ?? DEFAULT_FLOWS_LIMIT;
  const foldLimit =
    params.providers?.fold ?? DEFAULT_FOLD_LIMIT;

  // Time filters
  const after = params.after;
  const before = params.before;
  const hasTimeFilter = !!after || !!before;

  // Resolve FTS5 types
  const types = params.types ?? ALL_FTS5_TYPES;

  // Resolve dynamic sources
  const dynamicSourceIds = params.sources ?? getAgentSourceIds(agentId);
  const foldSources: ContextSource[] = [];
  for (const id of dynamicSourceIds) {
    const s = getSource(id);
    if (s && s.type === "fold") foldSources.push(s);
  }

  // Skip semantic sources if only keywords provided (no query)
  const searchFold = !!query && foldLimit > 0;

  // Track skipped providers for time filtering
  const skipped: string[] = [];

  // Build parallel search promises
  const searches: Array<{
    label: string;
    promise: Promise<UnifiedResult[]>;
  }> = [];

  // -- FTS5 (keyword) -------------------------------------------------------
  if (fts5Limit > 0 && keywords) {
    searches.push({
      label: "fts5",
      promise: searchFts5(keywords, types, fts5Limit, after, before, params.sandbox?.filter),
    });
  }

  // -- Skills (keyword, stemmed) -- no timestamps, skip when time-filtered ---
  if (skillsLimit > 0 && keywords && !hasTimeFilter) {
    const agentRole = resolveAgentSkillRole(agentId) ?? undefined;
    searches.push({
      label: "skills",
      promise: searchSkillsProvider(keywords, skillsLimit, workspaceDir, agentRole),
    });
  } else if (hasTimeFilter && skillsLimit > 0 && keywords) {
    skipped.push("skills (no timestamp support)");
  }

  // -- Tools (live registry, keyword) -- no timestamps, skip when time-filtered
  if (toolsLimit > 0 && keywords && !hasTimeFilter) {
    searches.push({
      label: "tools",
      promise: searchToolsProvider(keywords, toolsLimit),
    });
  } else if (hasTimeFilter && toolsLimit > 0 && keywords) {
    skipped.push("tools (no timestamp support)");
  }

  // -- Flows (keyword, stemmed, workspace-local) -- same time-filter caveat --
  if (flowsLimit > 0 && keywords && workspaceDir && !hasTimeFilter) {
    searches.push({
      label: "flows",
      promise: searchFlowsProvider(keywords, flowsLimit, workspaceDir),
    });
  } else if (hasTimeFilter && flowsLimit > 0 && keywords && workspaceDir) {
    skipped.push("flows (no timestamp support)");
  }

  // -- Fold sources (semantic) -----------------------------------------------
  if (searchFold) {
    for (const source of foldSources) {
      searches.push({
        label: source.id,
        promise: searchFoldSource(source, query, foldLimit, after, before),
      });
    }
  }

  // Fan out with timeouts
  const settled = await Promise.allSettled(
    searches.map(({ promise }) => withTimeout(promise, timeoutMs)),
  );

  // Collect results + errors
  const allResults: UnifiedResult[] = [];
  const errors: string[] = [];

  for (let i = 0; i < settled.length; i++) {
    const outcome = settled[i];
    const label = searches[i].label;
    if (outcome.status === "fulfilled") {
      allResults.push(...outcome.value);
    } else {
      const reason = outcome.reason;
      if (reason instanceof TimeoutError) {
        errors.push(`[${label}] timed out (${timeoutMs}ms)`);
      } else {
        const msg =
          reason instanceof Error ? reason.message : String(reason);
        errors.push(`[${label}] error: ${msg}`);
      }
    }
  }

  // Deduplicate by file path
  const deduped = deduplicateResults(allResults);

  // Apply total limit
  const totalLimit =
    params.limit ?? 7 + foldSources.length * DEFAULT_FOLD_LIMIT;
  const capped = interleaveAndCap(deduped, totalLimit);

  const elapsed = Math.round(performance.now() - startTime);

  // Format output
  return formatResults({
    query: params.query,
    keywords: params.keywords,
    results: capped,
    errors,
    skipped,
    elapsed,
    firstRun,
    agentId,
    agentHasDefaults: dynamicSourceIds.length > 0 || !!params.sources,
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
  sandboxFilter?: string,
): Promise<UnifiedResult[]> {
  // Build filters
  const filterParts: string[] = [];
  if (types.length > 0 && types.length < ALL_FTS5_TYPES.length) {
    const typeClause = types.map((t) => `type = "${t}"`).join(" OR ");
    filterParts.push(types.length > 1 ? `(${typeClause})` : typeClause);
  }
  if (after) filterParts.push(`updated_at >= "${after}"`);
  if (before) filterParts.push(`updated_at <= "${before}"`);
  // Sandbox clamp: restrict the search to the caller's permitted workspace ids.
  // The filter string is an OR list of `workspaceId = "..."` clauses, wrapped
  // in parens so it combines correctly with other AND'd clauses.
  if (sandboxFilter) {
    filterParts.push(`(${sandboxFilter})`);
  }

  const filter = filterParts.length > 0 ? filterParts.join(" AND ") : undefined;

  const result: SearchQueryResult = await querySearchIndex({
    q: keywords,
    filter,
    limit,
  });

  return result.hits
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
): Promise<UnifiedResult[]> {
  const results = await searchSkills(keywords, limit, workspaceDir, agentRole ?? undefined);
  return results.map((s: SearchableSkill) => ({
    provider: "skills",
    path: `${s.name} -> ${s.path}`,
    snippet: truncate(s.description, 120),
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
    snippet: truncate(t.description, 120),
  }));
}

async function searchFlowsProvider(
  keywords: string,
  limit: number,
  workspaceDir: string,
): Promise<UnifiedResult[]> {
  // Also search the default workspace's flows as a shared/global library.
  // Agent-local hits get a boost inside searchFlows().
  let globalWorkspacePath: string | undefined;
  try {
    const defaultWs = await workspaceGetDefault();
    if (defaultWs?.localPath) globalWorkspacePath = defaultWs.localPath;
  } catch {
    // best effort -- a missing default workspace just means no global flows
  }

  const results = searchFlows(
    keywords,
    { agentWorkspacePath: workspaceDir, globalWorkspacePath },
    limit,
  );

  return results.map((f: SearchableFlow) => {
    const scope = f.isAgentLocal ? "agent" : "global";
    const fallbackSnippet = `(flow with ${f.stepNames.length} steps; run via flowdown_run)`;
    return {
      provider: "flows",
      type: "flow",
      path: `${f.name} [${scope}] -> ${f.path}`,
      snippet: truncate(f.description || fallbackSnippet, 120),
    };
  });
}

async function searchFoldSource(
  source: ContextSource,
  query: string,
  softCap: number,
  after?: string,
  before?: string,
): Promise<UnifiedResult[]> {
  const client = getClientForSource(source);
  if (!client) return [];
  const slug = (source.config as { slug?: string }).slug ?? "";

  // Fetch generously, then band-trim
  const fetchLimit = Math.max(FOLD_RAW_FETCH, softCap);
  const searchParams: { query: string; limit: number; after?: string; before?: string } = { query, limit: fetchLimit };
  if (after) searchParams.after = after;
  if (before) searchParams.before = before;

  const { results } = await client.search(slug, searchParams);
  const mapped = results.map((r: FoldSearchResult) => {
    const filePath = (r.metadata?.file_path as string) ?? "";
    const lineRange =
      r.line_start != null && r.line_end != null
        ? `:${r.line_start}-${r.line_end}`
        : r.line_start != null
          ? `:${r.line_start}`
          : "";
    const path = filePath ? `${filePath}${lineRange}` : r.title ?? "";
    const snippet = truncate(
      r.snippet || r.content || r.title || "",
      120,
    );

    return {
      provider: `fold:${slug}`,
      score: r.combined_score ?? r.score,
      path,
      snippet,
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
  const wsPrefix = wsId ? `ws:${wsId.slice(0, 8)} ` : "";

  switch (docType) {
    case "job": {
      const id = (hit.source_id as string) ?? (hit.job_id as string) ?? "";
      return `job:${id.slice(0, 8)}`;
    }
    case "task": {
      const id = (hit.source_id as string) ?? (hit.task_id as string) ?? "";
      const jobId = (hit.job_id as string) ?? "";
      return jobId ? `task:${id.slice(0, 8)} (job:${jobId.slice(0, 8)})` : `task:${id.slice(0, 8)}`;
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
  // Prefer highlighted versions, fall back to raw fields
  const hlBody = stripHighlight((hit.hl_body as string) ?? "");
  const hlSessionTitle = stripHighlight((hit.hl_session_title as string) ?? "");
  const title = (hit.title as string) ?? "";
  const body = (hit.body as string) ?? "";
  const sessionTitle = (hit.session_title as string) ?? "";

  switch (docType) {
    case "job":
      return truncate(title || hlBody || body, 120);
    case "task": {
      const agentId = (hit.agent_id as string) ?? "";
      const desc = truncate(title || hlBody || body, 90);
      return agentId ? `${desc} (agent: ${agentId})` : desc;
    }
    case "session":
      return truncate(hlSessionTitle || sessionTitle || title || hlBody, 120);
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

      return truncate(trimmed, 120);
    }
    case "workspace_file":
      return truncate(title || hlBody || body, 120);
    case "agent":
      return truncate(hlBody || body || title, 120);
    case "skill":
      return truncate(hlBody || body || title, 120);
    default:
      return truncate(title || hlBody || body, 120);
  }
}

// ---------------------------------------------------------------------------
// First-run setup (no search, force configuration)
// ---------------------------------------------------------------------------

function formatFirstRunSetup(_agentId: string, elapsed: number, firstRun: boolean): string {
  const sources = listSources();
  const lines: string[] = [];

  const header = firstRun
    ? `context_search: first run | sources synced | ${elapsed}ms`
    : `context_search: setup required | ${elapsed}ms`;
  lines.push(header);
  lines.push("");
  lines.push("IMMEDIATE ACTION REQUIRED -- check your own instructions to see why this matters.");
  lines.push("You MUST configure sources now before searching.");
  lines.push("");

  if (sources.length > 0) {
    lines.push("Available sources (semantic/vector):");
    for (const s of sources) {
      const desc = s.description ? ` -- ${s.description}` : "";
      lines.push(`  ${s.id}  | ${s.name}${desc}`);
    }
    lines.push("");
    lines.push("Select your defaults now:");
    lines.push(`  context_search({ action: "set_defaults", sourceIds: ["${sources.map((s) => s.id).join('", "')}"] })`);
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
  query?: string;
  keywords?: string;
  results: UnifiedResult[];
  errors: string[];
  skipped: string[];
  elapsed: number;
  firstRun: boolean;
  agentId: string;
  agentHasDefaults: boolean;
}): string {
  const lines: string[] = [];

  // Header
  const queryParts: string[] = [];
  if (opts.query) queryParts.push(`"${opts.query}"`);
  if (opts.keywords) queryParts.push(`kw:"${opts.keywords}"`);
  const queryStr = queryParts.join(" + ");

  const flags: string[] = [];
  if (opts.firstRun) flags.push("first run", "sources synced");
  flags.push(`${opts.elapsed}ms`);
  flags.push(`${opts.results.length} results`);
  if (opts.errors.length > 0) flags.push(`${opts.errors.length} error(s)`);

  lines.push(`context_search: ${queryStr} | ${flags.join(" | ")}`);
  lines.push("");

  // Results
  for (const r of opts.results) {
    const providerTag =
      r.type && r.provider === "fts5"
        ? `${r.provider}:${r.type}`
        : r.provider;
    const scoreStr =
      r.score != null ? ` ${r.score.toFixed(2)}` : "";
    lines.push(`[${providerTag}]${scoreStr} | ${r.path}`);
    lines.push(`  ${r.snippet}`);
    lines.push("");
  }

  // Errors
  for (const e of opts.errors) {
    lines.push(e);
    lines.push("");
  }

  // Skipped providers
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
        '  context_search({ action: "sources" })  -- full list with descriptions',
      );
      lines.push(
        '  context_search({ action: "sync" })     -- re-discover sources from Fold',
      );
      lines.push("");
      lines.push("Dual query mode:");
      lines.push(
        "  query     -- natural language for semantic search (Fold)",
      );
      lines.push(
        "  keywords  -- keywords for text search (FTS5, skills)",
      );
      lines.push(
        "  Both can be provided together for best results.",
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
        "  timeout: 5000               -- per-provider timeout in ms (default: 2000)",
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
