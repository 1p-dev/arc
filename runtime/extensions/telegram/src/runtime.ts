import type { PluginRuntime } from "easy/plugin-sdk/core";
import { createPluginRuntimeStore } from "easy/plugin-sdk/runtime-store";

const { setRuntime: setTelegramRuntime, getRuntime: getTelegramRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "Telegram runtime not initialized",
);
export { getTelegramRuntime, setTelegramRuntime };
