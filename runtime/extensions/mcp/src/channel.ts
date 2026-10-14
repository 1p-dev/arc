import { randomUUID } from "node:crypto";
import type { ChannelPlugin } from "player-one/plugin-sdk/core";

/**
 * The coding-harness channel (planning/player-one-mcp/README.md, "Easy to the
 * harness"): how a Player One agent leaves work for a harness the operator connected
 * over MCP.
 *
 * NOTHING IS SENT ANYWHERE. A harness is passive: it pulls its inbox through
 * `/mcp`, and Player One never pushes to it or starts it. So `sendText` delivers
 * nothing and only answers with a message id, and the delivery mirror
 * (`src/infra/outbound/deliver.ts`), which every channel send already runs,
 * writes the message as the agent's row in its chat with the harness,
 * `agent:<agent>:mcp:default:direct:<key id>` (`outbound-session.ts` keeps that
 * chat with the agent that sent). The harness reads the row with `inbox` and
 * answers with `chat_send` into the same chat. Nothing new is stored.
 *
 * NOTHING TO CONFIGURE. One account, always there, never "configured": a
 * channel that counted as configured would make an install with one real
 * channel ask every send which channel it meant, and the health monitor would
 * restart an account that never runs. `setupless` keeps it off the operator's
 * setup cards.
 *
 * The two names below cannot be imported from `src/` (an extension reaches
 * core through the plugin SDK only); `src/canon/mcp-channel.extension-parity.test.ts`
 * pins them to their owners.
 */

/** `MCP_CHANNEL_ID` in `src/canon/channel-ids.ts`. */
export const MCP_CHANNEL_ID = "mcp";

/** The prefix of an API key's id (`src/gateway/api-keys-store.ts`), the one address a harness has. */
export const API_KEY_ID_PREFIX = "ak_";

const MCP_ACCOUNT_ID = "default";

type McpAccount = { accountId: string; enabled: true };

/** A target as an agent may write it: the key id, with or without `mcp:` or `user:` in front. */
export function normalizeMcpTarget(raw: string): string | undefined {
  const trimmed = raw
    .trim()
    .replace(/^mcp:/i, "")
    .replace(/^user:/i, "")
    .trim();
  return trimmed || undefined;
}

/** A harness's key id, and nothing else: a contact's name is not an address. */
export function looksLikeMcpTarget(raw: string, normalized?: string): boolean {
  const candidate = normalized ?? normalizeMcpTarget(raw) ?? "";
  return candidate.startsWith(API_KEY_ID_PREFIX) && /^[A-Za-z0-9_-]+$/.test(candidate);
}

export const mcpChannelPlugin = {
  id: MCP_CHANNEL_ID,
  meta: {
    id: MCP_CHANNEL_ID,
    label: "Coding harness (MCP)",
    selectionLabel: "Coding harness (MCP)",
    docsPath: "/channels/mcp",
    blurb: "Messages for a coding harness connected over MCP, which it reads from its inbox.",
    setupless: true,
  },
  capabilities: { chatTypes: ["direct"] },
  config: {
    listAccountIds: () => [MCP_ACCOUNT_ID],
    resolveAccount: (): McpAccount => ({ accountId: MCP_ACCOUNT_ID, enabled: true }),
    defaultAccountId: () => MCP_ACCOUNT_ID,
    isConfigured: () => false,
  },
  status: {
    defaultRuntime: { accountId: MCP_ACCOUNT_ID, configured: false, running: false },
  },
  messaging: {
    normalizeTarget: normalizeMcpTarget,
    targetResolver: {
      looksLikeId: looksLikeMcpTarget,
      hint: "the harness's key id (ak_...), the address of its contact on channel mcp",
    },
  },
  outbound: {
    deliveryMode: "direct",
    sendText: async () => ({ channel: MCP_CHANNEL_ID, messageId: `mcp-${randomUUID()}` }),
  },
} satisfies ChannelPlugin<McpAccount>;
