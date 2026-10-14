import type { PlayerOnePluginApi } from "player-one/plugin-sdk/core";
import { registerSandboxBackend } from "player-one/plugin-sdk/sandbox";
import { createOpenShellSandboxBackendFactory, createOpenShellSandboxBackendManager } from "./src/backend.js";
import { createOpenShellPluginConfigSchema, resolveOpenShellPluginConfig } from "./src/config.js";

const plugin = {
  id: "openshell",
  name: "OpenShell Sandbox",
  description: "OpenShell-backed sandbox runtime for agent exec and file tools.",
  configSchema: createOpenShellPluginConfigSchema(),
  register(api: PlayerOnePluginApi) {
    if (api.registrationMode !== "full") {
      return;
    }
    const pluginConfig = resolveOpenShellPluginConfig(api.pluginConfig);
    registerSandboxBackend("openshell", {
      factory: createOpenShellSandboxBackendFactory({
        pluginConfig,
      }),
      manager: createOpenShellSandboxBackendManager({
        pluginConfig,
      }),
    });
  },
};

export default plugin;
