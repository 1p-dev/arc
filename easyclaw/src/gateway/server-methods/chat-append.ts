/**
 * `chat.appendMessage`, `chat.deliveryStatus` and `chat.deliveryCancel`.
 *
 * Moved verbatim out of `plugin/src/rpc/chat.ts` by plugin-migration chunk 09
 * series B: the bodies are unchanged, and the three substitutions a core handler
 * needs are the plugin runtime handle (the same late-binding gateway session
 * input the handle resolved to), the config (a live `loadConfig()` rather than
 * the snapshot taken when the plugin was loaded) and the logger (the gateway's
 * own, from the request context).
 *
 * Authority moves with them unchanged. Every handler, core or plugin, runs
 * inside `withPluginRuntimeGatewayRequestScope`, and `deliver` resolves the
 * model-override authority from that scope -- so the same request reaches the
 * same decision through the same object.
 */
import { sessionIndexOnMessage, sessionIndexOnStart } from "../../chat-catalog/session-index.js";
import { loadConfig } from "../../config/config.js";
import { emitSessionIndexUpdated } from "../../infra/domain-events/publishers.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import {
  appendAttachmentManifestToText,
  buildAppendedTranscriptMessage,
  type ChatAttachmentManifestRef,
  ensureAppendableSession,
  extractAttachmentManifestFromText,
  requireChatAttachmentRefsAccess,
  transcribeAudioAttachmentRefs,
} from "../../sessions/chat-attachment-manifest.js";
import { hasDynamicSurface } from "../../sessions/surface-presence.js";
import {
  appendTranscriptMessage,
  type TranscriptAppendableMessage,
} from "../../sessions/transcript-append.js";
import { appendSystemEntryInSessionLane } from "../system-entry.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The durable session-input queue, resolved late. The proxy reads the process
 * global the gateway fills at boot, which is the same object the plugin
 * registration this replaces was handed.
 */
const sessionInput = createPluginRuntime({ allowGatewaySessionInputBinding: true }).sessionInput;

type ChatSessionOverrides = {
  model?: string | null;
  thinkingLevel?: string | null;
  fastMode?: boolean | null;
  verboseLevel?: string | null;
  reasoningLevel?: string | null;
  responseUsage?: "off" | "tokens" | "full" | "on" | null;
  elevatedLevel?: string | null;
};

type DurableChatAttachmentRef = Omit<ChatAttachmentManifestRef, "origin">;

const CHAT_SESSION_OVERRIDE_KEYS = new Set<keyof ChatSessionOverrides>([
  "model",
  "thinkingLevel",
  "fastMode",
  "verboseLevel",
  "reasoningLevel",
  "responseUsage",
  "elevatedLevel",
]);

const INLINE_USER_TURN_REJECTED_CODE = "inline_user_turn_rejected";
const INLINE_USER_TURN_LIMIT_BYTES = 30 * 1024;

type InlineUserTurnRejection = {
  attemptedBytes: number;
  limitBytes: number;
};

function isValidAttachmentManifestBody(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return (
      Array.isArray(parsed) &&
      parsed.every(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          typeof (item as Record<string, unknown>).workspaceId === "string" &&
          typeof (item as Record<string, unknown>).path === "string" &&
          typeof (item as Record<string, unknown>).fileName === "string" &&
          typeof (item as Record<string, unknown>).mimeType === "string" &&
          typeof (item as Record<string, unknown>).size === "number",
      )
    );
  } catch {
    return false;
  }
}

function extractInlineUserTextForLimit(text: string): string {
  const manifestPattern = /\s*<chat-attachments>([\s\S]*?)<\/chat-attachments>\s*/g;
  return text.replace(manifestPattern, (match, body: string) =>
    isValidAttachmentManifestBody(body.trim()) ? "" : match,
  );
}

function getInlineUserTurnRejection(text: string): InlineUserTurnRejection | undefined {
  const attemptedBytes = Buffer.byteLength(text, "utf8");
  return attemptedBytes > INLINE_USER_TURN_LIMIT_BYTES
    ? { attemptedBytes, limitBytes: INLINE_USER_TURN_LIMIT_BYTES }
    : undefined;
}

