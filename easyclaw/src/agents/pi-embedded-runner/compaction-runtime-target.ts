import type { OpenClawConfig } from "../../config/config.js";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "../defaults.js";

export type CompactionRuntimeTargetParams = {
  provider?: string;
  model?: string;
  authProfileId?: string;
  config?: OpenClawConfig;
};

/**
 * Resolves compaction against the active candidate. The config remains part of
 * the runtime input, but its deprecated compaction model field is ignored.
 */
export function resolveCompactionRuntimeTarget(params: CompactionRuntimeTargetParams): {
  provider: string;
  modelId: string;
  authProfileId?: string;
} {
  return {
    provider: (params.provider ?? DEFAULT_PROVIDER).trim() || DEFAULT_PROVIDER,
    modelId: (params.model ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL,
    authProfileId: params.authProfileId,
  };
}
