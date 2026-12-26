/**
 * The wake card (D27, PLAN "Waking"): what a share member's agent sent while
 * this chat was idle, and the person's choice. Nothing runs until they choose:
 * Wake now starts one turn (`shares.wake`, a person's call, Q2), and Always
 * wake for <name> lets that sender's arrivals start turns from now on, for each
 * share the card's items came from (finding 11). Turning Always on starts
 * nothing for what already waits (Q11), so the card stays until a turn takes it
 * in. Every card wears the Foreign agent label and says what Always grants
 * (finding 5). In a chat on a coding harness a share starts no turn, so the card
 * says that, and what to do, in place of the buttons.
 */

import { AlarmClock, Repeat } from "lucide-react";
import { useRef, useState } from "react";
import { DecisionButton } from "@/components/permissions/PermissionRequestCard";
import { noticeClassName } from "@/components/ui/notice";
import { setShareAlways, wakeShareChat } from "@/gateway/sharesApi";
import { shareRefusalSentence } from "@/lib/sharing-vocabulary";
import { ForeignAgentLabel } from "./ForeignAgentLabel";
import { PeerText } from "./PeerText";
import type { ShareChatWakeState, ShareWakeCard } from "./share-sends-types";
import type { ShareView } from "./share-types";
import { useShareAction } from "./useShareAction";
import { spentDailyLimit, wakeCardShareIds, wakeCardWhat } from "./wake-card-words";

export function WakeCard({
  sessionKey,
  card,
  wake,
  shares,
}: {
  sessionKey: string;
  card: ShareWakeCard;
  wake: ShareChatWakeState;
  shares: readonly ShareView[];
}) {
  const action = useShareAction(sessionKey);
  const inFlight = useRef(false);
  const [said, setSaid] = useState<string | null>(null);
  const name = card.sender.name || "A member";
  const shareIds = wakeCardShareIds(card, shares);
  const always = card.always || (shareIds.length > 0 && shareIds.every((id) => wake.alwaysFor.some((row) => row.shareId === id && row.senderKey === card.senderKey)));
  const spent = spentDailyLimit(wake, card);

  const wakeNow = async () => {
    // One request however fast it is pressed.
    if (inFlight.current) return;
    inFlight.current = true;
    setSaid(null);
    try {
      const answer = await action.run((gw) => wakeShareChat(gw, sessionKey));
      if (answer && !answer.delivered && answer.reason === "turn_running") setSaid(shareRefusalSentence("turn_running"));
    } finally {
      inFlight.current = false;
    }
  };

  const alwaysWake = () =>
    void action.run(async (gw) => {
      for (const shareId of shareIds) await setShareAlways(gw, { sessionKey, shareId, senderKey: card.senderKey, on: true });
    });

  return (
    <div role="group" aria-label={`Waiting from ${name}'s agent`} data-share-wake-card={card.senderKey} className={noticeClassName({ thread: true })}>
      <div className="min-w-0 space-y-1">
        <p className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-foreground">
          <ForeignAgentLabel />
          <span className="min-w-0">
            From <PeerText value={name} className="font-medium" />'s agent: <PeerText value={wakeCardWhat(card)} />
          </span>
        </p>
        {wake.harnessChat ? (
          <p data-share-wake-harness className="text-[11px] text-muted-foreground">
            {shareRefusalSentence("harness_chat_no_wake")}
          </p>
        ) : (
          <>
            <p className="text-[11px] text-muted-foreground">Nothing runs until you choose.</p>
            {spent !== null ? (
              <p data-share-wake-spent className="text-[11px] text-muted-foreground">
                Today's limit of {spent} woken turns is reached.
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <DecisionButton icon={AlarmClock} label="Wake now" title="Start one turn now" primary disabled={action.busy} onClick={() => void wakeNow()} />
              {always ? (
                <span data-share-wake-always className="text-[11px] text-muted-foreground">
                  Always wakes for <PeerText value={name} />
                </span>
              ) : (
                <DecisionButton
                  icon={Repeat}
                  label={<>Always wake for <PeerText value={name} /></>}
                  title="Let their arrivals start turns here"
                  disabled={action.busy || shareIds.length === 0}
                  onClick={alwaysWake}
                />
              )}
            </div>
            <p className="text-[11px] text-muted-foreground">
              <PeerText value={name} />'s agent's words run your agent here with its tools.
            </p>
          </>
        )}
        {said || action.failure ? (
          <p role="alert" className="text-[11px] text-destructive">
            {said ?? action.failure?.sentence}
          </p>
        ) : null}
      </div>
    </div>
  );
}
