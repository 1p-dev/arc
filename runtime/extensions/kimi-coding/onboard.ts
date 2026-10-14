import {
  applyAgentDefaultModelPrimary,
  applyProviderConfigWithDefaultModels,
  withAgentModelAliases,
  type PlayerOneConfig,
} from "player-one/plugin-sdk/provider-onboard";
import { KIMI_CODING_BASE_URL, kimiCodingDefaultModelRef } from "./provider-catalog.js";

// "Kimi Code", not "Kimi": the Kimi API (moonshot) extension labels its own
// default "Kimi", and two config entries under one alias would resolve by order.
const KIMI_CODING_ALIAS = "Kimi Code";

// The connection only, never a copy of a catalogue row: an inline config row
// wins resolution over the catalogue and would freeze its price and window
// against every refresh (the boot routing check drops such copies).
export function applyKimiCodeProviderConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const modelRef = kimiCodingDefaultModelRef();
  return applyProviderConfigWithDefaultModels(cfg, {
    agentModels: modelRef
      ? withAgentModelAliases(cfg.agents?.defaults?.models, [{ modelRef, alias: KIMI_CODING_ALIAS }])
      : { ...cfg.agents?.defaults?.models },
    providerId: "kimi",
    api: "anthropic-messages",
    baseUrl: KIMI_CODING_BASE_URL,
    defaultModels: [],
  });
}

/** The connection, plus the catalogue's recommended Kimi Code model as the agent default. */
export function applyKimiCodeConfig(cfg: PlayerOneConfig): PlayerOneConfig {
  const next = applyKimiCodeProviderConfig(cfg);
  const modelRef = kimiCodingDefaultModelRef();
  return modelRef ? applyAgentDefaultModelPrimary(next, modelRef) : next;
}