function formatInlineUserTurnRejection(rejection: InlineUserTurnRejection): string {
  return `Attempted inline text: ${rejection.attemptedBytes} UTF-8 bytes. Limit: ${rejection.limitBytes} bytes. Cut the long text, then paste it into the composer again so Easy adds it as a pasted-text attachment.`;
}

function respondInlineUserTurnRejection(
  respond: (ok: boolean, payload: Record<string, unknown>) => void,
  rejection: InlineUserTurnRejection,
): void {
  respond(false, {
    error: INLINE_USER_TURN_REJECTED_CODE,
    message: formatInlineUserTurnRejection(rejection),
    details: {
      inlineUserTurnRejected: true,
      code: INLINE_USER_TURN_REJECTED_CODE,
      attemptedBytes: rejection.attemptedBytes,
      limitBytes: rejection.limitBytes,
    },
  });
}

function readInlineUserTurnRejection(
  error: unknown,
): { message: string; attemptedBytes: number; limitBytes: number } | undefined {
  if (!error || typeof error !== "object" || Array.isArray(error)) return undefined;
  const record = error as Record<string, unknown>;
  if (record.code !== INLINE_USER_TURN_REJECTED_CODE) return undefined;
  const details = record.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return undefined;
  const attemptedBytes = (details as Record<string, unknown>).attemptedBytes;
  const limitBytes = (details as Record<string, unknown>).limitBytes;
  if (
    typeof attemptedBytes !== "number" ||
    !Number.isSafeInteger(attemptedBytes) ||
    attemptedBytes < 0 ||
    typeof limitBytes !== "number" ||
    !Number.isSafeInteger(limitBytes) ||
    limitBytes < 0
  ) {
    return undefined;
  }
  return {
    message:
      typeof record.message === "string" && record.message.trim()
        ? record.message
        : "Inline user text is too large.",
    attemptedBytes,
    limitBytes,
  };
}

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

