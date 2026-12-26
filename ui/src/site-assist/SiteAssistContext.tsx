/* eslint-disable react-refresh/only-export-components */
// ---------------------------------------------------------------------------
// Site Assist -- registration stack, resolver, and panel state
// ---------------------------------------------------------------------------
//
// Pages, tabs, and modals register their SiteAssistDefinition while mounted
// (useAssistDefinition / useAssistDefinitions). The resolver picks the
// topmost active surface (modal > tab > page) and falls back to the built-in
// generic definition, so the assist button works everywhere unless a surface
// opts out with `hidden`.
//
// The active definition is mirrored into a module-level snapshot (same
// pattern as forgeContextBus) so the panel's transformUserMessage can read
// it synchronously at send time without re-memoising on every state tick.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  GENERIC_ASSIST_DEFINITION,
  type SiteAssistDefinition,
} from "./schema";
import { useLocation } from "react-router-dom";
import { useIsMobile } from "@/hooks/use-mobile";
import { isAdminPath } from "@/lib/admin-routes";
import { isWideViewport } from "@/hooks/use-viewport";

export type AssistSurface = "page" | "tab" | "modal";
export type ResolvedPresentation = "push" | "squeeze" | "overlay";
export type AssistPromptMode = "send" | "draft";

/**
 * What an `openWithPrompt` call did: `queued` hands the prompt to the panel
 * (sent once it is connected, or prefilled for a draft); `already-sent` only
 * opened the panel, because the same prompt from the same surface went last
 * time; `none` did nothing (an empty or unknown prompt). A caller uses it to
 * say so rather than leave a click looking inert.
 */
export type AssistPromptOutcome = "queued" | "already-sent" | "none";
/** "chat" is the full assistant; "greeter" is the lightweight auto-opened
 *  info state -- no session minted, no chat runtime mounted -- until the
 *  operator engages. */
export type AssistPanelMode = "chat" | "greeter";

// ---------------------------------------------------------------------------
// Persisted state -- the continual assist session survives reloads
// ---------------------------------------------------------------------------

const STORAGE_KEY = "player-one.siteAssist.v1";

interface StoredAssistState {
  /** Key of the continual site-assist session on the main agent. Per device
   *  until session tags land (see private-repo/1p/plans/site-assist/PLAN.md). */
  sessionKey?: string;
  /** True once the session's first assist turn has carried the full
   *  ui-assistant load instruction; later turns only get the hint. */
  bootstrapped?: boolean;
  /** Operator-chosen panel width (drag-resize). Overrides the definition's
   *  width preset once set. */
  widthPx?: number;
  /** Surface the previous assist turn was sent from -- lets the next turn
   *  tell the agent the operator has moved, across reloads too. */
  lastSent?: { defId: string; title: string; path: string };
  /** The workspace file this conversation is about, when it was started from
   *  a file tab's "Chat about this file" (private-repo/1p/plans/panels/ ruling 37). */
  about?: AssistFileFocus;
}

/** A workspace file a side chat conversation is about. */
export type AssistFileFocus = { workspaceId: string; path: string; workspaceName?: string };

function loadStored(): StoredAssistState {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as StoredAssistState) : {};
  } catch {
    return {};
  }
}

function saveStored(patch: Partial<StoredAssistState>): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadStored(), ...patch }));
  } catch {
    /* private mode -- the session just won't persist */
  }
}

// ---------------------------------------------------------------------------
// Send-time snapshot (module-level, read imperatively by the panel)
// ---------------------------------------------------------------------------

interface SendSnapshot {
  def: SiteAssistDefinition;
  bootstrapped: boolean;
}

let sendSnapshot: SendSnapshot = {
  def: GENERIC_ASSIST_DEFINITION,
  bootstrapped: loadStored().bootstrapped === true,
};

let lastSentLocation = loadStored().lastSent ?? null;

/** The file the conversation is about, and whether the person saved it since the last message: both ride on the next turn's marker. */
let fileFocus: AssistFileFocus | null = loadStored().about ?? null;
let fileSavedSince = false;

