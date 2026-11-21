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
 * THE RECIPIENT is the harness agent whose session it is (the session key's
 * agent: the seeded `claude` and `codex`, whose ids are their harnesses' and
 * so hold every grant made to those harnesses before harness agents, or one of
 * the operator's own), read from the key the credential was bound to and never
 * from anything the request carries (harness agents plan, contract 8). A
 * session with no ACP row gets no Vault tool at all, and neither does one whose
 * agent is no harness agent (`resolveVaultHarnessId`, asked by the tool).
 */
export function harnessSessionVaultTool(cfg: PlayerOneConfig, sessionKey: string): AnyAgentTool | null {
  const meta = readAcpSessionEntry({ sessionKey, cfg })?.entry?.acp;
  if (!meta?.agent?.trim()) {
    return null;
  }
  const recipientId = resolveAgentIdFromSessionKey(sessionKey);
  const workdir = resolveAcpSessionCwd(meta);
  const tool = createOcVaultTool({
    agentId: recipientId,
    sessionKey,
    config: cfg,
    harness: { recipientId, ...(workdir ? { workdir } : {}) },
  });
  return tool as AnyAgentTool | null;
}
