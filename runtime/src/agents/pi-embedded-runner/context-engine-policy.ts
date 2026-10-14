import type { PlayerOneConfig } from "../../config/config.js";
import {
  ensureContextEnginesInitialized,
  LegacyContextEngine,
  resolveContextEngine,
  type ContextEngine,
} from "../../context-engine/index.js";
import { isEngramAgentId } from "../../engram/runtime-policy.js";

export async function resolveEmbeddedContextEngineForAgent(params: {
  agentId: string | undefined;
  config: PlayerOneConfig | undefined;
}): Promise<ContextEngine> {
  if (isEngramAgentId(params.agentId)) {
    return new LegacyContextEngine();
  }
  ensureContextEnginesInitialized();
  return await resolveContextEngine(params.config);
}
