/**
 * tools_search -- discover available tools at runtime.
 *
 * Mirrors the shape of skills_search. Returns name + description (+ optional
 * parameters schema) for tools matching the query. Backed by tool-registry.ts
 * which captures plugin tools at registration and ships a hardcoded set for
 * Player One built-ins.
 */

import {
  getDefaultConfig,
  getEffectiveToolsConfig,
  inferPromptConfigRoleHint,
  readPromptConfig,
} from "../../agents/prompt-config/config.js";
import type { PromptConfig } from "../../agents/prompt-config/config.js";
import { readAgentToolLoadCeiling } from "../../agents/tools/policy/mcp-tools.js";
import { policyDeniedRemedy } from "../../agents/tools/policy/not-found.js";
import { getLoadedTools } from "../../agents/tools/policy/session-loaded-tools.js";
import { teammateToolHeldInPlaceOf } from "../../agents/tools/policy/teammate-tools.js";
import { getTool, listTools, searchTools } from "./registry/catalog.js";
import type { ToolEntry } from "./registry/catalog.js";
import { agentMcpToolEntries } from "./registry/mcp-catalogue.js";
import { resolveOcToolAlias } from "./registry/tool-name-alias.js";
import { searchToolsets } from "./registry/toolsets.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

/**
 * Toolsets worth offering for this query: at most ten, each carrying at least
 * one tool the agent can actually load right now.
 *
 * Ten here, three in context_search: this tool is the deliberate hunt for a
 * capability, where a wider list is the point, while context_search is the
 * broad fan-out where toolsets are one bucket among many.
 *
 * A toolset whose tools are all out of policy or already attached is a dead
 * load, so it is dropped rather than shown and refused. `loadable` is the
 * honest count -- `tools_load` clamps the rest out, and the agent should know
 * that before it decides the group is worth the schemas.
 */
function matchingToolsets(query: string, isLoadable: (name: string) => boolean, attached: Set<string>) {
  return searchToolsets(query, 20)
    .map((set) => {
      const loadable = set.tools.filter((name) => isLoadable(name) && !attached.has(name));
      return { set, loadable };
    })
    .filter(({ loadable }) => loadable.length > 0)
    .slice(0, 10)
    .map(({ set, loadable }) => ({
      id: set.id,
      label: set.label,
      description: set.description,
      tools: set.tools.length,
      loadable: loadable.length,
      load: `tools_load({ toolsets: ["${set.id}"] })`,
    }));
}

