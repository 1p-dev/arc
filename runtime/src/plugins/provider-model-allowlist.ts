import { resolveAllowlistModelKey } from "../agents/model-selection.js";
import type { PlayerOneConfig } from "../config/config.js";

export function ensureModelAllowlistEntry(params: {
  cfg: PlayerOneConfig;
  modelRef: string;
  defaultProvider?: string;
}): PlayerOneConfig {
  const rawModelRef = params.modelRef.trim();
  if (!rawModelRef) {
    return params.cfg;
  }

  const models = { ...params.cfg.agents?.defaults?.models };
  const keySet = new Set<string>([rawModelRef]);
  const canonicalKey = resolveAllowlistModelKey(rawModelRef, params.defaultProvider, params.cfg);
  if (canonicalKey) {
    keySet.add(canonicalKey);
  }

  for (const key of keySet) {
    models[key] = {
      ...models[key],
    };
  }

  return {
    ...params.cfg,
    agents: {
      ...params.cfg.agents,
      defaults: {
        ...params.cfg.agents?.defaults,
        models,
      },
    },
  };
}
