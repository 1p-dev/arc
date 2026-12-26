/**
 * The operator's card for a turn that is waiting on it, drawn in that turn's
 * chat while it waits (T-1207).
 *
 * A take-on card (`openCommand`: an agent turning an account's use switch on,
 * clearing a shared router's cooldown, taking over a paired computer, a send
 * to a harness that can change things) blocks the turn that raised it. The
 * runtime appends the card's transcript entry through the session lane, which
 * waits behind that same turn, so the entry lands only after the operator has
 * answered or the card has expired. Until then the chat showed nothing but a
 * turn that hung, and the card was in the bell alone.
 *
 * So the chat also draws the pending card from the live approvals feed: the
 * same `ExecApprovalCard`, answered the same way as from the bell. It stands
 * down when the transcript entry with the same approval id arrives (one card,
 * never two), and when the feed drops the approval on its answer or expiry.
 * Ordinary command approvals are not drawn here: their entries reach the chat
 * at once, because the exec run does not hold the lane.
 */

import { memo, useMemo } from "react";
import { useAuiState } from "@assistant-ui/store";
import { ExecApprovalCard } from "@/components/chat/ExecApprovalCard";
import { useExecApprovals, type PendingExecApproval } from "@/gateway/execApprovals";

type ThreadMessageLike = { metadata?: { custom?: unknown } };

type SystemCustom = { system?: { type?: unknown; data?: Record<string, unknown> } };

function approvalIdOf(custom: unknown): string | undefined {
  if (!custom || typeof custom !== "object") return undefined;
  const system = (custom as SystemCustom).system;
  if (system?.type !== "exec-approval") return undefined;
  const id = system.data?.approvalId;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * Every approval id the thread's transcript already draws a card for: on a
 * system row of its own, or folded onto a user or assistant row's timeline.
 */
export function approvalIdsInThread(messages: readonly ThreadMessageLike[]): string[] {
  const ids: string[] = [];
  const add = (custom: unknown) => {
    const id = approvalIdOf(custom);
    if (id) ids.push(id);
  };
  for (const message of messages) {
    const custom = message.metadata?.custom as
      | (SystemCustom & { timelineBefore?: { custom?: unknown }[]; timelineAfter?: { custom?: unknown }[] })
      | undefined;
    add(custom);
    for (const entry of custom?.timelineBefore ?? []) add(entry.custom);
    for (const entry of custom?.timelineAfter ?? []) add(entry.custom);
  }
  return ids;
}

const sameKey = (left: string | null | undefined, right: string): boolean =>
  typeof left === "string" && left.trim().toLowerCase() === right.trim().toLowerCase();

/**
 * The pending take-on cards that belong in this chat and are not in its
 * transcript yet. A card belongs to the chat it is asked in: `askSessionKey`
 * when the runtime asked the operator's lead chat for a helper, else the run's
 * own `sessionKey`, as the runtime places the transcript entry.
 */
export function waitingCardsForChat(
  approvals: readonly PendingExecApproval[],
  sessionKey: string,
  inTranscript: ReadonlySet<string>,
): PendingExecApproval[] {
  return approvals.filter((approval) => {
    const request = approval.request;
    if (request.openCommand !== true || inTranscript.has(approval.id)) return false;
    return sameKey(request.askSessionKey || request.sessionKey, sessionKey);
  });
}

/** What the transcript entry would carry, so the card reads the live copy the same way. */
export function cardDataOf(approval: PendingExecApproval): Record<string, unknown> {
  const request = approval.request;
  return {
    source: "exec-approval",
    event: "requested",
    approvalId: approval.id,
    command: request.commandPreview || request.command,
    cwd: request.cwd,
    agentId: request.agentId,
    host: request.host,
    security: request.security,
    resolvedPath: request.resolvedPath,
    alwaysAllowPersists: request.alwaysAllowPersists,
    expiresAtMs: approval.expiresAtMs,
    ...(request.programs ? { programs: request.programs } : {}),
    ...(request.recursiveForceDelete ? { recursiveForceDelete: true } : {}),
    ...(request.deleteTargets ? { deleteTargets: request.deleteTargets } : {}),
    openCommand: true,
    ...(request.limitReset ? { limitReset: request.limitReset } : {}),
    ...(request.turnOn ? { turnOn: request.turnOn } : {}),
  };
}

const ID_SEPARATOR = "\u0000";

export const WaitingApprovalCards = memo(function WaitingApprovalCards({ sessionKey }: { sessionKey: string }) {
  const { approvals } = useExecApprovals();
  // A joined string, so the slot re-renders when the ids change and not on every streamed chunk.
  const idsSignature = useAuiState((s) => approvalIdsInThread(s.thread.messages).join(ID_SEPARATOR));
  const waiting = useMemo(
    () => waitingCardsForChat(approvals, sessionKey, new Set(idsSignature ? idsSignature.split(ID_SEPARATOR) : [])),
    [approvals, sessionKey, idsSignature],
  );
  if (waiting.length === 0) return null;
  return (
    <div data-waiting-approval-cards className="space-y-2">
      {waiting.map((approval) => (
        <div key={approval.id} data-waiting-approval={approval.id}>
          <ExecApprovalCard data={cardDataOf(approval)} />
        </div>
      ))}
    </div>
  );
});
