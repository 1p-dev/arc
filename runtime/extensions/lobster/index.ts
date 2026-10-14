import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import type { AnyAgentTool, PlayerOnePluginApi, PlayerOnePluginToolFactory } from "./runtime-api.js";
import { createLobsterTool } from "./src/lobster-tool.js";

export default definePluginEntry({
  id: "lobster",
  name: "Lobster",
  description: "Optional local shell helper tools",
  register(api: PlayerOnePluginApi) {
    api.registerTool(
      ((ctx) => {
        if (ctx.sandboxed) {
          return null;
        }
        return createLobsterTool(api) as AnyAgentTool;
      }) as PlayerOnePluginToolFactory,
      { optional: true },
    );
  },
});
