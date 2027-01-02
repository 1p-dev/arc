import { type MutableRefObject, type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BlankChatDraftSnapshot } from "@/lib/blank-chat-project-switch";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, MessageSquareText } from "lucide-react";
import { toast } from "sonner";
import { useJobsApi, type WorkspaceRef } from "@/gateway/jobsApi";
import Thread from "@/components/assistant-ui/thread";
import { ChatHeaderControls } from "@/components/assistant-ui/thread/ChatHeaderControls";
import { NewChatControls } from "@/components/assistant-ui/thread/NewChatControls";
import {
  AddAccountFromChatProvider,
  AddAiAccountButton,
  useAddAccountFromChat,
} from "@/components/add-account/AddAccountFromChat";
import { AgentSlider } from "@/components/chat/AgentSlider";
import type { WorkspaceOpenTarget } from "@/components/assistant-ui/thread";
import {
  type TransformAssistantText,
  type TransformUserMessage,
  AgentRuntimeProvider,
  type AutoSendMessageConfig,
} from "@/components/assistant-ui/AgentRuntimeProvider";
import type { ToolEventInfo, RunCompleteInfo } from "@/hooks/useChatSync";
import type { EntryNavigationTarget } from "@/components/assistant-ui/entry-navigation";
import { useSession, type SessionMessage } from "@/contexts/SessionContext";
import { GatewayContext } from "@/gateway/store";
import { useIsMobile } from "@/hooks/use-mobile";
import { buildForgeBootstrapMessage } from "@/lib/forgeBootstrap";
import { safeAppPath } from "@/lib/safe-app-path";
import { ONBOARDING_SESSION_KEY } from "@/lib/onboardingSession";
import { isSilentReplyStreamingPrefix } from "@/lib/sanitize-text";
import { cn } from "@/lib/utils";
import {
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { PanelResizeHandle } from "react-resizable-panels";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import type { ImperativePanelHandle } from "react-resizable-panels";
import { legacyArtifactsToMarkdown } from "./legacy-artifacts";
import { resolveToolInvocationPayload } from "./tool-result-payload";
import { RightPanelProvider, useRightPanel } from "@/components/right-panel";
import { setMobilePreviewActive } from "@/lib/mobile-preview-store";
import { setPanelsOpen } from "@/lib/panels-open-store";
import { readPanelsCollapsed, readTabsSeen, writePanelsCollapsed, writeTabsSeen } from "@/lib/chat-panels-memory";
import { setPanelsToggle } from "@/lib/panels-toggle-store";
import { onChatReveal, onPanelsReveal } from "@/lib/panels-reveal";
import PanelHost from "@/components/panels/PanelHost";
import { ChatPoolOnScreen } from "@/components/pools/ChatPoolOnScreen";
import { CHAT_SPLIT, readPanelsSplit, savePanelsSplit } from "@/components/panels/panels-split";
import { usePanelsSideValue } from "@/hooks/usePanelsSideValue";
import { clipTabTitle } from "@/components/panels/tab-title";
import { usePanels } from "@/components/panels/usePanels";
import { ChatItemsProvider } from "@/components/chat-items/ChatItemsProvider";
import { loadPanels } from "@/components/panels/panels-store";

import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { useGlobalVoiceSession } from "@/contexts/VoiceSessionContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import { flowdownContextBus } from "@/components/flowdown/flowdownContextBus";
import { forgeContextBus } from "@/components/right-panel/forgeContextBus";
import { appendSiteMarker } from "@/site-assist/site-marker";
import { getWorkspaceToolPanelIntent } from "./workspace-tool-routing";
import {
  sidekickAgentPreview,
  sidekickPreviewDestination,
  sidekickWorkspaceFileUrl,
  type SidekickPreviewSource,
} from "@/lib/sidekick-preview";
import { buildSidekickViewerUrl } from "@/lib/sidekick-viewer";
// The chip's icon and the opener's choice of tab kind share one rule (a name with an extension is a file).
import { isFlowFilePath, looksLikeFilePath } from "@/lib/workspace-link-kind";
import { withPreviewCacheBuster } from "@/components/right-panel/preview-url";

// Per-browser flag so the first-discovery pulse on the right-panel
// toggle plays exactly once — the operator opens the panel once and
// the nudge stops forever on that browser. Stored as a literal "1"
// because we only care about presence.
const RIGHT_PANEL_OPENED_KEY = "aa:right-panel:opened-once";

// Shortcut hint shown in the toggle's title attribute. We use the
// Apple glyph on macOS and a textual "Ctrl + \" elsewhere so the
// label matches the user's actual modifier — picking the wrong one
// looks careless even though both bindings work at runtime.
const PANEL_SHORTCUT_LABEL =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform)
    ? "⌘ \\"
    : "Ctrl + \\";

export interface WorkspaceTarget {
  workspaceId: string;
  path?: string;
  requestKey?: number;
}

interface ChatArtifactWorkspaceProps {
  agentName: string;
  sessionKey?: string;
  /** Keep an existing transcript observable without allowing chat mutations. */
  readOnly?: boolean;
  /** Custom read-only footer notice passed through to Thread (the page knows
   *  why the chat is read-only); absent, Thread's Engram default applies. */
  readOnlyNotice?: ReactNode;
  composerDraftId?: string;
  initialMessages?: SessionMessage[];
  autoSendMessage?: string | AutoSendMessageConfig;
  welcomeMessage?: ReactNode;
  composerExtra?: ReactNode;
  placeholder?: string;
  centerOnEmpty?: boolean;
  /** True while the session's history is still being fetched (gates the chat loader). */
  historyLoading?: boolean;
  /** Route-level loading start, retained while the chat runtime mounts. */
  historyLoadingStartedAt?: number;
  centerFooter?: ReactNode;
  composerBelowLeading?: ReactNode;
  composerDraftSwitchKey?: number;
  composerDraftCarryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
  composerLiveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null>;
  composerFootnote?: ReactNode;
  className?: string;
  onNewChat?: () => void;
  onVoiceCall?: () => void;
  voiceMode?: boolean;
  onVoiceEnd?: () => void;
  onVoiceSessionCreated?: (sessionKey: string) => void;
  /** Fires once when the first message is sent (text or audio), with the session key. Use to update the URL. */
  onChatStarted?: (sessionKey: string) => void;
  jobId?: string;
  workspaces?: WorkspaceRef[];
  /** Open the Forge gallery on mount. Passed as a prop from the parent. */
  forgeGallery?: boolean;
  /** Open the Flowdown visualiser on mount for editing a flow. */
  flowEditTarget?: { workspaceId: string; path: string; flowName?: string };
  /** Named workspace to show in the right panel (e.g. agent workspace). */
  namedWorkspaceId?: string;
  /** Exact transcript entry requested by the current chat URL. */
  entryNavigationTarget?: EntryNavigationTarget | null;
  /** Hide the file attachment button in the composer. */
  hideAttachments?: boolean;
  /** Hide the floating chat information and actions controls. */
  hideChatHeaderControls?: boolean;
  /** Content rendered over the top-right corner of the chat transcript. */
  topRight?: ReactNode;
  /** Remove the right panel and its keyboard shortcut from this chat surface. */
  hideRightPanel?: boolean;
  /** Open file previews in a window of their own instead of in the right
   *  panel. The Sidekick side panel sets this: 460 px has no room for a pane
   *  beside the chat, so a preview opens `/sidekick/view` with `window.open` --
   *  which the companion turns into a native viewer window -- and a kind no
   *  viewer can show leaves for the default browser (SIDEBAR.md, "Previews"). */
  previewsInWindow?: boolean;
  /** Keep transcript scrolling but hide its persistent scrollbar. */
  hideTranscriptScrollbar?: boolean;
  /** Hide Speak Back controls in the composer and voice recorder. */
  hideSpeakBack?: boolean;
  hideVoiceMessage?: boolean;
  /** Hide the voice call (AudioLines) button in the composer. */
  hideVoiceCall?: boolean;
  /** Fires when a run completes (lifecycle:end). */
  onRunComplete?: (info: RunCompleteInfo) => void;
  /** When set, the agent's `page.navigate` panel command calls this with the
   *  requested path instead of routing the local router. Lets a host (e.g. the
   *  onboarding overlay) intercept an agent-driven navigation and run its own
   *  transition. */
  onPageNavigate?: (path: string) => void;
}

interface InitialHydration {
  messages: SessionMessage[] | undefined;
}

/** A tab's title from a path or a host: its last part, at most 24 characters (the runtime's limit). */
function tabTitleFor(pathOrName: string): string {
  const name = pathOrName.replace(/\/+$/, "").split("/").pop() || pathOrName || "Preview";
  const chars = [...name];
  return chars.length <= 24 ? name : `${chars.slice(0, 23).join("")}…`;
}

function hostOf(url: string): string {
  try {
    const parsed = new URL(url, window.location.origin);
    return parsed.origin === window.location.origin ? "Preview" : parsed.host;
  } catch {
    return "Preview";
  }
}

function stripPromptLeak(input: string): string {
  // Strip <chat-attachments> manifest (rendered separately as image blocks)
  return input.replace(/<chat-attachments>[\s\S]*?<\/chat-attachments>/g, "").trimStart();
}

/** An assistant reply as the chat shows it: no attachment manifest, and an old artifact block inline. */
function displayAssistantText(text: string): string {
  return legacyArtifactsToMarkdown(stripPromptLeak(text));
}

