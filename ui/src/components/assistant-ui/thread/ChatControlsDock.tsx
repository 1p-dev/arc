import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import {
  COMPOSER_FOOT,
  ChatControlsPlacementContext,
  READ_ONLY_NOTE_FOOT,
  type ChatControlsPlacement,
} from "./chat-controls-placement";

/**
 * Lays the chat's controls over the composer's column (`columnClass`, the composer's own width and place) inside
 * Thread's composer area, which is `relative` and ends where the composer ends. One tree for both forms, so when a
 * width crosses the line ChatHeaderControls stays mounted and keeps its state (a rename in progress, the share
 * dialog, the settings modal); only its buttons are drawn anew in the other form.
 */
export function ChatControlsDock({
  placement,
  columnClass,
  readOnly,
  children,
}: {
  placement: ChatControlsPlacement;
  /** The composer's column (or, read-only, the note's): its width, centring and inset to the input's edge. */
  columnClass: string;
  /** A read-only chat has its note where the composer would be. */
  readOnly: boolean;
  children: ReactNode;
}) {
  const strip = placement === "strip";
  return (
    <ChatControlsPlacementContext.Provider value={placement}>
      <div
        data-chat-controls-dock={placement}
        className={cn(
          "pointer-events-none absolute inset-x-0",
          columnClass,
          // Folded: above the composer area, as the pills are (ThreadNavigationPills: bottom-full mb-2), at the right.
          strip ? "z-30" : "bottom-full z-20 mb-2",
        )}
        style={strip ? { bottom: readOnly ? READ_ONLY_NOTE_FOOT : COMPOSER_FOOT } : undefined}
      >
        {/* The input's own box: the column less its inset. The strip stands just outside its right edge; the fold
            stands over the input's last button (12px in, so a 32px ⋮ is centred on the send button's centre, or on
            the phone composer's own ⋮); read-only, over the note's right edge. */}
        <div className={cn("relative flex justify-end", !strip && !readOnly && "pr-3")}>
          <div className={strip ? "absolute bottom-0 left-full ml-2" : undefined}>{children}</div>
        </div>
      </div>
    </ChatControlsPlacementContext.Provider>
  );
}
