import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Expand, ExternalLink, Shrink, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useGateway } from "@/gateway/hooks";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import UrlPreviewPane from "@/components/right-panel/UrlPreviewPane";
import FlowdownPane from "@/components/right-panel/FlowdownPane";
import ForgePane from "@/components/right-panel/ForgePane";
import ProviderApprovalPane from "@/components/right-panel/ProviderApprovalPane";
import { useRightPanel } from "@/components/right-panel/RightPanelContext";
import { withPreviewCacheBuster } from "@/components/right-panel/preview-url";
import WorkspaceExplorer from "@/components/workspace/WorkspaceExplorer";
import { PANEL_BAND_BUTTON, PanelControlsSlotProvider } from "./panel-controls-slot";
import type { PanelsApi } from "./usePanels";
import type { PanelTab } from "./types";

/**
 * The tabs beside the chat (planning/panels): the header band and the tabs
 * under it.
 *
 * The band (B3, B4) is 52px, the floating row's height, so the status corner's
 * bell sits at its right end without moving when the first tab opens: the band
 * keeps the corner's width clear on its right (`--shell-corner-w`, written by
 * the corner) and nothing floats over the preview (ruling 5). With one tab the
 * band shows its title; with two or more, the tab strip (ruling 4). The
 * visible tab's controls come from the tab itself through the controls slot
 * (`panel-controls-slot.tsx`), then fullscreen and close.
 *
 * Every tab stays mounted and is only hidden when another is visible (B8): an
 * iframe moved or remounted reloads, and a noVNC session would drop.
 */

const BAND_HEIGHT = "h-[52px]";

