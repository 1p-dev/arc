/**
 * session_digest -- clean, readable extract of a session transcript.
 *
 * Strips thinking blocks, tool calls, tool results, and system prompts.
 * Returns only the meaningful conversation: operator messages and
 * assistant text responses, formatted as markdown. Only the operator's own
 * words are "### Operator": a teammate, the agent's own teammate send, another
 * agent, a connected instance, a harness or an app is named as
 * `sessions/message-speaker.ts` names it, and a typed system entry is never a
 * speaker: a durable fact appears under its own type (`### System:<type>`) and
 * the rest is left out.
 *
 * Designed for passing session context to Engram or other post-processing
 * agents without the noise of a raw transcript.
 */

import * as fs from "fs/promises";
import { redactRunNoticeEntry } from "../../../run-notice/redact.js";
import { isOperatorMessage, userSpeakerLabel } from "../../../sessions/message-speaker.js";
import { filterTranscriptMessageForOutsideReader } from "../../../sessions/owner-failure-redaction.js";
import { PUBLIC_CHATS_PARAM, UNTRUSTED_CHAT_NOTICE } from "../../../sessions/public-chat.js";
import {
  findDeletedTranscriptById,
  loadSessionMeta,
  parseAgentIdFromKey,
  resolveSessionFile,
  safeAgentDir,
} from "../../../sessions/session-files.js";
import {
  isSystemEntryKeptInMemory,
  isTypedSystemEntry,
  systemEntryLabel,
} from "../../../sessions/system-entry-reader.js";
import { readTranscript, type TranscriptEntry } from "../../../sessions/transcript-read.js";
import { SessionDigestInput } from "../registry/tool-schemas.js";
import { isOutsideSessionToolTurn } from "../sessions-access.js";
import { historyMessageSpeaker } from "../sessions-history-format.js";
import {
  containsEmbeddedUntrustedContent,
  fenceExternalSenderText,
  fencePublicChatText,
  isPublicChatOwnerPrivateMessage,
  publicChatMessageLabel,
} from "../sessions-public-chat.js";
import { gateChatRead, resolveSessionTranscriptFile, transcriptFileAgentId } from "../transcript-read-gate.js";

// ---------------------------------------------------------------------------
// Content extraction
// ---------------------------------------------------------------------------

/**
 * Extract only text content from a message, stripping thinking blocks,
 * tool_use blocks, and other non-text content.
 */
function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }

  const texts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object") {
      // Keep only text blocks -- skip thinking, tool_use, tool_result, image, etc.
      if (block.type === "text" && typeof block.text === "string") {
        const trimmed = block.text.trim();
        if (trimmed) {
          texts.push(trimmed);
        }
      }
    }
  }
  return texts.join("\n\n");
}

/**
 * Build a clean markdown digest from transcript entries.
 * Returns operator (user) messages, assistant text responses, and the system
 * entries that carry a durable fact, each under its own label.
 */