function sameFile(a: AssistFileFocus | null, b: { workspaceId: string; path: string }): boolean {
  return !!a && a.workspaceId === b.workspaceId && a.path === b.path;
}

/** Visible `data-assist-surface` markers in DOM order (outermost first).
 *  The common fallback marking: any page, tab, or modal can set the
 *  attribute on its content root and the assistant knows where the
 *  operator is even without a definition. */
function collectSurfaceMarkers(): string[] {
  try {
    const labels: string[] = [];
    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>("[data-assist-surface]"),
    )) {
      if (el.getClientRects().length === 0) continue; // hidden / unmounted-from-view
      const label = el.dataset.assistSurface?.trim();
      if (label && !labels.includes(label)) labels.push(label);
    }
    return labels;
  } catch {
    return [];
  }
}

export interface SiteAssistTurnSnapshot {
  def: SiteAssistDefinition;
  /** Current UI location (path + query) at send time. */
  path: string;
  /** Visible on-screen surface markers (data-assist-surface), outermost
   *  first. Fallback location signal for surfaces without a definition. */
  markers: string[];
  /** True when this is the first assist turn from this surface (first ever,
   *  or the operator entered it since the previous turn). The marker carries
   *  the surface brief (summary/notes/context) only then, so repeat messages
   *  from the same page stay slim. Navigation alone never sends anything --
   *  the agent learns about moves from the marker on the next message. */
  surfaceChanged: boolean;
  /** The workspace file the conversation is about, with whether it was saved since the previous message. */
  file?: AssistFileFocus & { savedSinceLastMessage?: true };
}

/** Snapshot everything one assist turn needs, exactly once per send: the
 *  active definition, the live path, visible markers, and whether the
 *  operator entered this surface since the previous turn. Both send paths
 *  (composer transform + programmatic prompts) go through here so they can
 *  never drift. */
export function takeSiteAssistTurn(): SiteAssistTurnSnapshot {
  const path = `${window.location.pathname}${window.location.search}`;
  const { def } = sendSnapshot;
  const surfaceChanged = !lastSentLocation || lastSentLocation.defId !== def.id;
  lastSentLocation = { defId: def.id, title: def.title, path };
  saveStored({ lastSent: lastSentLocation, bootstrapped: true });
  if (!sendSnapshot.bootstrapped) sendSnapshot = { ...sendSnapshot, bootstrapped: true };
  const file = fileFocus ? { ...fileFocus, ...(fileSavedSince ? { savedSinceLastMessage: true as const } : {}) } : undefined;
  fileSavedSince = false;
  return { def, path, markers: collectSurfaceMarkers(), surfaceChanged, ...(file ? { file } : {}) };
}

