import { Share } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ShareCountBadge } from "./SharePillButton";
import { useShareControlState } from "./share-control-state";

/**
 * "Share…" in the folded ⋮ of the chat's controls (ChatHeaderControls, where there is no room for the strip's Share
 * button): the same glyph, drawn in the share colour while the chat shares, the waiting count at the row's end, and the
 * button's own name, so nothing the button says is lost by folding it.
 */
export function ShareMenuItem({ sessionKey, onOpen }: { sessionKey: string; onOpen: () => void }) {
  const { sharing, badge, name } = useShareControlState(sessionKey);
  return (
    <DropdownMenuItem
      onSelect={onOpen}
      // "Share…, sharing, 2 members, 3 requests waiting" while the chat shares; its text alone otherwise.
      aria-label={sharing ? `Share…, ${name.charAt(0).toLowerCase()}${name.slice(1)}` : undefined}
      data-share-menu-item
    >
      <Share className={cn("mr-2 h-4 w-4", sharing && "text-[hsl(var(--share))]")} />
      Share…
      {badge ? (
        <span
          aria-hidden
          className="ml-auto min-w-[1rem] rounded-full bg-[hsl(var(--share))] px-1 text-center text-[10px] font-medium leading-4 text-background"
        >
          {badge}
        </span>
      ) : null}
    </DropdownMenuItem>
  );
}

/**
 * The waiting count on the folded ⋮, so the requests show before the menu is opened, and in words for a screen reader
 * as the ⋮'s description (`descriptionId`, which the ⋮ names in `aria-describedby`): the ⋮'s own name stays "Chat
 * actions".
 */
export function ShareWaitingBadge({ sessionKey, descriptionId }: { sessionKey: string; descriptionId: string }) {
  const { badge } = useShareControlState(sessionKey);
  if (!badge) return null;
  return (
    <>
      <ShareCountBadge badge={badge} />
      <span id={descriptionId} className="sr-only">
        {`${badge} share ${badge === "1" ? "request" : "requests"} waiting`}
      </span>
    </>
  );
}
