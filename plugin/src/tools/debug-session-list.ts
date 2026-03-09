import { DebugSessionListInput } from "../tool-schemas.js";
import { listSessionKeys } from "./debug-utils.js";

export function createDebugSessionListTool() {
  return {
    name: "debug_session_list",
    label: "List Sessions",
    description:
      "List OpenClaw sessions with optional filtering by agent, label, or recency. Returns session metadata including token usage, model, and spawn info. Use this to find sessions to inspect.",
    parameters: DebugSessionListInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { agentId, label, hoursAgo, limit } = params as {
        agentId?: string;
        label?: string;
        hoursAgo?: number;
        limit?: number;
      };

      const minUpdatedAt = hoursAgo
        ? Date.now() - hoursAgo * 60 * 60 * 1000
        : undefined;

      const sessions = await listSessionKeys({
        agentId,
        labelContains: label,
        minUpdatedAt,
      });

      const sliced = sessions.slice(0, limit ?? 50);

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                total: sessions.length,
                showing: sliced.length,
                sessions: sliced.map((s) => ({
                  sessionKey: s.sessionKey,
                  sessionId: s.sessionId,
                  agentId: s.agentId,
                  label: s.label ?? s.displayName,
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