export default function PanelHost({ panels, sessionKey, className }: { panels: PanelsApi; sessionKey?: string; className?: string }) {
  const { state, activeTab, focus, close } = panels;
  const hostRef = useRef<HTMLDivElement>(null);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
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

  return (
    <div
      ref={hostRef}
      data-panels-host=""
      className={cn("flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-card", className)}
    >
      <div
        data-panels-band=""
        className={cn(
          BAND_HEIGHT,
          // The corner's bell floats over the band's right end; its width is kept clear here.
          "flex shrink-0 items-center gap-2 border-b border-border bg-card pl-3 pr-[calc(var(--shell-corner-w,44px)+20px)]",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center">
          {state.tabs.length >= 2 ? (
            <TabStrip tabs={state.tabs} activeTabId={state.activeTabId} onFocus={focus} onClose={close} />
          ) : activeTab ? (
            <span data-panels-title="" className="truncate text-sm font-medium text-foreground" title={activeTab.title}>
              {activeTab.title}
            </span>
          ) : null}
        </div>
        <div ref={setSlot} data-panels-controls="" className="flex shrink-0 items-center gap-1" />
        <div className="flex shrink-0 items-center gap-1">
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
          <button
            type="button"
            onClick={toggleFullscreen}
            className={PANEL_BAND_BUTTON}
            title={fullscreen ? "Exit full screen" : "Full screen"}
            aria-label={fullscreen ? "Exit full screen" : "Full screen"}
          >
            {fullscreen ? <Shrink className="h-4 w-4" aria-hidden="true" /> : <Expand className="h-4 w-4" aria-hidden="true" />}
          </button>
          {activeTab ? (
            <button
              type="button"
              onClick={() => close(activeTab.id)}
              className={PANEL_BAND_BUTTON}
              title="Close tab"
              aria-label={`Close ${activeTab.title}`}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
      <div className="relative min-h-0 flex-1">
        {state.tabs.map((tab) => {
          const visible = tab.id === state.activeTabId;
          return (
            <div key={tab.id} data-panel-tab={tab.id} className={visible ? "absolute inset-0" : "hidden"} aria-hidden={!visible}>
              <PanelControlsSlotProvider slot={visible ? slot : null}>
                <PanelTabContent tab={tab} visible={visible} panels={panels} sessionKey={sessionKey} />
              </PanelControlsSlotProvider>
            </div>
          );
        })}
      </div>
    </div>
  );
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

function TabStrip({
  tabs,
  activeTabId,
  onFocus,
  onClose,
}: {
  tabs: PanelTab[];
  activeTabId: string | null;
  onFocus: (id: string) => void;
  onClose: (id: string) => void;
}) {
  return (
    <div role="tablist" aria-label="Tabs" className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
      {tabs.map((tab) => {
        const active = tab.id === activeTabId;
        return (
          <div
            key={tab.id}
            className={cn(
              "group flex h-8 min-w-0 max-w-[12rem] shrink-0 items-center rounded-full [corner-shape:round] text-sm transition-colors",
              // The hairline gives the selected tab its edge in dark, where the Hover tone sits close to the band's card.
              active ? "bg-accent font-medium text-foreground ring-1 ring-inset ring-border" : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <button
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onFocus(tab.id)}
              className="min-w-0 truncate pl-3 pr-1 text-left"
              title={tab.title}
            >
              {tab.title}
            </button>
            <button
              type="button"
              onClick={() => onClose(tab.id)}
              className={cn(
                "mr-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full [corner-shape:round] text-muted-foreground hover:bg-background hover:text-foreground",
                active ? "" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
              )}
              aria-label={`Close ${tab.title}`}
              title="Close tab"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

function PanelTabContent({ tab, visible, panels, sessionKey }: { tab: PanelTab; visible: boolean; panels: PanelsApi; sessionKey?: string }) {
  const onClose = useCallback(() => panels.close(tab.id), [panels, tab.id]);
  const refreshNonce = tab.reloadAt ?? 0;
  const { workspaceId, path, url } = tab.source;

  const openFileInTab = useCallback(
    (filePath: string) => {
      if (!workspaceId) return;
      const name = filePath.split("/").pop() || filePath;
      void panels.open({ kind: "file", title: name.slice(0, 24), source: { workspaceId, path: filePath } });
    },
    [panels, workspaceId],
  );

  switch (tab.kind) {
    case "file":
      return workspaceId && path ? (
        <FilePreviewPane
          target={{ workspaceId, path }}
          mode="wide"
          onClose={onClose}
          refreshNonce={refreshNonce}
          onOpenPath={openFileInTab}
        />
      ) : (
        <Unsupported tab={tab} />
      );
    case "folder":
      return workspaceId ? (
        <WorkspaceExplorer namedWorkspaceId={workspaceId} initialPath={path} mode="compact" className="h-full" />
      ) : (
        <Unsupported tab={tab} />
      );
    case "url":
      return url ? (
        <PageTab url={url} tab={tab} visible={visible} refreshNonce={refreshNonce} onClose={onClose} />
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
    default:
      return <Unsupported tab={tab} />;
  }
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
 * A page. A page on Easy's own site that is the browser-login view still gets
 * the browser controls, in case it was opened as a page; a page on any other
 * origin never does, whatever its path looks like (the 2026-10-13 review).
 */
function PageTab({
  url,
  tab,
  visible,
  refreshNonce,
  onClose,
}: {
  url: string;
  tab: PanelTab;
  visible: boolean;
  refreshNonce: number;
  onClose: () => void;
}) {
  const ownSite = useOnEasysOwnSite(url);
  return (
    <UrlPreviewPane
      url={url}
      block={tab.source.blocked ?? null}
      watchWorkspaceId={tab.source.workspaceId ?? null}
      refreshNonce={refreshNonce}
      onClose={onClose}
      browserLogin={ownSite}
      active={visible}
    />
  );
}

/** Whether a URL is on Easy's own site: the page's origin or the gateway's. Only there do the browser controls and the clipboard bridge apply. */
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
  return frame ? <FlowdownPane frame={frame} mode="wide" onClose={onClose} /> : null;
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
