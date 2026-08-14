import { ChevronDown, Settings, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { TrashIconContextMenu } from "@/components/TrashIconContextMenu";
import { saveConfig, defaultConfig, loadConfig, getEasyAuthUrl, isDirectMode } from "@/gateway/settings";
import { createEasyAuthApi } from "@/gateway/easyAuthApi";
import { clearAllDeviceTokens } from "@/gateway/device-identity";
import type { GatewayClient } from "@/gateway/client";
import type { SiteSettings } from "@/contexts/SiteSettingsContext";
import { AccountMenuContent } from "./AccountMenuContent";
/**
 * The footer of the main sidebar: avatar, display name, Trash, and the account
 * menu that owns Admin, Help and Log out.
 *
 * `mt-auto` is what pins it to the bottom, so it stays put when the chat list
 * above it is short.
 */
export interface SidebarUserCardProps {
  collapsed: boolean;
  drawer: boolean;
  /** Rendered avatar: an <img> when one resolves, otherwise the initials. */
  userAvatar: ReactNode;
  siteSettings: SiteSettings;
  trashCount: number;
  gateway: GatewayClient;
  setEmptyTrashOpen: (open: boolean) => void;
  setCollapsed: (collapsed: boolean) => void;
  previewActive: boolean;
  requestHide: () => void;
  /** Reveals the sidebar first when it is collapsed, then routes. */
  navigateAfterSidebarReveal: (to: string) => void;
  onNavigate?: () => void;
}

export function SidebarUserCard({
  collapsed,
  drawer,
  userAvatar,
  siteSettings,
  trashCount,
  gateway,
  setEmptyTrashOpen,
  setCollapsed,
  previewActive,
  requestHide,
  navigateAfterSidebarReveal,
  onNavigate,
}: SidebarUserCardProps): ReactNode {
  const navigate = useNavigate();
  return (
      <div className={`mt-auto shrink-0 border-t border-sidebar-border ${collapsed ? "py-3 px-2" : "py-3 px-3"}`}>
        <div className={`flex items-center gap-2 ${collapsed ? "flex-col" : ""}`}>
          {/*
           * Avatar precedence:
           *   1. uploadedAvatarSrc -- hosted /__branding__/user-avatar.png
           *      (or the optimistic just-cropped dataURL)
           *   2. derivedAvatarUrl -- Gravatar from userName if email-shaped
           *   3. initials in a navy circle -- text fallback
           * Brand logos do NOT show here -- this card is the person,
           * not the company.
           */}
          {drawer ? (
            <div
              aria-hidden="true"
              className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full bg-sidebar-primary text-sidebar-primary-foreground"
            >
              {userAvatar}
            </div>
          ) : (
            <button
              onClick={previewActive ? requestHide : () => setCollapsed(!collapsed)}
              className={`shrink-0 rounded-full bg-sidebar-primary text-sidebar-primary-foreground flex items-center justify-center overflow-hidden cursor-pointer transition-colors hover:bg-sidebar-primary/90 ${collapsed ? "w-9 h-9" : "w-10 h-10"}`}
              title={previewActive ? "Hide sidebar" : collapsed ? "Expand sidebar" : "Collapse sidebar"}
            >
              {userAvatar}
            </button>
          )}
          {!collapsed && (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className={`min-w-0 flex-1 text-left rounded-md hover:bg-sidebar-accent/60 transition-colors px-1.5 py-1 -mx-1.5 -my-1 flex items-center gap-1.5 ${drawer ? "min-h-11" : ""}`}
                    title="Account menu"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-sm text-sidebar-foreground truncate leading-tight tracking-tight">{siteSettings.userName}</div>
                      {siteSettings.userRole && (
                        <div className="text-[11px] text-muted-foreground truncate leading-tight mt-0.5">{siteSettings.userRole}</div>
                      )}
                    </div>
                    <ChevronDown className="w-3.5 h-3.5 text-muted-foreground shrink-0" strokeWidth={2} />
                  </button>
                </DropdownMenuTrigger>
                <AccountMenuContent
                  side="top"
                  align="start"
                  onSettings={() => {
                    if (drawer) navigateAfterSidebarReveal("/admin");
                    else navigate("/admin");
                  }}
                  onHelp={onNavigate}
                  onLogout={async () => {
                    if (!isDirectMode()) {
                      try {
                        const config = loadConfig();
                        const api = createEasyAuthApi(getEasyAuthUrl(), () => config.sidecarToken);
                        await api.logout();
                      } catch { /* best-effort */ }
                    }
                    saveConfig({ ...defaultConfig });
                    clearAllDeviceTokens();
                    gateway.disconnect();
                    onNavigate?.();
                  }}
                />

              </DropdownMenu>
              {trashCount > 0 && (
                <TrashIconContextMenu onEmpty={() => setEmptyTrashOpen(true)}>
                  <button
                    onClick={() => navigateAfterSidebarReveal("/trash")}
                    className={`relative shrink-0 rounded-lg flex items-center justify-center transition-colors ${drawer ? "h-11 w-11" : "h-9 w-9"} ${location.pathname === "/trash" ? "bg-sidebar-accent text-sidebar-foreground" : "text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent"}`}
                    title={`Trash (${trashCount})`}
                    aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
                  >
                    <Trash2 className="w-4 h-4" strokeWidth={2} />
                    <span className="absolute -right-1 -top-1 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground tabular-nums">
                      {trashCount > 99 ? "99+" : trashCount}
                    </span>
                  </button>
                </TrashIconContextMenu>
              )}
              <button
                onClick={() => navigateAfterSidebarReveal("/admin")}
                className={`shrink-0 rounded-lg items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors ${drawer ? "flex h-11 w-11" : "hidden h-8 w-8 md:flex"}`}
                title="Admin"
                aria-label="Admin"
              >
                <Settings className="w-4 h-4" strokeWidth={2} />
              </button>
            </>
          )}
          {collapsed && (
            <>
            {trashCount > 0 && (
              <TrashIconContextMenu collapsed onEmpty={() => setEmptyTrashOpen(true)}>
                <button
                  onClick={() => navigateAfterSidebarReveal("/trash")}
                  className={`relative shrink-0 w-9 h-9 rounded-md flex items-center justify-center transition-colors ${location.pathname === "/trash" ? "bg-sidebar-accent text-sidebar-foreground" : "text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent"}`}
                  title={`Trash (${trashCount})`}
                  aria-label={`Trash, ${trashCount} ${trashCount === 1 ? "chat" : "chats"}`}
                >
                  <Trash2 className="w-4 h-4" strokeWidth={2} />
                  <span className="absolute -right-1 -top-1 inline-flex min-w-[18px] h-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground tabular-nums">
                    {trashCount > 99 ? "99+" : trashCount}
                  </span>
                </button>
              </TrashIconContextMenu>
            )}
            <button
              onClick={() => navigateAfterSidebarReveal("/admin")}
              className="shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
              title="Admin"
            >
              <Settings className="w-4 h-4" strokeWidth={2} />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className="shrink-0 w-7 h-6 rounded-md flex items-center justify-center text-muted-foreground hover:text-sidebar-foreground hover:bg-sidebar-accent transition-colors"
                  title="Account menu"
                >
                  <ChevronDown className="w-4 h-4" strokeWidth={2} />
                </button>
              </DropdownMenuTrigger>
              <AccountMenuContent
                side="right"
                align="start"
                onSettings={() => navigate("/admin")}
                onHelp={onNavigate}
                onLogout={async () => {
                  if (!isDirectMode()) {
                    try {
                      const config = loadConfig();
                      const api = createEasyAuthApi(getEasyAuthUrl(), () => config.sidecarToken);
                      await api.logout();
                    } catch { /* best-effort */ }
                  }
                  saveConfig({ ...defaultConfig });
                  clearAllDeviceTokens();
                  gateway.disconnect();
                  onNavigate?.();
                }}
              />
            </DropdownMenu>
            </>
          )}
        </div>
      </div>
  );
}
