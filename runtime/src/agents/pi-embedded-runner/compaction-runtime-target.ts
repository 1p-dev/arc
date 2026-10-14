import type { PlayerOneConfig } from "../../config/config.js";
import { resolveRunModelRef } from "../model-selection.js";

export type CompactionRuntimeTargetParams = {
  provider?: string;
  model?: string;
  authProfileId?: string;
  config?: PlayerOneConfig;
};

/**
 * Resolves compaction against the active candidate. The config remains part of
 * the runtime input, but its deprecated compaction model field is ignored. A
 * half the caller left empty comes from the router's default; undefined when
 * nothing names a model (no provider connected), so compaction does not run.
 */
export function resolveCompactionRuntimeTarget(params: CompactionRuntimeTargetParams):
  | {
      provider: string;
      modelId: string;
      authProfileId?: string;
    }
  | undefined {
  const ref = resolveRunModelRef({ cfg: params.config, provider: params.provider, model: params.model });
  if (!ref) {
    return undefined;
  }
  return {
    provider: ref.provider,
    modelId: ref.model,
    authProfileId: params.authProfileId,
  };
}
