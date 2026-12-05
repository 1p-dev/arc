/**
 * Bundled provider plugins for a test, imported through vitest rather than
 * loaded by the plugin loader.
 *
 * Under vitest the loader reads bundled plugins from the source checkout and
 * hands each `index.ts` to jiti, which transpiles the runtime's source graph
 * behind it on one core: 40-120 s cold, enough to time a test out on a busy
 * runner (src/plugins/vitest-source-plugin-load.ts warns about it, and is to refuse it). The same
 * plugin imported by the test registers exactly as it does in the loader, at
 * the cost of an ordinary import. Stand it in for the loader's provider
 * snapshot in two parts:
 *
 *   import anthropicPlugin from "../../../extensions/anthropic/index.js";
 *   import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
 *
 *   vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
 *     (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
 *       await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
 *     ),
 *   );
 *   useBundledProviderPlugins([anthropicPlugin]);
 *
 * The plugins are imported by the test file, never inside the mock factory:
 * an extension's graph imports providers.runtime.js itself, so importing one
 * from that module's factory waits on the factory and never settles.
 *
 * Every hook resolver in provider-runtime.ts (messagesForward, the catalogue
 * hooks, built-in model suppression, auth) reads that snapshot, so the
 * plugin's own hooks still answer.
 *
 * The stand-in ignores the config's plugin enablement (`plugins.enabled`,
 * `plugins.entries.<id>.enabled`, `plugins.deny`), and a call without
 * `onlyPluginIds` gets every stand-in. Do not use it for a test about plugins
 * being switched off: that test needs the real loader.
 */

import { createCapturedPluginRegistration } from "../../src/plugins/captured-registration.js";
import { composeEffectiveProviders } from "../../src/plugins/provider-composition.js";
import type { PluginProviderAttachmentRegistration, PluginProviderRegistration } from "../../src/plugins/registry.js";
import type { PlayerOnePluginApi, ProviderPlugin } from "../../src/plugins/types.js";

type RegistrablePlugin = {
  id: string;
  register: (api: PlayerOnePluginApi) => void;
};

type ResolvePluginProviders = (params: { onlyPluginIds?: string[] }) => ProviderPlugin[];

type CapturedStandIn = {
  providers: PluginProviderRegistration[];
  attachments: PluginProviderAttachmentRegistration[];
};

function captureStandIn(plugins: readonly RegistrablePlugin[]): CapturedStandIn {
  const providers: PluginProviderRegistration[] = [];
  const attachments: PluginProviderAttachmentRegistration[] = [];
  const quiet = () => {};
  for (const plugin of plugins) {
    const captured = createCapturedPluginRegistration();
    plugin.register({
      ...captured.api,
      logger: { debug: quiet, info: quiet, warn: quiet, error: quiet },
    } as PlayerOnePluginApi);
    for (const provider of captured.providers) {
      providers.push({
        pluginId: plugin.id,
        provider,
        source: `test:${plugin.id}`,
        origin: "bundled",
      });
    }
    for (const attachment of captured.providerAttachments) {
      attachments.push({
        pluginId: plugin.id,
        attachment,
        source: `test:${plugin.id}`,
        origin: "bundled",
      });
    }
  }
  return { providers, attachments };
}

/** The providers `plugins` register (with attachments composed), stamped with their plugin id as the loader stamps them. */
export function providersOf(...plugins: RegistrablePlugin[]): ProviderPlugin[] {
  const captured = captureStandIn(plugins);
  return composeEffectiveProviders({
    providers: captured.providers,
    providerAttachments: captured.attachments,
  });
}

let standInPlugins: RegistrablePlugin[] = [];
let standInCaptured: CapturedStandIn | undefined;
let standInProviders: ProviderPlugin[] | undefined;

/** The plugins the stand-in answers from, for the rest of the test file. Registration runs on first use. */
export function useBundledProviderPlugins(plugins: RegistrablePlugin[]): void {
  standInPlugins = plugins;
  standInCaptured = undefined;
  standInProviders = undefined;
}

/**
 * A stand-in for `src/plugins/providers.runtime.js`: the real module, with
 * `resolvePluginProviders` answered from the plugins given to
 * useBundledProviderPlugins, scoped by `onlyPluginIds` as the loader scopes
 * it. A call that names plugin ids the stand-in does not hold passes those on
 * to the real `resolvePluginProviders`, so a test's own fixture plugin still
 * loads through the real loader beside the stand-ins; a call that names none
 * is answered from the stand-ins alone.
 */
export function providersRuntimeStandIn<T extends { resolvePluginProviders: ResolvePluginProviders }>(actual: T): T {
  const captured = () => (standInCaptured ??= captureStandIn(standInPlugins));
  const all = () =>
    (standInProviders ??= composeEffectiveProviders({
      providers: captured().providers,
      providerAttachments: captured().attachments,
    }));
  return {
    ...actual,
    resolvePluginProviders: (params: { onlyPluginIds?: string[] } = {}): ProviderPlugin[] => {
      const only = params.onlyPluginIds;
      if (!only || only.length === 0) {
        return all();
      }
      const held = new Set(standInPlugins.map((plugin) => plugin.id));
      const onlySet = new Set(only);
      const snapshot = captured();
      const standIns = composeEffectiveProviders({
        providers: snapshot.providers.filter((entry) => onlySet.has(entry.pluginId)),
        providerAttachments: snapshot.attachments.filter((entry) => onlySet.has(entry.pluginId)),
      });
      const rest = only.filter((id) => !held.has(id));
      return rest.length > 0
        ? [...standIns, ...actual.resolvePluginProviders({ ...params, onlyPluginIds: rest })]
        : standIns;
    },
  };
}
