import type { ReactNode, Ref } from "react";
import { Share } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useShareControlState } from "./share-control-state";

/**
 * The look of the chat's Share button while the chat shares (Frank, 2026-11-13: "when share is on the share button
 * should be red (like alerts)"): the alerts' own red, `--destructive`, which the bell's count and the sidebar's trash
 * count wear, as a solid fill with the white glyph, the way a state the operator chose reads (dev-skills/ui-tokens).
 * Its hover is the destructive button's (components/ui/button.tsx).
 */
export const SHARE_ON_CLASS =
  "bg-destructive text-destructive-foreground hover:bg-destructive/90 hover:text-destructive-foreground";

/**
 * The count of join requests waiting, worn at a button's top right corner (the Share button, or the ⋮ that holds
 * Share where there is no room for it): the bell's badge, a 16px pill in the alerts' red with 10px semibold digits.
 * On the red Share button a ring in the surface's tone parts it from the fill. The button is `relative`; the count is
 * decoration, since the button's or the item's name says it.
 */
export function ShareCountBadge({ badge, ringed = false }: { badge: string; ringed?: boolean }) {
  return (
    <span
      aria-hidden
      data-share-pill-badge
      className={cn(
        "absolute -right-[3px] -top-[3px] z-10 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-destructive-foreground [corner-shape:round]",
        ringed && "ring-2 ring-card",
      )}
    >
      {badge}
    </span>
  );
}

/**
 * The Share button among the chat's controls: the box with the arrow up, the
 * glyph phones use for share, always there in a chat the person can write in,
 * so Share is one press away. While a share bound to this chat or asked from
 * it is asked or active it is red (SHARE_ON_CLASS), wears the count of join
 * requests waiting on the chat's owned shares, and its name says that sharing
 * is on, the members and the requests.
 */
export function SharePillButton({
  sessionKey,
  triggerClass,
  iconStroke,
  reach,
  onOpen,
  buttonRef,
}: {
  sessionKey: string;
  triggerClass: string;
  iconStroke?: number;
  reach: ReactNode;
  onOpen: () => void;
  /** The button itself, so the share dialog it opens can give focus back to it (the dialog has no trigger). */
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const { sharing, badge, name } = useShareControlState(sessionKey);
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="ghost"
      size="icon"
      className={cn(triggerClass, sharing && SHARE_ON_CLASS)}
      aria-label={name}
      title={sharing ? "Sharing is on" : "Share"}
      data-share-pill
      data-share-pill-sharing={sharing ? "" : undefined}
      onClick={onOpen}
    >
      <Share className="h-4 w-4" strokeWidth={iconStroke} />
      {badge ? <ShareCountBadge badge={badge} ringed /> : null}
      {reach}
    </Button>
  );
}
