import { resolveAgentName } from "../agents/agent-name.js";
import { listAgentIds, resolveDefaultAgentId } from "../agents/agent-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionScope } from "../config/sessions.js";
import { normalizeAgentId, normalizeMainKey } from "../routing/session-key.js";

export type GatewayAgentListRow = {
  id: string;
  /** Its contact card's name (`agents/agent-name.ts`). */
  name: string;
};

export function listGatewayAgentsBasic(cfg: PlayerOneConfig): {
  defaultId: string;
  mainKey: string;
  scope: SessionScope;
  agents: GatewayAgentListRow[];
} {
  const defaultId = normalizeAgentId(resolveDefaultAgentId(cfg));
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const scope = cfg.session?.scope ?? "per-sender";
  const agents = listAgentIds(cfg).map((id) => ({ id, name: resolveAgentName(cfg, id) }));
  return { defaultId, mainKey, scope, agents };
}
