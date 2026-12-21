import { useRef } from "react";
import { useInboxPanelState } from "@/lib/inbox/inbox-open";
import { cn } from "@/lib/utils";
import { CHAT_DOCK_HEIGHT_VAR, COMPOSER_FOOT, READ_ONLY_NOTE_FOOT, useChatControlsDockHeight, type ChatControlsPlacement } from "./chat-controls-placement";

/**
 * The strip's place beside the input: laid over the composer's column (`columnClass`, the composer's own width and
 * place) inside Thread's composer area, which is `relative` and ends where the composer ends. The dock has the input's
 * foot and its measured height (useChatControlsDockHeight), so the strip, centred in it, is centred on the input
 * however tall it has grown. It draws nothing itself: ChatHeaderControls, which stands in the conversation's top-left
 * bar, portals Share and the Chat settings gear into `onTarget`'s element (chat-controls-placement.ts). It stays mounted in both
 * placements, so the gear, which owns the Chat settings modal, keeps one place in the tree when a width crosses the
 * line and an open modal stays open; in the `menu` placement it is not drawn (Share and the gear are the ⋮'s items).
 */
export function ChatControlsDock({
  placement,
  columnClass,
  readOnly,
  onTarget,
}: {
  placement: ChatControlsPlacement;
  /** The composer's column (or, read-only, the note's): its width, centring and inset to the input's edge. */
  columnClass: string;
  /** A read-only chat has its note where the composer would be. */
  readOnly: boolean;
  onTarget: (element: HTMLDivElement | null) => void;
}) {
  const dockRef = useRef<HTMLDivElement>(null);
  const { open: inboxModalOpen } = useInboxPanelState();
  useChatControlsDockHeight(dockRef, readOnly);
  return (
    <div
      ref={dockRef}
      data-chat-controls-dock={placement}
      className={cn("pointer-events-none absolute inset-x-0 z-30", columnClass, (placement === "menu" || inboxModalOpen) && "hidden")}
      style={{ bottom: readOnly ? READ_ONLY_NOTE_FOOT : COMPOSER_FOOT, height: `var(${CHAT_DOCK_HEIGHT_VAR}, 0px)` }}
    >
      {/* The input's own box: the column less its inset. The strip stands just outside its right edge. */}
      <div className="relative h-full">
        <div ref={onTarget} data-chat-controls-dock-target className="absolute left-full top-1/2 ml-2 -translate-y-1/2" />
      </div>
    </div>
  );
}
