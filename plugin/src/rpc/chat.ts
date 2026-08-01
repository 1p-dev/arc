import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import {
  appendTranscriptMessage,
  CURRENT_EASY_SESSION_VERSION,
  type TranscriptAppendableMessage,
} from "openclaw/plugin-sdk/session-transcript";
import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { SessionStore } from "openclaw/plugin-sdk/config-runtime";

import {
  applyDeletePlan,
  extractCoherentPath,
  indexTranscript,
  planDelete,
  writeHeaderOnly,
  writeRangesFromSource,
} from "../transcript-tree.js";
import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  ensureAppendableSession,
  extractAttachmentManifestFromText,
  transcribeAudioAttachmentRefs,
} from "../chat-attachments.js";
import {
  sessionIndexGet,
  sessionIndexGetProjectId,
  sessionIndexOnEnd,
  sessionIndexOnFork,
  sessionIndexOnMessage,
  sessionIndexOnStart,
  sessionIndexSetProjectId,
  sessionIndexSetTitle,
} from "../session-index.js";
import { hasDynamicSurface } from "../surface-presence.js";
import { emitSessionIndexUpdated } from "../events/publishers.js";
import {
  getStateDir,
  loadSessionMeta,
  parseAgentIdFromKey,
  resolveSessionFile,
} from "../tools/debug-utils.js";

type ChatSessionOverrides = {
  model?: string | null;
  thinkingLevel?: string | null;
  fastMode?: boolean | null;
  verboseLevel?: string | null;
  reasoningLevel?: string | null;
  responseUsage?: "off" | "tokens" | "full" | "on" | null;
  elevatedLevel?: string | null;
};

const CHAT_SESSION_OVERRIDE_KEYS = new Set<keyof ChatSessionOverrides>([
  "model",
  "thinkingLevel",
  "fastMode",
  "verboseLevel",
  "reasoningLevel",
  "responseUsage",
  "elevatedLevel",
]);

function parseChatSessionOverrides(
  raw: unknown,
): { ok: true; value?: ChatSessionOverrides } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "sessionOverrides must be an object" };
  }
  const parsed: ChatSessionOverrides = {};
  for (const [rawKey, value] of Object.entries(raw)) {
    const key = rawKey as keyof ChatSessionOverrides;
    if (!CHAT_SESSION_OVERRIDE_KEYS.has(key)) {
      return { ok: false, message: `sessionOverrides contains an unsupported field: ${rawKey}` };
    }
    if (key === "fastMode") {
      if (value !== null && typeof value !== "boolean") {
        return { ok: false, message: "sessionOverrides.fastMode must be a boolean or null" };
      }
    } else if (key === "responseUsage") {
      if (
        value !== null &&
        value !== "off" &&
        value !== "tokens" &&
        value !== "full" &&
        value !== "on"
      ) {
        return {
          ok: false,
          message: "sessionOverrides.responseUsage must be off, tokens, full, on, or null",
        };
      }
    } else if (value !== null && (typeof value !== "string" || value.length === 0)) {
      return {
        ok: false,
        message: `sessionOverrides.${key} must be a non-empty string or null`,
      };
    }
    (parsed as Record<string, unknown>)[key] = value;
  }
  return { ok: true, value: parsed };
}

/**
 * Register chat delivery and transcript mutation gateway methods:
 *   - chat.deliveryStatus: reconcile one durable delivery identity
 *   - chat.appendMessage — append a user/assistant line (audio refs get
 *     transcribed inline so the transcript stays text-only)
 *   - chat.fork — copy transcript up to a seq cutoff into a new session,
 *     register it under the same agent, give the fork a "Fork of X" title
 *   - chat.deleteMessage — drop matched seq entries via stream-rewrite
 *   - chat.rewind — truncate everything after a seq cutoff via
 *     stream-rewrite
 *
 * The three transcript-rewrite handlers use `streamRewriteTranscript` for bounded peak
 * memory regardless of transcript size, plus temp-file + atomic rename so
 * mid-write crashes leave the original intact.
 */
