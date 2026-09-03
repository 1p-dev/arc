import type { PluginRuntime } from "easy/plugin-sdk/core";
import { createPluginRuntimeStore } from "easy/plugin-sdk/runtime-store";

const { setRuntime: setDiscordRuntime, getRuntime: getDiscordRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Discord runtime not initialized",
);
export { getDiscordRuntime, setDiscordRuntime };
