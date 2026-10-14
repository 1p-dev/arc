import type { MsgContext } from "../auto-reply/templating.js";
import type { PlayerOneConfig } from "../config/config.js";
import { hasSessionProjectAssignment, setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveInboundSessionProjectId } from "../routing/bindings.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";

/**
 * File an inbound session under the Project its route binding names.
 *
 * A message arriving from a channel carries no Project of its own, so without
 * this it resolves to the default one -- rarely where a customer-facing agent
 * belongs, leaving its conversations listed nowhere the operator looks (#435).
 *
 * This belongs on the channel seam, not on the runtime RPC. The first attempt
 * put it in `gateway/server-methods/agent.ts` behind
 * `inputProvenance.kind === "external_user"`, and every producer of that
 * provenance is webchat or a node event: no Telegram, WhatsApp or Slack message
 * has ever reached it. Two seams call it: `recordInboundSession`, which most
 * channel extensions call, and `dispatchReplyFromConfig`, which every inbound
 * channel message passes on its way to the agent. The second exists because
 * the first is not universal: email, WhatsApp, Google Chat, Mattermost,
 * Feishu, Synology Chat and Tlon dispatch without it, and their chats filed to
 * Default whatever the binding said (seen with email on v0.3.285).
 *
 * Stamp only when unset, so an operator or agent who has since moved the chat
 * keeps that decision, and never write the default -- "unstamped" and
 * "deliberately in Default" must stay distinguishable. Calling it twice for
 * one message is harmless: the second call finds the assignment and stops.
 *
 * Best-effort: a failure here must never cost the operator an inbound message.
 */
export function stampInboundSessionProject(params: {
  sessionKey: string | undefined;
  ctx: Pick<MsgContext, "OriginatingChannel" | "AccountId">;
  cfg: PlayerOneConfig | null | undefined;
}): void {
  try {
    const sessionKey = (params.sessionKey ?? "").trim().toLowerCase();
    if (!sessionKey || !params.cfg) {
      return;
    }
    // The binding is read first: it is config only, and most messages match
    // no binding that names a Project, so they never touch 1p.db.
    const projectId = resolveInboundSessionProjectId({
      cfg: params.cfg,
      agentId: resolveAgentIdFromSessionKey(sessionKey),
      channel: params.ctx.OriginatingChannel as string | undefined,
      accountId: params.ctx.AccountId,
    });
    if (projectId === DEFAULT_PROJECT_ID || hasSessionProjectAssignment(sessionKey)) {
      return;
    }
    setSessionProjectId(sessionKey, projectId);
  } catch {
    // Never let Project filing break message handling.
  }
}
