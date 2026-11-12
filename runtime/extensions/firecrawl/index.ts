import { definePluginEntry, type AnyAgentTool } from "player-one/plugin-sdk/plugin-entry";
import { providerAccessStatus } from "player-one/plugin-sdk/provider-auth";
import { createFirecrawlScrapeTool } from "./src/firecrawl-scrape-tool.js";
import { createFirecrawlWebSearchProvider } from "./src/firecrawl-search-provider.js";
import { createFirecrawlSearchTool } from "./src/firecrawl-search-tool.js";

export default definePluginEntry({
  id: "firecrawl",
  name: "Firecrawl Plugin",
  description: "Bundled Firecrawl search and scrape plugin",
  register(api) {
    api.registerWebSearchProvider(createFirecrawlWebSearchProvider());
    // An agent sees Firecrawl's own tools only while the Firecrawl connection can serve.
    api.registerTool(
      (ctx) =>
        providerAccessStatus({ provider: "firecrawl", cfg: ctx.config }).ok
          ? [createFirecrawlSearchTool(ctx) as AnyAgentTool, createFirecrawlScrapeTool(ctx) as AnyAgentTool]
          : null,
      { names: ["firecrawl_search", "firecrawl_scrape"] },
    );
  },
});
