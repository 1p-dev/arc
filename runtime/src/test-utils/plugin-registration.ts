import { createCapturedPluginRegistration } from "../plugins/captured-registration.js";
import { composeEffectiveProviders } from "../plugins/provider-composition.js";
import type { PluginProviderAttachmentRegistration, PluginProviderRegistration } from "../plugins/registry.js";
import type { PlayerOnePluginApi, ProviderPlugin } from "../plugins/types.js";

export { createCapturedPluginRegistration };

type RegistrablePlugin = {
  id?: string;
  register(api: PlayerOnePluginApi): void;
};

export function registerSingleProviderPlugin(params: { register(api: PlayerOnePluginApi): void }): ProviderPlugin {
  const captured = createCapturedPluginRegistration();
  params.register(captured.api);
  const provider = captured.providers[0];
  if (!provider) {
    throw new Error("provider registration missing");
  }
  return provider;
}

export function registerProviderPlugins(...plugins: RegistrablePlugin[]): ProviderPlugin[] {
  const providerRegs: PluginProviderRegistration[] = [];
  const attachmentRegs: PluginProviderAttachmentRegistration[] = [];
  for (const [index, plugin] of plugins.entries()) {
    const captured = createCapturedPluginRegistration();
    plugin.register(captured.api);
    const pluginId = plugin.id ?? `test-plugin-${index}`;
    for (const provider of captured.providers) {
      providerRegs.push({ pluginId, provider, source: `test:${pluginId}`, origin: "bundled" });
    }
    for (const attachment of captured.providerAttachments) {
      attachmentRegs.push({ pluginId, attachment, source: `test:${pluginId}`, origin: "bundled" });
    }
  }
  return composeEffectiveProviders({
    providers: providerRegs,
    providerAttachments: attachmentRegs,
  });
}

export function requireRegisteredProvider(providers: ProviderPlugin[], providerId: string) {
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) {
    throw new Error(`provider ${providerId} missing`);
  }
  return provider;
}
