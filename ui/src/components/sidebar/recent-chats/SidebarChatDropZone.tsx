import { useEffect, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";

export function SidebarChatDropZone({
  draggedChatKeys,
  disabled = false,
  contents = false,
  onDropChats,
  children,
}: {
  draggedChatKeys: readonly string[];
  disabled?: boolean;
  /** Keep the children in their existing layout and containing block. */
  contents?: boolean;
  onDropChats: (chatKeys: readonly string[]) => void;
  children: ReactNode;
}) {
  const [active, setActive] = useState(false);
  const acceptingDrop = draggedChatKeys.length > 0 && !disabled;

  useEffect(() => {
    if (!acceptingDrop) setActive(false);
  }, [acceptingDrop]);

  return (
    <div
      data-sidebar-chat-drop-zone
      data-drop-target={active || undefined}
      className={cn(
        contents
          ? "contents [&>[data-push-header]]:transition-colors"
          : "rounded-l-lg transition-colors [&_[data-push-header]]:transition-colors",
        active && (
          contents
            ? "select-none [&>[data-push-header]]:bg-primary/10 [&>[data-push-header]]:ring-1 [&>[data-push-header]]:ring-inset [&>[data-push-header]]:ring-primary/30"
            : "select-none bg-primary/10 ring-1 ring-inset ring-primary/30 [&_[data-push-header]]:bg-primary/10"
        ),
      )}
      onDragEnter={(event) => {
        if (!acceptingDrop) return;
        event.preventDefault();
        setActive(true);
      }}
      onDragOver={(event) => {
        if (!acceptingDrop) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (!active) setActive(true);
      }}
      onDragLeave={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
        setActive(false);
      }}
      onDrop={(event) => {
        if (!acceptingDrop) return;
        event.preventDefault();
        setActive(false);
        onDropChats(draggedChatKeys);
      }}
    >
      {children}
    </div>
  );
}
