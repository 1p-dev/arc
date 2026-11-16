import { Type } from "@sinclair/typebox";
import {
  jsonResult,
  readNumberParam,
  readStringArrayParam,
  readStringParam,
} from "player-one/plugin-sdk/agent-runtime";
import type { PlayerOneConfig } from "player-one/plugin-sdk/plugin-entry";
import { resolveWebToolConnection } from "player-one/plugin-sdk/provider-web-search";
import { runFirecrawlSearch } from "./firecrawl-client.js";

const FirecrawlSearchToolSchema = Type.Object(
  {
    query: Type.String({ description: "Search query string." }),
    count: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-10).",
        minimum: 1,
        maximum: 10,
      }),
    ),
    sources: Type.Optional(
      Type.Array(Type.String(), {
        description: 'Optional sources list, for example ["web"], ["news"], or ["images"].',
      }),
    ),
    categories: Type.Optional(
      Type.Array(Type.String(), {
        description: 'Optional Firecrawl categories, for example ["github"] or ["research"].',
      }),
    ),
    scrapeResults: Type.Optional(
      Type.Boolean({
        description: "Include scraped result content when Firecrawl returns it.",
      }),
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        description: "Timeout in seconds for the Firecrawl Search request.",
        minimum: 1,
      }),
    ),
  },
  { additionalProperties: false },
);

/** The tool runs on the Firecrawl connection, read when it runs; not connected, it answers why. */
export function createFirecrawlSearchTool(ctx: { config?: PlayerOneConfig }) {
  return {
    name: "firecrawl_search",
    label: "Firecrawl Search",
    description: "Search the web using Firecrawl v2/search. Can optionally include scraped content from result pages.",
    parameters: FirecrawlSearchToolSchema,
    execute: async (_toolCallId: string, rawParams: Record<string, unknown>) => {
      const query = readStringParam(rawParams, "query", { required: true });
      const count = readNumberParam(rawParams, "count", { integer: true });
      const timeoutSeconds = readNumberParam(rawParams, "timeoutSeconds", {
        integer: true,
      });
      const sources = readStringArrayParam(rawParams, "sources");
      const categories = readStringArrayParam(rawParams, "categories");
      const scrapeResults = rawParams.scrapeResults === true;

      // A web search account, asked for on purpose: the agent named this tool, so a key kept out of web search
      // serves it only when none of the provider's other keys can.
      const resolved = await resolveWebToolConnection({
        tool: "firecrawl_search",
        provider: "firecrawl",
        config: ctx.config,
        use: { kind: "web-search", onPurpose: true, automatic: false },
      });
      if (!resolved.ok) {
        return jsonResult(resolved.result);
      }
      return jsonResult(
        await runFirecrawlSearch({
          connection: resolved.connection,
          query,
          count,
          timeoutSeconds,
          sources,
          categories,
          scrapeResults,
        }),
      );
    },
  };
}
