import { definePluginEntry, type AnyAgentTool } from "player-one/plugin-sdk/plugin-entry";
import { providerAccessStatus } from "player-one/plugin-sdk/provider-auth";
import { createTavilyExtractTool } from "./src/tavily-extract-tool.js";
import { createTavilyWebSearchProvider } from "./src/tavily-search-provider.js";
import { createTavilySearchTool } from "./src/tavily-search-tool.js";

export default definePluginEntry({
  id: "tavily",
  name: "Tavily Plugin",
  description: "Bundled Tavily search and extract plugin",
  register(api) {
    api.registerWebSearchProvider(createTavilyWebSearchProvider());
    // An agent sees Tavily's own tools only while the Tavily connection can serve.
    api.registerTool(
      (ctx) =>
        providerAccessStatus({ provider: "tavily", cfg: ctx.config }).ok
          ? [createTavilySearchTool(ctx) as AnyAgentTool, createTavilyExtractTool(ctx) as AnyAgentTool]
          : null,
      { names: ["tavily_search", "tavily_extract"] },
    );
  },
});
