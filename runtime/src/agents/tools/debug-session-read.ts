import * as fs from "fs/promises";
import { filterTranscriptMessageForOutsideReader } from "../../sessions/owner-failure-redaction.js";
import { PUBLIC_CHATS_PARAM, UNTRUSTED_CHAT_NOTICE } from "../../sessions/public-chat.js";
import {
  loadSessionMeta,
  resolveSessionFile,
  parseAgentIdFromKey,
  findDeletedTranscriptById,
  safeAgentDir,
} from "../../sessions/session-files.js";
import {
  readTranscript,
  readSystemPrompt,
  analyseTranscriptTokens,
  estimateTokens,
  mapTranscriptEntryForDebug,
} from "../../sessions/transcript-read.js";
import { DebugSessionReadInput } from "./registry/tool-schemas.js";
import { isOutsideSessionToolTurn } from "./sessions-access.js";
import { fencePublicChatListField } from "./sessions-public-chat.js";
import { gateChatRead, projectPublicChatDebugEntry, resolveSessionTranscriptFile } from "./transcript-read-gate.js";

/**
 * `requesterAgentId` is the calling agent: a public sandboxed agent's
 * transcript is refused unless it passes `publicChats: true`, and then every
 * line comes fenced (`transcript-read-gate.ts`, audit item A3).
 */
export function createDebugSessionReadTool(
  requesterAgentId: string,
  opts?: { senderIsOwner?: boolean; runId?: string },
) {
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
      const sessionKey = rawSessionKey?.startsWith("session:") ? rawSessionKey.slice("session:".length) : rawSessionKey;

      let filePath: string | null = null;
      let meta: Record<string, unknown> | null = null;
      let resolvedSessionId = paramSessionId;

      // Strategy 1: direct transcript file path (from job trace output)
      if (paramTranscriptFile !== undefined) {
        const verifiedFile = resolveSessionTranscriptFile(paramTranscriptFile);
        if (!verifiedFile) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "transcript_file_not_accepted",
                  message:
                    "transcriptFile must be a session transcript (.jsonl) in an agent's sessions folder. Pass sessionKey instead.",
                }),
              },
            ],
          };
        }
        try {
          await fs.access(verifiedFile);
          filePath = verifiedFile;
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
        const storeMeta = await loadSessionMeta(sessionKey);

        if (storeMeta) {
          meta = storeMeta as any;
          resolvedSessionId = storeMeta.sessionId;
          filePath = await resolveSessionFile(storeMeta, sessionKey);
        } else {
          // Session not in store -- try deleted files
          const agentDir = safeAgentDir(parseAgentIdFromKey(sessionKey));
          if (agentDir && paramSessionId) {
            filePath = await findDeletedTranscriptById(agentDir, paramSessionId);
          }
        }
      }

      // Strategy 3: look up by sessionId directly in deleted files
      if (!filePath && resolvedSessionId && sessionKey) {
        const agentDir = safeAgentDir(parseAgentIdFromKey(sessionKey));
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

      // Decided on the file actually read, before a byte of it is.
      const gate = gateChatRead({
        requesterAgentId,
        ...(sessionKey ? { sessionKey } : {}),
        transcriptFile: filePath,
        optIn: params[PUBLIC_CHATS_PARAM] === true,
      });
      if (gate.kind === "refused") {
        return { content: [{ type: "text", text: JSON.stringify({ error: "public_chat", message: gate.error }) }] };
      }
      const publicChatKey = gate.kind === "fenced" ? gate.sessionKey : undefined;

      const nonOwnerReader = opts?.senderIsOwner === false || isOutsideSessionToolTurn(opts?.runId);
      const { entries, total, fileBytes } = await readTranscript(filePath, {
        offset,
        limit: limit ?? 100,
        roles,
        ...(nonOwnerReader ? { transformMessage: filterTranscriptMessageForOutsideReader } : {}),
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

      // One shared mapper with the debug.session.read runtime RPC -- surfaces
      // compaction summaries, system entries (playerOneSystem), real per-message
      // usage, and metadata. See mapTranscriptEntryForDebug in the runtime (sessions/transcript-read.ts).
      result.messages = entries.map((entry, idx) =>
        publicChatKey
          ? projectPublicChatDebugEntry(entry, (offset ?? 0) + idx, publicChatKey)
          : mapTranscriptEntryForDebug(entry, (offset ?? 0) + idx),
      );
      if (publicChatKey) {
        result.publicChat = { notice: UNTRUSTED_CHAT_NOTICE };
      }

      if (fullSystemPrompt) {
        const sysPrompt = await readSystemPrompt(filePath);
        result.systemPrompt =
          sysPrompt && publicChatKey ? fencePublicChatListField(sysPrompt, "system prompt", publicChatKey) : sysPrompt;
        if (sysPrompt) {
          result.systemPromptLength = sysPrompt.length;
          result.systemPromptEstimatedTokens = estimateTokens(sysPrompt);
        }
      }

      if (tokenAnalysis) {
        result.tokenBreakdown = await analyseTranscriptTokens(filePath);
      }

      if (meta) {
        const visitorText = (value: unknown, field: string) =>
          typeof value === "string" && publicChatKey ? fencePublicChatListField(value, field, publicChatKey) : value;
        result.meta = {
          label: visitorText((meta as any).label, "label"),
          displayName: visitorText((meta as any).displayName, "display name"),
          inputTokens: (meta as any).inputTokens,
          outputTokens: (meta as any).outputTokens,
          totalTokens: (meta as any).totalTokens,
          contextTokens: (meta as any).contextTokens,
          spawnedBy: (meta as any).spawnedBy,
          spawnDepth: (meta as any).spawnDepth,
          updatedAt: (meta as any).updatedAt ? new Date((meta as any).updatedAt).toISOString() : undefined,
        };
      }

      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      };
    },
  };
}
