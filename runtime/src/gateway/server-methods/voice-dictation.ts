/**
 * Gateway RPC handlers for live composer dictation (`voice.dictation.*`).
 *
 * Kept separate from `voice.ts` so the dictation billing/streaming slice is
 * self-contained and easy to audit on its own. Every pushed transcript event
 * goes ONLY to the owning `connId` via `context.broadcastToConnIds`.
 */

import { resolveAgentLocalResourcePrincipal } from "../../agents/policy/local-resource-principal.js";
import { connectionCarriesOwnerAuthority } from "../../agents/session-owner-authority.js";
import { withSessionPassOnMark } from "../../agents/tools/policy/inside-session.js";
import { isHeldRunOfSession, readHeldRunTurnUseContext } from "../../agents/turn-origin.js";
import { withTurnPool } from "../../agents/turn-use-context-of-run.js";
import { appSenderFields } from "../../apps/permissions/index.js";
import { loadConfig } from "../../config/config.js";
import { type TurnUseContext, UNKNOWN_TURN_USE_CONTEXT, turnUseContext } from "../../sessions/turn-use-context.js";
import {
  cancelDictationSession,
  DictationAccountUseError,
  pushDictationAudio,
  startDictationSession,
  stopDictationSession,
  type DictationManagerDeps,
} from "../../voice/dictation/sessions.js";
import {
  DICTATION_MAX_CHUNK_BYTES,
  DICTATION_MAX_LIVE_FRAME_BYTES,
  VOICE_DICTATION_EVENT,
} from "../../voice/dictation/types.js";
import { resolveHarnessCaller } from "../harness-pool/caller.js";
import { proxyRequestTurnUseContext, sessionTurnUseContext } from "../harness-pool/key-turn-context.js";
import { platformCallerSenderFields } from "../platform-caller.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { resolveNewChatPoolId } from "./new-chat-pool.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** The connection itself carries owner authority, and is no harness key's (`connectionCarriesOwnerAuthority`). */
function isOwnerConnection(client: NonNullable<GatewayRequestHandlerOptions["client"]>): boolean {
  if (client.internal?.apiKeyCaller) {
    return false;
  }
  const scopes = Array.isArray(client.connect?.scopes) ? client.connect.scopes : [];
  return connectionCarriesOwnerAuthority({
    scopes,
    ...appSenderFields(client).ownerConnection,
    ...platformCallerSenderFields(client).ownerConnection,
  });
}

/**
 * The turn an in-process call answers (T-1207, Roll 91/92). A tool in a run calls back over the loopback, a connection
 * of its own, so the run's scope never reaches the handler; the tool names its calling session (`callerSessionKey`)
 * and live run (`callerRunId`, from its runner context, never the model's arguments). Only a connection that carries
 * owner authority may name them: when `callerRunId` is a run this process currently holds for `callerSessionKey`
 * (`isHeldRunOfSession`), that run's held turn (`readHeldRunTurnUseContext`) decides, so operator dashboard/main/webchat
 * chats whose rows carry no stored origin still read as their live run; otherwise it falls back to
 * `sessionTurnUseContext(callerSessionKey)`. Any other connection, or no session named, is judged as itself.
 */
export function resolveCallerTurnUseContext(params: {
  client: GatewayRequestHandlerOptions["client"];
  callerSessionKey?: unknown;
  callerRunId?: unknown;
  agentId?: string;
}): TurnUseContext {
  const callerSessionKey = readTrimmedString(params.callerSessionKey);
  if (callerSessionKey && params.client && isOwnerConnection(params.client)) {
    const callerRunId = readTrimmedString(params.callerRunId);
    if (callerRunId && isHeldRunOfSession(callerRunId, callerSessionKey)) {
      // Fail closed if the held run carries no useContext (e.g. a 3-arg holdRunTurnOrigin caller): never widen back
      // to the session row's stored origin.
      return readHeldRunTurnUseContext(callerRunId) ?? UNKNOWN_TURN_USE_CONTEXT;
    }
    return sessionTurnUseContext(callerSessionKey);
  }
  return resolveDictationTurnUseContext({ client: params.client, agentId: params.agentId });
}

