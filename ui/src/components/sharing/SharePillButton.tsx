import type { ReactNode } from "react";
import { Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { shareCountBadge } from "./share-counts";
import { useChatShares } from "./useChatShares";

/**
 * The share icon on the chat's pill, drawn only while a share bound to this
 * chat or asked from it is asked or active, so a chat with none keeps its one
 * or two buttons. It wears the count of join requests waiting on the chat's
 * owned shares, and its name says the members and the requests.
 */
export function SharePillButton({
  sessionKey,
  triggerClass,
  iconStroke,
  reach,
  onOpen,
}: {
  sessionKey: string;
  triggerClass: string;
  iconStroke?: number;
  reach: ReactNode;
  onOpen: () => void;
}) {
  const chat = useChatShares(sessionKey);
  if (!chat.active) return null;
  const badge = shareCountBadge(chat.pendingRequests);
  const members = chat.members.length;
  const name = [
    "Sharing",
    `${members} ${members === 1 ? "member" : "members"}`,
    ...(badge ? [`${badge} ${chat.pendingRequests === 1 ? "request" : "requests"} waiting`] : []),
  ].join(", ");
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={triggerClass}
      aria-label={name}
      title="Sharing"
      data-share-pill
      onClick={onOpen}
    >
      <Share2 className="h-4 w-4 text-[hsl(var(--share))]" strokeWidth={iconStroke} />
      {badge ? (
        <span
          aria-hidden
          data-share-pill-badge
          className="absolute -right-1 -top-1 min-w-[1rem] rounded-full bg-[hsl(var(--share))] px-1 text-[10px] font-medium leading-4 text-background"
        >
          {badge}
        </span>
      ) : null}
      {reach}
    </Button>
  );
}
