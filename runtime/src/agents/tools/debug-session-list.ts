import { createPublicChatAccess, PUBLIC_CHATS_PARAM, UNTRUSTED_CHAT_NOTICE } from "../../sessions/public-chat.js";
import { listSessionKeys } from "../../sessions/session-files.js";
import { DebugSessionListInput } from "./registry/tool-schemas.js";
import { fencePublicChatListField } from "./sessions-public-chat.js";

/**
 * `requesterAgentId` is the calling agent: a public sandboxed agent's sessions
 * are left out unless it passes `publicChats: true`, and then their labels,
 * which a visitor's channel name can make, come fenced (audit item A3).
 */
export function createDebugSessionListTool(requesterAgentId: string) {
  return {
    name: "debug_session_list",
    label: "List Sessions",
    description: "List sessions with optional filtering by agent, label, or recency.",
    parameters: DebugSessionListInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, label, hoursAgo, limit } = params as {
        agentId?: string;
        label?: string;
        hoursAgo?: number;
        limit?: number;
      };

      const minUpdatedAt = hoursAgo ? Date.now() - hoursAgo * 60 * 60 * 1000 : undefined;

      const sessions = await listSessionKeys({
        agentId,
        labelContains: label,
        minUpdatedAt,
      });

      const accessOf = createPublicChatAccess({ requesterAgentId, optIn: params[PUBLIC_CHATS_PARAM] === true });
      // Whose chat a row is comes from the store it was read from, not from
      // its key: a store can hold a key that names no agent.
      const keyOf = (s: (typeof sessions)[number]) =>
        s.agentId && !s.sessionKey.toLowerCase().startsWith(`agent:${s.agentId.toLowerCase()}:`)
          ? `agent:${s.agentId}:${s.sessionKey}`
          : s.sessionKey;
      const access = new Map(sessions.map((s) => [s.sessionKey, accessOf(keyOf(s))]));
      const readable = sessions.filter((s) => access.get(s.sessionKey) !== "hidden");
      const publicChatsHidden = sessions.length - readable.length;
      const sliced = readable.slice(0, limit ?? 50);
      const shownLabel = (s: (typeof sliced)[number]) => {
        const value = s.label ?? s.displayName;
        return value && access.get(s.sessionKey) === "fenced"
          ? fencePublicChatListField(value, "label", keyOf(s))
          : value;
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                total: readable.length,
                showing: sliced.length,
                ...(publicChatsHidden > 0
                  ? { publicChatsHidden, publicChatsHint: `Pass ${PUBLIC_CHATS_PARAM}: true to list them, fenced.` }
                  : {}),
                ...(sliced.some((s) => access.get(s.sessionKey) === "fenced")
                  ? { publicChatNotice: UNTRUSTED_CHAT_NOTICE }
                  : {}),
                sessions: sliced.map((s) => ({
                  sessionKey: s.sessionKey,
                  sessionId: s.sessionId,
                  agentId: s.agentId,
                  ...(access.get(s.sessionKey) === "fenced" ? { publicChat: true } : {}),
                  label: shownLabel(s),
                  model: s.model,
                  provider: s.modelProvider,
                  inputTokens: s.inputTokens,
                  outputTokens: s.outputTokens,
                  totalTokens: s.totalTokens,
                  contextTokens: s.contextTokens,
                  spawnedBy: s.spawnedBy,
                  spawnDepth: s.spawnDepth,
                  updatedAt: new Date(s.updatedAt).toISOString(),
                })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  };
}
