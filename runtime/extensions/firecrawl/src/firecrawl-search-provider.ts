import { Type } from "@sinclair/typebox";
import { enablePluginInConfig, type WebSearchProviderPlugin } from "player-one/plugin-sdk/provider-web-search";
import { testFirecrawlAccount } from "./firecrawl-account-test.js";
import { runFirecrawlSearch } from "./firecrawl-client.js";

const GenericFirecrawlSearchSchema = Type.Object(
  {
    query: Type.String({ description: "Search query string." }),
    count: Type.Optional(
      Type.Number({
        description: "Number of results to return (1-10).",
        minimum: 1,
        maximum: 10,
      }),
    ),
  },
  { additionalProperties: false },
);

export function createFirecrawlWebSearchProvider(): WebSearchProviderPlugin {
  return {
    id: "firecrawl",
    label: "Firecrawl Search",
    hint: "Structured results with optional result scraping",
    connection: "firecrawl",
    autoDetectOrder: 60,
    testAccount: testFirecrawlAccount,
    applySelectionConfig: (config) => enablePluginInConfig(config, "firecrawl").config,
    createTool: () => ({
      description:
        "Search the web using Firecrawl. Returns structured results with snippets from Firecrawl Search. Use firecrawl_search for Firecrawl-specific knobs like sources or categories.",
      parameters: GenericFirecrawlSearchSchema,
      execute: async (args, connection) => {
        if (!connection) {
          throw new Error("web_search (firecrawl) ran without its connection");
        }
        return await runFirecrawlSearch({
          connection,
          query: typeof args.query === "string" ? args.query : "",
          count: typeof args.count === "number" ? args.count : undefined,
        });
      },
    }),
  };
}
