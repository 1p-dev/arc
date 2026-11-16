import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanelResizeHandle, type ImperativePanelHandle } from "react-resizable-panels";
import { PanelRight } from "lucide-react";
import { ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { useIsMobile } from "@/hooks/use-mobile";
import { setMobilePreviewActive } from "@/lib/mobile-preview-store";
import { setPanelsOpen } from "@/lib/panels-open-store";
import { setPanelsToggle } from "@/lib/panels-toggle-store";
import { cn } from "@/lib/utils";
import PanelHost from "./PanelHost";
import { useOptionalSiteAssist } from "@/site-assist/SiteAssistContext";
import { useLocalPanels } from "./local-panels";
import { PageTabsContext, type PageTabs } from "./page-tabs-context";
import { PAGE_SPLIT, readPanelsSplit, savePanelsSplit } from "./panels-split";
import type { PanelsState } from "./types";
import type { PanelOpenInput } from "./usePanels";

const COLLAPSED_PREFIX = "player-one:page-tabs-collapsed:";

function readCollapsed(scope: string | null): boolean {
  if (!scope) return false;
  try {
    return window.localStorage.getItem(`${COLLAPSED_PREFIX}${scope}`) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(scope: string | null, collapsed: boolean): void {
  if (!scope) return;
  try {
    if (collapsed) window.localStorage.setItem(`${COLLAPSED_PREFIX}${scope}`, "1");
    else window.localStorage.removeItem(`${COLLAPSED_PREFIX}${scope}`);
  } catch {
    // Storage unavailable: the choice lasts until the page is left.
  }
}

/**
 * A page with tabs beside it (private-repo/1p/plans/panels/ ruling 35): the chat's tabs,
 * band and file tab, for a page with no chat. A file the page opens (a click
 * in its workspace listing, a search hit) opens as a tab on the right instead
 * of the old pop-up, so several files can be open, edited and compared while
 * the page stays in view.
 *
 * It behaves as the tabs beside a chat do: the sidebar only floats while tabs
 * are open (ruling 23), the corner shrinks to the bell and the tabs' toggle
 * hides and brings back the stack (ruling 31, Ctrl or Cmd + \), the split is
 * dragged and remembered (its own, `PAGE_SPLIT`), and a collapse is kept per
 * page. On a phone the tabs cover the page, with a way back on the band and a
 * button back to them while the page shows.
 *
 * The tabs are this browser's only (`local-panels.ts`): no agent is watching a
 * page, so there is nothing to tell. `scope` names the page's set of tabs.
 */
export function PageWithTabs({
  scope,
  files,
  children,
  className,
}: {
  scope: string | null;
  /** The page's workspace, for the band's "+" and for the toggle when no tab is open. */
  files?: { workspaceId: string; path?: string; title: string } | null;
  children: ReactNode;
  className?: string;
}) {
  const isMobile = useIsMobile();
  // "Chat about this file" (ruling 37): the side chat opens on a conversation about the file, and a save made in a
  // tab is told to that conversation with the next message.
  const siteAssist = useOptionalSiteAssist();
  const chatAboutFile = siteAssist?.chatAboutFile;
  const noteFileSaved = siteAssist?.noteFileSaved;
  const tabsRef = useRef<PanelsState | null>(null);
  const onFileSaved = useCallback(
    (tabId: string, path: string) => {
      const workspaceId = tabsRef.current?.tabs.find((t) => t.id === tabId)?.source.workspaceId;
      if (workspaceId) noteFileSaved?.({ workspaceId, path });
    },
    [noteFileSaved],
  );
  const panels = useLocalPanels(scope, onFileSaved);
  tabsRef.current = panels.state;
  const onChatAboutFile = useMemo(
    () =>
      chatAboutFile
        ? (file: { workspaceId: string; path: string }) =>
            chatAboutFile({ ...file, ...(files?.workspaceId === file.workspaceId ? { workspaceName: files.title } : {}) })
        : undefined,
    [chatAboutFile, files],
  );
  const tabCount = panels.state.tabs.length;

  const [collapsed, setCollapsedState] = useState(() => readCollapsed(scope));
  const [collapsedFor, setCollapsedFor] = useState(scope);
  if (collapsedFor !== scope) {
    setCollapsedFor(scope);
    setCollapsedState(readCollapsed(scope));
  }
  const setCollapsed = useCallback(
    (next: boolean) => {
      setCollapsedState(next);
      writeCollapsed(scope, next);
    },
    [scope],
  );
  // A phone shows the tabs over the page only once something is opened there, as a chat's Preview tab does: a
  // page comes back to itself first, with a button to its tabs.
  const [phoneShown, setPhoneShown] = useState(false);
  const showTabs = tabCount > 0 && (isMobile ? phoneShown : !collapsed);

  const { open: openTab } = panels;
  const open = useCallback(
    (input: PanelOpenInput) => {
      setCollapsed(false);
      setPhoneShown(true);
      void openTab(input);
    },
    [openTab, setCollapsed],
  );
  const pageTabs = useMemo<PageTabs>(() => ({ open }), [open]);

  const openFiles = useCallback(
    (fresh: boolean) => {
      if (!files) return;
      open({ kind: "folder", title: files.title.slice(0, 24) || "Files", source: { workspaceId: files.workspaceId, path: files.path ?? "" }, fresh });
    },
    [files, open],
  );
  const filesOpener = useMemo(() => (files ? () => openFiles(true) : undefined), [files, openFiles]);

  // The shell: the corner shrinks to the bell (ruling 9), and the sidebar floats while the tabs are open
  // (ruling 23). Only what this page took is given back, so the side chat's own hold on the sidebar stays.
  const { requestHide, requestShow, setPreviewActive } = useSidebarCollapse();
  const hidHere = useRef(false);
  const rightRef = useRef<ImperativePanelHandle | null>(null);
  const desktopTabs = showTabs && !isMobile;
  // The first layout is the panels' default sizes; later changes set the split before paint (B7).
  const laidOut = useRef(false);
  useLayoutEffect(() => {
    if (isMobile) return;
    const panel = laidOut.current ? rightRef.current : null;
    laidOut.current = true;
    if (desktopTabs) {
      hidHere.current = true;
      setPreviewActive(true);
      requestHide();
      panel?.resize(readPanelsSplit(PAGE_SPLIT));
    } else {
      panel?.collapse();
      if (hidHere.current) {
        hidHere.current = false;
        setPreviewActive(false);
        requestShow();
      }
    }
  }, [desktopTabs, isMobile, requestHide, requestShow, setPreviewActive]);
  useEffect(
    () => () => {
      if (!hidHere.current) return;
      setPreviewActive(false);
      requestShow();
    },
    [requestShow, setPreviewActive],
  );
  useEffect(() => {
    setPanelsOpen(desktopTabs);
    return () => setPanelsOpen(false);
  }, [desktopTabs]);
  useEffect(() => {
    if (!isMobile) return;
    setMobilePreviewActive(showTabs);
    return () => setMobilePreviewActive(false);
  }, [isMobile, showTabs]);

  // The tabs' toggle at the top right and its shortcut, as beside a chat (ruling 31).
  const toggle = useCallback(() => {
    if (desktopTabs) setCollapsed(true);
    else if (tabCount > 0) setCollapsed(false);
    else openFiles(false);
  }, [desktopTabs, tabCount, setCollapsed, openFiles]);
  const toggleMode: "hide" | "show" | "files" | null = isMobile
    ? null
    : desktopTabs
      ? "hide"
      : tabCount > 0
        ? "show"
        : files
          ? "files"
          : null;
  useEffect(() => {
    setPanelsToggle(toggleMode ? { mode: toggleMode, count: tabCount, attention: null, onToggle: toggle } : null);
  }, [toggleMode, tabCount, toggle]);
  useEffect(() => () => setPanelsToggle(null), []);
  useEffect(() => {
    if (!toggleMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "\\" || !(event.metaKey || event.ctrlKey)) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleMode, toggle]);

  const [dragging, setDragging] = useState(false);
  const onResize = useCallback(
    (size: number) => {
      if (desktopTabs && dragging && size > 0) savePanelsSplit(PAGE_SPLIT, size);
    },
    [desktopTabs, dragging],
  );

  if (isMobile) {
    return (
      <PageTabsContext.Provider value={pageTabs}>
        <div className={cn("relative h-full min-h-0 min-w-0", className)}>
          <div className={cn("h-full", showTabs && "invisible")} {...(showTabs ? { inert: "" } : {})}>
            {children}
          </div>
          {showTabs ? (
            <div className="absolute inset-0 z-20">
              <PanelHost panels={panels} onOpenFiles={filesOpener} onHide={() => setPhoneShown(false)} onChatAboutFile={onChatAboutFile} fileTabSteps />
            </div>
          ) : tabCount > 0 ? (
            <button
              type="button"
              onClick={() => setPhoneShown(true)}
              // Placed against the page's own box, which ends above the bottom bar (the phone's frame).
              className="absolute bottom-6 right-4 z-30 inline-flex h-10 items-center gap-2 rounded-full bg-foreground px-4 text-sm font-medium text-background shadow-floating"
            >
              <PanelRight className="h-4 w-4" aria-hidden="true" />
              Tabs ({tabCount})
            </button>
          ) : null}
        </div>
      </PageTabsContext.Provider>
    );
  }

  return (
    <PageTabsContext.Provider value={pageTabs}>
      <div className={cn("relative h-full min-h-0 min-w-0 overflow-hidden", dragging && "[&_iframe]:pointer-events-none", className)}>
        <ResizablePanelGroup direction="horizontal" className="min-w-0">
          <ResizablePanel defaultSize={desktopTabs ? 100 - readPanelsSplit(PAGE_SPLIT) : 100} minSize={15} className="min-w-0">
            {children}
          </ResizablePanel>
          <div className="relative flex w-px">
            <PanelResizeHandle
              disabled={!desktopTabs}
              onDragging={setDragging}
              aria-label="Resize the page and the tabs"
              tabIndex={desktopTabs ? 0 : -1}
              className={cn(
                "flex w-px",
                desktopTabs && "bg-border",
                "after:absolute after:inset-y-0 after:left-1/2 after:w-1 after:-translate-x-1/2",
                "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                !desktopTabs && "pointer-events-none",
              )}
            />
          </div>
          <ResizablePanel
            ref={rightRef}
            defaultSize={desktopTabs ? readPanelsSplit(PAGE_SPLIT) : 0}
            minSize={35}
            collapsible
            collapsedSize={0}
            onResize={onResize}
            className="min-w-0 overflow-hidden"
          >
            {desktopTabs ? (
              <div className="h-full animate-in fade-in slide-in-from-right-8 duration-200 ease-out motion-reduce:animate-none">
                <PanelHost panels={panels} onOpenFiles={filesOpener} onChatAboutFile={onChatAboutFile} fileTabSteps />
              </div>
            ) : null}
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </PageTabsContext.Provider>
  );
}