function trimEntry(entry: ToolEntry, includeSchema: boolean, attached: Set<string>) {
  const out: Record<string, unknown> = {
    name: entry.name,
    description: entry.description,
    source: entry.source,
    loaded: attached.has(entry.name),
  };
  if (entry.label && entry.label !== entry.name) {
    out.label = entry.label;
  }
  if (includeSchema && entry.parameters) {
    out.parameters = entry.parameters;
  }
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
async function computeAttachedSet(
  workspaceDir: string | undefined,
  agentId: string,
  sessionKey: string,
): Promise<Set<string>> {
  if (!agentId) {
    return new Set();
  }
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
  registrationTurn?: { senderIsOwner?: boolean; runId?: string },
) {
  return {
    name: "tools_search",
    label: "Tools Search",
    description:
      "Search the live tool catalogue for tools you can load. Use when you suspect a tool exists for a task but cannot recall its exact name. Pass `name` for the exact status of one known tool.\n\n" +
      "Query/list results are scoped to tools you can ACTUALLY load: anything already attached to this session is hidden (it's callable now -- just call it, don't re-load), and tools outside your role's policy are hidden (you can't load them). So every result is safe to `tools_load`.\n\n" +
      "A query also returns matching `toolsets` -- named groups for when a task needs several related tools at once. A toolset attaches EVERY schema it holds, so prefer loading a single tool by name unless you genuinely need the group.\n\n" +
      "`name=` never hides the tool -- it returns the honest status: already attached (call it directly, do not re-load), loadable (tools_load it), or not in your role's policy (with how to get it).",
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
          description: "Exact tool name. Returns the full schema for that one tool, or null if not registered.",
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

        // Scope discovery to what THIS agent can actually load: tools in its
        // policy allowlist, not already attached. allowlist === null means the
        // agent is unmanaged (no tool policy) -> show everything, fail open.
        // Hiding already-attached tools stops the "re-load a loaded tool" loop;
        // hiding policy-denied tools stops the "discover -> load ->
        // unavailable_for_agent" loop at the source (belt; the policy-denied
        // STOP + honest tools_load result are the braces).
        // The agent's MCP tools are searched beside the registry, under the
        // same ceiling tools_load reads (policy/mcp-tools.ts).
        const runId = (typeof ctx?.runId === "string" && ctx.runId) || registrationTurn?.runId;
        const allowlist = aid
          ? await readAgentToolLoadCeiling(aid, {
              sessionKey: sk,
              senderIsOwner: registrationTurn?.senderIsOwner,
              runId,
            })
          : null;
        const mcpEntries = aid ? agentMcpToolEntries(aid) : [];
        const findEntry = (name: string) => getTool(name) ?? mcpEntries.find((entry) => entry.name === name);
        const isLoadable = (name: string) => !allowlist || allowlist.has(name);
        const visible = (name: string) => isLoadable(name) && !attached.has(name);

        // name= path: exact lookup. Never hide an explicitly-named tool -- the
        // agent already believes it exists; give the honest status instead.
        const requestedName = typeof params.name === "string" && params.name.trim() ? params.name.trim() : null;
        if (requestedName) {
          // A name without the `oc_` prefix of a tool registered with it is
          // that tool, answered under its canonical name with a note (#869).
          const canonicalName = resolveOcToolAlias(requestedName, (name) => findEntry(name) !== undefined);
          const entry = canonicalName ? findEntry(canonicalName) : undefined;
          const exactName = entry?.name ?? requestedName;
          const aliasNote =
            entry && canonicalName !== requestedName
              ? ` \`${requestedName}\` is registered as \`${exactName}\`: use that name to load and call it.`
              : "";
          if (!entry) {
            // Surface close matches the agent can actually load.
            const fallback = searchTools(exactName, 20, mcpEntries)
              .filter((e) => visible(e.name))
              .slice(0, 5);
            return ok({
              found: false,
              name: exactName,
              suggestions: fallback.map((e) => trimEntry(e, false, attached)),
              message: `No tool named "${exactName}". See suggestions for close matches you can load.`,
            });
          }
          if (attached.has(exactName)) {
            return ok({
              found: true,
              tool: trimEntry(entry, true, attached),
              message: `\`${exactName}\` is already attached -- call it directly now. Do NOT tools_load it again.${aliasNote}`,
            });
          }
          if (allowlist && !allowlist.has(exactName)) {
            return ok({
              found: true,
              available: false,
              tool: trimEntry(entry, true, attached),
              message: `\`${exactName}\` exists but is not in your role's tool policy, so you cannot load it. To use it, ${policyDeniedRemedy(exactName, teammateToolHeldInPlaceOf(exactName, allowlist))}.${aliasNote}`,
            });
          }
          return ok({
            found: true,
            tool: trimEntry(entry, true, attached),
            ...(aliasNote ? { message: aliasNote.trim() } : {}),
          });
        }

        // query / list paths: only surface loadable, not-yet-attached tools.
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) {
          const all = [...listTools(), ...mcpEntries].filter((e) => visible(e.name));
          const shown = all.slice(0, limit);
          return ok({
            results: shown.map((e) => trimEntry(e, includeSchema, attached)),
            total: all.length,
            message: `Showing ${shown.length} of ${all.length} loadable tools (already-attached and out-of-policy tools hidden). Pass query= to filter.`,
          });
        }

        // Over-fetch then filter, so the policy/attached filter doesn't starve
        // the result below `limit` when the top matches are hidden.
        const matches = searchTools(query, 60, mcpEntries).filter((e) => visible(e.name));
        const shown = matches.slice(0, limit);
        const toolsets = matchingToolsets(query, isLoadable, attached);
        const toolsetNote = toolsets.length
          ? ` Related toolset(s) listed under \`toolsets\` -- each attaches EVERY tool it holds, so load one only when the task needs several. Need one tool? Load that tool by name instead.`
          : "";
        if (shown.length === 0) {
          return ok({
            results: [],
            ...(toolsets.length ? { toolsets } : {}),
            message:
              `No loadable tools matched "${query}" (already-attached and out-of-policy tools are hidden). Try rephrasing, or pass query="" for the full loadable list.` +
              toolsetNote,
          });
        }
        return ok({
          results: shown.map((e) => trimEntry(e, includeSchema, attached)),
          ...(toolsets.length ? { toolsets } : {}),
          message:
            `Found ${shown.length} loadable tool(s) matching "${query}". Use name= for the full schema, then tools_load to attach.` +
            toolsetNote,
        });
      } catch (error) {
        return err("search_failed", (error as Error).message);
      }
    },
  };
}
