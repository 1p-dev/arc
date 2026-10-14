import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { createPluginRuntimeStore } from "player-one/plugin-sdk/runtime-store";

const { setRuntime: setSlackRuntime, getRuntime: getSlackRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Slack runtime not initialized",
);
export { getSlackRuntime, setSlackRuntime };
