import { z } from "zod";
import { toolSummaryLine } from "../../agents/tools/policy/tools-load.js";
import { getTool, searchTools, type ToolEntry } from "../../agents/tools/registry/catalog.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { McpSessionActor } from "../session-actor.js";
import { prepareCheckedMcpToolArguments } from "../tool-arguments.js";
import { defineMcpSessionTool, type McpSessionToolDefinition, McpToolError } from "../tool-definition.js";
import {
  DEFAULT_SESSION_LISTED_TOOLS_DEPS,
  inputJsonSchemaOf,
  type SessionListedToolsDeps,
  sessionListedToolNames,
} from "./session-listed-tools.js";
import {
  SESSION_TOOLS_CALL_NAME,
  SESSION_TOOLS_LOAD_NAME,
  SESSION_TOOLS_SEARCH_NAME,
  stripHarnessMcpToolPrefix,
} from "./session-tool-loading-names.js";

/**
 * How a harness session reaches the agent tools its MCP does not list (`session-listed-tools.ts`): `tools_search`
 * finds one, `tools_load` adds it to the session's list for the rest of the session, and `tools_call` calls one by
 * name for a harness whose list does not refresh mid-session.
 *
 * Each reaches exactly the tools this session is served and does not always list (`universe`: its agent's tools by
 * its door, `session-agent-tools.ts`, and its `lock` and `mcp_servers`), as a direct call would: the same definitions, run the same way, their arguments checked against the same schema. A name outside it
 * is refused, whatever its spelling: names are compared exactly, as a direct call's are, so the per-tool budgets,
 * which `json-rpc-body.ts` reads through a `tools_call`, count every call by the name that runs.
 *
 * A load is written where an Arc agent's is (`SessionEntry.loadedTools`), and the session is told its list changed
 * (`onListChanged`), which reaches a harness through Arc's bridge (`arc-mcp-relay.ts`); one that re-lists on it then
 * calls the tool directly. Every answer carries what a call needs, so a harness that never re-lists calls it through
 * `tools_call`.
 */

const log = createSubsystemLogger("mcp");

const SEARCH_LIMIT = { default: 10, max: 30 } as const;
const LOAD_MAX = 20;
const NAME_MAX = 128;
const CLOSEST = 3;

const STANDING_REFUSAL =
  "This session no longer stands as Player One started it: the session has ended, its starter changed, or its harness was switched off. Nothing was done.";

export type SessionToolLoadingParams = {
  actor: McpSessionActor;
  /**
   * Every loadable tool this session is served beyond the session tools it always lists: its agent's tools as its door
   * serves them, and the session tools it needs only now and then (`server.runtime.ts`).
   */
  universe: readonly McpSessionToolDefinition[];
  /**
   * Session tools always listed in `tools/list` (`HARNESS_SESSION_TOOLS` less `ON_DEMAND_SESSION_TOOL_NAMES`):
   * searchable by `tools_search` (reported as already in the tool list), callable through `tools_call`, and treated as
   * already listed by `tools_load` without writing them to `SessionEntry.loadedTools`.
   */
  eagerTools?: readonly McpSessionToolDefinition[];
  /** Says the session's tool list changed, once a load added to it. */
  onListChanged: () => void;
  deps?: SessionListedToolsDeps;
};

function entriesOf(universe: readonly McpSessionToolDefinition[]): ToolEntry[] {
  // Ranked by the catalogue's own scorer, which reads the registry's rows; a served tool it does not hold (the agent's
  // MCP tools) is scored from its own description.
  return universe
    .filter((tool) => !getTool(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description, source: "plugin" as const }));
}

function closestNames(name: string, universe: readonly McpSessionToolDefinition[]): string[] {
  const served = new Set(universe.map((tool) => tool.name));
  return searchTools(name.replace(/[^\p{L}\p{N}]+/gu, " "), 200, entriesOf(universe))
    .map((entry) => entry.name)
    .filter((candidate) => served.has(candidate))
    .slice(0, CLOSEST);
}

