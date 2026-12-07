import { definePluginEntry, type AnyAgentTool } from "player-one/plugin-sdk/plugin-entry";
import { accountUseRefusalOfReason, providerAccessStatus } from "player-one/plugin-sdk/provider-auth";
import { createFirecrawlScrapeTool } from "./src/firecrawl-scrape-tool.js";
import { createFirecrawlWebSearchProvider } from "./src/firecrawl-search-provider.js";
import { createFirecrawlSearchTool } from "./src/firecrawl-search-tool.js";

/**
 * Whether the agent sees Firecrawl's own tools: while its connection can serve, and also while its accounts are only
 * refused for this turn by their own switches (T-1207): the tools stay listed, so the tools array is the same on every
 * turn, and a call names the refused account.
 */
function servesOrRefusesThisTurn(status: ReturnType<typeof providerAccessStatus>): boolean {
  return status.ok || accountUseRefusalOfReason(status.reason) !== undefined;
}

export default definePluginEntry({
  id: "firecrawl",
  name: "Firecrawl Plugin",
  description: "Bundled Firecrawl search and scrape plugin",
  register(api) {
    api.registerWebSearchProvider(createFirecrawlWebSearchProvider());
    // An agent sees Firecrawl's own tools only while the Firecrawl connection can serve.
    api.registerTool(
      (ctx) =>
        servesOrRefusesThisTurn(providerAccessStatus({ provider: "firecrawl", cfg: ctx.config }))
          ? [createFirecrawlSearchTool(ctx) as AnyAgentTool, createFirecrawlScrapeTool(ctx) as AnyAgentTool]
          : null,
      { names: ["firecrawl_search", "firecrawl_scrape"] },
    );
  },
});
