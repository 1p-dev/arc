import type { MsgContext } from "../auto-reply/templating.js";
import { getRuntimeConfigSnapshot } from "../config/io.js";
import {
  recordSessionMetaFromInbound,
  type GroupKeyResolution,
  type SessionEntry,
  updateLastRoute,
} from "../config/sessions.js";
import { hasSessionProjectAssignment, setSessionProjectId } from "../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { resolveInboundSessionProjectId } from "../routing/bindings.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";

function normalizeSessionStoreKey(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

export type InboundLastRouteUpdate = {
  sessionKey: string;
  channel: SessionEntry["lastChannel"];
  to: string;
  accountId?: string;
  threadId?: string | number;
  mainDmOwnerPin?: {
    ownerRecipient: string;
    senderRecipient: string;
    onSkip?: (params: { ownerRecipient: string; senderRecipient: string }) => void;
  };
};

function shouldSkipPinnedMainDmRouteUpdate(pin: InboundLastRouteUpdate["mainDmOwnerPin"] | undefined): boolean {
  if (!pin) {
    return false;
  }
  const owner = pin.ownerRecipient.trim().toLowerCase();
  const sender = pin.senderRecipient.trim().toLowerCase();
  if (!owner || !sender || owner === sender) {
    return false;
  }
  pin.onSkip?.({ ownerRecipient: pin.ownerRecipient, senderRecipient: pin.senderRecipient });
  return true;
}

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
 * has ever reached it. `recordInboundSession` is the one place every channel
 * extension already calls, which is what makes it the right seam.
 *
 * Stamp only when unset, so an operator or agent who has since moved the chat
 * keeps that decision, and never write the default -- "unstamped" and
 * "deliberately in Default" must stay distinguishable.
 *
 * Best-effort: a failure here must never cost the operator an inbound message.
 */
function stampInboundSessionProject(sessionKey: string, ctx: MsgContext): void {
  try {
    const cfg = getRuntimeConfigSnapshot();
    if (!cfg) {
      return;
    }
    if (hasSessionProjectAssignment(sessionKey)) {
      return;
    }
    const projectId = resolveInboundSessionProjectId({
      cfg,
      agentId: resolveAgentIdFromSessionKey(sessionKey),
      channel: ctx.OriginatingChannel as string | undefined,
      accountId: ctx.AccountId,
    });
    if (projectId !== DEFAULT_PROJECT_ID) {
      setSessionProjectId(sessionKey, projectId);
    }
  } catch {
    // Never let Project filing break message handling.
  }
}

export async function recordInboundSession(params: {
  storePath: string;
  sessionKey: string;
  ctx: MsgContext;
  groupResolution?: GroupKeyResolution | null;
  createIfMissing?: boolean;
  updateLastRoute?: InboundLastRouteUpdate;
  onRecordError: (err: unknown) => void;
}): Promise<void> {
  const { storePath, sessionKey, ctx, groupResolution, createIfMissing } = params;
  const canonicalSessionKey = normalizeSessionStoreKey(sessionKey);
  stampInboundSessionProject(canonicalSessionKey, ctx);
  void recordSessionMetaFromInbound({
    storePath,
    sessionKey: canonicalSessionKey,
    ctx,
    groupResolution,
    createIfMissing,
  }).catch(params.onRecordError);

  const update = params.updateLastRoute;
  if (!update) {
    return;
  }
  if (shouldSkipPinnedMainDmRouteUpdate(update.mainDmOwnerPin)) {
    return;
  }
  const targetSessionKey = normalizeSessionStoreKey(update.sessionKey);
  await updateLastRoute({
    storePath,
    sessionKey: targetSessionKey,
    deliveryContext: {
      channel: update.channel,
      to: update.to,
      accountId: update.accountId,
      threadId: update.threadId,
    },
    // Avoid leaking inbound origin metadata into a different target session.
    ctx: targetSessionKey === canonicalSessionKey ? ctx : undefined,
    groupResolution,
  });
}
