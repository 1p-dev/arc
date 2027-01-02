import { ChevronRight, Settings, Trash2 } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { useLocation } from "react-router-dom";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import { COUNT_CIRCLE_FILL } from "@/lib/count-circle-tone";
import { cn } from "@/lib/utils";

export interface SidebarUserCardProps {
  drawer: boolean;
  userAvatar: ReactNode;
  operatorName: string;
  operatorDescription?: string;
  trashCount: number;
  activePanel: "settings" | "account" | null;
  accountTriggerRef: Ref<HTMLButtonElement>;
  settingsTriggerRef: Ref<HTMLButtonElement>;
  onOpenAccount: () => void;
  onOpenSettings: () => void;
  setEmptyTrashOpen: (open: boolean) => void;
  navigateAfterSidebarReveal: (to: string) => void;
}

/**
 * The bottom of Compact Sidebar: his card (opens his own panel), the Settings cog (18px, opens Settings), and Trash
 * beside it (18px) while it holds something.
 */
export function SidebarUserCard({
  drawer,
  userAvatar,
  operatorName,
  operatorDescription,
  trashCount,
  activePanel,
  accountTriggerRef,
  settingsTriggerRef,
  onOpenAccount,
  onOpenSettings,
  setEmptyTrashOpen,
  navigateAfterSidebarReveal,
}: SidebarUserCardProps): ReactNode {
  const onTrash = useLocation().pathname === "/trash";
  const iconBtn = drawer ? "min-h-11 w-11" : "min-h-8 w-9";
  return (
    <div data-sidebar-user-row className="mt-auto flex shrink-0 items-center gap-1 px-2 pb-2.5 pt-1.5">
      <button
        ref={accountTriggerRef}
        type="button"
        data-sidebar-touch-target
        data-sidebar-panel-trigger=""
        aria-haspopup="dialog"
        aria-expanded={activePanel === "account"}
        onClick={onOpenAccount}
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
      <button
        ref={settingsTriggerRef}
        type="button"
        data-sidebar-touch-target
        data-sidebar-panel-trigger=""
        data-compact-sidebar-settings=""
        aria-label="Settings"
        title="Settings"
        aria-haspopup="dialog"
        aria-expanded={activePanel === "settings"}
        onClick={onOpenSettings}
        className={cn(
          "relative flex shrink-0 items-center justify-center rounded-[10px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
          iconBtn,
          activePanel === "settings"
            ? "bg-sidebar-accent text-sidebar-foreground"
            : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
        )}
      >
        <Settings className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
      </button>
      {trashCount > 0 && (
        <TrashIconContextMenu className="self-stretch" onEmpty={() => setEmptyTrashOpen(true)}>
          <button
            type="button"
            data-sidebar-touch-target
            onClick={() => navigateAfterSidebarReveal("/trash")}
            aria-current={onTrash ? "page" : undefined}
            className={cn(
              "relative flex shrink-0 items-center justify-center rounded-[10px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring",
              iconBtn,
              onTrash
                ? "bg-sidebar-accent text-sidebar-foreground"
                : "text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground",
            )}
            title={`Trash (${trashCount})`}
            aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
          >
            <span className="relative flex">
              <Trash2 className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden="true" />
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
