import type { PlayerOneConfig } from "../config/config.js";
import { resolveProviderBuiltInModelSuppression } from "../plugins/provider-runtime.js";
import { normalizeProviderId } from "./provider-id.js";

// G1 fork patch (2026-05-29): accept config / workspaceDir / env and pass
// them through to the provider plugin hook resolver. Without this, the
// underlying `resolveProviderPluginsForCatalogHooks` call falls back to
// `params.config = undefined`, which causes `loadPluginManifestRegistry`
// to find zero plugins and silently skip every non-bundled provider's
// suppressBuiltInModel hook. Symptom on k8s tenants: the picker shows
// pi-ai's full bundled anthropic catalogue (~25 entries) even though
// player-one-models's hooks are registered and ready to suppress. Augment
// already passes config via its caller so it was unaffected.
function resolveBuiltInModelSuppression(params: {
  provider?: string | null;
  id?: string | null;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}) {
  const provider = normalizeProviderId(params.provider?.trim().toLowerCase() ?? "");
  const modelId = params.id?.trim().toLowerCase() ?? "";
  if (!provider || !modelId) {
    return undefined;
  }
  const env = params.env ?? process.env;
  return resolveProviderBuiltInModelSuppression({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env,
    context: {
      env,
      provider,
      modelId,
    },
  });
}

export function shouldSuppressBuiltInModel(params: {
  provider?: string | null;
  id?: string | null;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}) {
  return resolveBuiltInModelSuppression(params)?.suppress ?? false;
}

export function buildSuppressedBuiltInModelError(params: {
  provider?: string | null;
  id?: string | null;
  config?: PlayerOneConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  return resolveBuiltInModelSuppression(params)?.errorMessage;
}
