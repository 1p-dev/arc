import type { PluginRuntime } from "easy/plugin-sdk/core";
import { createPluginRuntimeStore } from "easy/plugin-sdk/runtime-store";

const { setRuntime: setWhatsAppRuntime, getRuntime: getWhatsAppRuntime } = createPluginRuntimeStore<PluginRuntime>(
  "WhatsApp runtime not initialized",
);
export { getWhatsAppRuntime, setWhatsAppRuntime };
