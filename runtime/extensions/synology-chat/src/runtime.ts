import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { createPluginRuntimeStore } from "player-one/plugin-sdk/runtime-store";

const { setRuntime: setSynologyRuntime, getRuntime: getSynologyRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Synology Chat runtime not initialized - plugin not registered",
);
export { getSynologyRuntime, setSynologyRuntime };
