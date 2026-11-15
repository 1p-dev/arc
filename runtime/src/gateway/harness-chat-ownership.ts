import { MCP_CHANNEL_ID } from "../canon/channel-ids.js";
import { buildAgentPeerSessionKey, DEFAULT_ACCOUNT_ID } from "../routing/session-key.js";
import { isMcpHarnessPeerId, mcpHarnessPeerId } from "../sessions/remote-author.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";

/**
 * Which chats are a coding harness's own: the two kinds the inbox reads
 * (`server-methods/inbox.ts`), and no other.
 *
 *   - its `mcp` chat with an agent, `agent:<agent>:mcp:default:direct:<key id>`,
 *     which the agent opens when it messages the harness;
 *   - a chat it started with `chat_start`, which carries its peer id as
 *     `startedBy` (`sessions.create`).
 *
 * A chat it only posted into is not its own, so posting never makes a chat
 * the harness's. A display and routing fact, read by the one rule that lets a
 * harness change a chat's model (`chat-send-harness-model.ts`).
 */

/** The harness's `mcp` chat with one agent, whether or not it exists yet. */
export function harnessChannelChatKey(agentId: string, keyId: string): string {
  return buildAgentPeerSessionKey({
    agentId,
    channel: MCP_CHANNEL_ID,
    accountId: DEFAULT_ACCOUNT_ID,
    peerKind: "direct",
    peerId: keyId,
  });
}

/** Did this harness start the chat? `startedBy` is the chat's own record, written once by `sessions.create`. */
export function harnessStartedChat(keyId: string, startedBy: string | undefined): boolean {
  return startedBy !== undefined && startedBy === mcpHarnessPeerId(keyId);
}

export function harnessOwnsChat(params: {
  keyId: string;
  sessionKey: string;
  /** The chat's `startedBy`, from its session entry. */
  startedBy: string | undefined;
}): boolean {
  if (harnessStartedChat(params.keyId, params.startedBy)) {
    return true;
  }
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  return (
    agentId !== undefined &&
    harnessChannelChatKey(agentId, params.keyId).toLowerCase() === params.sessionKey.trim().toLowerCase()
  );
}

/**
 * Is this some coding harness's own chat, whichever harness: one a harness
 * started with `chat_start` (its `startedBy` is a harness peer id), or a
 * harness's `mcp` chat with an agent. What is said there is the harness and
 * the agent talking, the conversation itself, so the UI never folds it as
 * messages between agents (`session_index.get`'s `harnessChat`).
 */
export function isHarnessChat(params: { sessionKey: string; startedBy: string | undefined }): boolean {
  if (isMcpHarnessPeerId(params.startedBy)) {
    return true;
  }
  return parseAgentSessionKey(params.sessionKey)?.rest.startsWith(`${MCP_CHANNEL_ID}:`) === true;
}