export const chatAppendHandlers: GatewayRequestHandlers = {
  "chat.deliveryStatus": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { sessionKey?: unknown; idempotencyKey?: unknown };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    const idempotencyKey = typeof p.idempotencyKey === "string" ? p.idempotencyKey.trim() : "";
    if (!sessionKey || !idempotencyKey) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      });
      return;
    }
    try {
      const result = await sessionInput.deliveryStatus({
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
  },

  "chat.deliveryCancel": async ({ params, respond }: any) => {
    const p = (params ?? {}) as { sessionKey?: unknown; idempotencyKey?: unknown };
    const sessionKey = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
    const idempotencyKey = typeof p.idempotencyKey === "string" ? p.idempotencyKey.trim() : "";
    if (!sessionKey || !idempotencyKey) {
      respond(false, {
        error: "invalid_params",
        message: "sessionKey and idempotencyKey are required",
      });
      return;
    }
    try {
      const result = await sessionInput.cancel({
        sessionKey,
        idempotencyKey,
      });
      respond(true, result);
    } catch (error) {
      respond(false, {
        error: "delivery_cancel_failed",
        message: error instanceof Error ? error.message : "Could not cancel message delivery",
      });
    }
  },

  "chat.appendMessage": async ({ params, respond, context }: any) => {
    const p = (params ?? {}) as {
      sessionKey?: string;
      message?: string;
      role?: string;
      displayText?: string;
      idempotencyKey?: string;
      startTurn?: boolean;
      sessionOverrides?: unknown;
      extraSystemPrompt?: unknown;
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
    const extraSystemPrompt =
      typeof p.extraSystemPrompt === "string" && p.extraSystemPrompt.trim().length > 0
        ? p.extraSystemPrompt
        : undefined;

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
    if (p.extraSystemPrompt !== undefined && typeof p.extraSystemPrompt !== "string") {
      respond(false, {
        error: "invalid_params",
        message: "extraSystemPrompt must be a string",
      });
      return;
    }
    if (p.extraSystemPrompt !== undefined && !startTurn) {
      respond(false, {
        error: "invalid_params",
        message: "extraSystemPrompt can only be used when startTurn is true",
      });
      return;
    }

    try {
      const extractedUserMessage =
        role === "user" ? extractAttachmentManifestFromText(message) : undefined;
      const inlineUserText = role === "user" ? extractInlineUserTextForLimit(message) : undefined;
      const inlineUserTurnRejection = inlineUserText
        ? getInlineUserTurnRejection(inlineUserText)
        : undefined;
      const { agentId, sessionId, filePath, created, easySessionVersion } =
        await ensureAppendableSession(sessionKey);
      if (inlineUserTurnRejection) {
        const warning = await appendSystemEntryInSessionLane({
          sessionKey,
          type: "inline-user-turn-rejected",
          severity: "warn",
          text: formatInlineUserTurnRejection(inlineUserTurnRejection),
          data: {
            attemptedBytes: inlineUserTurnRejection.attemptedBytes,
            limitBytes: inlineUserTurnRejection.limitBytes,
          },
          ...(idempotencyKey
            ? { idempotencyKey: `${idempotencyKey}:inline-user-turn-rejected` }
            : {}),
        });
        if (!warning.ok) {
          context.logGateway.warn(
            `chat.appendMessage: inline user-turn warning persistence failed: ${warning.error ?? "unknown error"}`,
          );
        }
        respondInlineUserTurnRejection(respond, inlineUserTurnRejection);
        return;
      }
      let finalMessage = message;
      let effectiveDisplayText = displayText;
      let forwardedAttachments: DurableChatAttachmentRef[] | undefined;
      if (extractedUserMessage) {
        const extracted = extractedUserMessage;
        if (extracted.attachments.length > 0) {
          const hasGenericAudioAttachment = extracted.attachments.some(
            (attachment) =>
              attachment.mimeType.startsWith("audio/") &&
              attachment.origin !== "voice-recorder",
          );
          if (hasGenericAudioAttachment && startTurn) {
            await requireChatAttachmentRefsAccess(extracted.attachments, {
              agentId,
              sessionKey,
            });
            forwardedAttachments = extracted.attachments.map((attachment) => ({
              workspaceId: attachment.workspaceId,
              path: attachment.path,
              fileName: attachment.fileName,
              mimeType: attachment.mimeType,
              size: attachment.size,
            }));
          } else {
            const hasAudioAttachment = extracted.attachments.some((attachment) =>
              attachment.mimeType.startsWith("audio/"),
            );
            const transcripts = await transcribeAudioAttachmentRefs(extracted.attachments, {
              config: loadConfig(),
              agentId,
              logger: context.logGateway,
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
      }

      if (startTurn) {
        const receipt = await sessionInput.deliver({
          sessionKey,
          idempotencyKey: idempotencyKey!,
          input: {
            kind: "user",
            text: finalMessage,
            inlineTextBytes: Buffer.byteLength(inlineUserText ?? message, "utf8"),
            ...(parsedSessionOverrides.value
              ? { sessionOverrides: parsedSessionOverrides.value }
              : {}),
            ...(forwardedAttachments ? { attachments: forwardedAttachments } : {}),
            ...(extraSystemPrompt ? { extraSystemPrompt } : {}),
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
      const inlineUserTurnRejection = readInlineUserTurnRejection(err);
      if (inlineUserTurnRejection) {
        respond(false, {
          error: INLINE_USER_TURN_REJECTED_CODE,
          message: inlineUserTurnRejection.message,
          details: {
            inlineUserTurnRejected: true,
            code: INLINE_USER_TURN_REJECTED_CODE,
            attemptedBytes: inlineUserTurnRejection.attemptedBytes,
            limitBytes: inlineUserTurnRejection.limitBytes,
          },
        });
        return;
      }
      respond(false, {
        error: "append_failed",
        message: err?.message ?? "Failed to append message to session transcript",
      });
    }
  },
};
