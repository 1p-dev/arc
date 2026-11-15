import { useMemo, useState, useEffect, useLayoutEffect, useRef, useCallback, Suspense } from "react";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import ModelNewsModal from "@/components/ModelNewsModal";
import { useAgentList } from "@/monitors/hooks";
import { useJobHealthCheck, useJobsApi, useHeaderStats, type SearchIndexerStatus } from "@/gateway/jobsApi";
import { CONNECTIONS_PAGE_LABEL } from "@/components/connections/tabs";
import { MOBILE_ASSIST_TABS_HEIGHT_PX, useMobileAssistTabsVisible } from "@/site-assist/SiteAssistMobileTabs";
import { usePageSubtitle } from "@/contexts/PageSubtitleContext";
import { useSiteAssist } from "@/site-assist/SiteAssistContext";
import { SiteAssistSidebarFloat } from "@/site-assist/SiteAssistSidebarFloat";
import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";
import { useAnyVoiceSessionActive } from "@/contexts/VoiceSessionContext";
import { NewStickerCorner, STICKER_CORNER_ENABLED } from "./notes/NewStickerCorner";
import { PluginBanner } from "./setup/PluginBanner";
import { PressureBanner } from "./system-resources/PressureBanner";
import { SafeModeBanner } from "./system-resources/SafeModeBanner";
import Sidebar from "./sidebar/Sidebar";
import { SidebarToggle } from "./sidebar/SidebarToggle";
import AdminSidebar from "./sidebar/AdminSidebar";
import { isAdminPath } from "@/lib/admin-routes";
import { SidebarCollapseProvider } from "@/contexts/SidebarCollapseContext";
import { ADMIN_SIDEBAR_RAIL_WIDTH, useAdminSidebar } from "@/contexts/AdminSidebarContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePresentation } from "@/contexts/PresentationContext";
import { useMobilePreviewActive } from "@/lib/mobile-preview-store";
import { usePanelsOpen } from "@/lib/panels-open-store";
import { chatShowsTabsAtFirstPaint } from "@/lib/chat-panels-memory";
import { useKeyboardOpen } from "@/hooks/use-keyboard-open";
import { useHaptic } from "@/hooks/use-haptic";
import BottomTabBar, { BOTTOM_TAB_BAR_HEIGHT_PX } from "./mobile/BottomTabBar";
import CompactLayout from "./CompactLayout";
import MobileSidebarDrawer from "./mobile/MobileSidebarDrawer";
import { StatusBarFill } from "./mobile/StatusBarFill";
import { ChatAgentFilter } from "./search/ChatAgentFilter";
import { ShellSearch } from "./shell/ShellSearch";
import { useShellSearch } from "./shell/useShellSearch";
import { ShellCorner } from "./shell/ShellCorner";
import { MAIN_CONTENT_ID, SkipToContent } from "./shell/SkipToContent";
import { isFullCornerRoute } from "./shell/useShellCorner";
import { SHELL_PHONE_ROW_CLEAR_PX, SHELL_PHONE_ROW_PX, usePhoneShellRow } from "./shell/usePhoneShellRow";
import { PhoneLaneSlotContext } from "./shell/phone-lane";
import { ResponsiveTab } from "./ui/responsive-tab-header";
import { useProject } from "@/contexts/ProjectContext";
import { finishSidebarNavigation } from "@/lib/sidebar-navigation";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { adminSections } from "@/components/nav/admin-sections";



