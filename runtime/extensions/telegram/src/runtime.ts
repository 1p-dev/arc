import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { createPluginRuntimeStore } from "player-one/plugin-sdk/runtime-store";

const { setRuntime: setTelegramRuntime, getRuntime: getTelegramRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Telegram runtime not initialized",
);
export { getTelegramRuntime, setTelegramRuntime };
