/**
 * The voice chunk's gateway methods.
 *
 * `chat.mode` is the web UI's control for session-scoped conversation modes;
 * today the only mode is speak-back. It moved here from the plugin's
 * `rpc/conversation-mode.ts` with plugin-migration chunk 12, and every response
 * and error shape is carried over verbatim: `ui/src/hooks/useSpeakBackMode.ts`
 * reads `mode`, `enabled`, `changed` and `activationId` off the payload and
 * distinguishes the two error codes.
 *
 * Engram sessions are read-only through this method for `action: "set"`; that
 * guard runs ahead of dispatch in `handleGatewayRequest` for core and plugin
 * methods alike, so it did not move with the handler.
 */
import {
  getSpeakBackMode,
  setSpeakBackMode,
  SPEAK_BACK_MODE,
} from "../../voice/conversation-modes.js";
import type { GatewayRequestHandlers } from "./types.js";

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export const voiceHandlers: GatewayRequestHandlers = {
  "chat.mode": async ({ params, respond }) => {
    try {
      const sessionKey = trimmed(params?.sessionKey);
      const agentId = trimmed(params?.agentId);
      const mode = trimmed(params?.mode);
      const action = trimmed(params?.action);

      if (!sessionKey || !agentId || mode !== SPEAK_BACK_MODE) {
        return respond(false, undefined, {
          code: "chat_mode_invalid",
          message: `Provide sessionKey, agentId, and mode (${SPEAK_BACK_MODE}).`,
        });
      }

      if (action === "get") {
        return respond(true, {
          mode,
          ...getSpeakBackMode(agentId, sessionKey),
        });
      }

      if (action !== "set" || typeof params?.enabled !== "boolean") {
        return respond(false, undefined, {
          code: "chat_mode_action_invalid",
          message: "Use action get, or action set with enabled true or false.",
        });
      }

      // Verbatim from the plugin handler, empty string included: an empty
      // activationId reaches `setSpeakBackMode` as "" and its own cleaner turns
      // that into undefined. Collapsing it here would be the same answer by a
      // different route, and a move is not the place to take that shortcut.
      const rawActivationId = params?.activationId;
      const result = await setSpeakBackMode({
        agentId,
        sessionKey,
        enabled: params.enabled,
        activationId: typeof rawActivationId === "string" ? rawActivationId.trim() : undefined,
      });
      respond(true, { mode, ...result });
    } catch (error) {
      respond(false, undefined, {
        code: "chat_mode_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