const pageInfo: Record<string, { title: string; subtitle?: string }> = {
  "/": { title: "Search Chats" },
  "/activity": { title: "Messages", subtitle: "Operator inbox and history" },
  "/admin/usage": { title: "Usage" },
  "/admin/usage/calls": { title: "API calls", subtitle: "Individual calls through the LLM endpoints" },
  "/admin": { title: "Admin", subtitle: "Installation configuration and supervision" },
  "/admin/branding": { title: "Branding", subtitle: "How this installation looks to everyone" },
  "/admin/user": { title: "User", subtitle: "Your contact card and theme" },
  "/admin/gateway": { title: "Runtime", subtitle: "Connection, versions, restart and caches" },
  "/admin/background-tasks": { title: "Background Tasks", subtitle: "Scheduled maintenance, with Pause, Resume and Run now" },
  "/admin/accounts": { title: "Accounts", subtitle: "Your accounts with AI providers" },
  "/admin/models": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/effort": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/routing": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/simulate": { title: "Agent Models", subtitle: "Model chain, effort and routing rules" },
  "/admin/models/web-search": { title: "Agent Models", subtitle: "The model agents search the web with" },
  "/admin/images": { title: "Image Models", subtitle: "The model that creates new images" },
  "/admin/images/vision": { title: "Image Models", subtitle: "The model that describes images agents are sent" },
  "/admin/embedding-models": { title: "Embedding Models", subtitle: "The default model for anything that embeds text" },
  "/admin/voice": { title: "Voice Models", subtitle: "The voices your agents answer with" },
  "/admin/voice/transcription": { title: "Voice Models", subtitle: "The models that turn voice notes into text" },
  "/admin/voice/calls": { title: "Voice Models", subtitle: "The providers a live call starts on" },
  "/admin/voice/health": { title: "Voice Models", subtitle: "Voice health and each agent's voice" },
  "/admin/decision-models": { title: "Decision Models", subtitle: "The model the decide tool answers with" },
  "/admin/search": { title: "Chat Index", subtitle: "Your chat list and what your agents can search" },
  "/admin/development-testing": { title: "Development Testing", subtitle: "Internal test surfaces" },
  "/admin/devices": { title: "Devices", subtitle: "Paired devices and access" },
  "/admin/agent-sharing": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Shares, public links, invites and pairings" },
  "/admin/agent-sharing/shared-with-you": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Shares, public links, invites and pairings" },
  "/admin/agent-sharing/requests": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Shares, public links, invites and pairings" },
  "/admin/agent-sharing/pairing": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Shares, public links, invites and pairings" },
  "/admin/agent-sharing/people": { title: CONNECTIONS_PAGE_LABEL, subtitle: "Shares, public links, invites and pairings" },
  "/admin/voice-harness": { title: "Voice Harness", subtitle: "Voice bot test harness" },
  "/trash": { title: "Trash", subtitle: "Deleted chats" },
  "/search": { title: "Search" }, // overridden by dynamic scope title below
  "/workspaces": { title: "Workspaces", subtitle: "Manage workspaces and cloud storage" },
  "/cron": { title: "Scheduled Jobs", subtitle: "Scheduled tasks and automations" },
  "/jobs": { title: "Jobs", subtitle: "Search and manage jobs" },
  "/manage/flows": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/library": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/runs": { title: "Flows", subtitle: "Flow management" },
  "/manage/flows/providers": { title: "Flows", subtitle: "Flow management" },
  "/admin/alerts": { title: "Alerts", subtitle: "Reply channels and routing" },
  "/manage/contacts": { title: "Contacts", subtitle: "Lists, contacts, and how to reach them" },
  "/manage/teams": { title: "Teams", subtitle: "Groups of agents, each with a role" },
  "/manage/active-agents/by-project": { title: "Active Agents", subtitle: "Live conversations by project" },
  "/admin/webhooks": { title: "Webhooks", subtitle: "Inbound HTTP endpoints across one-shot, flow triggers, and consumers" },
  "/admin/endpoints": { title: "LLM Endpoints", subtitle: "OpenAI- and Anthropic-compatible raw model streams, not Player One agents or sandboxed sessions" },
  "/admin/api-keys": { title: "API keys", subtitle: "Keys external apps authenticate with" },
  "/admin/api-keys/mcp": { title: "API keys", subtitle: "Keys external apps authenticate with" },
  "/admin/mcp": { title: "MCP", subtitle: "Coding harnesses and signed connections" },
  "/admin/mcp/harnesses": { title: "MCP", subtitle: "Coding harnesses and signed connections" },
  "/admin/mcp/watch": { title: "MCP", subtitle: "Coding harnesses and signed connections" },
  "/admin/mcp/permissions": { title: "MCP", subtitle: "Coding harnesses and signed connections" },
  "/admin/mcp/signed-connections": { title: "MCP", subtitle: "Coding harnesses and signed connections" },
  "/admin/channels": { title: "Messaging", subtitle: "Connected platforms and accounts" },
  "/admin/phone-lines": { title: "Phone lines", subtitle: "Telephone lines and the calls they carried" },
  "/admin/observe": { title: "Observe", subtitle: "Trace viewer over captured LLM calls" },
  "/admin/resources": { title: "Resources", subtitle: "CPU, memory, and runtime resource usage" },
  "/admin/fold": { title: "Fold Community", subtitle: "The open-source Fold: indexing and token usage" },
  "/admin/chat-meaning": { title: "Search chats by meaning", subtitle: "Embedding chat titles and summaries so agents find chats by meaning" },
  "/admin/engram": { title: "Engram", subtitle: "Memory sleep queue, safety, and scheduling" },
  "/admin/engram/history": { title: "Engram", subtitle: "Memory sleep run history" },
  "/admin/engram/settings": { title: "Engram", subtitle: "Memory sleep safeguards and scheduling" },
  "/admin/vault": { title: "Vault", subtitle: "Encrypted credentials and secure notes" },
  "/admin/vault/items": { title: "Vault", subtitle: "Encrypted credentials and secure notes" },
  "/admin/vault/requests": { title: "Vault", subtitle: "Access requests" },
  "/admin/vault/activity": { title: "Vault", subtitle: "Sharing history and audit" },
  "/admin/backups": { title: "Backups", subtitle: "Export and restore platform state" },
  "/debug/sessions": { title: "Conversations", subtitle: "Conversation inspector" },
  "/admin/logs": { title: "System Logs", subtitle: "Runtime and plugin logs" },
  // Each Admin section's hub page, named as the Admin tree names the section.
  ...Object.fromEntries(adminSections(ADMIN_NAV).map((section) => [section.to as string, { title: section.label, subtitle: section.summary }])),
};

