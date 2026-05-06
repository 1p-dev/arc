import { DebugSessionReadInput } from "../tool-schemas.js";
import {
  loadSessionStore,
  resolveSessionFile,
  readTranscript,
  readSystemPrompt,
  analyseTranscriptTokens,
  estimateTokens,
  parseAgentIdFromKey,
  findDeletedTranscriptById,
} from "./debug-utils.js";
import * as fs from "fs/promises";

export function createDebugSessionReadTool() {
  return {
    name: "debug_session_read",
    label: "Read Session",
    description:
      "Read messages from a session transcript. Accepts sessionKey (canonical form 'agent:<agent>:<key>', e.g. 'agent:main:v3-routed2-1778056864' — NOT the 'session:agent:...' lane id from search-indexer logs), or transcriptFile path.",
    parameters: DebugSessionReadInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        sessionKey: rawSessionKey,
        sessionId: paramSessionId,
        transcriptFile: paramTranscriptFile,
        offset,
        limit,
        roles,
        fullSystemPrompt,
        tokenAnalysis,
      } = params as {
        sessionKey?: string;
        sessionId?: string;
        transcriptFile?: string;
        offset?: number;
        limit?: number;
        roles?: string[];
        fullSystemPrompt?: boolean;
        tokenAnalysis?: boolean;
      };

      // Forgive the common mistake of pasting the lane id ("session:agent:...")
      // from search-indexer logs as the sessionKey. The canonical sessionKey
      // does not include the "session:" prefix.
      const sessionKey = rawSessionKey?.startsWith("session:")
        ? rawSessionKey.slice("session:".length)
        : rawSessionKey;

      let filePath: string | null = null;
      let meta: Record<string, unknown> | null = null;
      let resolvedSessionId = paramSessionId;

      // Strategy 1: direct transcript file path (from job trace output)
      if (paramTranscriptFile) {
        try {
          await fs.access(paramTranscriptFile);
          filePath = paramTranscriptFile;
        } catch {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "file_not_found",
                  message: `Transcript file not found: ${paramTranscriptFile}`,
                }),
              },
            ],
          };
        }
      }

      // Strategy 2: look up by sessionKey in the store
      if (!filePath && sessionKey) {
        const store = await loadSessionStore();
        const storeMeta = store[sessionKey];

        if (storeMeta) {
          meta = storeMeta as any;
          resolvedSessionId = storeMeta.sessionId;
          filePath = await resolveSessionFile(storeMeta, sessionKey);
        } else {
          // Session not in store -- try deleted files
          const agentDir = parseAgentIdFromKey(sessionKey);
          if (agentDir && paramSessionId) {
            filePath = await findDeletedTranscriptById(agentDir, paramSessionId);
          }
        }
      }

      // Strategy 3: look up by sessionId directly in deleted files
      if (!filePath && resolvedSessionId && sessionKey) {
        const agentDir = parseAgentIdFromKey(sessionKey);
        if (agentDir) {
          filePath = await findDeletedTranscriptById(agentDir, resolvedSessionId);
        }
      }

      if (!filePath) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "session_not_found",
                message: `Could not locate transcript. Provide sessionKey (canonical form 'agent:<agent>:<key>', not the 'session:agent:...' lane id from logs), or transcriptFile path (from debug_job_trace output), or sessionKey + sessionId (for deleted sessions).`,
                hint: "Use debug_session_list for active sessions, or debug_job_trace to get transcript paths for completed job sessions. Canonical sessionKey shape is 'agent:main:my-session-key' — drop any 'session:' prefix you see in search-indexer logs.",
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
        sessionKey: sessionKey ?? "(direct file)",
        sessionId: resolvedSessionId,
        transcriptFile: filePath,
        transcriptBytes: fileBytes,
        totalMessages: total,
        showing: entries.length,
        offset: offset ?? 0,
      };

      if (meta) {
        result.model = (meta as any).model;
        result.provider = (meta as any).modelProvider;
      }

      // Extract messages in a readable format
      result.messages = entries.map((entry, idx) => {
        const msg = entry.message;
        if (!msg) return { index: (offset ?? 0) + idx, raw: entry };

        const out: Record<string, unknown> = {
          index: (offset ?? 0) + idx,
          role: msg.role,
        };

        if (typeof msg.content === "string") {
          out.content = msg.content;
          out.contentLength = msg.content.length;
          out.estimatedTokens = estimateTokens(msg.content);
        } else if (msg.content != null) {
          out.content = msg.content;
          out.estimatedTokens = estimateTokens(msg.content);
        }

        if (msg.toolCalls && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
          out.toolCalls = msg.toolCalls.map((tc: any) => ({
            id: tc.id,
            name: tc.function?.name ?? tc.name,
            arguments: tc.function?.arguments ?? tc.arguments,
          }));
          out.toolCallCount = msg.toolCalls.length;
        }

        if (msg.role === "tool") {
          out.toolCallId = msg.toolCallId;
          out.toolName = msg.name;
        }

        if (msg.timestamp) out.timestamp = msg.timestamp;

        return out;
      });

      if (fullSystemPrompt) {
        const sysPrompt = await readSystemPrompt(filePath);
        result.systemPrompt = sysPrompt;
        if (sysPrompt) {
          result.systemPromptLength = sysPrompt.length;
          result.systemPromptEstimatedTokens = estimateTokens(sysPrompt);
        }
      }

      if (tokenAnalysis) {
        result.tokenBreakdown = await analyseTranscriptTokens(filePath);
      }

      if (meta) {
        result.meta = {
          label: (meta as any).label,
          displayName: (meta as any).displayName,
          inputTokens: (meta as any).inputTokens,
          outputTokens: (meta as any).outputTokens,
          totalTokens: (meta as any).totalTokens,
          contextTokens: (meta as any).contextTokens,
          spawnedBy: (meta as any).spawnedBy,
          spawnDepth: (meta as any).spawnDepth,
          updatedAt: (meta as any).updatedAt
            ? new Date((meta as any).updatedAt).toISOString()
            : undefined,
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  };
}
