export type {
  PlayerOnePluginApi,
  ProviderAuthContext,
  ProviderAuthMethodNonInteractiveContext,
  ProviderAuthResult,
  ProviderDiscoveryContext,
} from "../plugins/types.js";

export {
  OLLAMA_DEFAULT_BASE_URL,
  configureOllamaNonInteractive,
  ensureOllamaModelPulled,
  promptAndConfigureOllama,
} from "../plugins/provider-ollama-setup.js";

export { buildOllamaProvider } from "../agents/models-config.providers.discovery.js";
