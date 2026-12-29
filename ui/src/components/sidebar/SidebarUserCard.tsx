import { ChevronRight, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import type { GatewayClient } from "@/gateway/client";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { cn } from "@/lib/utils";
import { SidebarAccountSheet } from "./SidebarAccountSheet";

export interface SidebarUserCardProps {
  drawer: boolean;
  userAvatar: ReactNode;
  operatorName: string;
  operatorDescription?: string;
  operatorCardPath: string;
  trashCount: number;
  gateway: GatewayClient;
  setEmptyTrashOpen: (open: boolean) => void;
  navigateAfterSidebarReveal: (to: string) => void;
  onNavigate?: () => void;
}

/**
 * The bottom of Compact Sidebar: the person's card (reusing SidebarAccountSheet so there is one account panel and
 * logout path for both layouts) and Trash beside it while it holds something.
 */
export function SidebarUserCard({
  drawer,
  userAvatar,
  operatorName,
  operatorDescription,
  operatorCardPath,
  trashCount,
  gateway,
  setEmptyTrashOpen,
  navigateAfterSidebarReveal,
  onNavigate,
}: SidebarUserCardProps): ReactNode {
  const onTrash = useLocation().pathname === "/trash";
  return (
    <div data-sidebar-user-row className="mt-auto flex shrink-0 items-center gap-1 px-2 pb-2.5 pt-1.5">
      <SidebarAccountSheet
        drawer={drawer}
        userAvatar={userAvatar}
        operatorName={operatorName}
        {...(operatorDescription ? { operatorDescription } : {})}
        operatorCardPath={operatorCardPath}
        gateway={gateway}
        onOpen={navigateAfterSidebarReveal}
        onNavigate={onNavigate}
      >
        <button
          type="button"
          data-sidebar-touch-target
          title="Account and Admin"
          className="group flex min-w-0 flex-1 items-center gap-[9px] rounded-[10px] px-2 py-[7px] text-left transition-colors hover:bg-sidebar-accent aria-expanded:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring"
        >
          <span
            aria-hidden="true"
            data-sidebar-user-avatar
            className="flex h-[26px] w-[26px] shrink-0 items-center justify-center overflow-hidden rounded-full [corner-shape:round] bg-sidebar-primary text-sidebar-primary-foreground"
          >
            {userAvatar}
          </span>
          <span className="min-w-0 flex-1 leading-[1.2]">
            <span className="block truncate text-sm font-normal leading-[1.2] text-sidebar-foreground">{operatorName}</span>
            {operatorDescription && (
              <span className="block truncate text-[11px] text-muted-foreground">{operatorDescription}</span>
            )}
          </span>
          <ChevronRight
            className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none"
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </button>
      </SidebarAccountSheet>
      {trashCount > 0 && (
        <TrashIconContextMenu className="self-stretch" onEmpty={() => setEmptyTrashOpen(true)}>
          <button
            type="button"
            data-sidebar-touch-target
            onClick={() => navigateAfterSidebarReveal("/trash")}
            aria-current={onTrash ? "page" : undefined}
            className={cn(
              "relative flex shrink-0 items-center justify-center rounded-[10px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
              drawer ? "min-h-11 w-11" : "min-h-8 w-11",
              onTrash
                ? "bg-sidebar-accent text-sidebar-foreground"
                : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
            title={`Trash (${trashCount})`}
            aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
          >
            <span className="relative flex">
              <Trash2 className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              <span
                data-trash-count-badge
                className={cn(
                  "absolute -top-2.5 left-2.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full [corner-shape:round] px-1 text-[10px] font-semibold leading-4 tabular-nums",
                  COUNT_CIRCLE_FILL,
                )}
              >
                {trashCount > 99 ? "99+" : trashCount}
              </span>
            </span>
          </button>
        </TrashIconContextMenu>
      )}
    </div>
  );
}
