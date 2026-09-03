import type { PluginRuntime } from "easy/plugin-sdk/core";
import { createPluginRuntimeStore } from "easy/plugin-sdk/runtime-store";

const { setRuntime: setSignalRuntime, getRuntime: getSignalRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Signal runtime not initialized",
);
export { getSignalRuntime, setSignalRuntime };
