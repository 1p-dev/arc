import type { ReactNode } from "react";
import { Share } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useShareControlState } from "./share-control-state";

/**
 * The count of join requests waiting, worn at a button's top right corner (the Share button, or the folded ⋮ that
 * holds Share). The button is `relative`; the count is decoration, since the button's or the item's name says it.
 */
export function ShareCountBadge({ badge }: { badge: string }) {
  return (
    <span
      aria-hidden
      data-share-pill-badge
      className="absolute -right-1 -top-1 min-w-[1rem] rounded-full bg-[hsl(var(--share))] px-1 text-[10px] font-medium leading-4 text-background"
    >
      {badge}
    </span>
  );
}

/**
 * The Share button among the chat's controls: the box with the arrow up, the
 * glyph phones use for share, always there in a chat the person can write in,
 * so Share is one press away. While a share bound to this chat or asked from
 * it is asked or active it is drawn in the share colour, wears the count of
 * join requests waiting on the chat's owned shares, and its name says the
 * members and the requests.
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
  const { sharing, badge, name } = useShareControlState(sessionKey);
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
      {badge ? <ShareCountBadge badge={badge} /> : null}
      {reach}
    </Button>
  );
}
