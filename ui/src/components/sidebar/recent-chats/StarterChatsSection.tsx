import { useContext, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Loader2, MessageSquare, X } from "lucide-react";
import { toast } from "sonner";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { useReadiness } from "@/components/setup/OnboardingGate";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { COARSE_ROW } from "@/components/sidebar/drawer-rows";
import { useGatewayStatus } from "@/gateway/hooks";
import { GatewayContext } from "@/gateway/store";
import { useStartChat } from "@/hooks/useStartChat";
import { cn } from "@/lib/utils";
import { SIDEBAR_GROUP_HEADER, SIDEBAR_GROUP_HEADING } from "./list-classes";
import type { StarterChatItem } from "./starter-chats";
import { beginStarterChatLaunch, endStarterChatLaunch, usePendingStarterChats } from "./useStarterChats";

export interface StarterChatsSectionProps {
  items: readonly StarterChatItem[];
  projectId?: string;
  projectScopeReady: boolean;
  onDismiss: () => void;
  onNavigate?: () => void;
  oneLine?: boolean;
}

/** "Things to try" section mounted below day groups in the chat list for new installs. */
export function StarterChatsSection({ items, projectId, projectScopeReady, onDismiss, onNavigate, oneLine = false }: StarterChatsSectionProps) {
  const gateway = useContext(GatewayContext);
  const navigate = useNavigate();
  const startChat = useStartChat();
  const { status: gatewayStatus } = useGatewayStatus();
  const readiness = useReadiness();
  const pendingIds = usePendingStarterChats();
  const [launchingId, setLaunchingId] = useState<string | null>(null);
  const launchingRef = useRef<string | null>(null);

  if (items.length === 0) return null;

  const handleStart = async (item: StarterChatItem) => {
    if (launchingRef.current !== null || pendingIds.has(item.id) || !projectScopeReady) return;
    if (gatewayStatus !== "connected") {
      toast.error("Not connected to Arc yet. Try again in a moment.");
      return;
    }
    if (readiness.hasModels === false) {
      toast.error("Connect an AI account first to try this.", {
        action: { label: "Accounts", onClick: () => { navigate("/admin/accounts"); onNavigate?.(); } },
      });
      return;
    }
    const launchSeq = beginStarterChatLaunch(gateway, item.id);
    if (launchSeq === null) return;
    launchingRef.current = item.id;
    setLaunchingId(item.id);
    try {
      await startChat({
        prompt: item.title, agentId: "main", projectId,
        ...(item.skills?.length ? { skills: [...item.skills] } : {}),
        starterId: item.id, picture: item.iconRef,
      });
      onNavigate?.();
    } catch (error) {
      endStarterChatLaunch(gateway, item.id, launchSeq);
      toast.error(error instanceof Error && error.message ? error.message : "Could not start that chat.");
    } finally {
      launchingRef.current = null;
      setLaunchingId(null);
    }
  };

  const launching = launchingId !== null;
  const rowClass = oneLine
    ? `flex min-h-[32px] ${COARSE_ROW} w-full items-center gap-1.5 rounded-[9px] px-[9px] py-1 text-left text-sm font-normal text-sidebar-foreground transition-colors hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`
    : "flex h-14 w-full items-center gap-2.5 rounded-[9px] px-[9px] py-px bg-clip-content text-left text-sm font-normal text-sidebar-foreground transition-colors hover:bg-sidebar-accent hover:[--entry-tile:var(--sidebar-background)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <section aria-label="Things to try" data-sidebar-starter-chats>
      <div className={SIDEBAR_GROUP_HEADER}>
        <span className={SIDEBAR_GROUP_HEADING}>Things to try</span>
        <div className="flex-1" aria-hidden="true" />
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Hide starter suggestions"
          title="Hide starter suggestions"
          className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ShellTouchReach className="-inset-3" />
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div>
        {items.map((item) => {
          const isPending = pendingIds.has(item.id);
          const isStarting = launchingId === item.id || isPending;
          return (
            <button
              key={item.id}
              type="button"
              data-sidebar-starter-row={item.id}
              disabled={launching || isPending || !projectScopeReady}
              aria-busy={isStarting || undefined}
              onClick={() => void handleStart(item)}
              title={item.title}
              className={cn(rowClass, (launching || isPending) && "cursor-wait text-muted-foreground")}
            >
              {oneLine ? (
                <span data-sidebar-starter-title className="min-w-0 flex-1 truncate">{item.title}</span>
              ) : (
                <>
                  <EntryPicture source={{ kind: "icon-ref", value: item.iconRef }} name={item.title} seed={item.id} fallbackIcon={MessageSquare} size={40} shape="round" iconTone="muted" />
                  <span className="min-w-0 flex-1">
                    <span data-sidebar-starter-title className="block truncate leading-5">{item.title}</span>
                    <span data-sidebar-starter-subtitle className="block truncate text-[13px] font-normal leading-5 text-muted-foreground">{item.subtitle}</span>
                  </span>
                </>
              )}
              {isStarting ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" /> : null}
            </button>
          );
        })}
      </div>
    </section>
  );
}
