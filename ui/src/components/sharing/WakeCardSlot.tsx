import { useAuiState } from "@assistant-ui/store";
import { useIsMobile } from "@/hooks/use-mobile";
import { WakeCard } from "./WakeCard";
import { useChatShares } from "./useChatShares";

/**
 * Where the wake cards stand (D27): after the stuck-reply line at the end of
 * the transcript on a desktop, and in the composer's queue slot on a phone.
 * Hidden while the chat runs a turn: arrivals are steered in or wait for the
 * next boundary, and come back counted on the card when it returns.
 */
export function WakeCardSlot({ sessionKey, placement }: { sessionKey: string | null | undefined; placement: "transcript" | "composer" }) {
  const isMobile = useIsMobile();
  const running = useAuiState((s) => s.thread.isRunning);
  const chat = useChatShares(sessionKey);
  const here = placement === "composer" ? isMobile : !isMobile;
  if (!sessionKey || !here || running || chat.wake.cards.length === 0) return null;
  return (
    <div data-share-wake-slot={placement} className="space-y-2">
      {chat.wake.cards.map((card) => (
        <WakeCard key={card.senderKey} sessionKey={sessionKey} card={card} wake={chat.wake} shares={chat.shares} />
      ))}
    </div>
  );
}
