import type { PlayerOneConfig } from "../config/config.js";
import { resolveProviderBuiltInModelSuppression } from "../plugins/provider-runtime.js";
import { ensureAuthProfileStore } from "./auth-profiles/store.js";
import { normalizeProviderId } from "./provider-id.js";
import { GITHUB_COPILOT_PROVIDER_ID } from "./providers/github-copilot-api.js";
import { accountsServeModel, copilotModelRefusal, copilotServedModels } from "./providers/github-copilot-models.js";

/**
 * A model the connected account is not served, for a provider that says per account which it serves (GitHub Copilot:
 * its plan and its Copilot settings, `providers/github-copilot-models.ts`): left out of the catalogue the picker and
 * routing read, and refused before any request with a sentence naming what the account is served. Core's own check,
 * since the provider's plugin owns a connectable provider and so is not asked catalogue hooks (#824).
 */
function accountServedModelSuppression(provider: string, modelId: string) {
  if (provider !== GITHUB_COPILOT_PROVIDER_ID) {
    return undefined;
  }
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  if (accountsServeModel(store, provider, modelId)) {
    return undefined;
  }
  return { suppress: true, errorMessage: copilotModelRefusal(modelId, copilotServedModels(store) ?? new Set()) };
}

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
  const served = accountServedModelSuppression(provider, modelId);
  if (served) {
    return served;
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
