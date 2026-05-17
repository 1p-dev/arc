import { randomUUID } from "crypto";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import * as fs from "fs/promises";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";

import { streamRewriteTranscript } from "../transcript-stream.js";
import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  ensureAppendableSession,
  extractAttachmentManifestFromText,
  transcribeAudioAttachmentRefs,
} from "../chat-attachments.js";
import {
  sessionIndexGet,
  sessionIndexOnEnd,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexSetTitle,
} from "../session-index.js";
import { emitSessionIndexUpdated } from "../events/publishers.js";
import {
  getStateDir,
  loadSessionStore,
  parseAgentIdFromKey,
  resolveSessionFile,
} from "../tools/debug-utils.js";

/**
 * Register every `chat.*` gateway method that mutates a session transcript:
 *   - chat.appendMessage — append a user/assistant line (audio refs get
 *     transcribed inline so the transcript stays text-only)
 *   - chat.fork — copy transcript up to a seq cutoff into a new session,
 *     register it under the same agent, give the fork a "Fork of X" title
 *   - chat.deleteMessage — drop matched seq entries via stream-rewrite
 *   - chat.rewind — truncate everything after a seq cutoff via
 *     stream-rewrite
 *
 * All three mutating handlers use `streamRewriteTranscript` for bounded peak
 * memory regardless of transcript size, plus temp-file + atomic rename so
 * mid-write crashes leave the original intact.
 */
