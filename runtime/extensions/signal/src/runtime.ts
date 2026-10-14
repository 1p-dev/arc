import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { createPluginRuntimeStore } from "player-one/plugin-sdk/runtime-store";

const { setRuntime: setSignalRuntime, getRuntime: getSignalRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Signal runtime not initialized",
);
export { getSignalRuntime, setSignalRuntime };
