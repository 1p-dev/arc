import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";
import {
  applyAgentDefaultModelPrimary,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";

export const OPENCODE_ZEN_PROVIDER_ID = "opencode";

/** `opencode/<id>` of Zen's recommended catalogue row, read when onboarding runs; undefined seeds no model. */
export function opencodeZenDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef(OPENCODE_ZEN_PROVIDER_ID);
}

/**
 * The recommended model's allowlist entry, with no label. Zen's models come
 * from the curated catalogue through the per-run registry (the generic curated
 * gate), so onboarding writes no provider block and no model rows.
 */
export function applyOpencodeZenProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = opencodeZenDefaultModelRef();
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

/** The allowlist entry, with Zen's recommended row as the default model. */
export function applyOpencodeZenConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = opencodeZenDefaultModelRef();
  const next = applyOpencodeZenProviderConfig(cfg);
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
