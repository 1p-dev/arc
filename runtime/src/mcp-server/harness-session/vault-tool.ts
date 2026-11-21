import { resolveAcpSessionCwd } from "../../acp/runtime/session-identifiers.js";
import { readAcpSessionEntry } from "../../acp/runtime/session-meta.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import { createOcVaultTool } from "../../agents/tools/oc-vault-tool.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";

/**
 * The Vault tool a harness session's MCP serves in place of the agent's own
 * (`tools/session-agent-tools.ts`), when its policy allows `oc_vault`: the
 * harness as its own recipient (`agents/tools/oc-vault-tool.harness.ts`).
 *
 * THE RECIPIENT is the harness the session runs (`entry.acp.agent`: `claude`,
 * `codex`), the principal its grants are written to today, read from the
 * session's own row and never from anything the request carries. A session
 * with no ACP row gets no Vault tool at all.
 */
export function harnessSessionVaultTool(cfg: PlayerOneConfig, sessionKey: string): AnyAgentTool | null {
  const meta = readAcpSessionEntry({ sessionKey, cfg })?.entry?.acp;
  const recipientId = meta?.agent?.trim();
  if (!recipientId) {
    return null;
  }
  const workdir = resolveAcpSessionCwd(meta);
  const tool = createOcVaultTool({
    agentId: resolveAgentIdFromSessionKey(sessionKey),
    sessionKey,
    config: cfg,
    harness: { recipientId, ...(workdir ? { workdir } : {}) },
  });
  return tool as AnyAgentTool | null;
}
