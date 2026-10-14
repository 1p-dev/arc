import type { PlayerOneConfig } from "../config/config.js";
import { mutateConfigFile } from "../config/mutate.js";
import type { PluginInstallUpdate } from "../plugins/installs.js";
import { logSlotWarnings } from "./plugins-command-helpers.js";
import { applyPluginInstall, logPluginInstalled } from "./plugins-install-persist.js";

/**
 * A plugin install's config change (`applyPluginInstall`), made to the live
 * config as a mutation of the fresh config under the config lock. For the
 * gateway's `/plugins install`: the download takes long enough for the boot's
 * and the background's writers to commit meanwhile, and a config read before it
 * would then lose the compare-and-swap. Its own module so the CLI's install
 * path, which writes the config it loaded, does not load the mutation's graph.
 */
export async function persistPluginInstallToLiveConfig(params: {
  pluginId: string;
  install: Omit<PluginInstallUpdate, "pluginId">;
}): Promise<void> {
  let warnings: string[] = [];
  await mutateConfigFile(
    (fresh) => {
      const applied = applyPluginInstall(fresh as PlayerOneConfig, params.pluginId, params.install);
      warnings = applied.warnings;
      // `applyPluginInstall` returns every key of the config it was given.
      Object.assign(fresh, applied.config);
      return true;
    },
    { label: "chat/plugins-install" },
  );
  logSlotWarnings(warnings);
  logPluginInstalled(params);
}