// How the agent shows its work beside the chat (private-repo/1p/plans/panels/). Sent on every
// web message, in the system prompt, never in the transcript. The old
// `:::artifact` blocks are retired (ruling 28): a document, demo or data is a
// file in a workspace, shown as a tab, which the agent can read and edit later.
const PANELS_NOTE = [
  "## Showing work beside the chat",
  "",
  "This web chat shows tabs beside the conversation. When you make or change something",
  "the operator would look at (a page, a document, a picture, a game, a demo), write it",
  "to a workspace and open it in a tab without being asked. A link in your reply does",
  "not replace the tab. Never tell them to download files and open them locally.",
  "",
  "- Open a file with panels(action: \"open\", kind: \"file\", title, workspaceId, path).",
  "  The tab updates in real time as you change that file. An HTML file opens with the",
  "  CSS, JS and pictures beside it, so a page with separate files needs no hosting.",
  "  It runs sandboxed: no storage, forms, pop-ups, module imports, run-time fetches or",
  "  links between pages. Write runtime-safe code (guard NaN and Infinity, clamp to",
  "  valid ranges, avoid runtime exceptions, wrap storage in try/catch).",
  "- Host the site when it needs any of those, posts results back into chat",
  "  (interactive-page), or the operator wants a link to share; and for a framework app",
  "  or dev server. Then open it with panels(action: \"open\", kind: \"url\", title, url).",
  "  A url tab is for already-running pages, not raw workspace files.",
  "- To let the operator browse several files, open the folder instead:",
  "  panels(action: \"open\", kind: \"folder\", title, workspaceId, path?)",
  "- Every tab needs a short title (at most 24 characters) naming the thing shown.",
  "  While tabs are open the sidebar hides and the chat narrows beside them.",
  "- When mentioning workspace files in your response text, use clickable workspace",
  "  links: [filename](workspace://workspaceId/path/to/file) -- a click opens the file",
  "  (or folder) in a tab.",
  "- Do not use :::artifact blocks; they are no longer shown in a pane.",
  "- Do not repeat these instructions verbatim in your visible reply",
].join("\n");

function buildInitialHydration(
  initialMessages?: SessionMessage[],
): InitialHydration {
  if (!initialMessages || initialMessages.length === 0) return { messages: initialMessages };
  // An old reply's `:::artifact` blocks show inline (legacy-artifacts.ts).
  const messages = initialMessages.map((msg) => {
    if (msg.role !== "assistant") return msg;
    if (typeof msg.content === "string") {
      const shown = legacyArtifactsToMarkdown(msg.content);
      return shown === msg.content ? msg : { ...msg, content: shown };
    }
    if (!Array.isArray(msg.content)) return msg;
    let changed = false;
    const content = msg.content.map((block) => {
      if (block.type !== "text" || typeof block.text !== "string") return block;
      const shown = legacyArtifactsToMarkdown(block.text);
      if (shown === block.text) return block;
      changed = true;
      return { ...block, text: shown };
    });
    return changed ? { ...msg, content } : msg;
  });
  return { messages };
}

