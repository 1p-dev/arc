import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { createPluginRuntimeStore } from "player-one/plugin-sdk/runtime-store";

const { setRuntime: setWhatsAppRuntime, getRuntime: getWhatsAppRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "WhatsApp runtime not initialized",
);
export { getWhatsAppRuntime, setWhatsAppRuntime };
