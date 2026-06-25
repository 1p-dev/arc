/**
 * chat_info -- let an agent see the IDENTITY of the chat/session it is running
 * in: the session key + session id (the pointers a developer or support uses to
 * locate this exact conversation), the channel/surface it is on, and its label.
 *
 * This is the gap whoami does not fill. whoami reports the runtime *model +
 * account* identity; chat_info reports *which chat this is*. The session id in
 * particular is not visible to the agent any other way -- it is assigned by the
 * gateway and lives in the session store, not in the transcript the agent sees.
 *
 * What this deliberately does NOT return: the operator's current PAGE/URL. On
 * webchat/site-assist that travels as a hidden `site-context` marker on the
 * operator's latest message (the agent already sees it -- read it per the
 * `ui-assistant` skill), not as something a tool can fetch mid-turn. On other
 * channels there is no page at all.
 *
 * Thin wrapper over the same session-store read the debug tools use
 * (loadSessionMeta) -- no reimplementation.
 */

import { loadSessionMeta, parseAgentIdFromKey } from "./debug-utils.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

export function createChatInfoTool(registrationCtx?: { sessionKey?: string }) {
  const registrationSessionKey =
    typeof registrationCtx?.sessionKey === "string" ? registrationCtx.sessionKey : "";
  return {
    name: "chat_info",
    label: "Current chat info",
    description:
      "Identify the CURRENT chat/session this agent is running in: the session key + session id (the pointers a developer or support uses to find this exact conversation), the channel/surface it is on (webchat, telegram, whatsapp, ...), and its label. Use when filing a bug report, or whenever you need to tell someone precisely which chat something happened in -- the session id is not visible to you any other way. NOT the operator's current page/URL (that is in the site-context marker on their latest message), and NOT the model/account identity (use whoami for that). No params.",
    parameters: { type: "object", properties: {} },
    async execute(_id: string, _params: Record<string, unknown>, ctx?: any) {
      try {
        const sessionKey =
          (typeof ctx?.sessionKey === "string" && ctx.sessionKey) || registrationSessionKey;
        if (!sessionKey) {
          return err(
            "no_session_key",
            "No session key is available in this context, so this chat cannot be identified.",
          );
        }

        const agentId = parseAgentIdFromKey(sessionKey) ?? null;
        const meta = await loadSessionMeta(sessionKey);

        if (!meta) {
          // The store row may not be flushed yet (very new chat), but the
          // session key alone is still a usable pointer for debug_session_read.
          return ok({
            sessionKey,
            sessionId: null,
            agentId,
            channel: null,
            label: null,
            displayName: null,
            note:
              "This chat is not in the session store yet, so its session id is not resolved. " +
              "The sessionKey above still identifies it -- a developer can pass it to debug_session_read.",
          });
        }

        return ok({
          sessionKey,
          // The durable id a developer hands to debug_session_read / the session
          // viewer to open this exact conversation.
          sessionId: meta.sessionId ?? null,
          agentId,
          channel: meta.channel ?? null, // webchat | telegram | whatsapp | ...
          label: meta.label ?? null,
          displayName: meta.displayName ?? null,
          subject: meta.subject ?? null,
          updatedAt: meta.updatedAt ? new Date(meta.updatedAt).toISOString() : null,
          note:
            "Identity of THIS chat, for pointing a human at it. The operator's current page/URL is " +
            "not here -- read the site-context marker on their latest message (see the ui-assistant skill). " +
            "For the model + account this agent runs on, use whoami.",
        });
      } catch (e) {
        return err("chat_info_failed", e instanceof Error ? e.message : String(e));
      }
    },
  };
}
