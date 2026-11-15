import { Type } from "@sinclair/typebox";
import { enablePluginInConfig, type WebSearchProviderPlugin } from "player-one/plugin-sdk/provider-web-search";
import { testTavilyAccount } from "./tavily-account-test.js";
import { runTavilySearch } from "./tavily-client.js";

const GenericTavilySearchSchema = Type.Object(
  {
    query: Type.String({ description: "Search query string." }),
    count: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-20).",
        minimum: 1,
        maximum: 20,
      }),
    ),
  },
  { additionalProperties: false },
);

export function createTavilyWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "tavily",
    label: "Tavily Search",
    hint: "Structured results with domain filters and AI answer summaries",
    connection: "tavily",
    autoDetectOrder: 70,
    testAccount: testTavilyAccount,
    applySelectionConfig: (config) => enablePluginInConfig(config, "tavily").config,
    createTool: () => ({
      description:
        "Search the web using Tavily. Returns structured results with snippets. Use tavily_search for Tavily-specific options like search depth, topic filtering, or AI answers.",
      parameters: GenericTavilySearchSchema,
      execute: async (args, connection) => {
        if (!connection) {
          throw new Error("web_search (tavily) ran without its connection");
        }
        return await runTavilySearch({
          connection,
          query: typeof args.query === "string" ? args.query : "",
          maxResults: typeof args.count === "number" ? args.count : undefined,
        });
      },
    }),
  };
}
