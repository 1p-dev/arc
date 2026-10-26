/**
 * The join requests waiting on one owned share, each a compact request card.
 *
 * At the pending cap (finding 19) nobody new can ask until the owner answers,
 * so the list says so and offers Refuse all, which asks first and then refuses
 * each listed request one at a time, stopping at the first refusal and saying
 * it. At the member cap (finding 30) Approve is off, with the reason.
 */

import { useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { answerShareRequest, shareErrorCode } from "@/gateway/sharesApi";
import { SHARE_MAX_MEMBERS, SHARE_MAX_PENDING_REQUESTS, shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { ConfirmAction } from "./ConfirmAction";
import { ShareRequestCard } from "./ShareRequestCard";
import { requestCardFromView } from "./share-request-data";
import type { ShareView } from "./share-types";
import { useShareJoinRequests } from "./useChatShares";

export const ROSTER_FULL_LINE = `This share holds ${SHARE_MAX_MEMBERS} members, the most it can.`;

export function ShareRequestsList({ share, onAnswered }: { share: ShareView; onAnswered?: () => void }) {
  const gateway = useGateway();
  const { requests } = useShareJoinRequests();
  const waiting = requests.filter((request) => request.shareId === share.shareId);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const atCap = share.pendingRequests >= SHARE_MAX_PENDING_REQUESTS;
  const full = share.members.length >= SHARE_MAX_MEMBERS;

  if (waiting.length === 0 && !atCap) return null;

  const refuseAll = async () => {
    setBusy(true);
    setFailure(null);
    try {
      for (const request of waiting) {
        await answerShareRequest(gateway, request.requestId, "refuse");
      }
    } catch (error) {
      setFailure(shareRefusalSentence(shareErrorCode(error)));
    } finally {
      setBusy(false);
      onAnswered?.();
    }
  };

  return (
    <section data-share-requests aria-label="Join requests" className="space-y-1.5">
      <h4 className="text-xs font-medium text-foreground">Join requests</h4>
      {atCap ? (
        <p data-share-pending-cap className="text-[11px] text-muted-foreground">
          Pending cap reached: nobody new can ask until you answer.
        </p>
      ) : null}
      {atCap && waiting.length > 0 ? (
        <ConfirmAction
          label="Refuse all"
          title={`Refuse all ${waiting.length} requests?`}
          description="Each of them is told no. Anyone you still want can ask again with a new link."
          confirmLabel="Refuse all"
          disabled={busy}
          onConfirm={() => void refuseAll()}
        />
      ) : null}
      {failure ? (
        <p role="alert" className="text-[11px] text-destructive">
          {failure}
        </p>
      ) : null}
      <div className="space-y-1.5">
        {waiting.map((request) => (
          <ShareRequestCard
            key={request.requestId}
            compact
            card={requestCardFromView(request)}
            approveDisabledReason={full ? ROSTER_FULL_LINE : undefined}
            onAnswered={onAnswered}
          />
        ))}
      </div>
    </section>
  );
}
