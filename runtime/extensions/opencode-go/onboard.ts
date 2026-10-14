import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";

export const OPENCODE_GO_PROVIDER_ID = "opencode-go";

/** `opencode-go/<id>` of Go's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function opencodeGoDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(OPENCODE_GO_PROVIDER_ID);
}

/**
 * The recommended model's allowlist entry, with no label. Go's models come
 * from the curated catalogue through the per-run registry (the generic curated
 * gate), so onboarding writes no provider block and no model rows.
 */
export function applyOpencodeGoProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = opencodeGoDefaultModelRef();
  if (!modelRef) {
    return cfg;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        models: withAgentModelAliases(cfg.agents?.defaults?.models, [modelRef]),
      },
    },
  };
}

/** The allowlist entry, with Go's recommended row as the default model. */
export function applyOpencodeGoConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = opencodeGoDefaultModelRef();
  const next = applyOpencodeGoProviderConfig(cfg);
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