/**
 * Resolve the turn's account-use context for `voice.dictation.start`:
 * - Connection half follows `chat-compact.ts`'s `isOperatorCompactClient` rule
 *   (`connectionCarriesOwnerAuthority` + `appSenderFields(client).ownerConnection`, excluding API
 *   key callers). Unlike `chat.send`'s `resolveSessionOwnerAuthority`, this intentionally omits the
 *   `session-stamp` arm (fail-closed; the composer UI connects with `operator.admin`).
 * - Session half follows the chat turn's `withSessionPassOnMark` read through the shared
 *   `turnUseContext`, so group/channel, contact, hosted, or public/sandboxed sessions are judged
 *   as outside (`not_for_others`).
 * - `newChatPoolId` is the pool of a chat that is not stored yet, as `resolveNewChatPoolId` answers it and never as a
 *   request sends it; without one the pool is read from the session.
 */
export function resolveDictationTurnUseContext(params: {
  client: GatewayRequestHandlerOptions["client"];
  sessionKey?: string;
  agentId?: string;
  newChatPoolId?: string;
}): TurnUseContext {
  const { client, sessionKey, agentId, newChatPoolId } = params;
  if (!client) {
    return UNKNOWN_TURN_USE_CONTEXT;
  }
  // A harness calling through `/mcp` with its key (T-1207): its turn is read as the endpoint reads it, from its seat
  // key's own session (held turn, else the row's origin), else the key's own fact (`mcp.owner`), else outside.
  const apiKeyCaller = client.internal?.apiKeyCaller;
  if (apiKeyCaller) {
    return proxyRequestTurnUseContext(apiKeyCaller.keyId, resolveHarnessCaller(apiKeyCaller.keyId));
  }
  if (!isOwnerConnection(client)) {
    return UNKNOWN_TURN_USE_CONTEXT;
  }
  const trimmedKey = sessionKey?.trim();
  if (trimmedKey) {
    return withTurnPool(
      turnUseContext(withSessionPassOnMark({ origin: "operator", passedOn: true }, trimmedKey)),
      trimmedKey,
      newChatPoolId,
    );
  }
  const trimmedAgent = agentId?.trim();
  if (trimmedAgent && resolveAgentLocalResourcePrincipal(trimmedAgent) !== "local") {
    return UNKNOWN_TURN_USE_CONTEXT;
  }
  return turnUseContext({ origin: "operator", passedOn: true });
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
      const sampleRate =
        rawRate === 8_000 || rawRate === 16_000 || rawRate === 24_000 || rawRate === 48_000 ? rawRate : 16_000;
      // Transcriber context seeding (prompts / keyterms) is intentionally NOT wired
      // from client requests in this round (D-1206, Frank 19:38) so no client can
      // trigger paid keyterm add-ons (e.g. ElevenLabs ~20% surcharge) or inject prompts.
      // The typed `DictationContext` seam remains ready in `sessions.ts` & adapters.

      const cfg = loadConfig();
      const newChatPoolId = resolveNewChatPoolId({
        client,
        sessionKey,
        poolId: readTrimmedString(params?.poolId),
        projectId: readTrimmedString(params?.projectId),
        config: cfg,
      });
      const turnContext = resolveDictationTurnUseContext({ client, sessionKey, agentId, newChatPoolId });
      try {
        const result = await startDictationSession(
          {
            connId,
            cfg,
            sessionKey,
            agentId,
            sampleRate,
            turnContext,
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
          error instanceof DictationAccountUseError
            ? errorShape(ErrorCodes.UNAVAILABLE, error.message, {
                details: {
                  reason: error.reason,
                  provider: error.provider,
                  ...(error.profileId ? { profileId: error.profileId } : {}),
                },
              })
            : errorShape(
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
      const resetBuffer = params?.resetBuffer === true;
      if (!connId || !dictationId || (!audioBase64 && !resetBuffer)) {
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
        await pushDictationAudio({ connId, dictationId, audio, mimeType, resetBuffer }, deps);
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
