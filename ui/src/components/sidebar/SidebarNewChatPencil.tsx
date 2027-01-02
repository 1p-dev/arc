import { Pencil } from "lucide-react";
import { NavLink } from "react-router-dom";
import { usePresentation } from "@/contexts/PresentationContext";
import { useSidebarNewChat, type SidebarNewChatOptions } from "./useSidebarNewChat";

/** New chat: a pencil at the right of the chat list's search row. A navigation row, so a press blanks the old chat at once. */
export function SidebarNewChatPencil(props: SidebarNewChatOptions) {
  const newChat = useSidebarNewChat(props);
  const desktopWindow = Boolean(usePresentation().desktop);
  return (
    <NavLink
      to={newChat.to}
      data-sidebar-new-chat-pencil
      data-sidebar-navigation-row
      data-sidekick-no-drag={desktopWindow ? "" : undefined}
      onClick={newChat.onClick}
      aria-label={newChat.title}
      title={newChat.title}
      className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring"
    >
      <Pencil className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
    </NavLink>
  );
}
