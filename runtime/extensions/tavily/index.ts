import { definePluginEntry, type AnyAgentTool } from "player-one/plugin-sdk/plugin-entry";
import { accountUseRefusalOfReason, providerAccessStatus } from "player-one/plugin-sdk/provider-auth";
import { createTavilyExtractTool } from "./src/tavily-extract-tool.js";
import { createTavilyWebSearchProvider } from "./src/tavily-search-provider.js";
import { createTavilySearchTool } from "./src/tavily-search-tool.js";

/**
 * Whether the agent sees Tavily's own tools: while its connection can serve, and also while its accounts are only
 * refused for this turn by their own switches (T-1207): the tools stay listed, so the tools array is the same on every
 * turn, and a call names the refused account.
 */
function servesOrRefusesThisTurn(status: ReturnType<typeof providerAccessStatus>): boolean {
  return status.ok || accountUseRefusalOfReason(status.reason) !== undefined;
}

export default definePluginEntry({
  id: "tavily",
  name: "Tavily Plugin",
  description: "Bundled Tavily search and extract plugin",
  register(api) {
    api.registerWebSearchProvider(createTavilyWebSearchProvider());
    // An agent sees Tavily's own tools only while the Tavily connection can serve.
    api.registerTool(
      (ctx) =>
        servesOrRefusesThisTurn(providerAccessStatus({ provider: "tavily", cfg: ctx.config }))
          ? [createTavilySearchTool(ctx) as AnyAgentTool, createTavilyExtractTool(ctx) as AnyAgentTool]
          : null,
      { names: ["tavily_search", "tavily_extract"] },
    );
  },
});
