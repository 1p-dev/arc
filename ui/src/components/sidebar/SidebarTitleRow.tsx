import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { useLocation } from "react-router-dom";
import { ProjectSelector } from "@/components/ProjectSelector";
import { searchLauncherTarget, shellSearchShortcutLabel } from "@/components/shell/useShellSearch";
import { usePresentation } from "@/contexts/PresentationContext";
import { useProject } from "@/contexts/ProjectContext";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { DEFAULT_SITE_NAME } from "@/lib/default-site-name";
import { cn } from "@/lib/utils";

export interface SidebarTitleRowProps {
  drawer: boolean;
  /** Compact Sidebar (no rail): desktop clears the top-left toggle icon, and drawer keeps the search button. */
  compact?: boolean;
  /** The desktop column's project picker opened in place, or closed. */
  onProjectPickerOpenChange: (open: boolean) => void;
  navigateAfterSidebarReveal?: (to: string) => void;
  /** The control at the row's right end. */
  children?: ReactNode;
}

/**
 * The list's title row: the project selector, or the site's name where Projects is off. With the app rail the
 * sidebar icon stands on the rail; in Compact Sidebar it stands over the title row's left end, so the row starts
 * 46px in on desktop, and the phone drawer keeps the search button clear of the close button at its right.
 */
export function SidebarTitleRow({ drawer, compact = false, onProjectPickerOpenChange, navigateAfterSidebarReveal, children }: SidebarTitleRowProps) {
  const location = useLocation();
  const desktopWindow = Boolean(usePresentation().desktop);
  const { enabled: projectsEnabled } = useProject();
  // The wordmark is the tenant's site name, the one the tab title shows
  // (ruling 20: text only, no mark).
  const { settings: siteSettings } = useSiteSettings();
  const siteName = siteSettings.siteName.trim() || DEFAULT_SITE_NAME;
  const drawerSearch = drawer && compact && navigateAfterSidebarReveal ? (
    <button
      type="button"
      data-sidebar-touch-target
      onClick={() => navigateAfterSidebarReveal(searchLauncherTarget(location.pathname))}
      aria-label="Search"
      title={`Search (${shellSearchShortcutLabel()})`}
      className="flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[8px] text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring"
    >
      <Search className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
    </button>
  ) : null;
  const titleRowFrame = (content: ReactNode) => (
    <div
      data-sidebar-title-row
      data-sidekick-drag={desktopWindow && !drawer ? "" : undefined}
      className={cn(
        // Its own fill: without it all the text of the list goes grey on Windows while the list floats over a page.
        "flex h-12 shrink-0 items-center gap-0.5 bg-sidebar",
        drawer ? "pl-3.5 pr-14" : compact ? "pl-[46px] pr-2" : "px-2",
      )}
    >
      {content}
      {drawerSearch}
      {children}
    </div>
  );
  // The project row's avatar opens the Dashboard and its name opens the
  // picker, which opens below the title row (B13, B75).
  return projectsEnabled ? (
    <ProjectSelector onInlineOpenChange={onProjectPickerOpenChange} wrapRow={titleRowFrame} />
  ) : (
    titleRowFrame(
      <span className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-[-0.01em] text-sidebar-foreground">
        {siteName}
      </span>,
    )
  );
}
