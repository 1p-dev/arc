import { Type } from "@sinclair/typebox";
import { jsonResult, readNumberParam, readStringParam } from "player-one/plugin-sdk/agent-runtime";
import type { PlayerOneConfig } from "player-one/plugin-sdk/plugin-entry";
import { resolveWebToolConnection } from "player-one/plugin-sdk/provider-web-search";
import { runTavilySearch } from "./tavily-client.js";

function optionalStringEnum<const T extends readonly string[]>(values: T, options: { description?: string } = {}) {
  return Type.Optional(
    Type.Unsafe<T[number]>({
      type: "string",
      enum: [...values],
      ...options,
    }),
  );
}

const TavilySearchToolSchema = Type.Object(
  {
    query: Type.String({ description: "Search query string." }),
    search_depth: optionalStringEnum(["basic", "advanced"] as const, {
      description: 'Search depth: "basic" (default, faster) or "advanced" (more thorough).',
    }),
    topic: optionalStringEnum(["general", "news", "finance"] as const, {
      description: 'Search topic: "general" (default), "news", or "finance".',
    }),
    max_results: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-20).",
        minimum: 1,
        maximum: 20,
      }),
    ),
    include_answer: Type.Optional(
      Type.Boolean({
        description: "Include an AI-generated answer summary (default: false).",
      }),
    ),
    time_range: optionalStringEnum(["day", "week", "month", "year"] as const, {
      description: "Filter results by recency: 'day', 'week', 'month', or 'year'.",
    }),
    include_domains: Type.Optional(
      Type.Array(Type.String(), {
        description: "Only include results from these domains.",
      }),
    ),
    exclude_domains: Type.Optional(
      Type.Array(Type.String(), {
        description: "Exclude results from these domains.",
      }),
    ),
  },
  { additionalProperties: false },
);

/** The tool runs on the Tavily connection, read when it runs; not connected, it answers why. */
export function createTavilySearchTool(ctx: { config?: PlayerOneConfig }) {
  return {
    name: "tavily_search",
    label: "Tavily Search",
    description:
      "Search the web using Tavily Search API. Supports search depth, topic filtering, domain filters, time ranges, and AI answer summaries.",
    parameters: TavilySearchToolSchema,
    execute: async (_toolCallId: string, rawParams: Record<string, unknown>) => {
      const query = readStringParam(rawParams, "query", { required: true });
      const searchDepth = readStringParam(rawParams, "search_depth") || undefined;
      const topic = readStringParam(rawParams, "topic") || undefined;
      const maxResults = readNumberParam(rawParams, "max_results", { integer: true });
      const includeAnswer = rawParams.include_answer === true;
      const timeRange = readStringParam(rawParams, "time_range") || undefined;
      const includeDomains = Array.isArray(rawParams.include_domains)
        ? (rawParams.include_domains as string[]).filter(Boolean)
        : undefined;
      const excludeDomains = Array.isArray(rawParams.exclude_domains)
        ? (rawParams.exclude_domains as string[]).filter(Boolean)
        : undefined;

      // A web search account, asked for on purpose: the agent named this tool, so a key kept out of web search
      // serves it only when none of the provider's other keys can.
      const resolved = await resolveWebToolConnection({
        tool: "tavily_search",
        provider: "tavily",
        config: ctx.config,
        use: { kind: "web-search", onPurpose: true, automatic: false },
      });
      if (!resolved.ok) {
        return jsonResult(resolved.result);
      }
      return jsonResult(
        await runTavilySearch({
          connection: resolved.connection,
          query,
          searchDepth,
          topic,
          maxResults,
          includeAnswer,
          timeRange,
          includeDomains: includeDomains?.length ? includeDomains : undefined,
          excludeDomains: excludeDomains?.length ? excludeDomains : undefined,
        }),
      );
    },
  };
}