function notServedSentence(names: readonly string[], universe: readonly McpSessionToolDefinition[]): string {
  const closest = [...new Set(names.flatMap((name) => closestNames(name, universe)))].slice(0, CLOSEST);
  return (
    `Not one of your Arc tools here: ${names.join(", ")}. Your agent's tool policy does not include ${names.length === 1 ? "it" : "them"}, or a harness never gets ${names.length === 1 ? "it" : "them"} (your own shell, files, web and browser do that work).` +
    (closest.length > 0 ? ` Closest: ${closest.join(", ")}.` : " Find the right one with tools_search.")
  );
}

function summaryOf(tool: McpSessionToolDefinition): string {
  return toolSummaryLine(tool.description) ?? "";
}

/** The three session tools, bound to this request's door. */
export function buildSessionToolLoadingTools(params: SessionToolLoadingParams): McpSessionToolDefinition[] {
  const { actor, universe, onListChanged } = params;
  const eagerTools = params.eagerTools ?? [];
  const deps = params.deps ?? DEFAULT_SESSION_LISTED_TOOLS_DEPS;
  const universeNames = new Set(universe.map((tool) => tool.name));
  const eagerNames = new Set(eagerTools.map((tool) => tool.name));
  const searchableTools = [...eagerTools.filter((tool) => !universeNames.has(tool.name)), ...universe];
  const byName = new Map(searchableTools.map((tool) => [tool.name, tool]));
  const listed = () => sessionListedToolNames(actor.agentId, actor.sessionKey, deps);

  const search = defineMcpSessionTool({
    name: SESSION_TOOLS_SEARCH_NAME,
    description:
      "Find your agent's other Arc tools: only a few are in your tool list, and every other tool its policy allows is found here. Pass `query` (words for what you need) for a ranked list, `name` for one tool's whole description and arguments, or nothing for every tool with a one-line summary. Then tools_load it, or call it now with tools_call.",
    inputSchema: {
      query: z
        .string()
        .max(500)
        .optional()
        .describe("What you need, in a few words: 'memory', 'decision card', 'vault key'."),
      name: z.string().max(NAME_MAX).optional().describe("One tool's exact name, for its description and arguments."),
      limit: z.number().int().min(1).max(SEARCH_LIMIT.max).optional().describe("Most results for a query (10)."),
    },
    async run(ctx, args) {
      ctx.actor.requireStanding(STANDING_REFUSAL);
      const shown = await listed();
      const isListed = (name: string) => eagerNames.has(name) || shown.has(name);
      if (args.name !== undefined) {
        const lookupName = stripHarnessMcpToolPrefix(args.name);
        const tool = byName.get(lookupName);
        if (!tool) {
          throw new McpToolError("not_found", notServedSentence([args.name], searchableTools));
        }
        const inputSchema = inputJsonSchemaOf(tool);
        const alreadyListed = isListed(tool.name);
        return {
          text: `${tool.name}${alreadyListed ? " (in your tool list)" : ""}: ${tool.description}\n\nArguments (JSON Schema): ${JSON.stringify(inputSchema ?? {})}`,
          structured: { name: tool.name, description: tool.description, inputSchema, listed: alreadyListed },
        };
      }
      const query = args.query?.trim() ?? "";
      const found = query
        ? searchTools(query, 500, entriesOf(searchableTools))
            .map((entry) => byName.get(entry.name))
            .filter((tool): tool is McpSessionToolDefinition => Boolean(tool))
            .slice(0, args.limit ?? SEARCH_LIMIT.default)
        : [...searchableTools].toSorted((a, b) => a.name.localeCompare(b.name));
      const tools = found.map((tool) => ({ name: tool.name, summary: summaryOf(tool), listed: isListed(tool.name) }));
      const lines = tools.map(
        (tool) =>
          `- ${tool.name}${tool.listed ? " (in your tool list)" : ""}${tool.summary ? `: ${tool.summary}` : ""}`,
      );
      return {
        text:
          tools.length === 0
            ? "No tool of yours matches that. Try other words, or call tools_search with no query for the whole list."
            : `${lines.join("\n")}\n\nLoad one with tools_load, or call it now with tools_call({ name, arguments }). tools_search with \`name\` gives its arguments.`,
        structured: { tools },
      };
    },
  });

  const load = defineMcpSessionTool({
    name: SESSION_TOOLS_LOAD_NAME,
    description:
      "Add your agent's Arc tools to this session by name, every one you need in one call: each stays yours for the rest of the session. The answer gives each tool's arguments. If your tool list then shows it, call it directly; if not, call it with tools_call.",
    inputSchema: {
      tools: z
        .array(z.string().min(1).max(NAME_MAX))
        .min(1)
        .max(LOAD_MAX)
        .describe("Exact tool names, as tools_search gives them."),
    },
    async run(ctx, args) {
      ctx.actor.requireStanding(STANDING_REFUSAL);
      const names = [...new Set(args.tools.map(stripHarnessMcpToolPrefix))];
      const notServed = names.filter((name) => !byName.has(name));
      if (notServed.length > 0) {
        throw new McpToolError("not_found", notServedSentence(notServed, searchableTools));
      }
      const shown = new Set([...(await listed()), ...eagerNames]);
      const toAdd = names.filter((name) => !shown.has(name));
      const stored =
        toAdd.length > 0 ? await deps.load(actor.agentId, actor.sessionKey, toAdd) : { added: [], alreadyPresent: [] };
      if (stored.added.length > 0) {
        onListChanged();
      }
      // The session store adds nothing for a session with no row there: those are still callable, through tools_call.
      const kept = new Set([...shown, ...stored.added, ...stored.alreadyPresent]);
      const unkept = names.filter((name) => !kept.has(name));
      const tools = names.flatMap((name) => {
        const tool = byName.get(name);
        return tool ? [{ name, description: tool.description, inputSchema: inputJsonSchemaOf(tool) }] : [];
      });
      const blocks = tools.map(
        (tool) =>
          `${tool.name}: ${tool.description}\nArguments (JSON Schema): ${JSON.stringify(tool.inputSchema ?? {})}`,
      );
      const one = names.length === 1;
      const head =
        unkept.length === 0
          ? `Loaded for the rest of this session: ${names.join(", ")}. If your tool list shows ${one ? "it" : "them"} now, call ${one ? "it" : "them"} directly; if not, call tools_call({ name, arguments }). Do not load ${one ? "it" : "them"} again.`
          : `Not added to your tool list: ${unkept.join(", ")}, since this session has no record to keep a load in. Call ${unkept.length === 1 ? "it" : "them"} with tools_call({ name, arguments }).`;
      return {
        text: `${head}\n\n${blocks.join("\n\n")}`,
        structured: { loaded: names.filter((name) => kept.has(name)), added: stored.added, tools },
      };
    },
  });

  const call = defineMcpSessionTool({
    name: SESSION_TOOLS_CALL_NAME,
    description:
      "Call one of your agent's Arc tools that is not in your tool list, by its exact name, with its arguments: the same tool, checked and run exactly as a direct call. tools_search with `name` gives its arguments.",
    inputSchema: {
      name: z.string().min(1).max(NAME_MAX).describe("The tool's exact name."),
      // An open object rather than a record: no `propertyNames` in its schema, which not every model's API takes.
      arguments: z.looseObject({}).optional().describe("Its arguments, as its schema says."),
    },
    async run(ctx, args) {
      const callName = stripHarnessMcpToolPrefix(args.name);
      const tool = byName.get(callName);
      if (!tool) {
        throw new McpToolError("not_found", notServedSentence([args.name], searchableTools));
      }
      const checked = prepareCheckedMcpToolArguments(tool, args.arguments ?? {}, {
        schemaErrorSuffix: `tools_search with name "${tool.name}" gives its arguments.`,
      });
      try {
        return await tool.run(ctx, checked);
      } catch (error) {
        if (error instanceof McpToolError) {
          throw error;
        }
        // Logged here, once, by the tool that failed: the runner would name only `tools_call`. Never its arguments.
        log.warn(
          `evt=mcp_tool_failed tool=${tool.name} via=${SESSION_TOOLS_CALL_NAME} ${ctx.actor.logId} error=${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
        );
        throw new McpToolError(
          "unavailable",
          `${tool.name} failed; try again, or ask the operator to check the runtime log.`,
        );
      }
    },
  });

  return [search, load, call];
}
