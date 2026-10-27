/**
 * A join request (D6): "<name> (<installation>) asks to join <share>", in the
 * owner's share chat as a card, and in compact form in the Share dialog and
 * the bell. Approve and No answer through `shares.requests.answer`, a person's
 * call (finding 6), from a click and from nowhere else.
 *
 * The card names the host and port of the address the asker gave, unclipped
 * (finding 20; the Fable review of the LAN reach, LAN-2), so a stranger who
 * claims someone else's address, or another port on it, is visible, and draws no picture:
 * the asker's picture is fetched only once they are approved (finding 14).
 * Every string in it is the asker's and is drawn through `PeerText`.
 */

import { Check, X } from "lucide-react";
import { useState } from "react";
import { AnsweredLine, DecisionButton, useNowAt } from "@/components/permissions/PermissionRequestCard";
import { noticeClassName } from "@/components/ui/notice";
import { useGateway } from "@/gateway/hooks";
import { answerShareRequest, shareErrorCode } from "@/gateway/sharesApi";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { cn } from "@/lib/utils";
import { PeerText } from "./PeerText";
import type { ShareRequestCardData } from "./share-request-data";

function initialOf(name: string): string {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : "?";
}

function Who({ card }: { card: ShareRequestCardData }) {
  return (
    <>
      <PeerText value={card.displayName || "Someone"} className="font-medium text-foreground" /> (
      <PeerText value={card.installation} />) asks to join <PeerText value={card.shareName} className="font-medium text-foreground" />
    </>
  );
}

export function ShareRequestCard({
  card,
  compact = false,
  approveDisabledReason,
  onAnswered,
}: {
  card: ShareRequestCardData | null;
  compact?: boolean;
  /** Approve is off, and this says why (the share is full, finding 30). */
  approveDisabledReason?: string;
  onAnswered?: () => void;
}) {
  const gateway = useGateway();
  const [answered, setAnswered] = useState<"approved" | "denied" | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const pending = card?.state === "pending" && answered === undefined;
  const now = useNowAt(pending && card?.expiresAt ? [card.expiresAt] : []);

  if (!card) return null;
  const name = <PeerText value={card.displayName || "Someone"} />;
  // Whole sentences: "Nobody answered: Player One" read as an error about Player One (operator, 2026-10-27).
  const asker = (
    <>
      {name} (<PeerText value={card.installation} />)
    </>
  );
  const share = <PeerText value={card.shareName} className="font-medium text-foreground/80" />;
  if (answered === "approved" || card.state === "approved") {
    const sentence = (
      <>
        You approved {asker} to join {share}.
      </>
    );
    return <AnsweredLine state="approved" asked={name} sentence={sentence} stateAttribute="data-share-request-state" />;
  }
  if (answered === "denied" || card.state === "refused") {
    const sentence = (
      <>
        You turned down the request from {asker} to join {share}.
      </>
    );
    return <AnsweredLine state="denied" asked={name} sentence={sentence} stateAttribute="data-share-request-state" />;
  }
  if (card.state === "expired" || (card.expiresAt !== null && now >= card.expiresAt)) {
    const sentence = (
      <>
        The request from {asker} to join {share} expired before anyone answered it.
      </>
    );
    return <AnsweredLine state="expired" asked={name} sentence={sentence} stateAttribute="data-share-request-state" />;
  }

  const answer = async (choice: "approve" | "refuse") => {
    if (busy || !card.requestId) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await answerShareRequest(gateway, card.requestId, choice);
      setAnswered(choice === "approve" ? "approved" : "denied");
      onAnswered?.();
    } catch (error) {
      setFailure(shareRefusalSentence(shareErrorCode(error)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="group"
      data-share-request-state={busy ? "running" : "pending"}
      className={cn(compact ? "rounded-xl border border-border bg-card px-3 py-2 text-sm" : noticeClassName({ thread: true }))}
    >
      <div className="flex items-start gap-2">
        <span
          aria-hidden
          className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 border-[hsl(var(--share))] bg-muted text-[10px] font-medium text-foreground"
        >
          {initialOf(card.displayName)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="min-w-0 text-foreground">
            <Who card={card} />
          </p>
          <div className="mt-0.5 space-y-0.5 text-[11px] text-muted-foreground">
            <p data-share-request-host>
              From <PeerText value={card.host} clip={false} className="break-all font-medium text-foreground" />
              {card.agentName ? (
                <>
                  , taken by <PeerText value={card.agentName} />
                </>
              ) : null}
            </p>
            {card.keyFingerprint ? <p className="font-mono">Key {card.keyFingerprint}</p> : null}
            {card.claimedSender ? (
              <p data-share-claimed-sender>
                Says the link came from <PeerText value={card.claimedSender} /> (their claim)
              </p>
            ) : null}
          </div>
          {card.requestId ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <DecisionButton
                icon={Check}
                label="Approve"
                title={approveDisabledReason ?? "Let them join"}
                primary
                disabled={busy || approveDisabledReason !== undefined}
                onClick={() => void answer("approve")}
              />
              <DecisionButton icon={X} label="No" title="Refuse this request" disabled={busy} onClick={() => void answer("refuse")} />
            </div>
          ) : null}
          {approveDisabledReason ? <p className="mt-1 text-[11px] text-muted-foreground">{approveDisabledReason}</p> : null}
          {failure ? (
            <p role="alert" className="mt-1 text-[11px] text-destructive">
              {failure}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
