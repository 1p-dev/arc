/**
 * tools_search -- discover available tools at runtime.
 *
 * Mirrors the shape of skills_search. Returns name + description (+ optional
 * parameters schema) for tools matching the query. Backed by tool-registry.ts
 * which captures plugin tools at registration and ships a hardcoded set for
 * EasyClaw built-ins.
 */

import { searchTools, getTool, listTools, type ToolEntry } from "../tool-registry.js";
import { getEffectiveToolsConfig, readPromptConfig, getDefaultConfig, inferPromptConfigRoleHint, type PromptConfig } from "../prompt-config.js";
import { getLoadedTools } from "../tools-visibility.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function trimEntry(entry: ToolEntry, includeSchema: boolean, attached: Set<string>) {
  const out: Record<string, unknown> = {
    name: entry.name,
    description: entry.description,
    source: entry.source,
    loaded: attached.has(entry.name),
  };
  if (entry.label && entry.label !== entry.name) out.label = entry.label;
  if (includeSchema && entry.parameters) out.parameters = entry.parameters;
  return out;
}

/**
 * Compute the set of tool names currently attached to the LLM's API tools
 * field for this session = base force-loaded (role default or per-agent
 * override) UNION session-loaded via tools_load. Falls back to an empty
 * set when agentId / sessionKey / workspace aren't resolvable -- the
 * `loaded` flag on each result then reads false, which is the safe
 * answer (callers should treat unknown as not-loaded and re-load).
 */
async function computeAttachedSet(workspaceDir: string | undefined, agentId: string, sessionKey: string): Promise<Set<string>> {
  if (!agentId) return new Set();
  try {
    const config: PromptConfig = workspaceDir
      ? ((await readPromptConfig(workspaceDir)) ?? getDefaultConfig(inferPromptConfigRoleHint({ agentId })))
      : getDefaultConfig(inferPromptConfigRoleHint({ agentId }));
    const effective = getEffectiveToolsConfig(config, agentId, false);
    const session = sessionKey ? getLoadedTools(agentId, sessionKey) : [];
    return new Set<string>([...effective.forceLoaded, ...session]);
  } catch {
    return new Set();
  }
}

export function createToolsSearchTool(
  registrationWorkspaceDir?: string,
  registrationAgentId?: string,
  registrationSessionKey?: string,
) {
  return {
    name: "tools_search",
    label: "Tools Search",
    description:
      "Search the live tool catalogue by capability or name. Use when you suspect a tool exists for a task but cannot recall its exact name. Pass `name` to fetch the full schema for a known tool.\n\n" +
      "Every result includes `loaded: boolean`:\n" +
      "- `true` = declared in this session's loaded set (role default + per-agent override + tools_load). The schema attaches on every subsequent prompt build, so you can call the tool on the next turn.\n" +
      "- `false` = exists in the registry but you need `tools_load` first.\n\n" +
      "Edge case: if you can see a tool in your current call list, you can call it regardless of what `loaded` reports -- the API tools field for the current turn is the source of truth. The `loaded` flag is for tools you DON'T see but suspect exist. If `loaded: true` and the next turn still says Tool not found, that's a real sync bug; recovery is to call `tools_load` again (loading auto-continues and re-attaches the tool on the next turn).",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Free-text search. Lowercased, space-split, matched against tool name and description. E.g. 'browser', 'cron schedule', 'workspace file'.",
        },
        name: {
          type: "string",
          description:
            "Exact tool name. Returns the full schema for that one tool, or null if not registered.",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return (default: 10, max 30).",
        },
        schema: {
          type: "boolean",
          description:
            "Include the parameters JSON schema for each result. Default false (descriptions only). Always true when `name` is supplied.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      try {
        const includeSchema = params.schema === true;
        const limit = typeof params.limit === "number" ? Math.min(Math.max(params.limit, 1), 30) : 10;
        const ws = ctx?.workspaceDir ?? registrationWorkspaceDir;
        const aid = (typeof ctx?.agentId === "string" && ctx.agentId) || registrationAgentId || "";
        const sk = ctx?.sessionKey || registrationSessionKey || "";
        const attached = await computeAttachedSet(ws, aid, sk);

        // name= path: exact lookup
        const exactName = typeof params.name === "string" && params.name.trim() ? params.name.trim() : null;
        if (exactName) {
          const entry = getTool(exactName);
          if (!entry) {
            // Surface close matches to help the agent recover
            const fallback = searchTools(exactName, 5);
            return ok({
              found: false,
              name: exactName,
              suggestions: fallback.map((e) => trimEntry(e, false, attached)),
              message: `No tool named "${exactName}". See suggestions for close matches.`,
            });
          }
          return ok({ found: true, tool: trimEntry(entry, true, attached) });
        }

        // query= path: keyword search
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) {
          // No query, no name -- return the full alphabetical list (limited)
          const all = listTools().slice(0, limit);
          return ok({
            results: all.map((e) => trimEntry(e, includeSchema, attached)),
            total: listTools().length,
            message: `Showing ${all.length} of ${listTools().length} tools (alphabetical). Pass query= to filter.`,
          });
        }

        const results = searchTools(query, limit);
        if (results.length === 0) {
          return ok({
            results: [],
            message: `No tools matched "${query}". Try rephrasing or pass query="" for the full list.`,
          });
        }
        return ok({
          results: results.map((e) => trimEntry(e, includeSchema, attached)),
          message: `Found ${results.length} tool(s) matching "${query}". Call tools_search with name= to get the full schema.`,
        });
      } catch (error) {
        return err("search_failed", (error as Error).message);
      }
    },
  };
}
