import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, Expand, ExternalLink, MessageSquare, Plus, Shrink, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useIsMobile } from "@/hooks/use-mobile";
import { usePresentation } from "@/contexts/PresentationContext";
import { useGateway } from "@/gateway/hooks";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import { useFileTabSharing } from "@/components/sharing/useFileTabSharing";
import UrlPreviewPane from "@/components/right-panel/UrlPreviewPane";
import ForgePane from "@/components/right-panel/ForgePane";
import ProviderApprovalPane from "@/components/right-panel/ProviderApprovalPane";
import { useRightPanel } from "@/components/right-panel/RightPanelContext";
import { hostedPageFile } from "@/components/right-panel/hosted-page-files";
import { withPreviewCacheBuster } from "@/components/right-panel/preview-url";
import WorkspaceExplorer, { type WorkspaceExplorerHandle } from "@/components/workspace/WorkspaceExplorer";
import { readWorkspaceSortDir, readWorkspaceSortKey, sortWorkspaceEntries } from "@/components/workspace/workspace-sort";
import { useJobsApi, type WorkspaceDirEntry } from "@/gateway/jobsApi";
import { fileTabTitle } from "./page-tabs-context";
import { ScrollMemory } from "./scroll-memory";
import { MessageCallbacksContext, type MessageCallbacks } from "@/components/assistant-ui/thread/contexts";
import { CardTabBody } from "./CardTabBody";
import { UnsavedMark } from "./UnsavedMark";
import { TodoTabBody } from "./TodoTabBody";
import { TeamTabBody } from "@/components/team-view/TeamTabBody";
import { AppTabBody } from "./AppTabBody";
import { PageTabBody } from "./PageTabBody";
import type { WorkspaceOpenTarget } from "@/lib/workspace-link";
import { hostedPageLocationOf, hostedSiteOf } from "@/lib/hosted-page-location";
import { ResponsiveTab, ResponsiveTabHeader } from "@/components/ui/responsive-tab-header";
import { PANEL_BAND_BUTTON, PanelBandControls, PanelBandPager, PanelControlsSlotProvider, usePanelControlsSlot } from "./panel-controls-slot";
import type { PanelsApi } from "./usePanels";
import type { PanelTab } from "./types";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { PanelsSide } from "@/lib/panels-side";

// A flow tab's pane carries the Flowdown parser and the hand-drawn canvas (roughjs): it loads when a flow tab opens,
// not with every chat that has tabs.
const FlowdownPane = lazyWithRetry(() => import("@/components/right-panel/FlowdownPane"));

/**
 * The tabs beside the chat (private-repo/1p/plans/panels/): the header band and the tabs
 * under it.
 *
 * The band (B3, B4) is 52px, the floating row's height, so the status corner's
 * bell sits at its right end without moving when the first tab opens: the band
 * keeps the corner's width clear on its right (`--shell-corner-w`, written by
 * the corner) and nothing floats over the preview (ruling 5). Every tab, a lone
 * one too, is a tab with its own close (ruling 4 as amended). The
 * visible tab's controls come from the tab itself through the controls slot
 * (`panel-controls-slot.tsx`), then its previous and next in the pager slot,
 * then fullscreen.
 *
 * Every tab stays mounted and is only hidden when another is visible (B8): an
 * iframe moved or remounted reloads, and a noVNC session would drop.
 */

const BAND_HEIGHT = "h-[calc(var(--subtab-height)+1px)]";
/** How long the band stays down in full screen after the pointer leaves it. */
const BAND_RETRACT_MS = 600;

