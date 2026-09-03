import type { PluginRuntime } from "easy/plugin-sdk/core";
import { createPluginRuntimeStore } from "easy/plugin-sdk/runtime-store";

const { setRuntime: setSlackRuntime, getRuntime: getSlackRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Slack runtime not initialized",
);
export { getSlackRuntime, setSlackRuntime };
