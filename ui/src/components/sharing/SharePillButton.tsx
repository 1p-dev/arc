import type { ReactNode } from "react";
import { Share } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { shareCountBadge } from "./share-counts";
import { useChatShares } from "./useChatShares";

/**
 * The Share button on the chat's pill: the box with the arrow up, the glyph
 * phones use for share, always there in a chat the person can write in, so
 * Share is one press away. While a share bound to this chat or asked from it
 * is asked or active it is drawn in the share colour, wears the count of join
 * requests waiting on the chat's owned shares, and its name says the members
 * and the requests.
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
  const sharing = chat.active;
  const badge = sharing ? shareCountBadge(chat.pendingRequests) : null;
  const members = chat.members.length;
  const name = sharing
    ? [
        "Sharing",
        `${members} ${members === 1 ? "member" : "members"}`,
        ...(badge ? [`${badge} ${chat.pendingRequests === 1 ? "request" : "requests"} waiting`] : []),
      ].join(", ")
    : "Share";
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={triggerClass}
      aria-label={name}
      title={sharing ? "Sharing" : "Share"}
      data-share-pill
      data-share-pill-sharing={sharing ? "" : undefined}
      onClick={onOpen}
    >
      <Share className={cn("h-4 w-4", sharing && "text-[hsl(var(--share))]")} strokeWidth={iconStroke} />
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