export default function PanelHost({
  panels,
  sessionKey,
  className,
  onOpenFiles,
  onHide,
  onChatAboutFile,
  onWorkspaceOpen,
  fileTabSteps = false,
  side = "right",
}: {
  panels: PanelsApi;
  sessionKey?: string;
  className?: string;
  /**
   * Which side of the chat the tabs are on (the person's setting, `lib/panels-side.ts`). On the right the corner's bell
   * floats over the band's right end and its width is kept clear; on the left the sidebar's icon floats over the
   * band's left end and its room is kept clear instead. Beside a page the tabs stay on the right.
   */
  side?: PanelsSide;
  /**
   * How the chat opens a workspace file (ChatArtifactWorkspace's `handleWorkspaceOpen`, the transcript's own opener):
   * a card in a tab opens its files through it, as the same card in the transcript does.
   */
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  /** Opens the chat's workspace in a new Files tab; offered as the dashed "+" at the end of the tabs. */
  onOpenFiles?: () => void;
  /** On a phone, where the tabs cover the page: the way back to it, first on the band (private-repo/1p/plans/panels/ ruling 35). */
  onHide?: () => void;
  /** Beside a page with no chat: "Chat about this file" on a file's band, which opens the side chat about it (ruling 37). */
  onChatAboutFile?: (file: { workspaceId: string; path: string }) => void;
  /**
   * A file tab steps through its folder, with previous and next on the band and the arrow keys (ruling 39). Beside a
   * page only: beside a chat the tabs themselves are the way between files (operator, 2026-10-27).
   */
  fileTabSteps?: boolean;
}) {
  const { state, activeTab, focus, close } = panels;
  const isMobile = useIsMobile();
  const desktopWindow = Boolean(usePresentation().desktop);
  const hostRef = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const [pagerSlot, setPagerSlot] = useState<HTMLElement | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === hostRef.current && hostRef.current !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void host.requestFullscreen?.().catch(() => undefined);
  }, []);

  const openInNewTab =
    activeTab && (activeTab.kind === "url" || activeTab.kind === "browser") ? safeHref(activeTab.source.url) : undefined;

  // In full screen the band retracts and the tab takes the whole screen; it slides back down as a floating bar when
  // the pointer reaches the top edge (or focus moves into it) and retracts again shortly after the pointer leaves
  // (operator, 2026-10-13). Moved by transform only (B7).
  const [bandRevealed, setBandRevealed] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revealBand = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
    setBandRevealed(true);
  }, []);
  const retractBandSoon = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      // Keyboard focus in the band holds it out: retracting would move what the person is on off the screen.
      if (hostRef.current?.querySelector("[data-panels-band]")?.contains(document.activeElement)) return;
      setBandRevealed(false);
    }, BAND_RETRACT_MS);
  }, []);
  // Focus leaving the band entirely lets it go, as the pointer leaving does; moving between its controls does not.
  const onBandBlur = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      retractBandSoon();
    },
    [retractBandSoon],
  );

  // Closing a tab removes what had focus; it moves to the tab now shown, or to the chat when none is left
  // (the 2026-10-13 accessibility audit). Only when focus was in the tabs, so a close the agent made moves nothing.
  const closeTab = useCallback(
    (tabId: string) => {
      const host = hostRef.current;
      const hadFocus = Boolean(host?.contains(document.activeElement));
      const last = state.tabs.length <= 1;
      close(tabId);
      if (!hadFocus) return;
      requestAnimationFrame(() => {
        const next = last
          ? document.querySelector<HTMLElement>(".composer-root textarea, .composer-root [contenteditable='true']")
          : (hostRef.current?.querySelector<HTMLElement>("[data-panels-tab] button[aria-current='true']") ??
            hostRef.current?.querySelector<HTMLElement>("[data-panels-band] button"));
        next?.focus();
      });
    },
    [close, state.tabs.length],
  );
  useEffect(() => {
    if (!fullscreen) setBandRevealed(false);
  }, [fullscreen]);
  useEffect(() => () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
  }, []);
  const bandHidden = fullscreen && !bandRevealed;

  return (
    <div
      ref={hostRef}
      data-panels-host=""
      data-fullscreen={fullscreen ? "" : undefined}
      className={cn("relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card", className)}
    >
      {fullscreen ? (
        // The top edge that brings the band back: a thin strip over the tab, so an iframe under the pointer cannot
        // swallow the move.
        <div data-panels-band-reveal="" aria-hidden="true" className="absolute inset-x-0 top-0 z-30 h-2" onPointerEnter={revealBand} />
      ) : null}
      {/* The band is the pages' own tab header (`ResponsiveTabHeader`, as on Automations and the other pages with
          tabs): the same underline tabs, type and overflow menu, not a style of its own (operator, 2026-10-13). The
          visible tab's own controls, then open in a new tab, its pager and full screen, sit at its right end. Each tab closes from
          its own close; the band's own close went with the bare title (operator, 2026-10-13). */}
      <ResponsiveTabHeader
        data-panels-band=""
        data-sidekick-drag={desktopWindow && !isMobile ? "" : undefined}
        data-revealed={fullscreen ? String(bandRevealed) : undefined}
        role="group"
        aria-label="Tabs beside the chat"
        overflowLabel="More tabs"
        // A lone tab needs no menu of more tabs.
        overflowTabs={state.tabs.length >= 2}
        leading={
          onHide ? (
            <button type="button" onClick={onHide} className={PANEL_BAND_BUTTON} title="Back to the page" aria-label="Back to the page">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : undefined
        }
        onPointerEnter={fullscreen ? revealBand : undefined}
        onPointerLeave={fullscreen ? retractBandSoon : undefined}
        onFocus={fullscreen ? revealBand : undefined}
        onBlur={fullscreen ? onBandBlur : undefined}
        className={cn(
          BAND_HEIGHT,
          // The page gutter is for pages; beside the chat the strip starts near the panel's edge.
          "shrink-0",
          fullscreen
            ? // Floating over the tab in full screen, where the shell's corner is not on screen.
              cn(
                "pl-1 absolute inset-x-0 top-0 z-40 shadow-floating transition-transform duration-200 ease-out motion-reduce:transition-none",
                bandHidden && "-translate-y-full",
              )
            : isMobile
              ? // On a phone (Preview tab or full-screen page-tabs overlay), no desktop status corner or sidebar icon
                // floats over the band, so the right-hand controls sit at the right edge.
                "pl-1 pr-2"
              : side === "left"
                ? // The sidebar's icon floats over the band's left end (12px in, 32px wide, a 6px gap: the 50px the
                  // chat's own controls clear it by); the corner is over the chat, so the right end needs no room.
                  "pl-[50px] pr-2"
                : // The corner's bell floats over the band's right end; its width is kept clear here.
                  "pl-1 pr-[calc(var(--shell-corner-w,44px)+20px)]",
        )}
        persistentActions={
          <div className="flex items-center gap-1">
            <div ref={setSlot} data-panels-controls="" className="flex items-center gap-1" />
            {openInNewTab ? (
              <a
                href={openInNewTab}
                target="_blank"
                rel="noopener noreferrer"
                className={PANEL_BAND_BUTTON}
                title="Open in a new tab"
                aria-label="Open in a new browser tab"
              >
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
              </a>
            ) : null}
            {/* Previous and next sit here, just left of full screen and after every other control, in a place of
                their own so they never move while paging (operator, 2026-10-26). */}
            <div ref={setPagerSlot} data-panels-pager-slot="" className="flex items-center empty:hidden" />
            <button
              type="button"
              onClick={toggleFullscreen}
              className={PANEL_BAND_BUTTON}
              title={fullscreen ? "Exit full screen" : "Full screen"}
              aria-label={fullscreen ? "Exit full screen" : "Full screen"}
            >
              {fullscreen ? <Shrink className="h-4 w-4" aria-hidden="true" /> : <Expand className="h-4 w-4" aria-hidden="true" />}
            </button>
          </div>
        }
      >
        {[
          // Every tab is a tab with its own close, a lone one too: the operator closes it where its name is, which
          // does what the band's close does (2026-10-13, amending ruling 4: one tab used to show a bare title).
          // Newest first: a tab just opened stands at the left, and the oldest are pushed right and into the "More
          // tabs" menu, so what just opened is never the one hidden there (operator, 2026-11-09). Only the band is
          // reversed: both stores keep opening order, and the panes below keep theirs, since moving a frame in the
          // DOM reloads it.
          ...[...state.tabs].reverse().map((tab) => {
            const active = tab.id === state.activeTabId;
            const file = fileShown(tab);
            return (
              // The pages' tab (underline, type, overflow) holding a title button and its close button side by
              // side: one button cannot hold another. The wrapper is the shared tab; its padding is the title's.
              <ResponsiveTab
                key={tab.id}
                asChild
                active={active}
                // The visible tab is said by its title button, which takes the focus; the wrapper is only layout.
                aria-current={undefined}
                className="group/tab gap-2 pr-1.5 sm:pr-2"
                // A middle click closes a tab, as a browser's does.
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault();
                    closeTab(tab.id);
                  }
                }}
              >
                <div data-panels-tab={tab.id}>
                  <button
                    type="button"
                    className={cn(
                      "min-w-0 max-w-[14rem] truncate text-left",
                      // The mark's reason needs the room on a phone.
                      isMobile && "group-has-[[data-no-draft]]/tab:max-w-[4.75rem]",
                    )}
                    title={shownTitle(tab)}
                    data-panels-title={state.tabs.length === 1 ? "" : undefined}
                    aria-current={active ? "true" : undefined}
                    onClick={() => focus(tab.id)}
                  >
                    {shownTitle(tab)}
                  </button>
                  {file ? <UnsavedMark workspaceId={file.workspaceId} path={file.path} narrow={isMobile} /> : null}
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      closeTab(tab.id);
                    }}
                    className={cn(
                      "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full [corner-shape:round] text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:opacity-100",
                      // Always on the visible tab, on hover for the others, as a browser does. Hidden, it takes no
                      // press either: on a touch screen an invisible close would close a tab by surprise.
                      active
                        ? ""
                        : "pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100 focus-visible:pointer-events-auto",
                    )}
                    aria-label={`Close ${shownTitle(tab)}`}
                    title="Close tab"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </ResponsiveTab>
            );
          }),
          // A "+" at the end of the tabs, always there: each press opens another Files tab, so the person can have
          // several files open side by side, not just one (operator, 2026-10-13).
          ...(onOpenFiles
            ? [
                <ResponsiveTab
                  key="__files"
                  muted
                  onClick={onOpenFiles}
                  className="my-auto ml-1 h-8 w-8 justify-center rounded-md border border-dashed border-muted-foreground/40 p-0 text-muted-foreground hover:border-muted-foreground hover:text-foreground sm:px-0 sm:py-0"
                  aria-label="Open files in a new tab"
                  title="Open files in a new tab"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                </ResponsiveTab>,
              ]
            : []),
        ]}
      </ResponsiveTabHeader>
      <div className={fullscreen ? "absolute inset-0" : "relative min-h-0 flex-1"}>
        {state.tabs.map((tab) => {
          const visible = tab.id === state.activeTabId;
          return (
            // Every tab is laid out at the full size, the hidden ones invisible and inert rather than display: none.
            // A hidden frame at 0x0 handed pages a resize to nothing, and a map (OpenStreetMap) stayed stuck in a
            // small box when its tab came back until the window itself was resized (operator, 2026-10-13). At one
            // size the whole time, a page never sees a tab switch at all.
            <div
              key={tab.id}
              data-panel-tab={tab.id}
              className={cn("absolute inset-0", visible ? "z-10" : "invisible pointer-events-none")}
              aria-hidden={!visible}
              {...(visible ? {} : { inert: "" })}
            >
              <PanelControlsSlotProvider slot={visible ? slot : null} pagerSlot={visible ? pagerSlot : null}>
                <PanelTabContent
                  tab={tab}
                  visible={visible}
                  panels={panels}
                  sessionKey={sessionKey}
                  closeTab={closeTab}
                  onChatAboutFile={onChatAboutFile}
                  onWorkspaceOpen={onWorkspaceOpen}
                  fileTabSteps={fileTabSteps}
                />
              </PanelControlsSlotProvider>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** A file tab's file on screen: the one stepped to with previous and next (its view's `selected`, ruling 39), else its own. */
function shownFilePath(tab: PanelTab): string | undefined {
  return tab.kind === "file" && typeof tab.view?.selected === "string" && tab.view.selected ? tab.view.selected : tab.source.path;
}

/** The file a file tab or a Files tab has open. */
function fileShown(tab: PanelTab): { workspaceId: string; path: string } | null {
  const selected = typeof tab.view?.selected === "string" ? tab.view.selected : undefined;
  const path = tab.kind === "file" ? shownFilePath(tab) : tab.kind === "folder" ? selected : undefined;
  return tab.source.workspaceId && path ? { workspaceId: tab.source.workspaceId, path } : null;
}

/** A tab's name on the band: a file tab stepped on to another file is named by that file. */
function shownTitle(tab: PanelTab): string {
  const shown = shownFilePath(tab);
  return tab.kind === "file" && shown && shown !== tab.source.path ? fileTabTitle(shown) : tab.title;
}

/** A link the band may offer: http(s) or a path on this site, never another scheme, whatever the stored state says. */
function safeHref(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function PanelTabContent({
  tab,
  visible,
  panels,
  sessionKey,
  closeTab,
  onChatAboutFile,
  onWorkspaceOpen,
  fileTabSteps,
}: {
  tab: PanelTab;
  visible: boolean;
  panels: PanelsApi;
  sessionKey?: string;
  closeTab: (tabId: string) => void;
  onChatAboutFile?: (file: { workspaceId: string; path: string }) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  fileTabSteps: boolean;
}) {
  const onClose = useCallback(() => closeTab(tab.id), [closeTab, tab.id]);
  const refreshNonce = tab.reloadAt ?? 0;
  const { workspaceId, path, url } = tab.source;
  // A file tab beside a chat: Sharing, Send changes, Sends and Shared by (private-repo/1p/plans/shared-documents/). Null otherwise;
  // a Files tab asks for its open file's in FolderTab.
  const fileSharing = useFileTabSharing(sessionKey, tab, tab.kind === "file" ? shownFilePath(tab) : undefined);

  const openFileInTab = useCallback(
    (filePath: string) => {
      if (!workspaceId) return;
      const name = filePath.split("/").pop() || filePath;
      void panels.open({ kind: "file", title: name.slice(0, 24), source: { workspaceId, path: filePath } });
    },
    [panels, workspaceId],
  );
  // A card in a tab sits outside the transcript, so it is given the chat's opener the transcript's cards read
  // (MessageCallbacksContext): a file chip on it opens its file in a tab of its own beside the card. Only a chat holds
  // a card tab, and the chat always passes its opener; a page's tabs never hold a card.
  const cardCallbacks = useMemo<MessageCallbacks>(() => ({ onWorkspaceOpen }), [onWorkspaceOpen]);

  switch (tab.kind) {
    case "file": {
      const shown = shownFilePath(tab);
      return workspaceId && path && shown ? (
        <FileTabSteps tab={tab} workspaceId={workspaceId} path={shown} panels={panels} enabled={fileTabSteps}>
          {onChatAboutFile ? <ChatAboutFileButton onClick={() => onChatAboutFile({ workspaceId, path: shown })} /> : null}
          {fileSharing?.surface}
          <ScrollMemory
            // Another file in the tab starts at its own top, not where the last one was left.
            key={shown}
            saved={typeof tab.view?.scroll === "number" ? tab.view.scroll : undefined}
            onSave={(scroll) => panels.saveView(tab.id, { scroll })}
          >
            <FilePreviewPane
              target={{ workspaceId, path: shown }}
              mode="wide"
              visible={visible}
              onClose={onClose}
              refreshNonce={refreshNonce}
              onOpenPath={openFileInTab}
              onRenamed={(renamed) => {
                openFileInTab(renamed);
                panels.close(tab.id);
              }}
              onSaved={(saved) => panels.fileSaved(tab.id, saved)}
              sharing={fileSharing?.pane}
              // The agent's highlighted lines belong to the file it opened, not to one stepped to.
              line={shown === path && typeof tab.source.line === "number" ? { start: tab.source.line, end: tab.source.lineEnd } : null}
            />
          </ScrollMemory>
        </FileTabSteps>
      ) : (
        <Unsupported tab={tab} />
      );
    }
    case "folder":
      return workspaceId ? (
        <FolderTab tab={tab} visible={visible} workspaceId={workspaceId} panels={panels} sessionKey={sessionKey} onChatAboutFile={onChatAboutFile} />
      ) : (
        <Unsupported tab={tab} />
      );
    case "url":
      return url ? (
        // Keyed by the address: when the agent points the tab at another page (`panels update`), the page tab starts
        // again from it. PageTab picks where it opens once, so without the key the frame stayed on the old page.
        <PageTab key={url} url={url} tab={tab} visible={visible} refreshNonce={refreshNonce} onClose={onClose} panels={panels} />
      ) : (
        <Unsupported tab={tab} />
      );
    case "browser":
      return url ? <BrowserTab url={url} reloadAt={refreshNonce} visible={visible} onClose={onClose} /> : <Unsupported tab={tab} />;
    case "flow":
      return workspaceId && path ? (
        <FlowTab workspaceId={workspaceId} path={path} title={tab.title} visible={visible} onClose={onClose} />
      ) : (
        <Unsupported tab={tab} />
      );
    case "forge":
      return <ForgeTab templateId={tab.source.templateId} sessionKey={sessionKey} onClose={onClose} />;
    case "provider-approval":
      return tab.source.providerId ? (
        <ProviderApprovalPane providerId={tab.source.providerId} onClose={onClose} />
      ) : (
        <Unsupported tab={tab} />
      );
    case "card":
      // A card the agent put beside the chat (phase 3): the chat's own card mount, so it draws, updates and answers
      // exactly as in the transcript, in a column of the tab's width.
      // A redrawn card takes the old one's place once drawn, keeping the tab's scroll (CardTabBody.tsx).
      return tab.source.uiId ? (
        <CardTabBody uiId={tab.source.uiId} openedBy={tab.openedBy} callbacks={cardCallbacks} />
      ) : (
        <Unsupported tab={tab} />
      );
    case "todo":
      // One of this chat's to-do lists, which the person moved out of the transcript. No name: the unnamed list.
      return <TodoTabBody list={tab.source.list} />;
    case "team":
      // A team drawn live as its managers and workers (the runtime opens it for `team_list` with `show: "tab"`): read
      // only, it redraws on every change to the team, with a link to the team's page.
      return tab.source.teamId ? <TeamTabBody teamId={tab.source.teamId} /> : <Unsupported tab={tab} />;
    case "app":
      // One of Arc's own apps, live beside the chat in its sandboxed frame, with a pop-out to a window of its own.
      return tab.source.appName ? (
        <AppTabBody tab={tab} panels={panels} sessionKey={sessionKey} onWorkspaceOpen={onWorkspaceOpen} />
      ) : (
        <Unsupported tab={tab} />
      );
    case "page":
      // A configurable page (Dashboard or an operator page), rendered live with PageView (never framed).
      return tab.source.pageId ? (
        <PageTabBody tab={tab} panels={panels} onClose={onClose} onWorkspaceOpen={onWorkspaceOpen} />
      ) : (
        <Unsupported tab={tab} />
      );
    default:
      return <Unsupported tab={tab} />;
  }
}

/**
 * The workspace's files. A file clicked in the listing opens in place of it, in the same tab, with a way back to the
 * listing (operator, 2026-10-13); the listing stays mounted underneath so its folder and scroll survive the visit.
 * The open file is the tab's saved view (`selected`), so a reload comes back to it and the agent's [Open tabs] line
 * says which file the person is looking at.
 */
function FolderTab({
  tab,
  visible,
  workspaceId,
  panels,
  sessionKey,
  onChatAboutFile,
}: {
  tab: PanelTab;
  visible: boolean;
  workspaceId: string;
  panels: PanelsApi;
  sessionKey?: string;
  onChatAboutFile?: (file: { workspaceId: string; path: string }) => void;
}) {
  const saved = typeof tab.view?.selected === "string" && tab.view.selected ? tab.view.selected : null;
  const [openFile, setOpenFile] = useState<string | null>(saved);
  // The open file's sharing, as a file tab's (operator, 2026-10-27): the tab id resolves to it once its view is saved.
  const fileSharing = useFileTabSharing(sessionKey, tab, openFile ?? undefined);
  // What had focus (a row in the listing, the way back) goes inert or away as the file opens or closes; focus
  // follows to the way back, or to the listing (the 2026-10-13 accessibility audit). Not on a restore.
  const focusAfterShowRef = useRef(false);
  const listingRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const show = useCallback(
    (filePath: string | null) => {
      focusAfterShowRef.current = Boolean(document.activeElement && listingRef.current?.closest("[data-panel-tab]")?.contains(document.activeElement));
      setOpenFile(filePath);
      panels.saveView(tab.id, { selected: filePath });
    },
    [panels, tab.id],
  );
  useEffect(() => {
    if (!focusAfterShowRef.current) return;
    focusAfterShowRef.current = false;
    if (openFile) backRef.current?.focus();
    else listingRef.current?.focus();
  }, [openFile]);
  // The folder the listing shows, saved so a reload or the flap brings it back there, and told to the agent.
  const [startFolder] = useState(() => (typeof tab.view?.folder === "string" ? tab.view.folder : (tab.source.path ?? "")));
  const shownFolderRef = useRef(startFolder);
  const onPathChange = useCallback(
    (folder: string) => {
      if (folder === shownFolderRef.current) return;
      shownFolderRef.current = folder;
      panels.saveView(tab.id, { folder });
    },
    [panels, tab.id],
  );
  // A search hit opens its file at the lines it matched (the workspace pop-up's behaviour, now the tab's).
  const [openLine, setOpenLine] = useState<{ start: number; end?: number } | null>(null);
  const onOpenFile = useCallback(
    (entry: { path: string }, line?: { start: number; end?: number } | null) => {
      setOpenLine(line ?? null);
      show(entry.path);
    },
    [show],
  );
  const explorer = useRef<WorkspaceExplorerHandle>(null);
  // Previous and next file in the folder listed, on the band and with the arrow keys (the pop-up's, now the tab's).
  const neighbours = openFile ? explorer.current?.fileNeighbours?.(openFile) : undefined;
  const step = useCallback(
    (to: { path: string } | null | undefined) => {
      if (!to) return;
      setOpenLine(null);
      show(to.path);
    },
    [show],
  );
  const onFileKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const direction = stepDirection(event);
    if (!direction) return;
    event.preventDefault();
    step(direction < 0 ? neighbours?.prev : neighbours?.next);
  };
  const crumbs = openFile ? openFile.split("/") : [];
  // A folder in the open file's path goes back to the listing at that folder (operator, 2026-10-13).
  const showFolder = (index: number) => {
    explorer.current?.navigateTo(crumbs.slice(0, index + 1).join("/"), { directory: true });
    show(null);
  };
  return (
    <div className="relative h-full">
      <div
        ref={listingRef}
        tabIndex={-1}
        aria-label="Files"
        className={cn("absolute inset-0 outline-none", openFile && "invisible pointer-events-none")}
        {...(openFile ? { inert: "" } : {})}
      >
        <WorkspaceExplorer
          ref={explorer}
          namedWorkspaceId={workspaceId}
          initialPath={startFolder || undefined}
          onPathChange={onPathChange}
          mode="compact"
          className="h-full"
          onOpenFile={onOpenFile}
        />
      </div>
      {openFile ? (
        <div className="absolute inset-0 flex flex-col" onKeyDown={onFileKeyDown}>
          {onChatAboutFile ? <ChatAboutFileButton onClick={() => onChatAboutFile({ workspaceId, path: openFile })} /> : null}
          {fileSharing?.surface}
          {neighbours && neighbours.count > 1 && neighbours.index >= 0 ? (
            <PanelBandPager
              noun="file"
              index={neighbours.index}
              count={neighbours.count}
              hasPrevious={!!neighbours.prev}
              hasNext={!!neighbours.next}
              onPrevious={() => step(neighbours.prev)}
              onNext={() => step(neighbours.next)}
            />
          ) : null}
          <div data-panels-file-crumbs="" className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2 text-xs text-muted-foreground">
            <button
              ref={backRef}
              type="button"
              onClick={() => show(null)}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium text-foreground hover:bg-accent"
              aria-label="Back to the files"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              Files
            </button>
            {crumbs.map((part, index) => (
              <span key={`${index}:${part}`} className="flex min-w-0 items-center gap-1">
                <ChevronRight className="h-3 w-3 shrink-0" aria-hidden="true" />
                {index === crumbs.length - 1 ? (
                  <span className="truncate font-medium text-foreground">{part}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => showFolder(index)}
                    title={`Open ${crumbs.slice(0, index + 1).join("/")}`}
                    className="truncate rounded-md px-1 py-0.5 hover:bg-accent hover:text-foreground"
                  >
                    {part}
                  </button>
                )}
              </span>
            ))}
          </div>
          <div className="min-h-0 flex-1">
            <FilePreviewPane
              target={{ workspaceId, path: openFile }}
              mode="wide"
              visible={visible}
              onClose={() => show(null)}
              onOpenPath={(next) => show(next)}
              onSaved={(saved) => panels.fileSaved(tab.id, saved)}
              sharing={fileSharing?.pane}
              line={openLine}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** ← and → step through the files, unless the key belongs to a field, an editor or a menu under it. */
function stepDirection(event: React.KeyboardEvent<HTMLElement>): -1 | 1 | 0 {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return 0;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 0;
  const el = event.target as HTMLElement;
  if (el.closest("input, textarea, select, [contenteditable='true'], [role='menu'], [role='slider'], video, audio")) return 0;
  return event.key === "ArrowLeft" ? -1 : 1;
}

/** The files in a file's folder, in the order the person's workspace listing shows them (workspace-sort.ts). */
function useFolderNeighbours(workspaceId: string | null, path: string) {
  const api = useJobsApi();
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const [files, setFiles] = useState<WorkspaceDirEntry[] | null>(null);
  useEffect(() => {
    if (!workspaceId) return;
    let cancelled = false;
    api
      .listNamedWorkspaceFiles(workspaceId, dir, false)
      .then((result) => {
        if (cancelled) return;
        const sorted = sortWorkspaceEntries(result.entries, readWorkspaceSortKey(), readWorkspaceSortDir());
        setFiles(sorted.filter((entry) => entry.kind === "file"));
      })
      .catch(() => {
        if (!cancelled) setFiles(null);
      });
    return () => {
      cancelled = true;
    };
  }, [api, workspaceId, dir]);
  return useMemo(() => {
    if (!files) return null;
    const index = files.findIndex((file) => file.path === path);
    return {
      prev: index > 0 ? files[index - 1] : null,
      next: index >= 0 && index < files.length - 1 ? files[index + 1] : null,
      index,
      count: files.length,
    };
  }, [files, path]);
}

/**
 * Previous and next file on a file tab, on the band and with ← and →, so a folder can be gone through like a
 * slideshow (operator, 2026-10-13: "the left right buttons on the preview should show", as the retired pop-up had).
 * The file stepped to is the tab's saved view (`selected`, ruling 39), the one channel a tab has for what it shows:
 * a chat's agent hears where the person ended up, merged with the rest, and a reopen by the agent shows its own
 * file again.
 */
function FileTabSteps({
  tab,
  workspaceId,
  path,
  panels,
  enabled,
  children,
}: {
  tab: PanelTab;
  workspaceId: string;
  /** The file on screen. */
  path: string;
  panels: PanelsApi;
  /** Off beside a chat (`fileTabSteps`): no folder is listed, no pager drawn and the arrow keys are left alone. */
  enabled: boolean;
  children: ReactNode;
}) {
  const neighbours = useFolderNeighbours(enabled ? workspaceId : null, path);
  const { saveView } = panels;
  const step = useCallback(
    (to: WorkspaceDirEntry | null | undefined) => {
      if (!to) return;
      saveView(tab.id, { selected: to.path === tab.source.path ? null : to.path, scroll: null });
    },
    [saveView, tab.id, tab.source.path],
  );
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const direction = stepDirection(event);
    if (!direction || !neighbours) return;
    event.preventDefault();
    step(direction < 0 ? neighbours.prev : neighbours.next);
  };
  return (
    // Focusable, so a click anywhere in the file puts the arrow keys here.
    <div className="h-full outline-none" tabIndex={-1} onKeyDown={onKeyDown}>
      {neighbours && neighbours.count > 1 && neighbours.index >= 0 ? (
        <PanelBandPager
          noun="file"
          index={neighbours.index}
          count={neighbours.count}
          hasPrevious={!!neighbours.prev}
          hasNext={!!neighbours.next}
          onPrevious={() => step(neighbours.prev)}
          onNext={() => step(neighbours.next)}
        />
      ) : null}
      {children}
    </div>
  );
}

/**
 * "Chat about this file" on the band, first among the file's controls: the side chat opens on a conversation about
 * the file (private-repo/1p/plans/panels/ ruling 37). Offered beside a page with no chat; beside a chat, the chat is already there.
 */
function ChatAboutFileButton({ onClick }: { onClick: () => void }) {
  const slot = usePanelControlsSlot();
  return (
    <PanelBandControls slot={slot ?? null}>
      <button type="button" onClick={onClick} className={PANEL_BAND_BUTTON} title="Chat about this file" aria-label="Chat about this file">
        <MessageSquare className="h-4 w-4" aria-hidden="true" />
      </button>
    </PanelBandControls>
  );
}

/**
 * The managed browser's live view. A fresh viewer document per open and per
 * reload, as `preview_url`'s cacheBust gave it: noVNC restores stale state
 * from a cached document otherwise.
 */
function BrowserTab({ url, reloadAt, visible, onClose }: { url: string; reloadAt: number; visible: boolean; onClose: () => void }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new document per reload is the point
  const freshUrl = useMemo(() => withPreviewCacheBuster(url), [url, reloadAt]);
  const ownSite = useOnEasysOwnSite(url);
  return <UrlPreviewPane url={freshUrl} refreshNonce={reloadAt} onClose={onClose} browserLogin={ownSite} active={visible} />;
}

/**
 * A page. A page on Player One's own site that is the browser-login view still gets
 * the browser controls, in case it was opened as a page; a page on any other
 * origin never does, whatever its path looks like (the 2026-10-13 review).
 */
function PageTab({
  url,
  tab,
  visible,
  refreshNonce,
  onClose,
  panels,
}: {
  url: string;
  tab: PanelTab;
  visible: boolean;
  refreshNonce: number;
  onClose: () => void;
  panels: PanelsApi;
}) {
  const ownSite = useOnEasysOwnSite(url);
  // A page on this site that the person moved on in (a hosted site's links):
  // where it is now is saved and told to the agent, and a reload or the flap
  // brings the tab back there (private-repo/1p/plans/panels/ phase 2). A page on this
  // origin is read from its frame; a hosted site, served from an address of its
  // own, says where it is in a message. Any other site's location
  // is the browser's secret.
  const [shownUrl] = useState(() => restoredPageUrl(url, tab.view?.url));
  // The page of the site on show, for which of its files are watched.
  const [pageAt, setPageAt] = useState(shownUrl);
  const lastAtRef = useRef<string | null>(null);
  const frameHostRef = useRef<HTMLDivElement>(null);
  const noteLocation = useCallback(
    (at: string) => {
      if (at === lastAtRef.current) return;
      const first = lastAtRef.current === null;
      lastAtRef.current = at;
      const start = sameOriginPath(url);
      // The first load is where the tab was put; only a move from there is news.
      if (first && (at === start || at === tab.view?.url)) return;
      panels.saveView(tab.id, { url: at === start ? null : at });
    },
    [panels, tab.id, tab.view?.url, url],
  );
  const onFrameLoad = useCallback(
    (event: React.SyntheticEvent<HTMLDivElement>) => {
      const frame = event.target;
      if (!(frame instanceof HTMLIFrameElement)) return;
      let at: string;
      try {
        const location = frame.contentWindow?.location;
        if (!location || location.origin !== window.location.origin) return;
        at = `${location.pathname}${location.search}${location.hash}`;
      } catch {
        return;
      }
      noteLocation(at);
    },
    [noteLocation],
  );
  // Only this tab's own frame is heard, and only about a page inside the site
  // the tab opened (`hostedPageLocationOf` checks the path the page sends).
  useEffect(() => {
    const ownPath = sameOriginPath(url);
    // A site opened by its address on the content host is known by its folder, and heard from that host alone.
    const elsewhere = ownPath === null && tab.source.folder !== undefined ? parsedUrl(url) : null;
    const site = hostedSiteOf(ownPath ?? (elsewhere && pathOf(elsewhere)));
    if (!site) return;
    const onMessage = (event: MessageEvent) => {
      const frame = frameHostRef.current?.querySelector("iframe");
      if (!frame || event.source !== frame.contentWindow) return;
      if (elsewhere && event.origin !== elsewhere.origin) return;
      const at = hostedPageLocationOf(event.data, site);
      if (!at) return;
      setPageAt(at);
      if (ownPath) noteLocation(at);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [url, tab.source.folder, noteLocation]);
  return (
    <div ref={frameHostRef} className="h-full" onLoadCapture={onFrameLoad}>
      <UrlPreviewPane
        url={shownUrl}
        block={tab.source.blocked ?? null}
        watchWorkspaceId={tab.source.workspaceId ?? null}
        watchPage={hostedPageFile(pageAt, tab.source.folder)}
        watchFolder={tab.source.folder}
        refreshNonce={refreshNonce}
        onClose={onClose}
        browserLogin={ownSite}
        active={visible}
      />
    </div>
  );
}

function parsedUrl(url: string): URL | null {
  try {
    return new URL(url, window.location.href);
  } catch {
    return null;
  }
}

/** A URL's path. A hosted site's address without its last slash gets it, as the server's redirect gives it. */
function pathOf(parsed: URL): string {
  return `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/^\/__files__\/[^/?#]+(?=[?#]|$)/, "$&/");
}

/** A URL as a path on this origin, or null when it is on another. */
function sameOriginPath(url: string): string | null {
  const parsed = parsedUrl(url);
  return parsed?.origin === window.location.origin ? pathOf(parsed) : null;
}

/**
 * Where a page tab opens: the page the person last moved to, when it is on
 * this site and inside the same hosted site (`/__files__/<site>/`) as the page
 * the tab was opened with; otherwise the page it was opened with.
 */
function restoredPageUrl(url: string, saved: unknown): string {
  const start = sameOriginPath(url);
  if (typeof saved !== "string" || !start || !saved.startsWith("/")) return url;
  const site = hostedSiteOf(start);
  return site && saved.startsWith(site) ? saved : url;
}

/** Whether a URL is on Player One's own site: the page's origin or the gateway's. Only there do the browser controls and the clipboard bridge apply. */
function useOnEasysOwnSite(url: string): boolean {
  const gateway = useGateway();
  return useMemo(() => {
    try {
      const origin = new URL(url, window.location.href).origin;
      const gatewayOrigin = gateway?.httpBaseUrl ? new URL(gateway.httpBaseUrl).origin : null;
      return origin === window.location.origin || origin === gatewayOrigin;
    } catch {
      return false;
    }
  }, [url, gateway]);
}

/**
 * A flow in the visualiser. The visualiser keeps its sub-flow stack in the
 * right-panel context, so the visible flow tab points that stack at its own
 * flow when it becomes visible.
 */
function FlowTab({
  workspaceId,
  path,
  title,
  visible,
  onClose,
}: {
  workspaceId: string;
  path: string;
  title: string;
  visible: boolean;
  onClose: () => void;
}) {
  const { flowdownTarget, openFlowdown } = useRightPanel();
  const root = flowdownTarget?.stack[0];
  const showsThisFlow = root?.workspaceId === workspaceId && root?.path === path;
  useEffect(() => {
    if (visible && !showsThisFlow) openFlowdown({ workspaceId, path }, title);
  }, [visible, showsThisFlow, openFlowdown, workspaceId, path, title]);
  const frame = showsThisFlow ? flowdownTarget?.stack[flowdownTarget.stack.length - 1] : undefined;
  return frame ? (
    <Suspense fallback={null}>
      <FlowdownPane frame={frame} mode="wide" onClose={onClose} />
    </Suspense>
  ) : null;
}

/** The agent template catalogue. Opening it starts the forge session the catalogue's skills ride on. */
function ForgeTab({ templateId, sessionKey, onClose }: { templateId?: string; sessionKey?: string; onClose: () => void }) {
  const gw = useGateway();
  useEffect(() => {
    if (gw && sessionKey) gw.request("forge.session.activate", { sessionKey }).catch(() => undefined);
  }, [gw, sessionKey]);
  useEffect(() => {
    if (!templateId) return;
    // One tick for the pane to subscribe to the bus.
    const timer = setTimeout(() => panelCommandBus.dispatch({ kind: "forge", type: "select_template", templateId }), 80);
    return () => clearTimeout(timer);
  }, [templateId]);
  return <ForgePane onClose={onClose} />;
}

function Unsupported({ tab }: { tab: PanelTab }): ReactNode {
  return (
    <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
      This tab ({tab.kind}) cannot be shown here.
    </div>
  );
}
