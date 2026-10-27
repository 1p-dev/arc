/**
 * The operator's bell for a share (D6, finding 19): one bell per share for its
 * join requests, re-raised at most once per ten-minute quiet period with the
 * pending count, cancelled when nothing is pending; and one bell when this
 * instance joins a share, taken down when this instance is no longer in it
 * (the files hook's close, `files/wake-lifecycle.ts`). No reply is expected
 * on either: the request is answered only by `shares.requests.answer`, never
 * through the bell.
 */

import { askOperator, cancelOperatorRequestByDedupeKey } from "../channels/operator/registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { bellQuoted } from "./bell-text.js";

const log = createSubsystemLogger("sharing");

/** The chat's page: its session key with the colons as path separators. */
export function shareChatAppPath(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

export function shareRequestBellKey(shareId: string): string {
  return `share-request:${shareId}`;
}

/** The member's "You joined" bell for a share (the third live journey, O8). */
export function shareJoinedBellKey(shareId: string): string {
  return `share-joined:${shareId}`;
}

export type ShareBellDeps = {
  ask: typeof askOperator;
  cancel: typeof cancelOperatorRequestByDedupeKey;
};

const DEFAULT_DEPS: ShareBellDeps = { ask: askOperator, cancel: cancelOperatorRequestByDedupeKey };

/** Ring the share's join-request bell (the caller decides the quiet period). */
export async function ringShareRequestBell(
  params: { shareId: string; shareName: string; agentId: string; sessionKey: string | null; pending: number },
  deps: ShareBellDeps = DEFAULT_DEPS,
): Promise<boolean> {
  try {
    await deps.ask({
      question:
        params.pending === 1
          ? `Someone asks to join the share ${bellQuoted(params.shareName, "a share")}.`
          : `${params.pending} requests wait to join the share ${bellQuoted(params.shareName, "a share")}.`,
      context: JSON.stringify({ shareId: params.shareId, sessionKey: params.sessionKey, pending: params.pending }),
      source: {
        kind: "agent",
        agentId: params.agentId,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
      },
      urgency: "normal",
      expectReply: false,
      ...(params.sessionKey
        ? { action: { kind: "open_path" as const, path: shareChatAppPath(params.sessionKey), label: "Review" } }
        : {}),
      dedupeKey: shareRequestBellKey(params.shareId),
    });
    return true;
  } catch (error) {
    log.warn(`evt=share-bell-failed share=${params.shareId}: ${String(error)}`);
    return false;
  }
}

/** Take the share's join-request bell down once nothing is pending. */
export async function cancelShareRequestBell(shareId: string, deps: ShareBellDeps = DEFAULT_DEPS): Promise<void> {
  try {
    await deps.cancel({ dedupeKey: shareRequestBellKey(shareId), reason: "no join request is pending" });
  } catch (error) {
    log.warn(`evt=share-bell-cancel-failed share=${shareId}: ${String(error)}`);
  }
}

/** The bell when this instance joined a share: it opens the new share chat. */
export async function ringShareJoinedBell(
  params: { shareId: string; shareName: string; agentId: string; sessionKey: string },
  deps: ShareBellDeps = DEFAULT_DEPS,
): Promise<void> {
  try {
    await deps.ask({
      question: `You joined the share ${bellQuoted(params.shareName, "a share")}.`,
      context: JSON.stringify({ shareId: params.shareId, sessionKey: params.sessionKey }),
      source: { kind: "agent", agentId: params.agentId, sessionKey: params.sessionKey },
      urgency: "normal",
      expectReply: false,
      action: { kind: "open_path", path: shareChatAppPath(params.sessionKey), label: "Open" },
      dedupeKey: shareJoinedBellKey(params.shareId),
    });
  } catch (error) {
    log.warn(`evt=share-bell-failed share=${params.shareId}: ${String(error)}`);
  }
}
