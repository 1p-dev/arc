import { DebugSessionReadInput } from "../tool-schemas.js";
import {
  loadSessionStore,
  resolveSessionFile,
  readTranscript,
  readSystemPrompt,
  analyseTranscriptTokens,
  estimateTokens,
} from "./debug-utils.js";

export function createDebugSessionReadTool() {
  return {
    name: "debug_session_read",
    label: "Read Session",
    description:
      "Read messages from an OpenClaw session transcript. Returns the full message content including system prompts, user messages, assistant responses, tool calls, and tool results. Use offset/limit for pagination on large sessions. Set fullSystemPrompt=true to get the complete system prompt separately.",
    parameters: DebugSessionReadInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        sessionKey,
        offset,
        limit,
        roles,
        fullSystemPrompt,
        tokenAnalysis,
      } = params as {
        sessionKey: string;
        offset?: number;
        limit?: number;
        roles?: string[];
        fullSystemPrompt?: boolean;
        tokenAnalysis?: boolean;
      };

      const store = await loadSessionStore();
      const meta = store[sessionKey];
      if (!meta) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "session_not_found",
                message: `No session metadata found for key: ${sessionKey}`,
                hint: "Use debug_session_list to find valid session keys.",
              }),
            },
          ],
        };
      }

      const filePath = await resolveSessionFile(meta, sessionKey);
      if (!filePath) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "transcript_not_found",
                message: `Could not locate transcript file for session ${sessionKey} (id: ${meta.sessionId}).`,
                sessionFile: meta.sessionFile ?? null,
              }),
            },
          ],
        };
      }

      const { entries, total, fileBytes } = await readTranscript(filePath, {
        offset,
        limit: limit ?? 100,
        roles,
      });

      const result: Record<string, unknown> = {
        sessionKey,
        sessionId: meta.sessionId,
        model: meta.model,
        provider: meta.modelProvider,
        transcriptFile: filePath,
        transcriptBytes: fileBytes,
        totalMessages: total,
        showing: entries.length,
        offset: offset ?? 0,
      };

      // Extract messages in a readable format
      result.messages = entries.map((entry, idx) => {
        const msg = entry.message;
        if (!msg) return { index: (offset ?? 0) + idx, raw: entry };

        const out: Record<string, unknown> = {
          index: (offset ?? 0) + idx,
          role: msg.role,
        };

        // Content: show full text
        if (typeof msg.content === "string") {
          out.content = msg.content;
          out.contentLength = msg.content.length;
          out.estimatedTokens = estimateTokens(msg.content);
        } else if (msg.content != null) {
          out.content = msg.content;
          out.estimatedTokens = estimateTokens(msg.content);
        }

        // Tool calls on assistant messages
        if (msg.toolCalls && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
          out.toolCalls = msg.toolCalls.map((tc: any) => ({
            id: tc.id,
            name: tc.function?.name ?? tc.name,
            arguments: tc.function?.arguments ?? tc.arguments,
          }));
          out.toolCallCount = msg.toolCalls.length;
        }

        // Tool result metadata
        if (msg.role === "tool") {
          out.toolCallId = msg.toolCallId;
          out.toolName = msg.name;
        }

        if (msg.timestamp) out.timestamp = msg.timestamp;

        return out;
      });

      // Full system prompt extraction
      if (fullSystemPrompt) {
        const sysPrompt = await readSystemPrompt(filePath);
        result.systemPrompt = sysPrompt;
        if (sysPrompt) {
          result.systemPromptLength = sysPrompt.length;
          result.systemPromptEstimatedTokens = estimateTokens(sysPrompt);
        }
      }

      // Token analysis
      if (tokenAnalysis) {
        result.tokenBreakdown = await analyseTranscriptTokens(filePath);
      }

      // Session metadata
      result.meta = {
        label: meta.label,
        displayName: meta.displayName,
        inputTokens: meta.inputTokens,
        outputTokens: meta.outputTokens,
        totalTokens: meta.totalTokens,
        contextTokens: meta.contextTokens,
        spawnedBy: meta.spawnedBy,
        spawnDepth: meta.spawnDepth,
        updatedAt: new Date(meta.updatedAt).toISOString(),
      };

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  };
}
