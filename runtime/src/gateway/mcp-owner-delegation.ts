import type { McpScope } from "../canon/api-key-scopes.js";
import { mcpHarnessKeyId } from "../sessions/remote-author.js";
import { resolveLiveApiKeyById } from "./api-keys-store.js";

const OWNER_SWITCH: McpScope = "mcp.owner";

/**
 * Does the harness behind this peer id act for the operator right now?
 *
 * The owner switch (private-repo/1p/plans/easy-mcp/PLAN.md, "Owner switch"): a harness
 * key carrying `mcp.owner` makes the harness's turns owner turns. The fact is
 * read from the key store at the moment it is needed, never from the queued
 * row or the message, so revoking the key (or its expiry) takes the authority
 * away from every turn it had queued as well. It is a lookup, so it stays out
 * of the pure owner resolver, which takes the answer as a fact
 * (`agents/session-owner-authority.ts`).
 *
 * Two readers: the `agent` method, for the turn's owner authority, and the
 * speaker resolver, so the model's tag says `acting for the operator` exactly
 * when the turn is (`a2a/conversation/speaker-label.ts`). Any peer id outside
 * the harness namespace answers false without a read.
 */
export function isMcpOwnerDelegationLive(peerId: string | undefined): boolean {
  const keyId = mcpHarnessKeyId(peerId);
  if (!keyId) {
    return false;
  }
  const key = resolveLiveApiKeyById(keyId);
  return key !== null && (key.scopes as readonly string[]).includes(OWNER_SWITCH);
}