/**
 * The app shell, or none of it.
 *
 * `?presentation=compact` on a chat route asks for the chat alone -- a native
 * Sidekick window or the extension's side panel brings its own chrome
 * (ui/src/lib/presentation.ts). The choice is made by rendering a different
 * component rather than by gating the shell from inside it, so every hook in
 * AppShellLayout stays unconditional and none of its polling runs in a window
 * that shows no shell.
 */
export default function Layout() {
  const { compact } = usePresentation();
  // The model news sits here, beside every page, so a catalogue revision that
  // arrives while the app is open shows on the next page opened, not only on
  // the home page.
  return (
    <>
      {compact ? <CompactLayout /> : <AppShellLayout />}
      <ModelNewsModal />
    </>
  );
}

function AppShellLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const haptic = useHaptic();
  // Keyed on the history entry, not the path: a chat-to-chat move that lands
  // on the path already shown (the helpers map's own node, a sidebar row for
  // the open chat) still commits a navigation, and the transcript hidden by
  // the pending flag must come back (operator, 2026-09-16: blank page until
  // a reload after navigating from the map).
  useLayoutEffect(() => {
    finishSidebarNavigation();
  }, [location.key]);
  const isMobile = useIsMobile();
  const offlineReadingMode = useOfflineReadingMode();
  // When the mobile chat/preview switcher is showing the Preview full-screen,
  // hide the bottom tab bar and drop its reserved padding so the preview owns
  // the whole viewport. (Set by ChatArtifactWorkspace via an external store -- it
  // lives below this Layout's RightPanelProvider, so it can't share that context.)
  const previewFullscreen = useMobilePreviewActive();
  // Tabs beside the chat: the corner is the bell alone (private-repo/1p/plans/panels/ ruling 9).
  const panelsOpen = usePanelsOpen();
  // A chat this browser last saw with its tabs open floats the sidebar from the first paint, not once the chat is
  // drawn after the agent list (SidebarCollapseProvider's previewExpected). A phone's sidebar is a drawer, never held.
  const previewExpected = useMemo(
    () => !isMobile && chatShowsTabsAtFirstPaint(location.pathname),
    [isMobile, location.pathname],
  );
  const mobilePreviewActive = isMobile && previewFullscreen;
  // Hide the bottom tab bar while the OS keyboard is open on mobile (the host
  // moves the composer up itself; the bar would otherwise float over the
  // keyboard). keyboardOpen is focus-based, so gate it on isMobile -- desktop
  // focuses text fields without a keyboard. The <main> padding (below) also
  // drops its bar reservation and safe-area inset when keyboardOpen, so the
  // composer sits flush on the keyboard with no empty band.
  const keyboardOpen = useKeyboardOpen();
  const voiceSessionActive = useAnyVoiceSessionActive();
  const hideBottomBar =
    offlineReadingMode || mobilePreviewActive || (isMobile && (keyboardOpen || voiceSessionActive));
  const [mobileSidebarRouteKey, setMobileSidebarRouteKey] = useState<string | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement>(null);
  // Tie the drawer to the route where it was opened. Navigation closes it in
  // the same render, including browser history and chat-list shortcuts that
  // call navigate() directly.
  const mobileSidebarOpen = mobileSidebarRouteKey === location.key;
  if (
    mobileSidebarRouteKey !== null
    && (mobileSidebarRouteKey !== location.key || !isMobile || offlineReadingMode)
  ) {
    setMobileSidebarRouteKey(null);
  }
  const setMobileSidebarOpen = useCallback((open: boolean) => {
    setMobileSidebarRouteKey(open ? location.key : null);
  }, [location.key]);
  // The phone's sidebar icon opens the drawer with the tap the bar's Menu
  // button gave (private-repo/1p/plans/ui-shell/, B1 as overturned).
  const openMobileSidebar = useCallback(() => {
    haptic("light");
    setMobileSidebarOpen(true);
  }, [haptic, setMobileSidebarOpen]);
  // The phone's floating row (the sidebar icon and the corner) and the lane
  // the page column starts below (usePhoneShellRow).
  const phoneShellRow = usePhoneShellRow();
  // The lane's middle, where an open chat's controls stand (B48).
  const [phoneLaneSlot, setPhoneLaneSlot] = useState<HTMLDivElement | null>(null);

  const agents = useAgentList();
  const {
    enabled: projectsEnabled,
    ready: projectScopeReady,
    allProjects,
  } = useProject();
  const searchAllProjects = !projectsEnabled || allProjects;
  useJobHealthCheck();
  const jobsApi = useJobsApi();
  const agentIds = useMemo(() => agents.map((a) => a.id), [agents]);
  const { stats } = useHeaderStats(agentIds);
  const usageSubtitle = usePageSubtitle("/admin/usage");
  const routeSubtitle = usePageSubtitle(location.pathname);
  const vaultItemSubtitle = usePageSubtitle(location.pathname.replace(/\/(requests|activity)$/, ""));

  const [indexedCount, setIndexedCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    jobsApi.getSearchIndexerStatus().then((status: SearchIndexerStatus) => {
      if (!cancelled && status.ok && status.documents) {
        setIndexedCount(status.documents.total);
      }
    });
    return () => { cancelled = true; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const startSubtitle = indexedCount !== null
    ? `${indexedCount.toLocaleString()} indexed item${indexedCount !== 1 ? "s" : ""}`
    : undefined;

  const dynamicInfo: Record<string, { title: string; subtitle?: string }> = {
    "/": { title: "Search Chats", subtitle: startSubtitle },
    "/agents": { title: "Agents", subtitle: `${agents.length} agent${agents.length !== 1 ? "s" : ""} configured` },
    "/admin/skills": { title: "Skills" },
    "/admin/usage": { title: "Usage", subtitle: usageSubtitle },
  };

  // The strip under an installed phone app's status bar and the theme colour
  // (private-repo/1p/plans/ui-shell/, Phase 3b): the page background, so the status bar and
  // the page read as one surface now that there is no bar between them.
  // StatusBarFill resolves it per theme, and paints the strip dark where iOS's
  // white clock would not read on it. No tenant colour reaches it, nor
  // `--brand-icon`: Branding's colours went on 2026-10-13 (B66), so both keep
  // the theme tokens index.css defines.
  const statusBarColour = "hsl(var(--background))";

  const searchScopeTitles: Record<string, string> = {
    agents: "Search Agents",
    jobs: "Search Jobs",
    tasks: "Search Tasks",
    sessions: "Search Chats",
    files: "Search Files",
  };
  const searchScope = new URLSearchParams(location.search).get("scope") ?? "";
  const searchTitle = searchScopeTitles[searchScope] ?? "Search";

  const info = location.pathname.startsWith("/agents/")
    ? { title: "Agent Detail" }
    : location.pathname.startsWith("/jobs/")
    ? { title: "Job Detail", subtitle: routeSubtitle }
    : location.pathname.startsWith("/workspaces/")
    ? { title: "Workspace", subtitle: routeSubtitle }
    : location.pathname.startsWith("/manage/teams/")
    ? { title: "Team" }
    : location.pathname.startsWith("/chat/")
    ? { title: "Chat" }
    : location.pathname === "/search"
    ? { title: searchTitle }
    : location.pathname.startsWith("/cron/")
    ? { title: "Scheduled Jobs", subtitle: "Run history" }
    : location.pathname.startsWith("/manage/active-agents/by-project/")
    ? pageInfo["/manage/active-agents/by-project"]
    : location.pathname.startsWith("/admin/vault/") &&
        !["/admin/vault/items", "/admin/vault/requests", "/admin/vault/activity"].includes(location.pathname)
    ? { title: "Vault item", subtitle: vaultItemSubtitle ?? "Metadata and access grants" }
    : dynamicInfo[location.pathname] ?? pageInfo[location.pathname] ?? { title: "Page" };

  // The /search scope strip below.
  const isOnSearch = location.pathname === "/search";
  // Admin replaces the whole sidebar. The two menus are mutually exclusive, so
  // there is never a chat list and an Admin menu on screen together.
  
  const isAdminSurface = isAdminPath(location.pathname);
  // Tracks the operator's dragged width live, and narrows to the icon rail when
  // the menu is collapsed so the page reclaims the column.
  const { width: adminSidebarWidth, collapsed: adminSidebarCollapsed } = useAdminSidebar();
  const adminRailOffsetPx = isAdminSurface && !isMobile && !offlineReadingMode
    ? (adminSidebarCollapsed ? ADMIN_SIDEBAR_RAIL_WIDTH : adminSidebarWidth)
    : 0;
  const path = location.pathname;

  // The shell's search model (private-repo/1p/plans/ui-shell/, Phase 1): the floating pill
  // in the page column renders it. The hook owns the query sync, the
  // clear-on-leave rule, the placeholder chain and Ctrl K.
  const shellSearch = useShellSearch();
  const mobileAssistTabsVisible = useMobileAssistTabsVisible();

  // Site-assist panel offsets: push shifts the whole shell, squeeze narrows
  // only <main>. Both are 0 when the panel is closed or overlaying. While the
  // operator drags the panel's resize handle the margin transition is
  // suspended so the page tracks the handle 1:1.
  const {
    shellOffsetPx: assistShellOffsetPx,
    mainOffsetPx: assistMainOffsetPx,
  } = useSiteAssist();
  // No transition on the assist column. Animating the shell's margin moved the
  // whole app away from a panel fixed to the right edge, which read as the
  // panel sliding out -- and it played while the panel was still empty. The
  // panel goes up in place; only its contents are deferred, by Thread.
  const assistTransitionCls = "";

  return (
    <SidebarCollapseProvider previewExpected={previewExpected}>
    <SiteAssistSidebarFloat />
    <PhoneLaneSlotContext.Provider value={phoneShellRow ? phoneLaneSlot : null}>
    <div
      className={`flex flex-col bg-background overflow-clip${assistTransitionCls}`}
      style={{
        // --app-shell-top is the status-bar inset in the installed app, where
        // #root holds that padding (index.css, #873), and 0 elsewhere.
        height: "calc(100dvh - var(--debug-panel-h, 0px) - var(--app-shell-top, 0px))",
        marginTop: "var(--debug-panel-h, 0px)",
        // Site-assist push: the whole shell shifts left so the panel gets a
        // full-height column.
        marginRight: assistShellOffsetPx ? `${assistShellOffsetPx}px` : undefined,
        // Admin's menu is fixed and full-height, so the shell starts to the
        // right of it. Desktop only -- on a phone the menu is the
        // drawer, which overlays instead.
        paddingLeft: adminRailOffsetPx ? `${adminRailOffsetPx}px` : undefined,
        // CSS var consumed by floating UI (ChatWidget FAB, scroll-to-bottom,
        // etc.) so they lift above the bottom-tab nav on mobile and sit
        // flush with the page edge on desktop.
        ["--mobile-fab-bottom" as string]:
          isMobile && !offlineReadingMode
            ? `${BOTTOM_TAB_BAR_HEIGHT_PX + 16}px`
            : "1.5rem",
      }}
    >
      {/* The first stop in the tab order, ahead of the sidebar's chat list:
       * it takes focus to the page (the composer's field on a chat page). */}
      <SkipToContent />
      {/* Safe-mode warning sits at the top of the shell: it gates background
       * work platform-wide, so it outranks branding and must be the first
       * thing an operator sees on any page. */}
      <SafeModeBanner />
      {!isMobile && !offlineReadingMode && isAdminSurface ? <AdminSidebar /> : null}
      {/* There is no top bar at any width (private-repo/1p/plans/ui-shell/, rulings 1 and
       * 19, B1 as overturned): its jobs live in the sidebar (the drawer on a
       * phone), the floating corner and pill in the page column below, and
       * the pages' own header rows. The strip under an installed phone app's
       * status bar and the theme colour follow the page background (#873). */}
      <StatusBarFill background="none" color={statusBarColour} />
        {/* The shell row: sidebar (left) + main content (right). The row is
            the box the hidden sidebar slides out of and the one icon floats
            over (private-repo/1p/plans/ui-shell/ rulings 14 and 19): both are positioned
            against it, and the overflow clip keeps the hidden aside off the
            page. On a phone the same icon stands at the same spot and opens
            the same sidebar as the drawer (B1 as overturned, B13); it is the
            drawer's trigger, so focus returns to it on close. */}
        {/* overflow-clip, not hidden: a hidden box is still a scroll container, so focus or scrollIntoView could slide
            the sidebar and page sideways (the half-visible sidebar of 2026-10-12); clip cannot scroll. */}
        <div className="relative flex flex-1 min-h-0 overflow-clip">
          {!isMobile && !offlineReadingMode && !isAdminSurface ? <Sidebar /> : null}
          {phoneShellRow ? (
            <div data-sidebar-toggle-holder className="absolute left-3 top-2.5 z-50">
              <SidebarToggle
                ref={mobileMenuButtonRef}
                drawer={{ open: mobileSidebarOpen, onOpen: openMobileSidebar }}
              />
            </div>
          ) : null}
          {/* The lane's middle (B48, shell/phone-lane): an open chat's own
              controls stand here, clear of the icon, on the same 10px row, so
              the thread starts right under the lane with no second row for
              them. As wide as what it holds; the corner gives way to it. */}
          {phoneShellRow ? (
            <div
              ref={setPhoneLaneSlot}
              data-shell-phone-lane-slot
              className="pointer-events-none absolute top-2.5 z-50 flex h-8 items-center"
              style={{ left: `${SHELL_PHONE_ROW_CLEAR_PX}px` }}
            />
          ) : null}
          {/* data-shell-page-column: the corner writes --shell-corner-w here
              and the search pill's track reads it (private-repo/1p/plans/ui-shell/, Phase 1).
              On a phone the column starts below the floating row's lane, so
              nothing (the /search scope strip, a page's first row) is ever
              laid out under the sidebar icon or the bell (SHELL_PHONE_ROW_PX).
              The lane is no bar: it wears the pages' own wash (.page-backdrop)
              from the top, so the page reads as running up under the row. */}
          <div
            data-shell-page-column
            className={`flex-1 flex flex-col min-w-0 relative${phoneShellRow ? " page-backdrop" : ""}`}
            style={phoneShellRow ? { paddingTop: `${SHELL_PHONE_ROW_PX}px` } : undefined}
          >
        {isOnSearch && (
          // Tabs are ResponsiveTab, so this strip reads and measures like
          // every other sub-tab strip on the site (Jobs, Agents). The layout
          // stays this page's own: tabs centred, filter pinned right. The
          // shared ResponsiveTabHeader left-aligns its tabs, which is why the
          // strip is assembled here rather than reusing it wholesale. No
          // vertical padding of its own -- ResponsiveTab brings that, and
          // doubling it is what made the bar too tall.
          <div
            role="navigation"
            aria-label="Search scope"
            className="search-scope-strip shrink-0 border-b border-border bg-card z-20 overflow-x-auto scrollbar-none"
          >
            {/* The agent filter used to sit inline after the tabs, so its
                width (which changes with the selected agent's name, and
                whether it's shown at all) shifted the whole centred tab
                group sideways. From the tablet breakpoint up the row is three
                columns, the tabs in the middle and the filter at the right
                end of the outer one, on the same reading measure the results
                below use (max-w-3xl + the same px-6) so its right edge lines
                up with theirs. The side columns share the free space equally,
                so the tabs stay centred whatever the filter is doing while
                there is room; when there is not, the filter keeps its width
                and the tabs give way to the left instead of lying under it.
                The strip clears the bell at the column's top right
                (.search-scope-strip in index.css, B39). Below the tablet
                breakpoint the filter stays inline and the row scrolls
                horizontally instead. */}
            <div className="relative max-w-3xl mx-auto flex items-stretch justify-center px-6 md:grid md:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)] md:gap-x-3">
              <div className="flex items-stretch shrink-0 md:col-start-2 md:row-start-1">
                {(
                  [
                    { key: "", label: "All" },
                    { key: "sessions", label: "Chats" },
                    { key: "jobs", label: "Jobs" },
                    { key: "files", label: "Files" },
                  ] as const
                ).map((s) => {
                  const isActive = searchScope === s.key;
                  return (
                    <ResponsiveTab
                      key={s.key}
                      active={isActive}
                      onClick={() => {
                        const next = new URLSearchParams(location.search);
                        if (s.key) next.set("scope", s.key); else next.delete("scope");
                        navigate(`/search?${next.toString()}`, { replace: true });
                      }}
                    >
                      {s.label}
                    </ResponsiveTab>
                  );
                })}
              </div>
              {projectScopeReady && searchScope === "sessions" && (
                <ChatAgentFilter
                  className="self-center md:col-start-3 md:row-start-1 md:justify-self-end"
                  value={new URLSearchParams(location.search).get("agent") ?? ""}
                  allProjects={searchAllProjects}
                  onChange={(agentId) => {
                    const next = new URLSearchParams(location.search);
                    next.set("agent", agentId);
                    navigate(`/search?${next.toString()}`, { replace: true });
                  }}
                />
              )}
            </div>
          </div>
        )}
        {/* The floating search pill (private-repo/1p/plans/ui-shell/, Phase 1, B6): the
            new-chat page's launcher. A zero-height row of the column, so it
            never changes <main>'s size; the pill hangs off it. Wide screens
            only (lg and up); a phone reaches search from the drawer's title
            row, and /search has its own input in the page at every width.
            Admin has no search box (B5). 10px down, the floating row's top
            inset, as the corner and the chat's controls are (B34). */}
        {isAdminSurface ? null : (
          <div
            data-shell-search-layer
            className="pointer-events-none relative z-30 hidden h-0 shrink-0 lg:block"
          >
            <div className="absolute inset-x-0 top-2.5">
              <ShellSearch model={shellSearch} />
            </div>
          </div>
        )}
        {/* The floating status corner (private-repo/1p/plans/ui-shell/, Phase 1): a
            zero-height layer positioned against the page column's own top,
            not laid out in its flow, so the cluster sits at the column's top
            right (10px down, 12px in, the mock's .float-status) whatever
            renders first in the column: on /search the bell stands at the
            page's top inset over the scope strip, not below it. At every
            width (B1 as overturned; on a phone it shows its round items, the
            bell and the chevron, in the lane at the column's very top, above
            the /search scope strip); never on Admin (B4), gone in offline reading mode,
            and stepping aside on a phone with the sidebar icon while the
            chat's Preview tab is full screen. The top left of the shell row is
            the sidebar's one icon (SidebarToggle: Sidebar mounts it beside its
            aside on the desktop, ruling 19, and the row above on a phone); it
            also brings the sidebar back from a wide preview (B10). */}
        {isAdminSurface || offlineReadingMode || (isMobile && !phoneShellRow) ? null : (
          <div
            data-shell-corner-layer
            className="pointer-events-none absolute inset-x-0 top-0 z-30 h-0"
          >
            {/* 10px down on a chat without tabs, centred in its 52px lane. A
                chat with tabs open has the pages' 43px header band, so there,
                as away from chat where it is the bell alone (B33), it centres
                on that band from md up (B49, --shell-bell-top in index.css).
                It moves by transform only (private-repo/1p/plans/panels/ B7), so a change of
                band slides it rather than jumping. */}
            <div
              data-shell-corner-anchor={isFullCornerRoute(location.pathname) && !panelsOpen ? "full" : "bell"}
              className={
                isFullCornerRoute(location.pathname) && !panelsOpen
                  ? "absolute right-3 top-0 translate-y-2.5 transition-transform duration-200 ease-out motion-reduce:transition-none"
                  : "absolute right-3 top-0 translate-y-2.5 md:translate-y-[var(--shell-bell-top)] transition-transform duration-200 ease-out motion-reduce:transition-none"
              }
            >
              <ShellCorner
                activeJobs={stats.runsActive}
                scheduledTasks={stats.scheduledTasksEnabled}
                {...(shellSearch.showPill ? {} : { onSearch: shellSearch.openSearch })}
              />
            </div>
          </div>
        )}
        <main
          data-sidebar-page-surface
          // "Skip to content" lands here (shell/SkipToContent); <main> is not
          // a control, so it draws no ring of its own while it holds focus.
          id={MAIN_CONTENT_ID}
          // Site-assist fallback marker: every routed page advertises its
          // resolved title, so the assistant can locate the operator even on
          // pages without an assist definition.
          data-assist-surface={info.title}
          // The padding's transition is mobile-only so it never overrides the
          // desktop assist margin-right transition (assistTransitionCls), and
          // it keeps the tab bar's overshoot only where motion is welcome:
          // with reduced motion the padding steps, as the bar does.
          className={`flex-1 min-h-0 min-w-0 overflow-hidden relative z-10 outline-none${isMobile ? " motion-safe:[transition:padding-bottom_300ms_cubic-bezier(0.34,1.56,0.64,1)]" : ""}${assistTransitionCls}`}
          style={{
            // Reserve space for the bottom tab bar on mobile. Drop the 64px
            // reservation whenever the bar is hidden (fullscreen Preview, voice
            // mode, or the keyboard). With the keyboard open also drop the safe-area
            // inset -- the home indicator is behind the keyboard -- so the
            // composer sits flush on top of the keyboard with no empty band.
            paddingBottom: !isMobile
              ? undefined
              : keyboardOpen
                ? "0px"
                : hideBottomBar
                  ? "env(safe-area-inset-bottom)"
                  : `calc(env(safe-area-inset-bottom) + ${BOTTOM_TAB_BAR_HEIGHT_PX}px)`,
            // Site-assist squeeze: only the content area narrows; the
            // sidebar keeps its full width.
            marginRight: assistMainOffsetPx ? `${assistMainOffsetPx}px` : undefined,
            // The mobile assist tab strip is fixed at the top. Where the
            // phone's floating row is on screen it shares the row's lane,
            // which the page column already starts below; elsewhere (Admin,
            // offline reading) the page starts below the strip rather than
            // under it.
            paddingTop: mobileAssistTabsVisible && !phoneShellRow
              ? `${MOBILE_ASSIST_TABS_HEIGHT_PX}px`
              : undefined,
          }}
        >
          <PluginBanner />
          <PressureBanner />
          {/* Suspense boundary for lazy-loaded route pages (App.tsx). Lives
              around the Outlet so navigation updates immediately while the
              shell and the sidebar stay mounted and the content area clears. */}
          <Suspense
            fallback={
              <div className="h-full w-full" role="status" aria-label="Loading page" />
            }
          >
            <Outlet />
          </Suspense>
          {/* Notes corner peek lives inside <main> so its overflow-hidden
              clips the off-content portion of the sticker, making it look
              like the page corner is tucked behind the sidebar. */}
          {STICKER_CORNER_ENABLED && <NewStickerCorner />}
        </main>
          </div>
        </div>
        {/* Mobile-only shell: tab bar at the bottom + the main sidebar in a
            modal left drawer, opened by the sidebar icon above. */}
        {isMobile && !offlineReadingMode ? (
          <>
            {/* Kept mounted while previewing so it can slide down (and bounce
                back) rather than vanish. */}
            <BottomTabBar
              collapsed={hideBottomBar}
              onOpenMenu={() => setMobileSidebarOpen(true)}
            />
            <MobileSidebarDrawer
              open={mobileSidebarOpen}
              onOpenChange={setMobileSidebarOpen}
              triggerRef={mobileMenuButtonRef}
            />
          </>
        ) : null}
      </div>
    </PhoneLaneSlotContext.Provider>
    </SidebarCollapseProvider>
  );
}
