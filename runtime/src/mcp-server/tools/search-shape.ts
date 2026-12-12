import { z } from "zod";
import { REGISTRY_PROBE_AGENT_ID } from "../../agents/tools/registry/probe-context.js";
import { createContextSearchTool } from "../../search/context-search.js";
import {
  HARNESS_FIELDS_LEFT_OUT,
  HARNESS_SESSION_ACTIONS,
  HarnessSearchRefusal,
  OPERATOR_FIELDS_LEFT_OUT,
} from "../../search/harness-search.js";
import { SEARCH_KINDS } from "../../search/sources/operator-reach.js";
import { McpToolError } from "../tool-definition.js";
import { zodShapeOf } from "./agent-tool-shape.js";

/**
 * The arguments of the MCP server's two searches, cut from `context_search`'s
 * own parameters so neither can drift from the agent tool (Frank,
 * 2026-11-20): a harness session's `context_search` and the operator key's
 * `memory_search` run one search (`search/harness-search.ts`), and their
 * schemas are the agent tool's, less what each door leaves out.
 */

/** The agent tool's own parameters, the same for every agent: the schema both are cut from. */
const AGENT_SHAPE = zodShapeOf(createContextSearchTool(REGISTRY_PROBE_AGENT_ID).parameters);

function cut(left: ReadonlySet<string>): z.ZodRawShape {
  return Object.fromEntries(Object.entries(AGENT_SHAPE).filter(([name]) => !left.has(name)));
}

/** A harness session's `context_search`: the agent tool less the defaults actions, public chats and attach. */
export function sessionSearchShape(): z.ZodRawShape {
  return {
    ...cut(HARNESS_FIELDS_LEFT_OUT),
    action: z
      .enum(HARNESS_SESSION_ACTIONS)
      .optional()
      .describe(
        "Default is search (leaving action out still searches); read opens a via read row's file; named_sources lists named-only sources this chat can search.",
      ),
  };
}

/** The operator key's `memory_search`: the search alone, with `kinds`, and `sources` described as refs. */
export function memorySearchShape(): z.ZodRawShape {
  return {
    ...cut(OPERATOR_FIELDS_LEFT_OUT),
    query: z.string().trim().min(1).describe("What to look for, in natural language (semantic, not keywords)."),
    brief: z
      .string()
      .optional()
      .describe(
        "What you are doing and what you need, as you would ask a colleague. With it the hits are ranked, each with its probability, and only those above a floor are shown. Without it, the unranked list.",
      ),
    sources: z
      .array(z.string())
      .max(10)
      .optional()
      .describe(
        "Memory spaces to search, by ref (as memory_spaces or a hit gives it), or an older name (`fold:<slug>`, a slug). Named spaces take places first. Without it, the spaces whose descriptions fit the query best.",
      ),
    kinds: z
      .array(z.enum(SEARCH_KINDS))
      .optional()
      .describe('What to search: ["memory"] (the default), and "code" for code and document indexes.'),
  };
}

/** A shared search's refusal as an MCP tool error; anything else is a fault and rethrows. */
export function mcpErrorOf(error: unknown): never {
  if (error instanceof HarnessSearchRefusal) {
    throw new McpToolError(
      error.code === "invalid_argument" ? "invalid_argument" : "unavailable",
      error.message,
      error.code,
    );
  }
  throw error;
}