export function registerChatRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("chat.appendMessage", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      sessionKey?: string;
      message?: string;
      role?: string;
      displayText?: string;
      idempotencyKey?: string;
    };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    const message = typeof p.message === "string" ? p.message : "";
    const displayText =
      typeof p.displayText === "string" && p.displayText.trim().length > 0
        ? p.displayText.trim()
        : message;
    const role =
      p.role === "assistant"
        ? "assistant"
        : p.role === undefined || p.role === "user"
          ? "user"
          : null;
    const idempotencyKey =
      typeof p.idempotencyKey === "string" && p.idempotencyKey.trim().length > 0
        ? p.idempotencyKey.trim()
        : undefined;

    if (!sessionKey || !message.trim() || !role) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey, message, and role ('user' or 'assistant') are required",
      });
      return;
    }

    try {
      let finalMessage = message;
      let effectiveDisplayText = displayText;
      if (role === "user") {
        const extracted = extractAttachmentManifestFromText(message);
        if (extracted.attachments.length > 0) {
          const transcripts = await transcribeAudioAttachmentRefs(extracted.attachments, api.logger);
          if (transcripts.length > 0) {
            const cleanedText = extracted.text
              .replace(/^\[Audio message\]\s*/i, "")
              .replace(/^voice note\s*/i, "")
              .trim();
            const transcriptText = transcripts.join("\n\n");
            const resolvedText = cleanedText
              ? `${transcriptText}\n\n${cleanedText}`
              : transcriptText;
            finalMessage = appendAttachmentManifestToText(resolvedText, extracted.attachments);
            effectiveDisplayText = resolvedText;
          }
        }
      }

      const { agentId, sessionId, filePath, created } = await ensureAppendableSession(sessionKey);
      const timestamp = Date.now();
      const messageId = SessionManager.open(filePath).appendMessage(
        buildAppendedTranscriptMessage({
          role,
          message: finalMessage,
          timestamp,
          idempotencyKey,
        }) as Parameters<ReturnType<typeof SessionManager.open>["appendMessage"]>[0],
      );

      sessionIndexOnStart({ sessionKey, sessionId, agentId });
      sessionIndexOnMessage({
        sessionKey,
        text: effectiveDisplayText,
        role,
        agentId,
      });
      emitSessionIndexUpdated(sessionKey, { action: "append_message", agentId, role });

      respond(true, {
        ok: true,
        messageId,
        sessionId,
        createdSession: created,
      });
    } catch (err: any) {
      respond(false, {
        error: "append_failed",
        message: err?.message ?? "Failed to append message to session transcript",
      });
    }
  });

  api.registerGatewayMethod("chat.fork", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      sourceSessionKey?: string;
      /** Keep entries with seq <= transcriptSeq (default: all). */
      transcriptSeq?: number;
      /** @deprecated Legacy positional count. Use transcriptSeq instead. */
      messageCount?: number;
    };
    const { sourceSessionKey } = p;
    if (!sourceSessionKey) {
      respond(false, { error: "missing sourceSessionKey" });
      return;
    }

    // Accept new seq-based param, fall back to legacy messageCount
    const useSeq = typeof p.transcriptSeq === "number" && p.transcriptSeq > 0;
    const cutoffSeq = useSeq ? p.transcriptSeq! : Infinity;
    const legacyCutoff = !useSeq && typeof p.messageCount === "number" && p.messageCount > 0
      ? p.messageCount : Infinity;

    try {
      // 1. Resolve source transcript
      const store = await loadSessionStore();
      const storeMeta = store[sourceSessionKey];
      let sourceFile: string | null = null;
      if (storeMeta) {
        sourceFile = await resolveSessionFile(storeMeta, sourceSessionKey);
      }
      if (!sourceFile) {
        // Fallback: try to find by agent directory + session key
        const agentId = parseAgentIdFromKey(sourceSessionKey);
        if (agentId) {
          const candidates = await fs.readdir(
            nodePath.join(getStateDir(), "agents", agentId, "sessions"),
          ).catch(() => [] as string[]);
          for (const f of candidates) {
            if (f.endsWith(".jsonl") && f !== "sessions.json") {
              // Check if this file's session key matches
              const candidate = nodePath.join(
                getStateDir(), "agents", agentId, "sessions", f,
              );
              sourceFile = candidate;
              break;
            }
          }
        }
      }
      if (!sourceFile) {
        respond(false, { error: "source_not_found", message: "Could not locate source transcript." });
        return;
      }

      // 2. Generate new session identity (do this before streaming so we can
      //    write directly to the destination file instead of buffering kept
      //    lines in memory -- the source file may be many MB).
      const sourceAgentId = parseAgentIdFromKey(sourceSessionKey) || "main";
      const newSessionId = randomUUID();
      const newSessionKey = `agent:${sourceAgentId}:aa:${randomUUID()}`;
      // Use the gateway's resolved state directory (e.g. /data/state on the
      // k8s deployment, ~/.openclaw on dev) -- NOT os.homedir(), which is
      // wrong on any install that overrides the state dir. The destination
      // sessions.json that chat.history reads lives under getStateDir().
      const sessionsDir = nodePath.join(
        getStateDir(), "agents", sourceAgentId, "sessions",
      );
      await fs.mkdir(sessionsDir, { recursive: true });
      const newFile = nodePath.join(sessionsDir, `${newSessionId}.jsonl`);

      // 3. Stream-copy source -> destination, applying the cutoff. Peak
      //    memory stays bounded regardless of source file size.
      let msgCount = 0;
      const result = await streamRewriteTranscript({
        source: sourceFile,
        destination: newFile,
        decide: (parsed, _raw, seq) => {
          if (!parsed) return "skip"; // Legacy fork drops unparseable lines
          const hasMessage = !!parsed.message;
          const isCompaction = parsed.type === "compaction";
          const isMessageEntry = hasMessage || isCompaction;

          if (isMessageEntry) {
            if (useSeq && seq > cutoffSeq) return "stop";
            const role = hasMessage ? parsed.message?.role : null;
            const isConversationMsg = role === "user" || role === "assistant";
            if (!useSeq && isConversationMsg && msgCount >= legacyCutoff) return "stop";
            if (isConversationMsg) msgCount++;
          }
          return "keep";
        },
      });

      if (result.linesKept === 0) {
        // Clean up the empty file we just created.
        try { await fs.unlink(newFile); } catch { /* ignore */ }
        respond(false, { error: "empty_transcript", message: "Source transcript has no messages to fork." });
        return;
      }

      // 5. Register in the per-agent sessions.json
      const sessionsJsonPath = nodePath.join(sessionsDir, "sessions.json");
      let sessionsJson: Record<string, any> = {};
      try {
        sessionsJson = JSON.parse(await fs.readFile(sessionsJsonPath, "utf-8"));
      } catch { /* new file */ }
      sessionsJson[newSessionKey] = {
        sessionId: newSessionId,
        sessionFile: newFile,
        updatedAt: Date.now(),
        label: storeMeta?.label ? `Fork of ${storeMeta.label}` : undefined,
      };
      await fs.writeFile(sessionsJsonPath, JSON.stringify(sessionsJson, null, 2), "utf-8");

      // 6. Register in the session index (SQLite)
      sessionIndexOnStart({ sessionKey: newSessionKey, sessionId: newSessionId, agentId: sourceAgentId });

      // Derive a title for the fork
      const sourceRow = sessionIndexGet(sourceSessionKey);
      const forkTitle = sourceRow?.title
        ? `Fork of ${sourceRow.title}`
        : "Forked chat";
      sessionIndexSetTitle(newSessionKey, forkTitle);

      emitSessionIndexUpdated(newSessionKey, { action: "fork" });

      respond(true, {
        sessionKey: newSessionKey,
        sessionId: newSessionId,
        title: forkTitle,
        messagesCopied: msgCount,
      });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to fork chat" });
    }
  });

  api.registerGatewayMethod("chat.deleteMessage", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      sessionKey?: string;
      /** Transcript seq number(s) of the message(s) to delete (from __openclaw.seq). */
      transcriptSeqs?: number[];
      /** @deprecated Legacy 1-based positional index. Use transcriptSeqs instead. */
      messageIndex?: number;
    };
    const { sessionKey } = p;
    // Accept both new seq-based and legacy index-based params
    const seqsToRemove = new Set(
      Array.isArray(p.transcriptSeqs) && p.transcriptSeqs.length > 0
        ? p.transcriptSeqs
        : typeof p.messageIndex === "number" && p.messageIndex >= 1
          ? [p.messageIndex] // Legacy fallback: treat as seq
          : [],
    );
    if (!sessionKey || seqsToRemove.size === 0) {
      respond(false, { error: "sessionKey and transcriptSeqs (non-empty) are required" });
      return;
    }

    try {
      // 1. Resolve transcript file
      const store = await loadSessionStore();
      const storeMeta = store[sessionKey];
      let filePath: string | null = null;
      if (storeMeta) {
        filePath = await resolveSessionFile(storeMeta, sessionKey);
      }
      if (!filePath) {
        respond(false, { error: "session_not_found", message: "Could not locate transcript." });
        return;
      }

      // 2. Stream-rewrite the transcript, dropping entries whose seq matches.
      //    The helper writes to a sibling temp file and atomically renames on
      //    success, so peak memory stays bounded and a crash mid-rewrite
      //    leaves the original intact.
      let removedCount = 0;
      let totalMsgCount = 0;

      await streamRewriteTranscript({
        source: filePath,
        destination: filePath,
        decide: (parsed, _raw, seq) => {
          // Legacy behaviour: unparseable lines pass through.
          if (!parsed) return "keep";

          const hasMessage = !!parsed.message;
          const isCompaction = parsed.type === "compaction";

          if (hasMessage || isCompaction) {
            if (hasMessage) totalMsgCount++;
            if (seqsToRemove.has(seq)) {
              if (hasMessage) removedCount++;
              return "skip";
            }
          }
          return "keep";
        },
      });

      if (removedCount === 0) {
        respond(false, { error: "message_not_found", message: "No matching transcript entries found." });
        return;
      }

      // 4. Update session index so search/sidebar reflect the change
      const remaining = totalMsgCount - removedCount;
      sessionIndexOnEnd({ sessionKey, messageCount: remaining });
      emitSessionIndexUpdated(sessionKey, { action: "message_delete" });

      respond(true, { ok: true, messagesRemaining: remaining });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to delete message" });
    }
  });

  api.registerGatewayMethod("chat.rewind", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      sessionKey?: string;
      /** Keep entries with seq <= transcriptSeq, remove everything after. 0 = remove all. */
      transcriptSeq?: number;
      /** @deprecated Legacy 1-based positional index. Use transcriptSeq instead. */
      messageIndex?: number;
    };
    const { sessionKey } = p;
    // Accept new seq-based param, fall back to legacy messageIndex
    const cutoffSeq = typeof p.transcriptSeq === "number" ? p.transcriptSeq
      : typeof p.messageIndex === "number" ? p.messageIndex
      : -1;
    if (!sessionKey || cutoffSeq < 0) {
      respond(false, { error: "sessionKey and transcriptSeq (>= 0) are required" });
      return;
    }

    try {
      const store = await loadSessionStore();
      const storeMeta = store[sessionKey];
      let filePath: string | null = null;
      if (storeMeta) {
        filePath = await resolveSessionFile(storeMeta, sessionKey);
      }
      if (!filePath) {
        respond(false, { error: "session_not_found", message: "Could not locate transcript." });
        return;
      }

      // Stream-rewrite, dropping everything after cutoffSeq. In-place
      //    rewrite uses the helper's temp-file + atomic rename so a crash
      //    mid-rewrite leaves the original intact.
      let totalMsgCount = 0;
      let removedCount = 0;

      await streamRewriteTranscript({
        source: filePath,
        destination: filePath,
        decide: (parsed, _raw, seq) => {
          // Legacy behaviour: unparseable lines pass through.
          if (!parsed) return "keep";

          const hasMessage = !!parsed.message;
          const isCompaction = parsed.type === "compaction";

          if (hasMessage || isCompaction) {
            if (hasMessage) totalMsgCount++;
            if (seq > cutoffSeq) {
              if (hasMessage) removedCount++;
              return "skip";
            }
          }
          return "keep";
        },
      });

      if (removedCount === 0) {
        respond(true, { ok: true, messagesRemoved: 0, messagesRemaining: totalMsgCount });
        return;
      }

      // Update session index so search/sidebar reflect the change
      const remaining = totalMsgCount - removedCount;
      sessionIndexOnEnd({ sessionKey, messageCount: remaining });
      emitSessionIndexUpdated(sessionKey, { action: "rewind" });

      respond(true, { ok: true, messagesRemoved: removedCount, messagesRemaining: remaining });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to rewind chat" });
    }
  });
}
