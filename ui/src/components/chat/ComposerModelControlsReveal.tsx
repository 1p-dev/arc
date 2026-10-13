import { useRef, type ReactNode } from "react";
import { TRIGGER_ROOM } from "@/components/chat/model-picker/pickerStyles";
import { getSidebarChatControlsHandoff } from "@/lib/sidebar-navigation";
import { cn } from "@/lib/utils";

export function ComposerModelControlsReveal({
  ready,
  children,
}: {
  ready: boolean;
  children: ReactNode;
}) {
  const handoffRef = useRef<ReturnType<typeof getSidebarChatControlsHandoff> | null>(null);
  if (handoffRef.current === null) {
    handoffRef.current = getSidebarChatControlsHandoff();
  }
  const preservingHandoff = !ready && handoffRef.current.preserve;
  const visible = ready || preservingHandoff;
  const inertProps = ready ? {} : { inert: "" };

  return (
    <div
      {...inertProps}
      data-composer-model-controls
      data-ready={ready}
      data-visible={visible}
      data-preserving-handoff={preservingHandoff}
      aria-hidden={!ready}
      className={cn(
        // flex-1 from a zero basis, never shrink-0: the wrapper is exactly
        // the room the controls row leaves beside the avatar. On a phone that
        // is narrower than a long trigger, and the trigger must give way so
        // its label truncates and the chevron stays, instead of the row's
        // overflow cutting it off square. The room is also the size
        // container the trigger reads to drop its effort word when narrow
        // (B63); the controls stay at its start, so filling it moves
        // nothing.
        "flex min-w-0 flex-1 items-center gap-1",
        TRIGGER_ROOM,
        preservingHandoff
          ? "pointer-events-none opacity-100 transition-none"
          : "transition-opacity duration-200 ease-out motion-reduce:transition-none",
        visible
          ? "visible opacity-100"
          : "invisible pointer-events-none opacity-0",
      )}
    >
      {children}
    </div>
  );
}