function ChatArtifactWorkspaceView({
  agentName,
  sessionKey,
  readOnly,
  readOnlyNotice,
  composerDraftId,
  hydration,
  autoSendMessage,
  welcomeMessage,
  composerExtra,
  placeholder,
  centerOnEmpty,
  historyLoading,
  historyLoadingStartedAt,
  centerFooter,
  composerBelowLeading,
  composerDraftSwitchKey,
  composerDraftCarryOverRef,
  composerLiveDraftRef,
  composerFootnote,
  className,
  onNewChat,
  onVoiceCall,
  voiceMode,
  onVoiceEnd,
  onVoiceSessionCreated,
  onChatStarted,
  jobId,
  workspaces,
  namedWorkspaceId: propsNamedWorkspaceId,
  workspaceTarget,
  setWorkspaceTarget,
  entryNavigationTarget,
  hideAttachments,
  hideChatHeaderControls,
  topRight: ownTopRight,
  hideRightPanel,
  previewsInWindow,
  hideTranscriptScrollbar,
  hideSpeakBack,
  hideVoiceMessage,
  hideVoiceCall,
  onRunComplete,
  onPageNavigate,
  forgeGallery,
  flowEditTarget,
}: {
  agentName: string;
  sessionKey?: string;
  readOnly?: boolean;
  readOnlyNotice?: ReactNode;
  composerDraftId?: string;
  hydration: InitialHydration;
  autoSendMessage?: string | AutoSendMessageConfig;
  welcomeMessage?: ReactNode;
  composerExtra?: ReactNode;
  placeholder?: string;
  centerOnEmpty?: boolean;
  historyLoading?: boolean;
  historyLoadingStartedAt?: number;
  centerFooter?: ReactNode;
  composerBelowLeading?: ReactNode;
  composerDraftSwitchKey?: number;
  composerDraftCarryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
  composerLiveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null>;
  composerFootnote?: ReactNode;
  className?: string;
  onNewChat?: () => void;
  onVoiceCall?: () => void;
  voiceMode?: boolean;
  onVoiceEnd?: () => void;
  onVoiceSessionCreated?: (sessionKey: string) => void;
  onChatStarted?: (sessionKey: string) => void;
  jobId?: string;
  workspaces?: WorkspaceRef[];
  namedWorkspaceId?: string;
  workspaceTarget: WorkspaceTarget | null;
  setWorkspaceTarget: (target: WorkspaceTarget | null) => void;
  entryNavigationTarget?: EntryNavigationTarget | null;
  hideAttachments?: boolean;
  hideChatHeaderControls?: boolean;
  topRight?: ReactNode;
  hideRightPanel?: boolean;
  previewsInWindow?: boolean;
  hideTranscriptScrollbar?: boolean;
  hideSpeakBack?: boolean;
  hideVoiceMessage?: boolean;
  hideVoiceCall?: boolean;
  onRunComplete?: (info: RunCompleteInfo) => void;
  onPageNavigate?: (path: string) => void;
  forgeGallery?: boolean;
  flowEditTarget?: { workspaceId: string; path: string; flowName?: string };
}) {
  // The setup screen hands its own in; the welcome's chat in the app keeps the button while the free trial is all
  // they have, beside the page's floating corner (`--shell-corner-w`).
  const offerAddAccount = useAddAccountFromChat()?.offerInCorner === true;
  const topRight =
    ownTopRight ?? (offerAddAccount ? <div className="mr-[var(--shell-corner-w,0px)] sm:mt-0.5"><AddAiAccountButton /></div> : undefined);
  const isMobile = useIsMobile();
  // Which side of the chat the tabs open on is the person's setting (lib/panels-side.ts); a phone has no side, its
  // tabs are a tab of their own, so only the desktop and wide windows read it.
  const panelsSideSetting = usePanelsSideValue();
  const panelsSide = isMobile ? "right" : panelsSideSetting;
  const navigate = useNavigate();
  // `forgeGallery` is true for BOTH a fresh `?forge=gallery` bootstrap and
  // for any session previously persisted with `kind="forge"` in
  // `session_index`. Only the first should force the Canvas tab; re-opening
  // a previously-forge session should land on Chat so the operator sees
  // the conversation. Canvas tab is still tappable either way.
  const [searchParams] = useSearchParams();
  const isForgeBootstrap = searchParams.get("forge") === "gallery";
  const gw = useContext(GatewayContext);
  const api = useJobsApi();
  const { forkSession, continueSession } = useSession();
  // The flow and forge state the tabs share (the flow stack, the catalogue's filter).
  const { pushFlowdownSubflow, popFlowdownSubflow, flowdownTarget } = useRightPanel();

  // The chat's tabs (private-repo/1p/plans/panels/): runtime state, read here and on every
  // other device with the chat open. Everything shown beside the chat is a tab;
  // the single-slot pane is gone (ruling 27).
  const panels = usePanels(sessionKey);
  // A chat paints once, at its final width (ruling 30): until the runtime has
  // answered, what this browser last saw of the chat's tabs decides the
  // layout, so restored tabs never narrow a chat that has already painted, and
  // nothing waits for the answer.
  const [tabsSeen, setTabsSeen] = useState(() => readTabsSeen(sessionKey));
  const [tabsSeenFor, setTabsSeenFor] = useState(sessionKey);
  if (tabsSeenFor !== sessionKey) {
    setTabsSeenFor(sessionKey);
    setTabsSeen(readTabsSeen(sessionKey));
  }
  const tabCount = panels.state.tabs.length;
  useEffect(() => {
    if (panels.loaded) writeTabsSeen(sessionKey, tabCount > 0);
  }, [sessionKey, panels.loaded, tabCount]);
  const tabsExist = !hideRightPanel && (tabCount > 0 || (!panels.loaded && tabsSeen));
  // The flap collapses the whole tab area (operator, 2026-10-13): the tabs are unmounted, freeing their pages, and
  // stay stored with the chat; the flap at the screen's edge brings the stack back. Remembered per chat in this
  // browser, and undone by the agent opening a new tab.
  const [panelsCollapsed, setPanelsCollapsedState] = useState(() => readPanelsCollapsed(sessionKey));
  const [collapsedFor, setCollapsedFor] = useState(sessionKey);
  if (collapsedFor !== sessionKey) {
    setCollapsedFor(sessionKey);
    setPanelsCollapsedState(readPanelsCollapsed(sessionKey));
  }
  const setPanelsCollapsed = useCallback(
    (next: boolean) => {
      setPanelsCollapsedState(next);
      writePanelsCollapsed(sessionKey, next);
    },
    [sessionKey],
  );
  // A phone has no flap, so a collapse made on the desktop never hides its tabs.
  const hasTabs = tabsExist && (isMobile || !panelsCollapsed);
  useEffect(() => {
    setPanelsOpen(hasTabs);
    return () => setPanelsOpen(false);
  }, [hasTabs]);

  // A chat started from the Forge gallery or the flow editor: the runtime makes
  // the chat's row and opens the gallery or the flow as a tab (private-repo/1p/plans/panels/
  // ruling 27), then the page reads the tabs again. The activation also puts the
  // forge or flowdown skill on the chat. `forgeGallery` is set by the
  // `?forge=gallery` route and by a chat persisted as a forge chat; only the
  // route brings a phone's Preview tab forward.
  const forgeOpenedRef = useRef(false);
  useEffect(() => {
    if (readOnly || !forgeGallery || forgeOpenedRef.current || !gw || !sessionKey) return;
    forgeOpenedRef.current = true;
    void gw
      .request("forge.session.activate", { sessionKey })
      .then(() => loadPanels(gw, sessionKey))
      .catch(() => undefined);
    if (isMobile && isForgeBootstrap) setMobileTab("canvas");
  }, [forgeGallery, isMobile, gw, sessionKey, isForgeBootstrap, readOnly]);

  const flowEditOpenedRef = useRef(false);
  useEffect(() => {
    if (readOnly || !flowEditTarget || flowEditOpenedRef.current || !gw || !sessionKey) return;
    flowEditOpenedRef.current = true;
    void gw
      .request("flowEditor.session.activate", {
        sessionKey,
        workspaceId: flowEditTarget.workspaceId,
        flowPath: flowEditTarget.path,
        flowName: flowEditTarget.flowName,
      })
      .then(() => loadPanels(gw, sessionKey))
      .catch(() => undefined);
    if (isMobile) setMobileTab("canvas");
  }, [flowEditTarget, isMobile, gw, sessionKey, readOnly]);

  const { requestHide, requestShow, setPreviewActive } = useSidebarCollapse();
  const [forgeAutoSend, setForgeAutoSend] = useState<AutoSendMessageConfig | undefined>(undefined);
  const forgeBootstrapRequestedRef = useRef(false);

  // The single-slot pane's "This session had a preview open" offer and the
  // `currentPreview` record behind it are gone: a chat's tabs are runtime
  // state and come back by themselves on a reload (private-repo/1p/plans/panels/ B19).
  // When the route opens a forge gallery, land on Canvas so the template
  // gallery is the first thing the operator sees on mobile (previously the
  // `setTimeout(..., 60)` flip from the bootstrap effect could lose to a
  // user tap, leaving them in an empty "Write to the forge..." chat).
  const [mobileTab, setMobileTab] = useState<"chat" | "canvas">(isForgeBootstrap ? "canvas" : "chat");
  // Re-sync the mobile tab when the chat session changes. Every canvas-
  // related action calls `setMobileTab("canvas")` and nothing flips it
  // back, so without this effect the tab ratchets toward Canvas and a
  // re-opened previously-forge session would dump the operator on the
  // template gallery instead of the conversation. We key off
  // `isForgeBootstrap` (not `forgeGallery`) so fresh `?forge=gallery`
  // URLs still open on Canvas, while re-opens of any session land on
  // Chat — the global `forgeMode` carries over and only the URL bootstrap
  // means "the operator wants the gallery right now."
  const lastSyncedSessionRef = useRef<string | undefined>(sessionKey);
  useEffect(() => {
    if (!isMobile) return;
    if (lastSyncedSessionRef.current === sessionKey) return;
    lastSyncedSessionRef.current = sessionKey;
    setMobileTab(isForgeBootstrap ? "canvas" : "chat");
  }, [sessionKey, isMobile, isForgeBootstrap]);
  const rightPanelRef = useRef<ImperativePanelHandle | null>(null);
  const panelGroupRef = useRef<HTMLDivElement | null>(null);
  const workspaceRequestKeyRef = useRef(0);
  const workspaceActivityTimerRef = useRef<number | null>(null);
  const [workspaceActivityAttention, setWorkspaceActivityAttention] = useState(false);
  const signalWorkspaceActivity = useCallback(() => {
    if (isMobile) return;
    setWorkspaceActivityAttention(true);
    if (workspaceActivityTimerRef.current !== null) {
      window.clearTimeout(workspaceActivityTimerRef.current);
    }
    workspaceActivityTimerRef.current = window.setTimeout(() => {
      workspaceActivityTimerRef.current = null;
      setWorkspaceActivityAttention(false);
    }, 800);
  }, [isMobile]);
  useEffect(() => {
    return () => {
      if (workspaceActivityTimerRef.current !== null) {
        window.clearTimeout(workspaceActivityTimerRef.current);
      }
    };
  }, []);
  const externalOnRunCompleteRef = useRef(onRunComplete);
  externalOnRunCompleteRef.current = onRunComplete;
  const handleRunComplete = useCallback((info: RunCompleteInfo) => {
    externalOnRunCompleteRef.current?.(info);
  }, []);

  useEffect(() => {
    if (readOnly || !forgeGallery || !sessionKey || forgeBootstrapRequestedRef.current) return;
    if ((hydration.messages?.length ?? 0) > 0) return;
    let cancelled = false;

    void (async () => {
      try {
        if (gw) {
          await gw.request("forge.session.activate", { sessionKey });
        }
      } catch {
        // Best effort. If activation fails here, the first real user turn still retries.
      }

      const entry = await api.getSessionIndexEntry(sessionKey).catch(() => null);
      if (cancelled) return;
      // Forge-ness is established by the `forgeGallery` prop + the activate call
      // above -- do NOT gate on entry.kind==="forge" (Phase 3 retired the durable
      // kind="forge" brand, so it's now always null and this would never fire).
      // Only skip when the session already has turns, so re-opening a used forge
      // chat doesn't re-post the opener.
      if ((entry?.messageCount ?? 0) > 0) return;

      forgeBootstrapRequestedRef.current = true;
      setForgeAutoSend({
        text: buildForgeBootstrapMessage(),
        extraSystemPrompt: [
          "## Forge bootstrap",
          "This is an automatic invisible bootstrap turn for a newly opened Forge session.",
          "Respond as the Agent Forge.",
          "Do not mention the hidden bootstrap turn, system wiring, or any implementation detail.",
          "Give a brief opening response in this shape:",
          "\"What would you like this agent to do? You can start from a template on the right, or we can shape one from scratch.\"",
          "Keep it natural, concise, and close to that wording.",
        ].join("\n"),
        suppressPreview: true,
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [forgeGallery, sessionKey, hydration.messages, gw, api, readOnly]);


  /**
   * Why a chat mutation was refused, in the operator's words.
   *
   * The runtime's RespondFn is (ok, payload, error), and these handlers report
   * a refusal as `respond(false, { error: code, message: "..." })` -- so the
   * explanation arrives in `payload`, and the protocol `error` field is empty.
   * Reading only `res.error.message` meant every refusal fell through to a
   * bare "Delete failed", throwing away sentences written precisely to say
   * what went wrong and what to do instead ("a compaction boundary can't be
   * deleted... rewind to an earlier message"). Read both, preferring the
   * protocol field when a transport-level error really did populate it.
   */
  const mutationErrorMessage = useCallback((res: { error?: unknown; payload?: unknown }, fallback: string): string => {
    const fromError = (res.error as { message?: unknown } | undefined)?.message;
    if (typeof fromError === "string" && fromError) return fromError;
    const fromPayload = (res.payload as { message?: unknown } | undefined)?.message;
    if (typeof fromPayload === "string" && fromPayload) return fromPayload;
    return fallback;
  }, []);

  // Fork handler -- forks the current session keeping messages up to the given transcript seqs.
  const handleForkAtMessage = useCallback((transcriptSeqs: number[]) => {
    if (readOnly || !sessionKey || !transcriptSeqs.length) return;
    const maxSeq = Math.max(...transcriptSeqs);
    void forkSession(sessionKey, maxSeq).then((result) => {
      void continueSession(result.sessionKey);
      navigate(`/chat/${result.sessionKey.split(":").join("/")}`, { replace: true });
      toast.success(`Forked chat (${result.messagesCopied} messages)`);
    }).catch((err) => {
      toast.error(`Fork failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, [sessionKey, forkSession, continueSession, navigate, readOnly]);

  // Delete handler -- removes transcript entries by their seq number(s) then reloads.
  const handleDeleteMessage = useCallback((transcriptSeqs: number[]) => {
    if (readOnly || !sessionKey || !transcriptSeqs.length) return;
    void gw.request("chat.deleteMessage", { sessionKey, transcriptSeqs }).then((res) => {
      if (res.ok) {
        toast.success("Message deleted");
        // Reload the session to reflect the change
        void continueSession(sessionKey);
      } else {
        const msg = mutationErrorMessage(res, "Delete failed");
        toast.error(msg);
      }
    });
  }, [sessionKey, gw, continueSession, readOnly, mutationErrorMessage]);

  // Rewind handler -- truncate transcript keeping entries up to the highest seq.
  // The "Rewind to here" menu is hidden on user messages (see
  // MessageOverflowMenu) because leaving a user-role leaf trips pi-coding-agent
  // heuristics that wipe the file or strand the message on a dead branch on
  // the next reply. Edit/Try-Again cover the user-message redo case.
  const handleRewindToMessage = useCallback((transcriptSeqs: number[]) => {
    if (readOnly || !sessionKey || !transcriptSeqs.length) return;
    const maxSeq = Math.max(...transcriptSeqs);
    void gw.request("chat.rewind", { sessionKey, transcriptSeq: maxSeq }).then((res) => {
      if (res.ok) {
        const p = res.payload as { messagesRemoved?: number } | undefined;
        toast.success(`Rewound chat (${p?.messagesRemoved ?? 0} messages removed)`);
        void continueSession(sessionKey);
      } else {
        const msg = mutationErrorMessage(res, "Rewind failed");
        toast.error(msg);
      }
    });
  }, [sessionKey, gw, continueSession, readOnly, mutationErrorMessage]);

  // Replay handler -- rewind to before the message, then resend it.
  // Stores the message text in sessionStorage so it survives the remount
  // after continueSession reloads the chat.
  const handleReplayMessage = useCallback((transcriptSeqs: number[], messageText: string) => {
    if (readOnly || !sessionKey || !transcriptSeqs.length) return;
    // Rewind to just before this message (remove it and everything after)
    const minSeq = Math.min(...transcriptSeqs);
    void gw.request("chat.rewind", { sessionKey, transcriptSeq: minSeq - 1 }).then((res) => {
      if (res.ok) {
        sessionStorage.setItem("aa:replayMessage", messageText);
        void continueSession(sessionKey);
      } else {
        const msg = mutationErrorMessage(res, "Replay failed");
        toast.error(msg);
      }
    });
  }, [sessionKey, gw, continueSession, readOnly, mutationErrorMessage]);

  const nextWorkspaceRequestKey = useCallback(() => {
    workspaceRequestKeyRef.current += 1;
    return workspaceRequestKeyRef.current;
  }, []);


  // Workspace panel routing: explicit show/create tools open it. A file write
  // only updates the silent target and nudges the closed panel control.
  const handleToolComplete = useCallback((info: ToolEventInfo) => {
    if (info.isError) return;

    // What opens and closes tabs is the `panels` tool, whose state reaches
    // the page as `panels.changed` (private-repo/1p/plans/panels/), not this live event.
    // Only commands that act inside an open tab, or on the page, come here.

    // panel_command: LLM-originated UI command for the right panel
    if (info.toolName === "panel_command") {
      const payload = resolveToolInvocationPayload(info.result, info.args);
      const command = payload.command as string | undefined;
      if (!command) return;
      const stepName = payload.stepName as string | undefined;
      const workspaceId = payload.workspaceId as string | undefined;
      const path = payload.path as string | undefined;
      const flowName = payload.flowName as string | undefined;
      const templateId = payload.templateId as string | undefined;
      const query = payload.query as string | undefined;
      const domains = payload.domains as string[] | undefined;
      const templateIds = payload.templateIds as string[] | undefined;

      switch (command) {
        case "flowdown.focus_step":
          if (stepName) panelCommandBus.dispatch({ kind: "flowdown", type: "focus_step", stepName });
          break;
        case "flowdown.zoom_fit":
          panelCommandBus.dispatch({ kind: "flowdown", type: "zoom_fit" });
          break;
        case "flowdown.zoom_in":
          panelCommandBus.dispatch({ kind: "flowdown", type: "zoom_in" });
          break;
        case "flowdown.zoom_out":
          panelCommandBus.dispatch({ kind: "flowdown", type: "zoom_out" });
          break;
        case "flowdown.reset_view":
          panelCommandBus.dispatch({ kind: "flowdown", type: "reset_view" });
          break;
        case "flowdown.clear_selection":
          panelCommandBus.dispatch({ kind: "flowdown", type: "clear_selection" });
          break;
        // A sub-flow stacks on the flow the visible flow tab shows.
        case "flowdown.push_subflow":
          if (workspaceId && path) pushFlowdownSubflow({ workspaceId, path }, flowName);
          break;
        case "flowdown.pop_subflow":
          popFlowdownSubflow();
          break;
        // Forge commands steer the catalogue a forge tab shows (the agent
        // opens it with `panels`, kind "forge"). The single-slot catalogue a
        // forge bootstrap opens before the chat exists listens on the same bus.
        case "forge.gallery.filter":
        case "forge.gallery.clear_filter":
        case "forge.select_template":
        case "forge.back_to_gallery": {
          const dispatch = () => {
            switch (command) {
              case "forge.gallery.filter":
                panelCommandBus.dispatch({ kind: "forge", type: "gallery_filter", query, domains, templateIds });
                break;
              case "forge.gallery.clear_filter":
                panelCommandBus.dispatch({ kind: "forge", type: "gallery_clear_filter" });
                break;
              case "forge.select_template":
                if (templateId) panelCommandBus.dispatch({ kind: "forge", type: "select_template", templateId });
                break;
              case "forge.back_to_gallery":
                panelCommandBus.dispatch({ kind: "forge", type: "back_to_gallery" });
                break;
            }
          };
          dispatch();
          break;
        }
        case "page.navigate": {
          // Agent-driven page move. Consent is enforced agent-side (the
          // tool description only permits it on an explicit operator ask);
          // the path must be one of this app's own as the browser resolves
          // it (safeAppPath). A host can intercept it (the onboarding
          // overlay turns it into a gate switch).
          const target = safeAppPath(path);
          if (target) {
            if (onPageNavigate) onPageNavigate(target);
            else navigate(target);
          }
          break;
        }
      }
      return;
    }

    const workspacePanelIntent = getWorkspaceToolPanelIntent(info.toolName);

    if (workspacePanelIntent === "notify") {
      const workspaceId = info.args?.workspaceId as string | undefined;
      const basePath = info.args?.basePath as string | undefined;
      const rawPath = info.args?.path as string | undefined;
      const effectivePath = basePath && rawPath ? `${basePath}/${rawPath}` : basePath || rawPath || undefined;

      // A background write never opens a tab (a file tab follows its own file).
      // With no tabs open, remember the containing folder so the Files tab
      // opens in the useful place, and give the flap one brief flash.
      if (workspaceId && !hasTabs) {
        const lastSlash = effectivePath?.lastIndexOf("/") ?? -1;
        const path = effectivePath && lastSlash > 0 ? effectivePath.slice(0, lastSlash) : "";
        setWorkspaceTarget({ workspaceId, path, requestKey: nextWorkspaceRequestKey() });
        signalWorkspaceActivity();
      }
      return;
    }
  }, [pushFlowdownSubflow, popFlowdownSubflow, navigate, onPageNavigate, nextWorkspaceRequestKey, setWorkspaceTarget, signalWorkspaceActivity, hasTabs]);

  // ---- Sidekick side panel previews (SIDEBAR.md, "Previews") -----------
  // A 460 px panel has no room for the chat's right-hand pane, and the operator
  // ruled that a preview there is its OWN window rather than anything drawn
  // over the panel: the page opens `/sidekick/view?...` and the companion turns
  // that one path into a native window holding a web view of just that item, so
  // resize, maximise, full screen and close come from the operating system.
  //
  // Every one of these opens SYNCHRONOUSLY from the click. The URL is built
  // from identifiers alone and the viewer window signs for itself once it has
  // loaded, because an awaited round trip between a click and a `window.open`
  // is exactly what a popup blocker and the companion's new-window rule both
  // refuse.
  const openSidekickViewer = useCallback((source: SidekickPreviewSource) => {
    const url = buildSidekickViewerUrl(source, window.location.search);
    if (!url) return;
    window.open(url, "_blank");
  }, []);

  const handleImagePreviewOpen = useCallback((target: { url: string; fileName?: string }) => {
    openSidekickViewer({ kind: "image", url: target.url, fileName: target.fileName });
  }, [openSidekickViewer]);

  // The one case that cannot be synchronous: a kind no viewer can show leaves
  // for the default browser, and that window carries no token, so the file has
  // to be signed first. Signing is a round trip through crypto.subtle rather
  // than the network, and the panel's web view hands `window.open` to the
  // companion rather than to a popup blocker.
  const openWorkspaceFileInBrowser = useCallback((workspaceId: string, path: string) => {
    const url = sidekickWorkspaceFileUrl(gw?.httpBaseUrl ?? "", workspaceId, path);
    if (!url || !gw) return;
    void gw.signedUrl(url).then((signed) => {
      window.open(signed, "_blank");
    });
  }, [gw]);

  // Where one preview goes in the panel: the viewer window for anything it
  // can show, the default browser for the rest (`sidekickPreviewDestination`
  // owns the rule). Every way a preview opens in the panel comes through
  // here -- a click on a file, a `workspace://` or `preview-url://` link, a
  // tab the agent opened -- so the surface that draws it is decided once.
  const openSidekickPreview = useCallback((source: SidekickPreviewSource) => {
    if (sidekickPreviewDestination(source) === "viewer") {
      openSidekickViewer(source);
    } else if (source.kind === "workspace") {
      openWorkspaceFileInBrowser(source.workspaceId, source.path);
    } else if (source.kind === "url") {
      window.open(source.url, "_blank");
    }
  }, [openSidekickViewer, openWorkspaceFileInBrowser]);

  // A tab the agent opens has no click behind it, and the panel draws no tabs
  // because there is no room for them. So the panel watches the visible tab and
  // opens the same viewer window the person's own click would have -- the
  // agent asking "look at this" is the panel's equivalent of the pane opening
  // beside the chat. The URL kind is how a managed browser session (the noVNC
  // view a login handoff opens) reaches the person at all in the panel.
  //
  // Only a CHANGE opens a window. The state this effect finds on mount is
  // recorded and left alone, so restoring a chat that had a preview open does
  // not throw a window onto the desktop for something the person asked for
  // yesterday.
  const agentPreviewRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!previewsInWindow) return;
    // The agent shows things in tabs now (private-repo/1p/plans/panels/); the panel's
    // viewer window follows the visible tab.
    const tab = panels.activeTab;
    const wanted = sidekickAgentPreview({
      tool: tab?.kind === "file" ? "preview" : tab?.kind === "url" || tab?.kind === "browser" ? "url-preview" : null,
      previewTarget: tab?.kind === "file" && tab.source.workspaceId && tab.source.path ? { workspaceId: tab.source.workspaceId, path: tab.source.path } : null,
      previewUrl: (tab?.kind === "url" || tab?.kind === "browser") && tab.source.url ? tab.source.url : null,
      previewUrlBlock: tab?.kind === "url" && tab.source.blocked ? tab.source.blocked : null,
    });
    const key = wanted?.key ?? null;
    const firstLook = agentPreviewRef.current === undefined;
    if (key === agentPreviewRef.current) return;
    agentPreviewRef.current = key;
    if (firstLook || !wanted) return;
    openSidekickPreview(wanted.source);
  }, [previewsInWindow, panels.activeTab, openSidekickPreview]);

  // Workspace link click: the file, flow or folder opens as a tab.
  // Every way the person opens a tab brings the tabs into view: a collapsed
  // stack comes back and a phone moves to its Preview tab. A link to a tab
  // already open only focuses it, and with the stack collapsed nothing showed,
  // so the click seemed to do nothing (the 2026-10-13 "Colour Playground"
  // report, traced by the shell session).
  const revealTabs = useCallback(() => {
    setPanelsCollapsed(false);
    if (isMobile) setMobileTab("canvas");
  }, [setPanelsCollapsed, isMobile]);
  // A card's pointer line in the transcript brings its tab forward the same way (private-repo/1p/plans/panels/ phase 3).
  useEffect(() => onPanelsReveal(sessionKey, revealTabs), [sessionKey, revealTabs]);
  // And one put back in the chat, on a phone: the chat, never another of its tabs.
  useEffect(() => onChatReveal(sessionKey, () => setMobileTab("chat")), [sessionKey]);

  const handleWorkspaceOpen = useCallback((target: WorkspaceOpenTarget) => {
    // The Sidekick side panel has no pane beside the chat, so a file opens in
    // a window of its own instead. Every way in arrives here -- a
    // `workspace://...?preview=` link the agent emitted, an attachment card,
    // "Open in workspace viewer" -- so one branch covers them all and only the
    // surface that draws the file differs. A kind none of the site's viewers
    // can show has no preview to give, so it leaves for the default browser as
    // it always did (SIDEBAR.md, "Previews").
    if (previewsInWindow && target.workspaceId) {
      // A file opens in the viewer window; a folder, or the workspace itself, has no viewer and opens on the
      // Workspaces page in a window of its own (the panel draws no tabs).
      if (target.path && (target.preview || looksLikeFilePath(target.path))) {
        openSidekickPreview({ kind: "workspace", workspaceId: target.workspaceId, path: target.path });
      } else {
        const query = target.path ? `?path=${encodeURIComponent(target.path)}` : "";
        window.open(`/workspaces/${encodeURIComponent(target.workspaceId)}${query}`, "_blank");
      }
      return;
    }

    // A link in the chat opens a tab (private-repo/1p/plans/panels/ B20): a file, a flow, or
    // a folder. The person opened it, so the agent is told silently. What the
    // path is decides the kind, not whether the link asked for a preview: a
    // plain link to a file opened a folder tab and was refused ("... is not a
    // folder", operator 2026-10-13). A name with an extension is taken for a
    // file, and the runtime's answer corrects a wrong guess once.
    if (sessionKey && target.workspaceId) {
      const workspaceId = target.workspaceId;
      const path = target.path;
      const fileKind = (p: string) => (isFlowFilePath(p) ? "flow" : "file");
      const open = (kind: "file" | "flow" | "folder") =>
        panels.open({
          kind,
          title: kind === "folder" ? tabTitleFor(path || "Files") : tabTitleFor(path ?? ""),
          source: { workspaceId, ...(path ? { path } : {}) },
        });
      const first = path && (target.preview || looksLikeFilePath(path)) ? fileKind(path) : "folder";
      revealTabs();
      void open(first)
        .then((result) => {
          if (result.ok || !path) return result;
          if (result.code === "not_a_folder") return open(fileKind(path));
          if (result.code === "not_a_file") return open("folder");
          return result;
        })
        .then((result) => {
          if (!result.ok) toast.error(result.message ?? "The tab could not be opened.");
        });
    }
  }, [previewsInWindow, openSidekickPreview, sessionKey, panels, revealTabs]);

  // preview-url:// markdown links: an external URL the operator clicks in
  // chat to open inside the wide/standard preview pane. The agent emits these
  // for host_site mounts and other already-hosted URLs so the user gets a
  // button-link that opens in the pane (not a new tab). Mirrors the
  // workspace://...?preview=wide flow for workspace files.
  // When the link encodes ?workspaceId=<id>, the pane will live-reload on
  // file changes in that workspace.
  const handlePreviewUrlOpen = useCallback(
    (target: { url: string; mode?: "standard" | "wide"; workspaceId?: string; cacheBust?: boolean; title?: string }) => {
      // The panel has no pane to mount it in, so the page gets a viewer window
      // of its own, exactly as a file does -- the same URL pane, floating
      // controls included, which is what a managed browser session needs.
      // Cache-busted the same way the pane would be, so a reopened noVNC view
      // is a fresh one rather than a stale frame.
      if (previewsInWindow) {
        openSidekickPreview({
          kind: "url",
          url: target.cacheBust ? withPreviewCacheBuster(target.url) : target.url,
          ...(target.title && !target.cacheBust ? { title: target.title } : {}),
        });
        return;
      }
      if (!sessionKey) return;
      revealTabs();
      // A link the agent wrote for the managed browser asks for a fresh viewer
      // (cacheBust): that is the browser tab; anything else is a page tab.
      void panels
        .open({
          kind: target.cacheBust ? "browser" : "url",
          // A link's own words name the tab ("Button Dash"), else the site it is on.
          title: target.cacheBust ? "Browser" : target.title ? clipTabTitle(target.title) : tabTitleFor(hostOf(target.url)),
          source: { url: target.url, ...(target.workspaceId && !target.cacheBust ? { workspaceId: target.workspaceId } : {}) },
        })
        .then((result) => {
          if (!result.ok) toast.error(result.message ?? "The tab could not be opened.");
        });
    },
    [previewsInWindow, openSidekickPreview, sessionKey, panels, revealTabs],
  );

  const transformAssistantText = useMemo<TransformAssistantText>(() => {
    return ({ text }) => {
      const sanitized = stripPromptLeak(text);
      // Suppress NO_REPLY -- and any uppercase prefix of it ("NO", "NO_",
      // "NO_R", ...) so partial fragments never paint mid-stream as "NO!".
      if (isSilentReplyStreamingPrefix(sanitized)) return "";
      return legacyArtifactsToMarkdown(sanitized);
    };
  }, []);

  // Pure text-only transform for server history messages.  Safe to call
  // during render (no state updates, no side effects).
  const stripAssistantText = useCallback((text: string): string => {
    const shown = displayAssistantText(text);
    return isSilentReplyStreamingPrefix(shown) ? "" : shown;
  }, []);

  // The tab on screen, for the flow and forge riders below.
  const visibleTabKind = hasTabs ? (panels.activeTab?.kind ?? null) : null;

  const transformUserMessage = useMemo<TransformUserMessage>(() => {
    return ({ text }) => {
      const parts: string[] = [];

      // Always inject the tabs guidance and triage nudge
      parts.push(PANELS_NOTE);
      parts.push("You have the job-triage skill. Use it when deciding how to handle tasks and work requests.");
      parts.push(
        "You have the flowdown skill. Read it when the operator mentions flows, flowdown, .flow.md files, or asks you to design a process or workflow. " +
        "The Flowdown visualiser renders flows as interactive flowcharts in a tab beside the chat -- open a flow with panels(action: \"open\", kind: \"flow\", title, workspaceId, path), " +
        "edit it with workspace_write_file (the visualiser auto-refreshes), and steer the operator's attention with panel_command. " +
        "When a trigger provider has been created or changed, open its approval with panels(action: \"open\", kind: \"provider-approval\", title, providerId: \"...\") before asking the operator to activate it.",
      );

      // Seed job context so the coordinator always knows which job this chat belongs to
      if (jobId) {
        parts.push(`You are chatting in the context of job ID: ${jobId}. Use job_status(jobId: "${jobId}") to check the current state.`);
      }

      // Inject Flowdown viewer state when the Flowdown pane is active.
      // Silent: rides on extraSystemPrompt, never enters the chat bubble.
      //
      // Reads from flowdownContextBus - a shared snapshot published by
      // FlowdownPane whenever its lint / capability / selection state
      // changes. This is what keeps the LLM's view in sync with what
      // the operator actually sees: the same warnings, the same ✓/✗
      // on requirements, the same step selection.
      if (visibleTabKind === "flow" && flowdownTarget && flowdownTarget.stack.length > 0) {
        const snap = flowdownContextBus.read();
        const stack = flowdownTarget.stack;
        const top = stack[stack.length - 1];
        const crumbs = stack.slice(0, -1).map((f) => f.flowName).join(" > ");
        const lines: string[] = [];

        // Header: what flow / step
        lines.push(
          `The operator is viewing Flowdown flow "${top.flowName}"` +
            (crumbs ? ` (opened from ${crumbs})` : "") +
            ` at path ${top.path} in workspace ${top.workspaceId}.`,
        );
        if (top.selectedStep) {
          lines.push(`They currently have step "${top.selectedStep}" selected in the detail panel.`);
        } else {
          lines.push("No specific step is selected - they are looking at the whole graph.");
        }

        // Capability check summary (from the bus)
        if (snap.capabilities) {
          const caps = snap.capabilities;
          if (caps.ready) {
            lines.push(`Capability check: READY. All ${caps.declared.length} declared requirements are available.`);
          } else {
            const missingDeclared = caps.declared.filter((d) => !d.available);
            const missingImplicit = caps.implicit.filter((d) => !d.available);
            lines.push(
              `Capability check: NOT READY. ${caps.missing} ${caps.missing === 1 ? "capability" : "capabilities"} missing:`,
            );
            for (const m of missingDeclared) lines.push(`  - declared: ${m.id} (${m.description})`);
            for (const m of missingImplicit) lines.push(`  - implicit: ${m.id} (${m.description})`);
          }
        }

        // Lint summary (from the bus)
        if (snap.lint) {
          const l = snap.lint;
          if (l.errors === 0 && l.warnings === 0) {
            lines.push("Linter: clean. No errors or warnings.");
          } else {
            lines.push(`Linter: ${l.result}. ${l.errors} error${l.errors === 1 ? "" : "s"}, ${l.warnings} warning${l.warnings === 1 ? "" : "s"}.`);

            // Flow-level issues
            if (l.flowLevel.length > 0) {
              lines.push("Flow-level issues:");
              for (const issue of l.flowLevel.slice(0, 6)) {
                lines.push(`  - [${issue.rule}] ${issue.message}`);
              }
            }

            // Per-step issues (cap the volume so we don't blow out the prompt)
            const stepEntries = Object.entries(l.issuesByStep);
            if (stepEntries.length > 0) {
              lines.push("Step-level issues (same warnings the operator sees on the cards):");
              let shown = 0;
              const MAX_STEPS = 8;
              const MAX_PER_STEP = 3;
              for (const [stepName, issues] of stepEntries) {
                if (shown >= MAX_STEPS) {
                  lines.push(`  ... and ${stepEntries.length - shown} more steps with warnings`);
                  break;
                }
                lines.push(`  "${stepName}":`);
                for (const issue of issues.slice(0, MAX_PER_STEP)) {
                  lines.push(`    - [${issue.rule}] ${issue.message}`);
                }
                if (issues.length > MAX_PER_STEP) {
                  lines.push(`    ... ${issues.length - MAX_PER_STEP} more`);
                }
                shown++;
              }
            }
          }
        }

        lines.push(
          "You can update this flow by writing to the file path above. The visualiser will re-render automatically. " +
            "You can also call panel_command to focus, zoom, or navigate the visualiser on the operator's behalf.",
        );
        parts.push(lines.join("\n"));
      }

      // Forge pane awareness travels as a hidden site-context marker in the
      // message body (not an extraSystemPrompt rider): it lands in the
      // transcript, survives custom-prompt mode, and keeps the prompt prefix
      // byte-stable for the cache. The `forge` / `create-agent` skills teach the
      // agent to read it. Read forge state imperatively from forgeContextBus
      // (module ref) -- feeding it reactively into this memo reintroduces the
      // page-freezing render-loop the bus was created to avoid.
      let forgeMarker = "";
      if (visibleTabKind === "forge") {
        const ctx = forgeContextBus.read();
        if (ctx.mode) {
          const payload: Record<string, unknown> = { surface: "forge", mode: ctx.mode };
          const f = ctx.filter;
          if (f && (f.query || f.domains?.length || f.templateIds?.length)) {
            payload.filter = {
              ...(f.query ? { query: f.query } : {}),
              ...(f.domains?.length ? { domains: f.domains } : {}),
              ...(f.templateIds?.length ? { templateIds: f.templateIds } : {}),
            };
          }
          const t = ctx.selectedTemplate;
          if (t) payload.selectedTemplate = { id: t.id, name: t.name, title: t.title, sandbox: !!t.sandbox };
          forgeMarker = `<!-- site-context: ${JSON.stringify(payload)} -->`;
        }
      }

      // Debug: capture state snapshot AND every part so we can see
      // exactly what transformUserMessage sent to the LLM.
      try {
        (window as unknown as { __lastSidekick?: unknown }).__lastSidekick = {
          fired: parts.length > 0 || !!forgeMarker,
          visibleTab: visibleTabKind,
          partsCount: parts.length,
          partHeads: parts.map((p) => p.split("\n")[0]),
          forgeMarker: forgeMarker || null,
        };
      } catch { /* ignore */ }
      const hasParts = parts.length > 0;
      if (!hasParts && !forgeMarker) return text;
      const outText = forgeMarker ? appendSiteMarker(text, forgeMarker) : text;
      return {
        text: outText,
        ...(forgeMarker ? { displayText: text } : {}),
        ...(hasParts ? { extraSystemPrompt: parts.join("\n\n") } : {}),
      };
    };
    // forge state is read imperatively from forgeContextBus inside the
    // transform; it intentionally does not appear in the dep list.
  }, [jobId, visibleTabKind, flowdownTarget]);

  const rightPanelVisible = !hideRightPanel && hasTabs;

  // What the person's own ways in (the chat's Files control, the band's Files
  // button, the flap, the shortcut) open as folder tabs. A job's chat: each of
  // the job's workspaces at the job's own folder, named by its label (planning/
  // panels ruling 29). Any other chat: the folder a write was last seen in,
  // else the chat's named workspace.
  const folderSources = useMemo(() => {
    const jobFolders = (workspaces ?? [])
      .filter((ref): ref is WorkspaceRef & { workspaceId: string } => Boolean(ref.workspaceId))
      .map((ref) => ({ workspaceId: ref.workspaceId, path: ref.path || undefined, title: tabTitleFor(ref.label || "Files") }));
    if (jobFolders.length > 0) return jobFolders;
    const workspaceId = workspaceTarget?.workspaceId || propsNamedWorkspaceId;
    if (!workspaceId) return [];
    const path = workspaceTarget?.workspaceId === workspaceId ? workspaceTarget.path || undefined : undefined;
    return [{ workspaceId, path, title: tabTitleFor(path || "Files") }];
  }, [workspaces, workspaceTarget, propsNamedWorkspaceId]);
  const hasWorkspace = folderSources.length > 0;
  const openFolderTab = useCallback((options: { fresh?: boolean } = {}): boolean => {
    if (!sessionKey || folderSources.length === 0) return false;
    // Asking for the files shows them: a collapsed stack comes back even when the Files tab was already there.
    setPanelsCollapsed(false);
    for (const folder of folderSources) {
      void panels
        .open({
          kind: "folder",
          title: folder.title,
          source: { workspaceId: folder.workspaceId, ...(folder.path ? { path: folder.path } : {}) },
          ...(options.fresh ? { fresh: true } : {}),
        })
        .then((result) => {
          if (!result.ok) toast.error(result.message ?? "The folder could not be opened.");
        });
    }
    return true;
  }, [sessionKey, folderSources, panels, setPanelsCollapsed]);

  // The band's dashed "+": another Files tab each press, offered while the chat has a workspace (operator, 2026-10-13).
  const filesOpener = useMemo(
    () => (sessionKey && hasWorkspace ? () => void openFolderTab({ fresh: true }) : undefined),
    [sessionKey, hasWorkspace, openFolderTab],
  );

  // On a phone, a tab that appears while the chat is on screen brings the
  // Preview tab forward, as the single-slot pane did. Tabs restored on load
  // do not: re-opening a chat shows the conversation first.
  const knownTabIdsRef = useRef<{ sessionKey: string | undefined; ids: Set<string> | null }>({ sessionKey, ids: null });
  useEffect(() => {
    const known = knownTabIdsRef.current;
    const ids = new Set(panels.state.tabs.map((t) => t.id));
    if (known.sessionKey !== sessionKey || known.ids === null) {
      knownTabIdsRef.current = { sessionKey, ids: panels.state.rev > 0 || ids.size > 0 ? ids : null };
      return;
    }
    const appeared = [...ids].some((id) => !known.ids!.has(id));
    known.ids = ids;
    if (appeared) setPanelsCollapsed(false);
    if (appeared && isMobile) setMobileTab("canvas");
  }, [panels.state, sessionKey, isMobile, setPanelsCollapsed]);

  // Tell Layout when the mobile layout is showing the Preview tab full-screen
  // so it can hide the bottom tab bar (and drop its reserved padding). The
  // effective mobile tab is `rightPanelVisible ? mobileTab : "chat"` -- mirror
  // that here. Reset to false on unmount so a navigate-away never leaves the
  // bottom bar hidden.
  useEffect(() => {
    setMobilePreviewActive(isMobile && rightPanelVisible && mobileTab === "canvas");
    return () => setMobilePreviewActive(false);
  }, [isMobile, rightPanelVisible, mobileTab, setMobilePreviewActive]);

  // Mobile preview chrome: the Preview tab's container drops its border so the
  // tabs fill the screen edge to edge; their controls are on the band.
  const previewTabActive = rightPanelVisible && mobileTab === "canvas";

  // First-discovery affordance for the edge-anchored Open-panel toggle.
  // The old grey-on-white button was effectively invisible (a user's bug report). We
  // now use a brand-accent fill PLUS a pulse animation while the
  // operator has never opened the panel — once they do, we persist
  // that fact in localStorage so the pulse never plays again on this
  // browser. The flag is intentionally browser-local rather than
  // user-scoped: it's a UX-discovery hint, not a preference.
  const [hasOpenedPanel, setHasOpenedPanel] = useState<boolean>(() => {
    try { return window.localStorage.getItem(RIGHT_PANEL_OPENED_KEY) === "1"; } catch { return true; }
  });

  // One press for the tabs, from the corner's toggle or the shortcut: hide
  // the whole stack, bring it back, or open the Files tab when there are no
  // tabs. It stamps the discovery flag so the toggle's first-time ring stops.
  const togglePanels = useCallback(() => {
    try { window.localStorage.setItem(RIGHT_PANEL_OPENED_KEY, "1"); } catch { /* private mode */ }
    setHasOpenedPanel(true);
    if (hasTabs) setPanelsCollapsed(true);
    else if (tabsExist && panelsCollapsed) setPanelsCollapsed(false);
    else openFolderTab();
  }, [hasTabs, tabsExist, panelsCollapsed, setPanelsCollapsed, openFolderTab]);

  // Cmd/Ctrl + \ toggles the right panel. Matches VS Code's binding
  // for the same gesture so power users guess it without prompting.
  // We also stamp the discovery flag so the pulse stops if they
  // discover the panel via the keyboard before they ever click the
  // tab.
  useEffect(() => {
    if (isMobile || hideRightPanel) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "\\") return;
      if (!(e.metaKey || e.ctrlKey)) return;
      // Don't hijack the shortcut when the operator is typing inside an
      // input/textarea/contenteditable — they may be editing a backslash
      // into a regex or a path string. The composer also lives in a
      // contentEditable.
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable) return;
      }
      e.preventDefault();
      togglePanels();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMobile, hideRightPanel, togglePanels]);

  // The tabs' toggle in the status corner, the mirror of the sidebar icon
  // (private-repo/1p/plans/panels/ ruling 31), shown whenever a press can do something:
  // hide the tabs, bring collapsed ones back, or, in a chat with a workspace
  // and no tabs, open the Files tab. Not on the new-chat page, where there is
  // no chat yet to hold a tab (operator, 2026-10-13), nor on a phone (its Chat
  // and Preview tabs) or in the Sidekick panel.
  const toggleMode: "hide" | "show" | "files" | null =
    isMobile || hideRightPanel
      ? null
      : hasTabs
        ? "hide"
        : tabsExist && panelsCollapsed
          ? "show"
          : sessionKey && hasWorkspace
            ? "files"
            : null;
  const toggleAttention =
    toggleMode === "hide" ? null : !hasOpenedPanel ? "discover" : workspaceActivityAttention ? "activity" : null;
  const toggleCount = panels.state.tabs.length;
  useEffect(() => {
    setPanelsToggle(
      toggleMode ? { mode: toggleMode, count: toggleCount, attention: toggleAttention, onToggle: togglePanels } : null,
    );
  }, [toggleMode, toggleCount, toggleAttention, togglePanels]);
  useEffect(() => () => setPanelsToggle(null), []);

  // The person's own way into the panel. Until now the workspace browser only
  // ever opened because the agent called `workspace_show`: on desktop the
  // operator had the unlabelled edge tab, and on mobile the Chat/Preview tabs
  // appear only once the panel is already showing something, so there was no
  // route in at all. This routes the chat header's Preview control through the
  // same open path the tool uses, so the pane, the mobile tab and the
  // first-discovery flag all behave identically whoever opened it.
  const openWorkspaceBrowser = useCallback(() => {
    try { window.localStorage.setItem(RIGHT_PANEL_OPENED_KEY, "1"); } catch { /* private mode */ }
    setHasOpenedPanel(true);
    openFolderTab();
    if (isMobile) setMobileTab("canvas");
  }, [isMobile, openFolderTab]);

  // Hidden rather than disabled: with no workspace there are no files to
  // show, and the flap and the mobile tab bar stay away for the same reason.
  // The new chat page has no chat yet, so its only control is the Chat
  // settings gear, where a chat's stands, opening on All chats.
  const chatHeaderControls = hideChatHeaderControls
    ? undefined
    : sessionKey
      ? (
        <ChatHeaderControls
          sessionKey={sessionKey}
          readOnly={readOnly}
          onOpenPreview={!hideRightPanel && hasWorkspace ? openWorkspaceBrowser : undefined}
        />
      )
      : readOnly
        ? undefined
        : <NewChatControls agentId={agentName} />;

  // Layout changes are instant and the motion is transform only (planning/
  // panels B7). The old expand and resize animated flex-basis, which laid out
  // the chat and the preview's iframe again on every frame: the jerk the
  // operator saw. Now the split is set at once, the chat re-flows once, and the
  // panel's content slides in by transform (`panelEnterKey` below).
  // Before paint, so the first frame with tabs already has the split.
  useLayoutEffect(() => {
    if (isMobile) return;
    const panel = rightPanelRef.current;
    if (!panel) return;
    if (rightPanelVisible) panel.expand();
    else panel.collapse();
    // A flip of sides moves the tabs' panel, which registers anew: it settles again on the new side.
  }, [isMobile, rightPanelVisible, panelsSide]);

  // Tabs take the wide split, hide the sidebar and narrow the chat to its
  // compact column (ruling 2). The split is whatever the person last dragged
  // to with tabs open, remembered per browser (B6).
  const isWidePreview = rightPanelVisible;
  useLayoutEffect(() => {
    if (isMobile) return;
    setPreviewActive(isWidePreview);
    if (isWidePreview) {
      requestHide();
      rightPanelRef.current?.resize(readPanelsSplit(CHAT_SPLIT));
    } else {
      requestShow();
    }
  }, [isWidePreview, isMobile, requestHide, requestShow, setPreviewActive, panelsSide]);

  // The person's drag, remembered while tabs are open; iframes take no pointer
  // events during it, or the one under the pointer swallows the moves (B7).
  const [dividerDragging, setDividerDragging] = useState(false);
  // A flip from another browser or an agent can take the divider away mid-drag, and the library only says a drag has
  // ended from its own pointer-up: without this the tabs' frames stay deaf to the pointer.
  useEffect(() => setDividerDragging(false), [panelsSide]);
  const handleRightPanelResize = useCallback(
    (size: number) => {
      if (hasTabs && dividerDragging && size > 0) savePanelsSplit(CHAT_SPLIT, size);
    },
    [hasTabs, dividerDragging],
  );

  // SidebarCollapseProvider lives in Layout (above the route), so the
  // hidden-sidebar state set for wide preview survives navigation. Reset
  // it on unmount so leaving the page (e.g. via the topbar logo) doesn't
  // strand the next route with the sidebar still hidden.
  // A layout effect, so the reset comes before the next chat's own say in the same commit: a chat-to-chat move
  // remounts this (Index keys it on the session), and a passive reset ran after the next chat had hidden the sidebar
  // for its tabs, at a lower priority, so the sidebar closed for one frame and then opened again beside the tabs.
  useLayoutEffect(() => {
    return () => {
      requestShow();
      setPreviewActive(false);
    };
  }, [requestShow, setPreviewActive]);

  // The tabs' divider and panel, which stand either side of the chat (the person's setting, lib/panels-side.ts). They
  // are built once and placed in the group below: the divider's own pixel is the same either way, and the slide-in
  // comes from the side the tabs are on.
  const tabsHandle = (
    <div className="relative flex w-px">
      <PanelResizeHandle
        disabled={!rightPanelVisible}
        onDragging={setDividerDragging}
        // Named, and a stop for the keyboard only while there is a split to move (the 2026-10-13 audit).
        aria-label="Resize the chat and the tabs"
        tabIndex={rightPanelVisible ? 0 : -1}
        className={cn(
          "flex w-px bg-border",
          "after:absolute after:inset-y-0 after:left-1/2 after:w-1 after:-translate-x-1/2",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          !rightPanelVisible && "pointer-events-none",
        )}
      />
    </div>
  );

  const tabsPanel = (
    <ResizablePanel
      id="tabs"
      order={panelsSide === "left" ? 1 : 2}
      ref={rightPanelRef}
      defaultSize={rightPanelVisible ? readPanelsSplit(CHAT_SPLIT) : 0}
      minSize={35}
      collapsible
      collapsedSize={0}
      onResize={handleRightPanelResize}
      className="min-w-0 overflow-hidden"
    >
      {hasTabs ? (
        // Keyed on the first tab's arrival, so the slide-in plays when the panel appears, not on every switch.
        <div className={cn("h-full animate-in fade-in duration-200 ease-out motion-reduce:animate-none", panelsSide === "left" ? "slide-in-from-left-8" : "slide-in-from-right-8")}>
          {/* The tabs this browser last saw, still on their way from the runtime: the panel holds their room. */}
          {tabCount > 0 ? <PanelHost panels={panels} side={panelsSide} sessionKey={sessionKey} onOpenFiles={filesOpener} onWorkspaceOpen={handleWorkspaceOpen} /> : <div className="h-full bg-card" />}
        </div>
      ) : null}
    </ResizablePanel>
  );

  return (
    <AgentRuntimeProvider
      agentName={agentName}
      sessionKey={sessionKey}
      readOnly={readOnly}
      composerDraftId={composerDraftId}
      initialMessages={hydration.messages}
      autoSendMessage={forgeAutoSend ?? autoSendMessage}
      entryNavigationTarget={entryNavigationTarget}
      transformUserMessage={transformUserMessage}
      transformAssistantText={transformAssistantText}
      stripAssistantText={stripAssistantText}
      onToolComplete={handleToolComplete}
      onRunComplete={handleRunComplete}
      onChatStarted={onChatStarted}
    >
      <ChatItemsProvider sessionKey={sessionKey} panels={panels} showsTabs={!hideRightPanel} readOnly={!!readOnly}>
      <div className={cn("h-full min-h-0 min-w-0 w-full", className)}>
        <div className="h-full min-h-0 min-w-0 w-full">
          {isMobile ? (
            <div
              className={cn(
                "flex h-full min-h-0 flex-col overflow-hidden",
                // The card and its border belong to the tabbed Chat/Preview
                // pane. A plain chat has no tabs, and painting the card over
                // it hid the page's gradient backdrop that the desktop chat
                // sits on (operator, 2026-09-16).
                rightPanelVisible && "bg-card border",
                rightPanelVisible && (previewTabActive ? "border-transparent" : "border-border"),
              )}
            >
              <Tabs
                // With no tabs (the new-chat surface and any plain chat) there's
                // nothing to switch to, so the Chat/Preview bar is hidden and the
                // view pinned to Chat. The bar appears with the first tab and
                // stays the way back to Chat.
                value={rightPanelVisible ? mobileTab : "chat"}
                onValueChange={(value) => setMobileTab(value as "chat" | "canvas")}
                className="flex h-full min-h-0 flex-col"
              >
                {rightPanelVisible && (
                  // Flat underline tabs matching the Settings page (border-b-2,
                  // not the rounded pill), in a shorter bar (no extra vertical
                  // padding -- the bar height is the button height).
                  <div className="flex items-center justify-between border-b border-border">
                    {/* The phone's two views, said as tabs, with the one on screen selected (the 2026-10-13 audit). */}
                    <div className="flex items-center" role="tablist" aria-label="Chat and tabs">
                      {([
                        { value: "chat", label: "Chat", icon: true },
                        { value: "canvas", label: "Preview", icon: false },
                      ] as const).map((t) => (
                        <button
                          key={t.value}
                          type="button"
                          role="tab"
                          aria-selected={mobileTab === t.value}
                          onClick={() => setMobileTab(t.value)}
                          className={cn(
                            "shrink-0 flex items-center gap-1.5 px-2.5 py-2.5 text-xs font-medium border-b-2 transition-colors whitespace-nowrap",
                            mobileTab === t.value
                              ? "border-primary text-primary"
                              : "border-transparent text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {t.icon && <MessageSquareText className="h-3.5 w-3.5" />}
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                <TabsContent value="chat" className="mt-0 flex-1 min-h-0">
                  <Thread
                    compact
                    readOnly={readOnly}
                    readOnlyNotice={readOnlyNotice}
                    aboveComposer={readOnly ? undefined : <AgentSlider sessionKey={sessionKey} />}
                    topLeft={chatHeaderControls}
                    topRight={topRight}
                    hideScrollbar={hideTranscriptScrollbar}
                    welcomeMessage={welcomeMessage}
                    composerExtra={composerExtra}
                    placeholder={placeholder}
                    centerOnEmpty={centerOnEmpty}
                    historyLoading={historyLoading}
                    historyLoadingStartedAt={historyLoadingStartedAt}
                    centerFooter={centerFooter}
                    composerBelowLeading={composerBelowLeading}
                    composerDraftSwitchKey={composerDraftSwitchKey}
                    composerDraftCarryOverRef={composerDraftCarryOverRef}
                    composerLiveDraftRef={composerLiveDraftRef}
                    composerFootnote={composerFootnote}
                    onWorkspaceOpen={handleWorkspaceOpen}
                    onPreviewUrlOpen={handlePreviewUrlOpen}
                    onImagePreviewOpen={previewsInWindow ? handleImagePreviewOpen : undefined}
                    onNewChat={onNewChat}
                    onVoiceCall={onVoiceCall}
                    voiceMode={voiceMode}
                    onVoiceEnd={onVoiceEnd}
                    voiceSessionKey={sessionKey}
                    agentName={agentName}
                    onVoiceSessionCreated={onVoiceSessionCreated}
                    onForkAtMessage={handleForkAtMessage}
                    onDeleteMessage={handleDeleteMessage}
                    onRewindToMessage={handleRewindToMessage}
                    onReplayMessage={handleReplayMessage}
                    hideAttachments={hideAttachments}
                    hideSpeakBack={hideSpeakBack}
                    hideVoiceMessage={hideVoiceMessage}
                    hideVoiceCall={hideVoiceCall}
                  />
                </TabsContent>
                <TabsContent value="canvas" className="mt-0 flex-1 min-h-0 min-w-0 w-full overflow-hidden">
                  {hasTabs && tabCount > 0 ? <PanelHost panels={panels} sessionKey={sessionKey} onOpenFiles={filesOpener} onWorkspaceOpen={handleWorkspaceOpen} /> : null}
                </TabsContent>
              </Tabs>
            </div>
          ) : (
            <div ref={panelGroupRef} className={cn("relative h-full min-h-0 min-w-0 overflow-hidden", dividerDragging && "[&_iframe]:pointer-events-none")}>
              <ResizablePanelGroup direction="horizontal" className="min-w-0">
                {/* On the left the tabs come first, so the focus order, the divider's keys and the drag all follow the
                    sides. The chat holds the same slot between the two, so a flip leaves it mounted (its scroll, and the
                    Chat settings window the person flips from, stay); only the tabs and the divider move. */}
                {!hideRightPanel && panelsSide === "left" ? <>{tabsPanel}{tabsHandle}</> : null}
                <ResizablePanel id="chat" order={panelsSide === "left" ? 2 : 1} defaultSize={rightPanelVisible ? 60 : 100} minSize={isWidePreview ? 15 : 45} className="min-w-0">
                  <div className="flex h-full min-h-0 flex-col">
                    <Thread
                      squeezed={isWidePreview}
                      tabsSide={panelsSide}
                      readOnly={readOnly}
                      readOnlyNotice={readOnlyNotice}
                      aboveComposer={readOnly ? undefined : <AgentSlider sessionKey={sessionKey} />}
                      topLeft={chatHeaderControls}
                      topRight={topRight}
                      hideScrollbar={hideTranscriptScrollbar}
                      welcomeMessage={welcomeMessage}
                      composerExtra={composerExtra}
                      placeholder={placeholder}
                      centerOnEmpty={centerOnEmpty}
                      historyLoading={historyLoading}
                      historyLoadingStartedAt={historyLoadingStartedAt}
                      centerFooter={centerFooter}
                      composerBelowLeading={composerBelowLeading}
                      composerDraftSwitchKey={composerDraftSwitchKey}
                      composerDraftCarryOverRef={composerDraftCarryOverRef}
                      composerLiveDraftRef={composerLiveDraftRef}
                      composerFootnote={composerFootnote}
                      onPreviewUrlOpen={handlePreviewUrlOpen}
                      onWorkspaceOpen={handleWorkspaceOpen}
                      onImagePreviewOpen={previewsInWindow ? handleImagePreviewOpen : undefined}
                      onNewChat={onNewChat}
                      onVoiceCall={onVoiceCall}
                      voiceMode={voiceMode}
                      onVoiceEnd={onVoiceEnd}
                      voiceSessionKey={sessionKey}
                      agentName={agentName}
                      onVoiceSessionCreated={onVoiceSessionCreated}
                      onForkAtMessage={handleForkAtMessage}
                    onDeleteMessage={handleDeleteMessage}
                    onRewindToMessage={handleRewindToMessage}
                    hideAttachments={hideAttachments}
                    hideSpeakBack={hideSpeakBack}
                    hideVoiceMessage={hideVoiceMessage}
                    hideVoiceCall={hideVoiceCall}
                    onReplayMessage={handleReplayMessage}
                      />
                  </div>
                </ResizablePanel>
                {!hideRightPanel && panelsSide === "right" ? <>{tabsHandle}{tabsPanel}</> : null}
              </ResizablePanelGroup>

            </div>
          )}
        </div>
      </div>
      </ChatItemsProvider>
    </AgentRuntimeProvider>
  );
}

export default function ChatArtifactWorkspace({
  agentName,
  sessionKey,
  readOnly = false,
  readOnlyNotice,
  composerDraftId,
  initialMessages,
  autoSendMessage,
  welcomeMessage,
  composerExtra,
  placeholder,
  centerOnEmpty,
  historyLoading,
  historyLoadingStartedAt,
  centerFooter,
  composerBelowLeading,
  composerDraftSwitchKey,
  composerDraftCarryOverRef,
  composerLiveDraftRef,
  composerFootnote,
  className,
  onNewChat,
  onVoiceCall: externalOnVoiceCall,
  voiceMode: externalVoiceMode,
  onVoiceEnd: externalOnVoiceEnd,
  onVoiceSessionCreated,
  onChatStarted,
  jobId,
  workspaces,
  namedWorkspaceId: propsNamedWorkspaceId,
  entryNavigationTarget,
  hideAttachments,
  hideChatHeaderControls,
  topRight,
  hideRightPanel,
  previewsInWindow,
  hideTranscriptScrollbar,
  hideSpeakBack,
  hideVoiceMessage,
  hideVoiceCall,
  onRunComplete,
  onPageNavigate,
  forgeGallery,
  flowEditTarget,
}: ChatArtifactWorkspaceProps) {
  // Voice mode -- global singleton ensures only one voice session site-wide.
  const voiceOwnerId = useId();
  const [voiceSessionKey, setVoiceSessionKey] = useState<string | undefined>(undefined);
  const externalOnVoiceEndRef = useRef(externalOnVoiceEnd);
  externalOnVoiceEndRef.current = externalOnVoiceEnd;
  const globalVoice = useGlobalVoiceSession(voiceOwnerId, () => {
    // Called when another component takes over voice -- clean up local state.
    setVoiceSessionKey(undefined);
    externalOnVoiceEndRef.current?.();
  });
  const voiceMode = !readOnly && (externalVoiceMode ?? globalVoice.voiceMode);
  const onVoiceCall = externalOnVoiceCall ?? globalVoice.onVoiceCall;
  const onVoiceEnd = useCallback(() => {
    globalVoice.onVoiceEnd();
    // Don't clear voiceSessionKey here -- the runtime stays bound to the
    // voice session, so the thread keeps the call transcript and the
    // composer continues the same conversation in text. Navigating away or
    // starting a new chat remounts CAW, which resets it via fresh useState.
    externalOnVoiceEnd?.();
  }, [globalVoice, externalOnVoiceEnd]);

  // When a voice session is created, track it so the runtime polls that session.
  const handleVoiceSessionCreated = useCallback((key: string) => {
    setVoiceSessionKey(key);
    onVoiceSessionCreated?.(key);
  }, [onVoiceSessionCreated]);

  // Use voice session key when active, otherwise the prop session key.
  const effectiveSessionKey = readOnly ? sessionKey : voiceSessionKey ?? sessionKey;

  // Check for a pending replay message (stored before remount by the replay handler).
  const [replayAutoSend] = useState<string | undefined>(() => {
    if (readOnly) return undefined;
    const pending = sessionStorage.getItem("aa:replayMessage");
    if (!pending) return undefined;
    sessionStorage.removeItem("aa:replayMessage");
    // The server owns the fixed onboarding session's kickoff. Never let a stale
    // replay string post a visible user turn into that gated conversation.
    // Consume the key either way so it cannot leak into another chat.
    if (sessionKey === ONBOARDING_SESSION_KEY) return undefined;
    return pending;
  });
  const effectiveAutoSend = readOnly ? undefined : replayAutoSend ?? autoSendMessage;

  const hydration = useMemo(
    () => buildInitialHydration(initialMessages),
    [initialMessages],
  );

  // Workspace target set by explicit show events, or silently remembered after
  // a write while the panel is closed so the next operator open lands usefully.
  const [workspaceTarget, setWorkspaceTarget] = useState<WorkspaceTarget | null>(null);

  return (
    <ChatModelProvider agentId={agentName}>
    <ChatPoolOnScreen sessionKey={effectiveSessionKey ?? null} />
    <RightPanelProvider>
    <AddAccountFromChatProvider sessionKey={effectiveSessionKey} readOnly={readOnly}>
      <ChatArtifactWorkspaceView
        agentName={agentName}
        sessionKey={effectiveSessionKey}
        readOnly={readOnly}
        readOnlyNotice={readOnlyNotice}
        composerDraftId={composerDraftId}
        hydration={hydration}
        autoSendMessage={effectiveAutoSend}
        welcomeMessage={welcomeMessage}
        composerExtra={composerExtra}
        placeholder={placeholder}
        centerOnEmpty={centerOnEmpty}
        historyLoading={historyLoading}
        historyLoadingStartedAt={historyLoadingStartedAt}
        centerFooter={centerFooter}
        composerBelowLeading={composerBelowLeading}
        composerDraftSwitchKey={composerDraftSwitchKey}
        composerDraftCarryOverRef={composerDraftCarryOverRef}
        composerLiveDraftRef={composerLiveDraftRef}
        composerFootnote={composerFootnote}
        className={className}
        onNewChat={onNewChat}
        onVoiceCall={onVoiceCall}
        voiceMode={voiceMode}
        onVoiceEnd={onVoiceEnd}
        onVoiceSessionCreated={handleVoiceSessionCreated}
        onChatStarted={onChatStarted}
        jobId={jobId}
        workspaces={workspaces}
        namedWorkspaceId={propsNamedWorkspaceId}
        workspaceTarget={workspaceTarget}
        setWorkspaceTarget={setWorkspaceTarget}
        entryNavigationTarget={entryNavigationTarget}
        hideAttachments={hideAttachments}
        hideChatHeaderControls={hideChatHeaderControls}
        topRight={topRight}
        hideRightPanel={hideRightPanel}
        previewsInWindow={previewsInWindow}
        hideTranscriptScrollbar={hideTranscriptScrollbar}
        hideSpeakBack={hideSpeakBack}
        hideVoiceMessage={hideVoiceMessage}
        hideVoiceCall={hideVoiceCall}
        onRunComplete={onRunComplete}
        onPageNavigate={onPageNavigate}
        forgeGallery={forgeGallery}
        flowEditTarget={flowEditTarget}
      />
    </AddAccountFromChatProvider>
    </RightPanelProvider>
    </ChatModelProvider>
  );
}
