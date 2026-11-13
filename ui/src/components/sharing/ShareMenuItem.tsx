import { Share } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { ShareCountBadge } from "./SharePillButton";
import { useShareControlState } from "./share-control-state";

/**
 * "Share…" in the chat's actions menu, where there is no room for the Share button beside the input
 * (ChatHeaderControls): the same glyph, in the alerts' red while the chat shares, the waiting count at the row's end,
 * and the button's own name, so nothing the button says is lost in the menu.
 */
export function ShareMenuItem({ sessionKey, onOpen }: { sessionKey: string; onOpen: () => void }) {
  const { sharing, badge, name } = useShareControlState(sessionKey);
  return (
    <DropdownMenuItem
      onSelect={onOpen}
      // "Share…, sharing is on, 2 members, 3 requests waiting" while the chat shares; its text alone otherwise.
      aria-label={sharing ? `Share…, ${name.charAt(0).toLowerCase()}${name.slice(1)}` : undefined}
      data-share-menu-item
    >
      <Share className={cn("mr-2 h-4 w-4", sharing && "text-destructive")} />
      Share…
      {badge ? (
        <span
          aria-hidden
          className="ml-auto min-w-[1rem] rounded-full bg-destructive px-1 text-center text-[10px] font-semibold leading-4 text-destructive-foreground"
        >
          {badge}
        </span>
      ) : null}
    </DropdownMenuItem>
  );
}

/**
 * The red mark on the ⋮ that holds Share, so a chat that shares says so before the menu is opened: the waiting count
 * when join requests wait, a red dot otherwise, nothing while the chat does not share. In words for a screen reader
 * it is the ⋮'s description (`descriptionId`, which the ⋮ names in `aria-describedby`), empty while the chat does not
 * share, so the id always names an element; the ⋮'s own name stays "Chat actions".
 */
export function ShareMenuMark({ sessionKey, descriptionId }: { sessionKey: string; descriptionId: string }) {
  const { sharing, badge } = useShareControlState(sessionKey);
  return (
    <>
      {!sharing ? null : badge ? (
        <ShareCountBadge badge={badge} />
      ) : (
        <span
          aria-hidden
          data-share-menu-mark
          className="absolute right-0 top-0 h-2 w-2 rounded-full bg-destructive [corner-shape:round]"
        />
      )}
      <span id={descriptionId} className="sr-only">
        {!sharing ? "" : badge ? `Sharing is on, ${badge} share ${badge === "1" ? "request" : "requests"} waiting` : "Sharing is on"}
      </span>
    </>
  );
}