/** The next message is the first of its conversation: it carries the surface brief again. */
export function restartSiteAssistTurns(): void {
  lastSentLocation = null;
  sendSnapshot = { ...sendSnapshot, bootstrapped: false };
  saveStored({ lastSent: undefined, bootstrapped: false });
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

interface RegistryEntry {
  uid: number;
  def: SiteAssistDefinition;
  surface: AssistSurface;
}

interface PendingPrompt {
  text: string;
  mode: AssistPromptMode;
  /** Monotonic id so the panel bridge can consume each prompt exactly once. */
  seq: number;
}

interface SiteAssistContextValue {
  /** Reported by <SiteAssistRouteSync>; see the routePathname state. */
  setRoutePathname: (pathname: string) => void;
  isOpen: boolean;
  open: () => void;
  close: () => void;
  toggle: () => void;
  /** Greeter (auto-opened info state) vs the full chat. */
  panelMode: AssistPanelMode;
  /** The registered definition that requested auto-open, if any. */
  autoOpenDefinition: SiteAssistDefinition | null;

  /** Topmost registered definition, or the generic fallback. Never null. */
  activeDefinition: SiteAssistDefinition;
  /** True when a modal surface is registered (forces push presentation). */
  hasModal: boolean;

  presentation: ResolvedPresentation;
  widthPx: number;
  /** Set the panel width (drag-resize). Clamped; pass persist on release so
   *  intermediate drag frames don't hammer localStorage. */
  setPanelWidthPx: (px: number, opts?: { persist?: boolean }) => void;
  /** True while the operator is dragging the resize handle -- consumers
   *  should suspend width/margin transitions so the page tracks 1:1. */
  isResizing: boolean;
  setResizing: (resizing: boolean) => void;
  /** Right offset for the whole app shell (push mode). 0 when closed. */
  shellOffsetPx: number;
  /** Right offset for the content area only (squeeze mode). 0 when closed. */
  mainOffsetPx: number;

  /** Open the panel and fire a prompt: free text, or a predefined prompt by
   *  id from the active definition. */
  openWithPrompt: (
    input: string | { promptId: string },
    opts?: { mode?: AssistPromptMode; forceSend?: boolean },
  ) => AssistPromptOutcome;
  pendingPrompt: PendingPrompt | null;
  consumePendingPrompt: () => PendingPrompt | null;

  /** Persisted key of the continual assist session (undefined until the
   *  panel is first opened). */
  sessionKey: string | undefined;
  /** Mint + persist the assist session key if none is stored yet. Called by
   *  the panel as soon as it knows the main agent -- session reuse must NOT
   *  depend on onChatStarted, which only fires on composer/audio sends and
   *  is bypassed by programmatic prompt sends. */
  ensureSessionKey: (agentId: string) => string;
  /** Wire to AgentRuntimeProvider's onChatStarted (belt and braces). */
  onSessionStarted: (sessionKey: string) => void;

  /** The file the open conversation is about, if it was started from a file tab. */
  aboutFile: AssistFileFocus | null;
  /**
   * "Chat about this file" (private-repo/1p/plans/panels/ ruling 37): open the side chat on
   * a conversation about a workspace file. The conversation about that file
   * comes back if it is the one open; any other file starts a new one. Only a
   * key is made here: nothing is stored until the first message.
   */
  chatAboutFile: (file: AssistFileFocus) => void;
  /** Leave the open conversation as it is and start another in its place, about the same file if it had one. */
  startNewConversation: () => void;
  /** A file was saved in a tab: if the conversation is about it, the next message tells the agent to read it again. */
  noteFileSaved: (file: { workspaceId: string; path: string }) => void;

  /** Register a definition while a surface is mounted; returns unregister.
   *  Prefer the useAssistDefinition / useAssistDefinitions hooks. */
  register: (def: SiteAssistDefinition, surface: AssistSurface) => () => void;
}

/** Exported for the dev-cards galleries, which stand in for the side chat; the app reads it through the hooks below. */
export const SiteAssistContext = createContext<SiteAssistContextValue | null>(null);

const SURFACE_PRECEDENCE: Record<AssistSurface, number> = { page: 0, tab: 1, modal: 2 };
const PANEL_WIDTHS_PX = { sm: 368, md: 442, lg: 515 } as const;

export const MIN_PANEL_WIDTH_PX = 300;
export const MAX_PANEL_WIDTH_PX = 800;

function clampPanelWidth(px: number): number {
  // Leave the page at least ~360px of room on small desktop windows.
  const viewportMax =
    typeof window !== "undefined" ? Math.max(MIN_PANEL_WIDTH_PX, window.innerWidth - 360) : MAX_PANEL_WIDTH_PX;
  return Math.round(Math.min(MAX_PANEL_WIDTH_PX, viewportMax, Math.max(MIN_PANEL_WIDTH_PX, px)));
}

let nextUid = 1;
let nextPromptSeq = 1;

/** Last auto-sent opening prompt. Re-firing the identical prompt from the
 *  same surface is a no-op open (no duplicate agent turn) -- the send-time
 *  context buffer already tells the agent where the operator is if they
 *  type instead. */
let lastAutoPrompt: { text: string; defId: string; path: string } | null = null;

function resolveActive(entries: RegistryEntry[]): SiteAssistDefinition {
  let best: RegistryEntry | null = null;
  for (const entry of entries) {
    if (
      !best ||
      SURFACE_PRECEDENCE[entry.surface] > SURFACE_PRECEDENCE[best.surface] ||
      (SURFACE_PRECEDENCE[entry.surface] === SURFACE_PRECEDENCE[best.surface] &&
        entry.uid > best.uid)
    ) {
      best = entry;
    }
  }
  return best?.def ?? GENERIC_ASSIST_DEFINITION;
}

export function SiteAssistProvider({ children }: { children: ReactNode }) {
  const [entries, setEntries] = useState<RegistryEntry[]>([]);
  // On its own it opens beside an Admin page only where the page keeps a
  // readable column (isWideViewport); below that it waits for the Help button.
  const [isOpen, setIsOpen] = useState(() => (
    typeof window !== "undefined"
    && isAdminPath(window.location.pathname)
    && isWideViewport()
  ));
  // The current route, reported by <SiteAssistRouteSync> from inside the
  // router. This provider is mounted ABOVE <BrowserRouter> (plenty of things
  // between the two consume assist context), so it cannot call useLocation
  // itself. The initial value covers the first render, before the sync child
  // has mounted.
  const [routePathname, setRoutePathname] = useState(() => window.location.pathname);
  const [panelMode, setPanelMode] = useState<AssistPanelMode>("chat");
  const [pendingPrompt, setPendingPrompt] = useState<PendingPrompt | null>(null);
  // Mirror of pendingPrompt for synchronous one-shot consumption -- reading
  // state out of a setState updater is not guaranteed to run synchronously.
  const pendingPromptRef = useRef<PendingPrompt | null>(null);
  const [sessionKey, setSessionKey] = useState<string | undefined>(() => loadStored().sessionKey);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const [aboutFile, setAboutFile] = useState<AssistFileFocus | null>(() => fileFocus);
  const [userWidthPx, setUserWidthPx] = useState<number | undefined>(() => loadStored().widthPx);
  const [isResizing, setIsResizing] = useState(false);
  // Site assist is desktop-only for now. The floating button and the panel
  // already bail on mobile, but the auto-open still flips `isOpen` true and the
  // squeeze/push offset shoves the page sideways -- leaving cramped content and
  // a blank gutter where the (hidden) panel would be. Gate the offsets and the
  // auto-open on this.
  const isMobile = useIsMobile();

  const register = useCallback((def: SiteAssistDefinition, surface: AssistSurface) => {
    const entry: RegistryEntry = { uid: nextUid++, def, surface };
    setEntries((prev) => [...prev, entry]);
    return () => setEntries((prev) => prev.filter((e) => e.uid !== entry.uid));
  }, []);

  const activeDefinition = useMemo(() => resolveActive(entries), [entries]);
  const hasModal = useMemo(() => entries.some((e) => e.surface === "modal"), [entries]);

  // Mirror the active definition for send-time reads.
  useEffect(() => {
    sendSnapshot = { ...sendSnapshot, def: activeDefinition };
  }, [activeDefinition]);

  // Presentation: the definition hints, the UI decides. A registered modal
  // forces push so the modal stays usable; `auto` resolves to squeeze (the
  // wide-preview treatment) on regular pages.
  const presentation = useMemo<ResolvedPresentation>(() => {
    if (hasModal) return "push";
    const hint = activeDefinition.panel?.presentation ?? "auto";
    return hint === "auto" ? "squeeze" : hint;
  }, [hasModal, activeDefinition]);

  // Operator-chosen width (drag-resize, persisted) wins over the active
  // definition's preset.
  const widthPx = clampPanelWidth(userWidthPx ?? PANEL_WIDTHS_PX[activeDefinition.panel?.width ?? "md"]);
  const shellOffsetPx = !isMobile && isOpen && presentation === "push" ? widthPx : 0;
  const mainOffsetPx = !isMobile && isOpen && presentation === "squeeze" ? widthPx : 0;

  const setPanelWidthPx = useCallback((px: number, opts?: { persist?: boolean }) => {
    const clamped = clampPanelWidth(px);
    setUserWidthPx(clamped);
    if (opts?.persist) saveStored({ widthPx: clamped });
  }, []);

  // Auto-open greeter: a surface can request the panel to open in a
  // lightweight info state (panel.autoOpen). Closing it means "not now" --
  // suppressed until the operator leaves the auto-open surface and returns.
  const autoOpenDefinition = useMemo(
    () => entries.find((e) => e.def.panel?.autoOpen)?.def ?? null,
    [entries],
  );
  const autoOpenDefinitionRef = useRef(autoOpenDefinition);
  autoOpenDefinitionRef.current = autoOpenDefinition;
  const autoOpenSuppressedRef = useRef(false);
  // True while the panel is showing because a surface auto-opened it and the
  // operator has not yet taken it over (by opening it themselves or sending a
  // prompt). An auto-opened panel closes when its surface goes away; an
  // operator-owned one follows them across the app.
  const autoOpenedRef = useRef(
    typeof window !== "undefined" && isAdminPath(window.location.pathname),
  );
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  const panelModeRef = useRef(panelMode);
  panelModeRef.current = panelMode;

  const open = useCallback(() => {
    autoOpenedRef.current = false;
    setPanelMode("chat");
    setIsOpen(true);
  }, []);
  const close = useCallback(() => {
    if (autoOpenDefinitionRef.current) autoOpenSuppressedRef.current = true;
    setIsOpen(false);
  }, []);
  const toggle = useCallback(() => {
    if (isOpenRef.current) close();
    else open();
  }, [open, close]);

  // Entering Admin opens the panel; leaving Admin closes it. Driven by the
  // route TRANSITION, not by which definitions happen to be mounted, so it is
  // the same on every Admin page including the ones with no definition of their
  // own. Moving between Admin pages is not a transition, so a panel the
  // operator closed stays closed until they leave and come back.
  const wasAdminRef = useRef(isAdminPath(routePathname));
  // Layout effect for the same reason as SiteAssistRouteSync: the column must
  // be reserved in the same pre-paint pass as the route change. Measured
  // before this pair of changes, the Admin page painted at full width for one
  // frame (1192px) and then narrowed (750px) when this ran post-paint.
  useLayoutEffect(() => {
    const nowAdmin = isAdminPath(routePathname);
    if (nowAdmin === wasAdminRef.current) return;
    wasAdminRef.current = nowAdmin;
    if (isMobile) return;
    if (nowAdmin) {
      autoOpenSuppressedRef.current = false;
      // Too narrow for the page and the panel side by side: it waits for the
      // Help button, and the Admin pages' own auto-open stays off below too.
      if (!isWideViewport()) {
        autoOpenSuppressedRef.current = true;
        return;
      }
      autoOpenedRef.current = true;
      setPanelMode(sessionKeyRef.current ? "chat" : "greeter");
      // Open once the panel can actually paint. Opening first resized the
      // shell around a panel that was still a null Suspense fallback, so the
      // page moved and the panel arrived after it. Warm cache settles in a
      // microtask; a cold one waits exactly as long as the chunk takes.
      //
      // Not an effect cleanup: moving between Admin pages re-runs this effect,
      // and a cleanup would cancel the open that the arrival into Admin
      // started. The token only changes when the boundary is actually crossed.
      // Synchronous. Reserving the column in the same commit as the route
      // change is what stops the page laying out full width and then narrowing
      // -- the panel is in place when the page arrives, not after it. The
      // chunk is preloaded at idle (see DeferredSiteAssistPanel), so its frame
      // paints with it rather than a beat later.
      setIsOpen(true);
      return;
    }
    autoOpenedRef.current = false;
    setIsOpen(false);
  }, [isMobile, routePathname]);

  useEffect(() => {
    if (isMobile) return; // on a phone the chat takes the page, so only a tap opens it
    if (!autoOpenDefinition) {
      // Admin is one auto-open AREA, not a set of independent auto-open pages.
      // Without this, the panel closes on any Admin page that has no assist
      // definition (System Logs, Voice Harness) and blinks on any page that
      // swaps between two definitions (Vault's list vs item), because
      // `autoOpenDefinition` is briefly null between them. Closing also resizes
      // the shell, so the blink came with a page jump.
      if (isAdminPath(routePathname)) return;
      autoOpenSuppressedRef.current = false;
      // An auto-opened panel follows its surface: leaving the area closes it,
      // whether it landed on the greeter or resumed a chat. A panel the
      // operator opened or engaged (open/openWithPrompt clear the flag) stays
      // open wherever they go.
      if (autoOpenedRef.current && isOpenRef.current) {
        autoOpenedRef.current = false;
        setIsOpen(false);
      }
      return;
    }
    if (isOpenRef.current || autoOpenSuppressedRef.current) return;
    if (!isWideViewport()) return;
    // If the operator already has a site-assist conversation, resume it
    // straight away rather than showing the greeter -- the session exists,
    // so there is no work to defer. The greeter is only for a first visit
    // with no chat yet (where it avoids minting an empty session on a
    // passive page open).
    autoOpenedRef.current = true;
    setPanelMode(sessionKeyRef.current ? "chat" : "greeter");
    setIsOpen(true);
  }, [autoOpenDefinition, isMobile, routePathname]);

  const activeDefinitionRef = useRef(activeDefinition);
  activeDefinitionRef.current = activeDefinition;

  const openWithPrompt = useCallback(
    (
      input: string | { promptId: string },
      opts?: { mode?: AssistPromptMode; forceSend?: boolean },
    ): AssistPromptOutcome => {
      let text: string;
      let mode = opts?.mode;
      if (typeof input === "string") {
        text = input;
      } else {
        const prompt = activeDefinitionRef.current.prompts?.find((p) => p.id === input.promptId);
        if (!prompt) {
          console.warn(
            `[site-assist] Unknown promptId "${input.promptId}" on definition "${activeDefinitionRef.current.id}"`,
          );
          return "none";
        }
        text = prompt.prompt;
        mode = mode ?? prompt.mode;
      }
      if (!text.trim()) return "none";
      const resolvedMode = mode ?? "send";
      if (resolvedMode === "send") {
        // Same prompt from the same surface as the previous auto-send: just
        // open and wait instead of re-submitting (repeat clicks would
        // otherwise spam the transcript and burn agent turns).
        const path = `${window.location.pathname}${window.location.search}`;
        const defId = activeDefinitionRef.current.id;
        if (
          !opts?.forceSend &&
          lastAutoPrompt &&
          lastAutoPrompt.text === text &&
          lastAutoPrompt.defId === defId &&
          lastAutoPrompt.path === path
        ) {
          autoOpenedRef.current = false;
          setPanelMode("chat");
          setIsOpen(true);
          return "already-sent";
        }
        lastAutoPrompt = { text, defId, path };
      }
      const prompt: PendingPrompt = { text, mode: resolvedMode, seq: nextPromptSeq++ };
      pendingPromptRef.current = prompt;
      setPendingPrompt(prompt);
      // Firing a prompt is the operator taking the panel over -- it engages the
      // full chat and no longer auto-closes when they leave the surface.
      autoOpenedRef.current = false;
      setPanelMode("chat");
      setIsOpen(true);
      return "queued";
    },
    [],
  );

  const consumePendingPrompt = useCallback((): PendingPrompt | null => {
    const taken = pendingPromptRef.current;
    pendingPromptRef.current = null;
    if (taken) setPendingPrompt(null);
    return taken;
  }, []);

  const ensureSessionKey = useCallback((agentId: string): string => {
    if (sessionKeyRef.current) return sessionKeyRef.current;
    // Same key shape AgentRuntimeProvider generates; minting it here lets us
    // persist it before any message is sent, so reopening the panel always
    // resumes the same session.
    const key = `agent:${agentId}:aa:${crypto.randomUUID()}`;
    sessionKeyRef.current = key;
    setSessionKey(key);
    saveStored({ sessionKey: key });
    return key;
  }, []);

  const onSessionStarted = useCallback((key: string) => {
    sessionKeyRef.current = key;
    setSessionKey(key);
    saveStored({ sessionKey: key });
  }, []);

  // The panel mints the new key, as it does when it first opens; the first message carries the surface brief again.
  const startNewConversation = useCallback(() => {
    restartSiteAssistTurns();
    sessionKeyRef.current = undefined;
    setSessionKey(undefined);
    saveStored({ sessionKey: undefined });
  }, []);

  const chatAboutFile = useCallback((file: AssistFileFocus) => {
    if (!sameFile(fileFocus, file) || !sessionKeyRef.current) {
      // A new conversation: the panel mints its key when it opens, and the
      // first message carries the surface brief and the ui-assistant load again.
      fileFocus = file;
      fileSavedSince = false;
      restartSiteAssistTurns();
      sessionKeyRef.current = undefined;
      setSessionKey(undefined);
      setAboutFile(file);
      saveStored({ sessionKey: undefined, about: file });
    }
    autoOpenedRef.current = false;
    setPanelMode("chat");
    setIsOpen(true);
  }, []);

  const noteFileSaved = useCallback((file: { workspaceId: string; path: string }) => {
    if (sameFile(fileFocus, file)) fileSavedSince = true;
  }, []);

  const value = useMemo<SiteAssistContextValue>(
    () => ({
      setRoutePathname,
      isOpen,
      open,
      close,
      toggle,
      panelMode,
      autoOpenDefinition,
      activeDefinition,
      hasModal,
      presentation,
      widthPx,
      setPanelWidthPx,
      isResizing,
      setResizing: setIsResizing,
      shellOffsetPx,
      mainOffsetPx,
      openWithPrompt,
      pendingPrompt,
      consumePendingPrompt,
      sessionKey,
      ensureSessionKey,
      onSessionStarted,
      aboutFile,
      chatAboutFile,
      startNewConversation,
      noteFileSaved,
      register,
    }),
    [
      setRoutePathname,
      isOpen,
      open,
      close,
      toggle,
      panelMode,
      autoOpenDefinition,
      activeDefinition,
      hasModal,
      presentation,
      widthPx,
      setPanelWidthPx,
      isResizing,
      shellOffsetPx,
      mainOffsetPx,
      openWithPrompt,
      pendingPrompt,
      consumePendingPrompt,
      sessionKey,
      ensureSessionKey,
      onSessionStarted,
      aboutFile,
      chatAboutFile,
      startNewConversation,
      noteFileSaved,
      register,
    ],
  );

  return <SiteAssistContext.Provider value={value}>{children}</SiteAssistContext.Provider>;
}

export function useSiteAssist(): SiteAssistContextValue {
  const ctx = useContext(SiteAssistContext);
  if (!ctx) throw new Error("useSiteAssist must be used within SiteAssistProvider");
  return ctx;
}

/** The side chat, or null where there is none (a test, the Sidekick window). */
export function useOptionalSiteAssist(): SiteAssistContextValue | null {
  return useContext(SiteAssistContext);
}

/**
 * Register a definition while the calling surface is mounted. Definitions
 * should be module-scope constants (via defineAssist) so the identity is
 * stable and registration doesn't churn on re-render.
 */
export function useAssistDefinition(
  def: SiteAssistDefinition | null | undefined,
  surface: AssistSurface = "page",
): void {
  const { register } = useSiteAssist();
  useEffect(() => {
    if (!def) return undefined;
    return register(def, surface);
  }, [register, def, surface]);
}

/**
 * For files that own several surfaces (e.g. a tabbed page): registers only
 * the definition whose id matches `activeId`.
 */
export function useAssistDefinitions(
  defs: readonly SiteAssistDefinition[],
  activeId: string | null | undefined,
  surface: AssistSurface = "page",
): void {
  const active = useMemo(
    () => defs.find((d) => d.id === activeId) ?? null,
    [defs, activeId],
  );
  useAssistDefinition(active, surface);
}

/**
 * Feeds the current route into SiteAssistProvider.
 *
 * The provider is mounted above <BrowserRouter> — several things between the
 * two consume assist context — so it cannot call useLocation itself. Render
 * this once inside the router instead of reaching for window.location in an
 * effect, which is not reactive and only happens to be correct when a
 * navigation is what triggered that effect.
 */
export function SiteAssistRouteSync() {
  const { setRoutePathname } = useSiteAssist();
  const { pathname } = useLocation();
  // Layout effect, not effect: the report must land in the same pre-paint pass
  // as the route commit, or the Admin auto-open below runs a frame after the
  // page has already painted full width -- a visible reflow.
  useLayoutEffect(() => {
    setRoutePathname(pathname);
  }, [pathname, setRoutePathname]);
  return null;
}
