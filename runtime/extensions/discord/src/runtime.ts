import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { createPluginRuntimeStore } from "player-one/plugin-sdk/runtime-store";

const { setRuntime: setDiscordRuntime, getRuntime: getDiscordRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Discord runtime not initialized",
);
export { getDiscordRuntime, setDiscordRuntime };
