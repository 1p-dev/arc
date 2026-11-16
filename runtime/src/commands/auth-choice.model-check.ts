import { ensureAuthProfileStore, listProfilesForProvider } from "../agents/auth-profiles.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { setRuntimeConfigSnapshot, type PlayerOneConfig } from "../config/config.js";
import type { WizardPrompter } from "../wizard/prompts.js";
import { buildProviderAuthRecoveryHint } from "./provider-auth-guidance.js";

export async function warnIfModelConfigLooksOff(
  config: PlayerOneConfig,
  prompter: WizardPrompter,
  options?: { agentId?: string; agentDir?: string },
) {
  const ref = resolveDefaultModelForAgent({
    cfg: config,
    agentId: options?.agentId,
  });
  if (!ref) {
    // Nothing routes yet (no provider connected): no model to check.
    await prompter.note("No model provider is connected yet, so no model is selected.", "Model check");
    return;
  }
  const warnings: string[] = [];
  // Pin the runtime config snapshot before the catalogue is built. Curated
  // registration reads the operator's cloud-ollama key from the snapshot as its
  // last source (pi-model-discovery.ts), and this CLI path never pinned one, so
  // the snapshot was null and a config-only key registered nothing. It was
  // masked by the credentials file until the boot scrub that mirrored the key
  // there was retired. Chunk 11 owns these commands: keep this pin.
  setRuntimeConfigSnapshot(config, config);
  const catalog = await loadModelCatalog({
    config,
    useCache: false,
  });
  if (catalog.length > 0) {
    const known = catalog.some((entry) => entry.provider === ref.provider && entry.id === ref.model);
    if (!known) {
      warnings.push(`Model not found: ${ref.provider}/${ref.model}. Update agents.defaults.model or run /models list.`);
    }
  }

  const store = ensureAuthProfileStore(options?.agentDir);
  const hasProfile = listProfilesForProvider(store, ref.provider).length > 0;
  // A connection, or a keyless source chat's dispatch uses (a local server, the host's cloud identity);
  // an environment or inline config key is never used (plan one-provider-connection, phase 7).
  if (!hasProfile && !hasStaticProviderAuth({ provider: ref.provider, cfg: config })) {
    warnings.push(
      `No auth configured for provider "${ref.provider}". The agent may fail until credentials are added. ${buildProviderAuthRecoveryHint(
        {
          provider: ref.provider,
          config,
          includeEnvVar: false,
        },
      )}`,
    );
  }

  if (warnings.length > 0) {
    await prompter.note(warnings.join("\n"), "Model check");
  }
}
