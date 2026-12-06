/**
 * Gateway RPC handlers for live composer dictation (`voice.dictation.*`).
 *
 * Kept separate from `voice.ts` so the dictation billing/streaming slice is
 * self-contained and easy to audit on its own. Every pushed transcript event
 * goes ONLY to the owning `connId` via `context.broadcastToConnIds`.
 */

import { loadConfig } from "../../config/config.js";
import {
  cancelDictationSession,
  pushDictationAudio,
  startDictationSession,
  stopDictationSession,
  type DictationManagerDeps,
} from "../../voice/dictation/sessions.js";
import {
  DICTATION_MAX_CHUNK_BYTES,
  DICTATION_MAX_CONTEXT_KEYTERMS,
  DICTATION_MAX_CONTEXT_KEYTERM_CHARS,
  DICTATION_MAX_CONTEXT_PROMPT_CHARS,
  DICTATION_MAX_LIVE_FRAME_BYTES,
  VOICE_DICTATION_EVENT,
  type DictationContext,
} from "../../voice/dictation/types.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseDictationContext(raw: unknown): DictationContext | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as { prompt?: unknown; keyterms?: unknown };
  const prompt = readTrimmedString(obj.prompt)?.slice(0, DICTATION_MAX_CONTEXT_PROMPT_CHARS);
  const keyterms = Array.isArray(obj.keyterms)
    ? obj.keyterms
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().slice(0, DICTATION_MAX_CONTEXT_KEYTERM_CHARS))
        .filter(Boolean)
        .slice(0, DICTATION_MAX_CONTEXT_KEYTERMS)
    : undefined;
  if (!prompt && (!keyterms || keyterms.length === 0)) {
    return undefined;
  }
  return {
    ...(prompt ? { prompt } : {}),
    ...(keyterms && keyterms.length > 0 ? { keyterms } : {}),
  };
}

export function createVoiceDictationHandlers(deps: DictationManagerDeps = {}): GatewayRequestHandlers {
  return {
    "voice.dictation.start": async ({ params, respond, client, context }) => {
      const connId = client?.connId?.trim();
      if (!connId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "A live WebSocket connection is required."));
        return;
      }
      const sessionKey = readTrimmedString(params?.sessionKey);
      const agentId = readTrimmedString(params?.agentId);
      const rawRate = typeof params?.sampleRate === "number" ? Math.round(params.sampleRate) : 16_000;
      const sampleRate = rawRate === 8_000 || rawRate === 16_000 || rawRate === 24_000 || rawRate === 48_000
        ? rawRate
        : 16_000;
      const dictationContext = parseDictationContext(params?.context);

      try {
        const result = await startDictationSession(
          {
            connId,
            cfg: loadConfig(),
            sessionKey,
            agentId,
            sampleRate,
            context: dictationContext,
            emit: (payload) => {
              context.broadcastToConnIds(VOICE_DICTATION_EVENT, payload, new Set([connId]));
            },
          },
          deps,
        );
        respond(true, result);
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            error instanceof Error ? error.message : "Could not start live dictation.",
          ),
        );
      }
    },

    "voice.dictation.audio": async ({ params, respond, client }) => {
      const connId = client?.connId?.trim();
      const dictationId = readTrimmedString(params?.dictationId);
      const audioBase64 = typeof params?.audioBase64 === "string" ? params.audioBase64 : "";
      const mimeType = readTrimmedString(params?.mimeType);
      if (!connId || !dictationId || !audioBase64) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Provide dictationId and audioBase64."));
        return;
      }
      const maxBytes = mimeType ? DICTATION_MAX_CHUNK_BYTES : DICTATION_MAX_LIVE_FRAME_BYTES;
      const estimatedBytes = Math.floor((audioBase64.length * 3) / 4);
      if (estimatedBytes > maxBytes) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Audio payload exceeds dictation limit."));
        return;
      }
      const audio = Buffer.from(audioBase64, "base64");
      if (audio.length > maxBytes) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Audio payload exceeds dictation limit."));
        return;
      }
      try {
        await pushDictationAudio({ connId, dictationId, audio, mimeType }, deps);
        respond(true, { ok: true });
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            error instanceof Error ? error.message : "Could not process dictation audio.",
          ),
        );
      }
    },

    "voice.dictation.stop": async ({ params, respond, client }) => {
      const connId = client?.connId?.trim();
      const dictationId = readTrimmedString(params?.dictationId);
      if (!connId || !dictationId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Provide dictationId."));
        return;
      }
      await stopDictationSession({ connId, dictationId }, deps);
      respond(true, { ok: true });
    },

    "voice.dictation.cancel": async ({ params, respond, client }) => {
      const connId = client?.connId?.trim();
      const dictationId = readTrimmedString(params?.dictationId);
      if (!connId || !dictationId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "Provide dictationId."));
        return;
      }
      cancelDictationSession({ connId, dictationId });
      respond(true, { ok: true });
    },
  };
}

export const voiceDictationHandlers: GatewayRequestHandlers = createVoiceDictationHandlers();
