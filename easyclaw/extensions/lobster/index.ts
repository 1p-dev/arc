import { definePluginEntry } from "easy/plugin-sdk/plugin-entry";
import type { AnyAgentTool, EasyPluginApi, EasyPluginToolFactory } from "./runtime-api.js";
import { createLobsterTool } from "./src/lobster-tool.js";

export default definePluginEntry({
  id: "lobster",
  name: "Lobster",
  description: "Optional local shell helper tools",
  register(api: EasyPluginApi) {
    api.registerTool(
      ((ctx) => {
        if (ctx.sandboxed) {
          return null;
        }
        return createLobsterTool(api) as AnyAgentTool;
      }) as EasyPluginToolFactory,
      { optional: true },
    );
  },
});
