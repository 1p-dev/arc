import type { PlayerOneConfig } from "../config/config.js";
// The `agent:bootstrap` filter registers onto the internal hook system from here (plugin-migration
// chunk 22): this module fires the event, and no plugin-sdk seam reaches it.
import "./prompt/register-core-hooks.js";
import type { AgentBootstrapHookContext } from "../hooks/internal-hooks.js";
import { createInternalHookEvent, triggerInternalHook } from "../hooks/internal-hooks.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import type { WorkspaceBootstrapFile } from "./workspace.js";

export async function applyBootstrapHookOverrides(params: {
  files: WorkspaceBootstrapFile[];
  workspaceDir: string;
  config?: PlayerOneConfig;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  telephonyTurn?: boolean;
  senderIsOwner?: boolean;
}): Promise<WorkspaceBootstrapFile[]> {
  const sessionKey = params.sessionKey ?? params.sessionId ?? "unknown";
  const agentId = params.agentId ?? (params.sessionKey ? resolveAgentIdFromSessionKey(params.sessionKey) : undefined);
  const context: AgentBootstrapHookContext = {
    workspaceDir: params.workspaceDir,
    bootstrapFiles: params.files,
    cfg: params.config,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId,
    ...(params.telephonyTurn === true ? { telephonyTurn: true } : {}),
    ...(typeof params.senderIsOwner === "boolean" ? { senderIsOwner: params.senderIsOwner } : {}),
  };
  const event = createInternalHookEvent("agent", "bootstrap", sessionKey, context);
  await triggerInternalHook(event);
  const updated = (event.context as AgentBootstrapHookContext).bootstrapFiles;
  return Array.isArray(updated) ? updated : params.files;
}
