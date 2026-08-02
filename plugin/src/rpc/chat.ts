import {
  appendTranscriptMessage,
  type TranscriptAppendableMessage,
} from "openclaw/plugin-sdk/session-transcript";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  ensureAppendableSession,
  extractAttachmentManifestFromText,
  transcribeAudioAttachmentRefs,
} from "../chat-attachments.js";
import { sessionIndexOnMessage, sessionIndexOnStart } from "../session-index.js";
import { hasDynamicSurface } from "../surface-presence.js";
import { emitSessionIndexUpdated } from "../events/publishers.js";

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

/** Register the plugin-owned chat delivery and append methods. */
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
}