export function registerChatRpcs(api: OpenClawPluginApi): void {
  api.registerGatewayMethod("chat.deliveryStatus", async ({ params, respond }: any) => {
    const p = (params ?? {}) as { sessionKey?: unknown; idempotencyKey?: unknown };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    const idempotencyKey =
      typeof p.idempotencyKey === "string" ? p.idempotencyKey.trim() : "";
    if (!sessionKey || !idempotencyKey) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      });
      return;
    }
    try {
      const result = await api.runtime.sessionInput.deliveryStatus({
        sessionKey,
        idempotencyKey,
      });
      respond(true, result);
    } catch (error) {
      respond(false, {
        error: "delivery_status_failed",
        message: error instanceof Error ? error.message : "Could not check message delivery",
      });
    }
  });

  api.registerGatewayMethod("chat.appendMessage", async ({ params, respond }: any) => {
    const p = (params ?? {}) as {
      sessionKey?: string;
      message?: string;
      role?: string;
      displayText?: string;
      idempotencyKey?: string;
      startTurn?: boolean;
      sessionOverrides?: unknown;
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
    const startTurn = p.startTurn === true;
    const parsedSessionOverrides = parseChatSessionOverrides(p.sessionOverrides);

    if (!sessionKey || !message.trim() || !role) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey, message, and role ('user' or 'assistant') are required",
      });
      return;
    }
    if (startTurn && (role !== "user" || !idempotencyKey)) {
      respond(false, {
        error: "invalid_params",
        message: "startTurn requires a user message and a stable idempotencyKey",
      });
      return;
    }
    if (!parsedSessionOverrides.ok) {
      respond(false, {
        error: "invalid_params",
        message: parsedSessionOverrides.message,
      });
      return;
    }
    if (p.sessionOverrides !== undefined && !startTurn) {
      respond(false, {
        error: "invalid_params",
        message: "sessionOverrides can only be used when startTurn is true",
      });
      return;
    }

    try {
      const { agentId, sessionId, filePath, created, easySessionVersion } =
        await ensureAppendableSession(sessionKey);
      let finalMessage = message;
      let effectiveDisplayText = displayText;
      if (role === "user") {
        const extracted = extractAttachmentManifestFromText(message);
        if (extracted.attachments.length > 0) {
          const hasAudioAttachment = extracted.attachments.some((attachment) =>
            attachment.mimeType.startsWith("audio/"),
          );
          const transcripts = await transcribeAudioAttachmentRefs(extracted.attachments, {
            config: api.config ?? {},
            agentId,
            logger: api.logger,
          });
          if (hasAudioAttachment && transcripts.length === 0) {
            respond(false, {
              error: "transcription_failed",
              message:
                "Voice transcription failed. Record the message again, then check the Groq speech-to-text connection if it continues.",
            });
            return;
          }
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

      if (startTurn) {
        const receipt = await api.runtime.sessionInput.deliver({
          sessionKey,
          idempotencyKey: idempotencyKey!,
          input: {
            kind: "user",
            text: finalMessage,
            ...(parsedSessionOverrides.value
              ? { sessionOverrides: parsedSessionOverrides.value }
              : {}),
          },
          steerMode: "defer",
        });
        respond(true, {
          ok: true,
          deliveryId: receipt.deliveryId,
          deliveryStatus: receipt.status,
          sessionId,
          createdSession: created,
        });
        return;
      }

      const timestamp = Date.now();
      // Append through the gateway's own pi (plugin-sdk seam) rather than a
      // plugin-bundled copy of pi-coding-agent — one canonical SessionManager,
      // so the write format can never drift from what the runtime reads.
      const messageId = appendTranscriptMessage(
        filePath,
        buildAppendedTranscriptMessage({
          role,
          message: finalMessage,
          timestamp,
          idempotencyKey,
        }) as TranscriptAppendableMessage,
      );

      sessionIndexOnStart({
        sessionKey,
        sessionId,
        agentId,
        easySessionVersion,
      });
      sessionIndexOnMessage({
        sessionKey,
        text: effectiveDisplayText,
        role,
        agentId,
        unread: role === "assistant" ? !hasDynamicSurface(sessionKey, "webchat") : undefined,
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

    // Accept new seq-based param. `Infinity` => fork the whole session to its
    // current tip. (The legacy positional `messageCount` is no longer honoured
    // as a partial cutoff: it used a different counting basis and a line-level
    // cut, which is exactly what orphaned forked leaves. A fork without an
    // explicit transcriptSeq now copies the full coherent thread.)
    const useSeq = typeof p.transcriptSeq === "number" && p.transcriptSeq > 0;
    const cutoffSeq = useSeq ? p.transcriptSeq! : Infinity;

    try {
      // 1. Resolve source transcript
      const storeMeta = await loadSessionMeta(sourceSessionKey);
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

      // 3. Resolve the cutoff to a tree entry and extract the coherent
      //    root -> leaf path. A line-level prefix copy would orphan the leaf
      //    when the source was re-parented by compaction/branch (a parentId can
      //    point at a line that sits *after* its child), leaving the model with
      //    empty context even though the thread still shows every message. See
      //    transcript-tree.ts for the full explanation.
      const extract = await extractCoherentPath(sourceFile, cutoffSeq);

      if (!extract.targetFound || extract.pathRanges.length === 0) {
        respond(false, {
          error: "empty_transcript",
          message: "Source transcript has no messages to fork at that point.",
        });
        return;
      }
      if (!extract.reachedRoot) {
        // The chosen point cannot reach the start of the conversation -- the
        // history is detached there (typically across a compaction or branch
        // boundary). Refuse rather than write a session the model can't read.
        respond(false, {
          error: "incoherent_history",
          message:
            "Can't fork here: the history before this point is detached from the start of the conversation. This happens across a compaction or branch boundary -- pick a message that's on the main thread.",
        });
        return;
      }

      // 4. Write the new session: a fresh header (new id + parentSession link)
      //    followed by the coherent path, so pi infers the chosen entry as the
      //    leaf and buildSessionContext walks the whole thread up to it.
      const sourceEasySessionVersion =
        storeMeta?.easySessionVersion === CURRENT_EASY_SESSION_VERSION
          ? CURRENT_EASY_SESSION_VERSION
          : undefined;
      const baseHeader = (extract.header ?? { type: "session", version: 3 }) as Record<string, unknown>;
      const newHeader: Record<string, unknown> = {
        ...baseHeader,
        type: "session",
        id: newSessionId,
        parentSession: sourceFile,
      };
      if (sourceEasySessionVersion !== undefined) {
        newHeader.easySessionVersion = sourceEasySessionVersion;
      } else {
        delete newHeader.easySessionVersion;
      }
      await writeRangesFromSource({
        sourceFile,
        destination: newFile,
        headerLine: JSON.stringify(newHeader),
        ranges: extract.pathRanges,
        inPlace: false,
      });
      const msgCount = extract.messageCount;

      // 5. Register the fork in the per-agent session store (SQLite). upsert
      //    writes a complete entry under the new key in one locked op.
      const storePath = nodePath.join(sessionsDir, "sessions.json");
      await SessionStore.upsert(storePath, newSessionKey, {
        sessionId: newSessionId,
        ...(sourceEasySessionVersion !== undefined
          ? { easySessionVersion: sourceEasySessionVersion }
          : {}),
        sessionFile: newFile,
        updatedAt: Date.now(),
        label: storeMeta?.label ? `Fork of ${storeMeta.label}` : undefined,
      } as never);

      // 6. Register in the session index (SQLite)
      sessionIndexOnStart({
        sessionKey: newSessionKey,
        sessionId: newSessionId,
        agentId: sourceAgentId,
        easySessionVersion: sourceEasySessionVersion,
      });
      sessionIndexOnFork({ sessionKey: newSessionKey, messageCount: msgCount });
      const sourceProjectId = sessionIndexGetProjectId(sourceSessionKey);
      sessionIndexSetProjectId(newSessionKey, sourceProjectId);

      // Derive a title for the fork
      const sourceRow = sessionIndexGet(sourceSessionKey);
      const forkTitle = sourceRow?.title
        ? `Fork of ${sourceRow.title}`
        : "Forked chat";
      sessionIndexSetTitle(newSessionKey, forkTitle);

      emitSessionIndexUpdated(newSessionKey, { action: "fork", projectId: sourceProjectId });

      respond(true, {
        sessionKey: newSessionKey,
        sessionId: newSessionId,
        projectId: sourceProjectId,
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
      const storeMeta = await loadSessionMeta(sessionKey);
      let filePath: string | null = null;
      if (storeMeta) {
        filePath = await resolveSessionFile(storeMeta, sessionKey);
      }
      if (!filePath) {
        respond(false, { error: "session_not_found", message: "Could not locate transcript." });
        return;
      }

      // 2. Index the transcript (bounded memory: per-entry metadata + byte
      //    offsets, never the whole file) and plan a tree-aware delete:
      //    re-parent every survivor to its nearest surviving ancestor, and take
      //    the toolResult children of a deleted tool-calling assistant with it
      //    (so no orphaned tool result is left for a strict provider). The plan
      //    is validated to still reach a root before anything is written; the
      //    apply step streams a line rewrite with temp + atomic rename. See
      //    transcript-tree.ts.
      const index = await indexTranscript(filePath);
      const plan = planDelete(index, seqsToRemove);

      if (!plan.ok) {
        if (plan.error === "no_match") {
          respond(false, { error: "message_not_found", message: "No matching transcript entries found." });
        } else {
          respond(false, {
            error: "incoherent_result",
            message:
              "Can't delete that here: it would detach the rest of the conversation from its start. Try deleting a different message.",
          });
        }
        return;
      }

      await applyDeletePlan(filePath, plan);

      // 4. Update session index so search/sidebar reflect the change
      const remaining = plan.totalMessageCount - plan.removedMessageCount;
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
      const storeMeta = await loadSessionMeta(sessionKey);
      let filePath: string | null = null;
      if (storeMeta) {
        filePath = await resolveSessionFile(storeMeta, sessionKey);
      }
      if (!filePath) {
        respond(false, { error: "session_not_found", message: "Could not locate transcript." });
        return;
      }

      // Rewind = make the entry at cutoffSeq the new tip, keeping only the
      //    coherent root -> leaf path (drops everything after the cutoff *and*
      //    any off-thread branches). A line-level cut would keep stranded
      //    branches and could orphan the leaf -- see transcript-tree.ts. The
      //    in-place write uses temp-file + atomic rename so a crash mid-rewrite
      //    leaves the original intact.
      //    cutoffSeq 0 = remove every message (keep only the header).
      const extract = await extractCoherentPath(filePath, cutoffSeq === 0 ? -1 : cutoffSeq);

      if (!extract.headerLine) {
        respond(false, { error: "no_header", message: "Transcript has no session header to rewind onto." });
        return;
      }

      if (cutoffSeq === 0) {
        await writeHeaderOnly(filePath, extract.headerLine);
        sessionIndexOnEnd({ sessionKey, messageCount: 0 });
        emitSessionIndexUpdated(sessionKey, { action: "rewind" });
        respond(true, { ok: true, messagesRemoved: extract.totalMessageCount, messagesRemaining: 0 });
        return;
      }

      if (!extract.targetFound) {
        if (extract.steppedOffStart) {
          // The cutoff landed in the session-open baseline-marker prefix --
          // "cut just before that divider" keeps nothing conversational, the
          // same outcome as rewind-to-zero. Without this, the UI's replay of
          // the FIRST message (which sends minSeq-1) would silently no-op and
          // then append a duplicate on top of the intact history.
          await writeHeaderOnly(filePath, extract.headerLine);
          sessionIndexOnEnd({ sessionKey, messageCount: 0 });
          emitSessionIndexUpdated(sessionKey, { action: "rewind" });
          respond(true, { ok: true, messagesRemoved: extract.totalMessageCount, messagesRemaining: 0 });
          return;
        }
        // Nothing at/after that seq -- treat as a no-op rewind.
        respond(true, { ok: true, messagesRemoved: 0, messagesRemaining: extract.totalMessageCount });
        return;
      }
      if (!extract.reachedRoot) {
        respond(false, {
          error: "incoherent_history",
          message:
            "Can't rewind here: the history before this point is detached from the start of the conversation. This happens across a compaction or branch boundary -- pick a message that's on the main thread.",
        });
        return;
      }

      await writeRangesFromSource({
        sourceFile: filePath,
        destination: filePath,
        headerLine: extract.headerLine,
        ranges: extract.pathRanges,
        inPlace: true,
      });

      const remaining = extract.messageCount;
      const removedCount = extract.totalMessageCount - remaining;
      if (removedCount <= 0) {
        respond(true, { ok: true, messagesRemoved: 0, messagesRemaining: remaining });
        return;
      }

      // Update session index so search/sidebar reflect the change
      sessionIndexOnEnd({ sessionKey, messageCount: remaining });
      emitSessionIndexUpdated(sessionKey, { action: "rewind" });

      respond(true, { ok: true, messagesRemoved: removedCount, messagesRemaining: remaining });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "Failed to rewind chat" });
    }
  });
}