function buildDigest(
  entries: TranscriptEntry[],
  maxChars: number,
  /** A public chat's key: each speaker named by the platform, each text fenced (audit item A3). */
  publicChatKey?: string,
  /** The chat's key, when known: a stranger on a channel is named by it and fenced (review of A3, S2). */
  sessionKey?: string,
  /** Whose chat a fence names when the key is not known: the transcript file's agent. */
  fenceKey?: string,
): { text: string; truncated: boolean; messageCount: number } {
  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;
  let messageCount = 0;

  for (const entry of entries) {
    const msg = entry.message;
    if (!msg) {
      continue;
    }

    // Skip system and tool messages entirely
    if (msg.role === "system" || msg.role === "tool") {
      continue;
    }
    // A typed system entry is stored as a user row but is never the
    // operator's words (sessions/system-entry-reader.ts).
    const systemEntry = isTypedSystemEntry(msg);
    if (systemEntry && !isSystemEntryKeptInMemory(msg)) {
      continue;
    }

    const text = extractTextContent(msg.content);
    if (!text) {
      continue;
    }

    // A stranger in an ordinary chat: an external sender on a channel, or a
    // flow's, an app's or a remote peer's row (round 2, S3).
    const external =
      !publicChatKey && !systemEntry && msg.role === "user" ? historyMessageSpeaker(msg, sessionKey) : undefined;
    const ownerPrivateInPublicChat = Boolean(publicChatKey && isPublicChatOwnerPrivateMessage(msg));
    const label = publicChatKey
      ? publicChatMessageLabel(msg, publicChatKey)
      : external?.untrusted
        ? external.label
        : systemEntry
          ? systemEntryLabel(msg)
          : msg.role !== "user"
            ? "Assistant"
            : isOperatorMessage(msg)
              ? "Operator"
              : userSpeakerLabel(msg);
    // Fenced after any cut, so no cut drops the fence's end.
    const shown = (value: string) =>
      publicChatKey
        ? ownerPrivateInPublicChat && !containsEmbeddedUntrustedContent(value)
          ? value
          : fencePublicChatText(value, label, publicChatKey)
        : external?.untrusted
          ? fenceExternalSenderText(value, label, sessionKey ?? fenceKey ?? "agent:unknown:transcript")
          : value;
    const block = `### ${label}\n\n${shown(text)}\n`;

    if (charCount + block.length > maxChars) {
      truncated = true;
      // Include partial if we have room for at least 200 chars
      const remaining = maxChars - charCount;
      if (remaining > 200) {
        lines.push(`### ${label}\n\n${shown(text.slice(0, remaining - 50))}\n\n*(truncated)*`);
        messageCount++;
      }
      break;
    }

    lines.push(block);
    charCount += block.length;
    messageCount++;
  }

  return {
    text: lines.join("\n---\n\n"),
    truncated,
    messageCount,
  };
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

/**
 * `requesterAgentId` is the calling agent: a public sandboxed agent's chat is
 * refused unless it passes `publicChats: true`, and then comes fenced
 * (`transcript-read-gate.ts`, audit item A3).
 */
export function createSessionDigestTool(
  callerSessionKey: string | undefined,
  requesterAgentId: string,
  opts?: { senderIsOwner?: boolean; runId?: string },
) {
  return {
    name: "session_digest",
    label: "Session Digest",
    description: "Digest a session transcript into clean markdown, stripping tool calls and system prompts.",
    parameters: SessionDigestInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        sessionKey: rawSessionKey,
        transcriptFile: paramTranscriptFile,
        maxChars,
      } = params as {
        sessionKey?: string;
        transcriptFile?: string;
        maxChars?: number;
      };

      const effectiveMaxChars = maxChars ?? 30_000;

      // Resolve "self" to the caller's own session key, and forgive the
      // common mistake of pasting a "session:agent:..." lane id from
      // search-indexer logs as the sessionKey.
      const resolvedKey = rawSessionKey === "self" ? callerSessionKey : rawSessionKey;
      const sessionKey = resolvedKey?.startsWith("session:") ? resolvedKey.slice("session:".length) : resolvedKey;

      if (rawSessionKey === "self" && !callerSessionKey) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: "no_self_session",
                message: "Cannot resolve 'self' -- caller session key not available.",
              }),
            },
          ],
        };
      }

      // --- Resolve transcript file path (same strategies as debug_session_read) ---

      let filePath: string | null = null;

      // Strategy 1: direct transcript file path
      if (paramTranscriptFile !== undefined) {
        const verifiedFile = resolveSessionTranscriptFile(paramTranscriptFile);
        if (!verifiedFile) {
          return {
            content: [
              {
                type: "text" as const,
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
                type: "text" as const,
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
          filePath = await resolveSessionFile(storeMeta, sessionKey);
        } else {
          // Session not in store -- try deleted files
          const agentDir = safeAgentDir(parseAgentIdFromKey(sessionKey));
          if (agentDir) {
            // Can't look up by sessionId without it, but try the key as a bare ID
            filePath = await findDeletedTranscriptById(agentDir, sessionKey);
          }
        }
      }

      if (!filePath) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: "session_not_found",
                message: "Could not locate transcript. Provide a sessionKey or transcriptFile path.",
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
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: "public_chat", message: gate.error }) }],
        };
      }
      const publicChatKey = gate.kind === "fenced" ? gate.sessionKey : undefined;

      // --- Read and digest ---

      const nonOwnerReader = opts?.senderIsOwner === false || isOutsideSessionToolTurn(opts?.runId);
      const { entries: rawEntries, total } = await readTranscript(filePath, {
        limit: 10_000, // Read all messages
        roles: ["user", "assistant"], // Skip system and tool at the read level
        ...(nonOwnerReader ? { transformMessage: filterTranscriptMessageForOutsideReader } : {}),
      });
      const entries = rawEntries.map(redactRunNoticeEntry);

      const fileAgent = transcriptFileAgentId(filePath);
      const { text, truncated, messageCount } = buildDigest(
        entries,
        effectiveMaxChars,
        publicChatKey,
        sessionKey,
        fileAgent ? `agent:${fileAgent}:transcript` : undefined,
      );

      if (!text) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No conversation content found in this session.",
            },
          ],
        };
      }

      const header = [
        `# Session Digest`,
        "",
        `Messages: ${messageCount} of ${total} (conversation only)${truncated ? " *(truncated)*" : ""}`,
        ...(publicChatKey ? ["", UNTRUSTED_CHAT_NOTICE] : []),
        "",
        "---",
        "",
      ].join("\n");

      return {
        content: [{ type: "text" as const, text: header + text }],
      };
    },
  };
}
