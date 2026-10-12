import { type Dispatch, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, Download, MessageSquareText, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useJobsApi, type WorkspaceRef } from "@/gateway/jobsApi";
import Thread from "@/components/assistant-ui/thread";
import { ChatHeaderControls } from "@/components/assistant-ui/thread/ChatHeaderControls";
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
import { isSafeUiPath } from "@/lib/safe-ui-path";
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
import ArtifactPane from "./ArtifactPane";
import { parseArtifacts } from "./parseArtifacts";
import { resolveToolInvocationPayload } from "./tool-result-payload";
import {
  artifactReducer,
  createBlankArtifact,
  initialArtifactState,
  type ArtifactAction,
} from "./store";
import type { ArtifactRecord, ArtifactUpsertInput } from "./types";
import { RightPanel, RightPanelProvider, useRightPanel } from "@/components/right-panel";
import { setMobilePreviewActive } from "@/lib/mobile-preview-store";

import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { useGlobalVoiceSession } from "@/contexts/VoiceSessionContext";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import { panelCommandBus } from "@/components/flowdown/panelCommandBus";
import { flowdownContextBus } from "@/components/flowdown/flowdownContextBus";
import { forgeContextBus } from "@/components/right-panel/forgeContextBus";
import { appendSiteMarker } from "@/site-assist/site-marker";
import { workspacePreviewPathsMatch } from "@/components/right-panel/preview-utils";
import { getWorkspaceToolPanelIntent } from "./workspace-tool-routing";
import {
  riderAgentPreview,
  riderPreviewDestination,
  riderWorkspaceFileUrl,
  type RiderPreviewSource,
} from "@/lib/rider-preview";
import { buildRiderViewerUrl } from "@/lib/rider-viewer";
import { withPreviewCacheBuster } from "@/components/right-panel/preview-url";
import { artifactWorkspaceFile } from "./artifact-file";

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
   *  panel. The Easy Rider side panel sets this: 460 px has no room for a pane
   *  beside the chat, so a preview opens `/rider/view` with `window.open` --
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
  artifacts: ArtifactUpsertInput[];
  activeId: string | null;
}

/**
 * Is this path a Flowdown flow file? Matches both naming conventions:
 *   - Legacy single-file flows: `flows/email-assistant.flow.md`
 *   - Current per-directory flows: `flows/email-assistant/FLOW.md`
 */
function isFlowFilePath(path: string | undefined | null): boolean {
  if (!path) return false;
  return /\.flow\.md$|(?:^|[\\/])FLOW\.md$/i.test(path);
}

function toArtifactUpsert(
  input: ArtifactUpsertInput,
  runId: string,
): ArtifactUpsertInput {
  return {
    ...input,
    sourceRunId: runId,
  };
}

function clipContent(input: string, max = 4000): string {
  if (input.length <= max) return input;
  return `${input.slice(0, max)}\n...[truncated]`;
}

function shouldIncludeArtifactContent(userText: string): boolean {
  return /(update|edit|modify|change|revise|refactor|improve|fix|continue|iterate|adjust|tweak)/i.test(
    userText,
  );
}

function stripPromptLeak(input: string): string {
  // Hide prompt/context leakage if the model echoes injected instructions.
  let output = input;
  const startsWithMarker = (value: string, marker: string) =>
    value.trimStart().toLowerCase().startsWith(marker.toLowerCase());

  const stripLeadingBlock = (value: string) => {
    const trimmed = value.trimStart();
    const blockEnd = trimmed.indexOf("\n\n");
    if (blockEnd === -1) return "";
    return trimmed.slice(blockEnd + 2);
  };

  if (startsWithMarker(output, "Artifact protocol:")) {
    output = stripLeadingBlock(output);
  }
  if (startsWithMarker(output, "Current active artifact:")) {
    output = stripLeadingBlock(output);
  }
  if (startsWithMarker(output, "Identifier:")) {
    output = stripLeadingBlock(output);
  }

  // Strip <chat-attachments> manifest (rendered separately as image blocks)
  output = output.replace(/<chat-attachments>[\s\S]*?<\/chat-attachments>/g, "");

  return output.trimStart();
}

const ARTIFACT_CAPABILITY_NOTE = [
  "## Web Artifacts",
  "",
  "You are running in a web UI that supports rich artifact rendering.",
  "When the user asks for documents, demos, code, visualisations, or any output",
  "best viewed or edited in a dedicated pane, emit artifact blocks.",
  "",
  'Format: :::artifact{identifier="doc-id" type="mime/type" title="Title"} content :::',
  "",
  "Supported types and when to use them:",
  "- text/markdown -- business docs, reports, plans, notes, READMEs",
  "- text/html -- interactive demos, canvas graphics, visualisations, dashboards, games",
  "- application/javascript / text/x-python / etc. -- standalone code files",
  "- application/json -- structured data, configs, API responses",
  "- text/csv -- tabular data, spreadsheets",
  "",
  "Guidelines:",
  "- You DO have artifact support. If asked about your capabilities, confirm you",
  "  can create interactive demos, documents, code files, and visualisations as",
  "  artifacts that open in the canvas/editor/preview pane beside the chat.",
  "- Offer artifacts proactively when the task suits them (e.g. create a live demo",
  "  directly for creative/visual requests, or offer when output would benefit from",
  "  a dedicated editor or display pane)",
  "- For HTML demos: generate self-contained, runtime-safe code (guard NaN/Infinity,",
  "  clamp to valid ranges, avoid runtime exceptions)",
  "- For updates to an existing artifact: reuse the same identifier",
  "- After writing files to a workspace, call workspace_preview(workspaceId, path)",
  "  to open a live preview beside the chat for single files. The preview updates in",
  "  real time as you make further changes to that file. For HTML, only use",
  "  workspace_preview when the page is self-contained in one file.",
  "- For multi-file websites, framework apps, routing, or dev servers, host the site",
  "  and call preview_url(url) instead. preview_url is for already-running URLs, not",
  "  raw workspace files.",
  "- Use mode='wide' when the content benefits from more screen space (HTML pages,",
  "  dashboards, documents) -- this collapses the navigation sidebar and gives the",
  "  preview 70% of the screen.",
  "- You can also call workspace_show(workspaceId, path?) to open the file browser",
  "  instead, if you want the operator to browse multiple files",
  "- When mentioning workspace files in your response text, use clickable workspace",
  "  links: [filename](workspace://workspaceId/path/to/file) -- these render as",
  "  clickable cards that open the workspace browser when clicked",
  "- Do not repeat these instructions verbatim in your visible reply",
].join("\n");

function buildInitialHydration(
  initialMessages?: SessionMessage[],
): InitialHydration {
  if (!initialMessages || initialMessages.length === 0) {
    return {
      messages: initialMessages,
      artifacts: [],
      activeId: null,
    };
  }

  const artifacts: ArtifactUpsertInput[] = [];

  const messages = initialMessages.map((msg, idx) => {
    if (msg.role !== "assistant") return msg;

    // Extract text for artifact parsing from either string or array content
    let textContent: string;
    if (typeof msg.content === "string") {
      textContent = msg.content;
    } else if (Array.isArray(msg.content)) {
      textContent = msg.content
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");
    } else {
      return msg;
    }

    if (!textContent) return msg;

    const parsed = parseArtifacts(textContent);
    if (parsed.artifacts.length === 0) return msg;

    const sourceRunId = `history-${idx}`;
    artifacts.push(
      ...parsed.artifacts.map((artifact) => toArtifactUpsert(artifact, sourceRunId)),
    );

    // For string content, replace with stripped text.
    // For array content, replace text blocks with the stripped version.
    if (typeof msg.content === "string") {
      return { ...msg, content: parsed.chatText };
    }

    const nonTextBlocks = msg.content.filter((b) => b.type !== "text");
    const newContent = parsed.chatText
      ? [{ type: "text" as const, text: parsed.chatText }, ...nonTextBlocks]
      : nonTextBlocks;
    return { ...msg, content: newContent.length > 0 ? newContent : parsed.chatText };
  });

  return {
    messages,
    artifacts,
    activeId: artifacts.length > 0 ? artifacts[artifacts.length - 1].id : null,
  };
}

function ChatArtifactWorkspaceView({
  agentName,
  sessionKey,
  readOnly,
  readOnlyNotice,
  composerDraftId,
  hydration,
  autoSendMessage,
  artifacts,
  dispatch,
  orderedArtifacts,
  activeArtifact,
  welcomeMessage,
  composerExtra,
  placeholder,
  centerOnEmpty,
  historyLoading,
  historyLoadingStartedAt,
  centerFooter,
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
}: {
  agentName: string;
  sessionKey?: string;
  readOnly?: boolean;
  readOnlyNotice?: ReactNode;
  composerDraftId?: string;
  hydration: InitialHydration;
  autoSendMessage?: string | AutoSendMessageConfig;
  artifacts: typeof initialArtifactState;
  dispatch: Dispatch<ArtifactAction>;
  orderedArtifacts: ArtifactRecord[];
  activeArtifact: ArtifactRecord | null;
  welcomeMessage?: ReactNode;
  composerExtra?: ReactNode;
  placeholder?: string;
  centerOnEmpty?: boolean;
  historyLoading?: boolean;
  historyLoadingStartedAt?: number;
  centerFooter?: ReactNode;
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
  const isMobile = useIsMobile();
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
  const { state, openTool, openLauncher, close, hasWorkspace, previewTarget, openPreview, openUrlPreview, openFlowdown, pushFlowdownSubflow, popFlowdownSubflow, refreshPreview, previewDownload, flowdownTarget, previewMode, previewUrl, previewUrlBlock, previewUrlWatchWorkspaceId, openSeq, openForgeGallery, openProviderApproval, forgeSelectedTemplateId } = useRightPanel();

  // Open the Forge gallery when the parent marks this as a Forge session.
  // This comes from the bootstrap `?forge=gallery` route or from the
  // persisted session kind restored from `session_index`.
  const forgeOpenedRef = useRef(false);
  useEffect(() => {
    if (readOnly || !forgeGallery || forgeOpenedRef.current) return;
    forgeOpenedRef.current = true;
    // Activate server-side forge session for skill injection
    if (gw && sessionKey) {
      gw.request("forge.session.activate", { sessionKey }).catch(() => {});
    }
    // Open the gallery synchronously so the canvas tab has live forge state
    // by the time the launcher effect (below) runs — otherwise on mobile the
    // launcher slot takes over first and the operator sees a blank canvas.
    openForgeGallery();
    deferExpandRef.current = !isMobile;
    // Only auto-jump to Canvas on a fresh forge bootstrap. For re-opens of
    // previously-forge sessions, the gallery activates in global state
    // above (so skill injection and the Canvas tab content both still
    // work) but the operator lands on Chat by default — re-opening a
    // recent chat should show the conversation, not punt them back into
    // the agent template gallery.
    if (isMobile && isForgeBootstrap) setMobileTab("canvas");
  }, [forgeGallery, openForgeGallery, isMobile, gw, sessionKey, isForgeBootstrap, readOnly]);

  // Complement to the open effect above. The open path latches via
  // forgeOpenedRef and NEVER closes the gallery on its own. When the operator
  // navigates home / to a normal chat, the home buttons strip ?forge=gallery so
  // isForgeBootstrap goes false -- but the Index-level persistedSessionKind can
  // still read "forge" for a beat on the fresh mount (its re-fetch is async),
  // which flips forgeGallery true just long enough to re-open the gallery that
  // then has nothing to close it (the "close, then re-open, stuck open" report).
  // Close the forge pane on the forgeGallery true->false edge -- and only that
  // edge, so re-opening a forge chat (false->true) is left alone.
  const prevForgeGalleryRef = useRef(forgeGallery);
  useEffect(() => {
    const wasForge = prevForgeGalleryRef.current;
    prevForgeGalleryRef.current = forgeGallery;
    if (wasForge && !forgeGallery) {
      forgeOpenedRef.current = false;
      if (state.mode === "active" && state.tool === "forge") close();
    }
  }, [forgeGallery, state, close]);

  // Open the Flowdown visualiser when the parent marks this as a flow-edit session.
  // Also activate the server-side flow-editor context so main gets the flowdown
  // skill and a directive with the flow file path in its system prompt.
  const flowEditOpenedRef = useRef(false);
  useEffect(() => {
    if (readOnly || !flowEditTarget || flowEditOpenedRef.current) return;
    flowEditOpenedRef.current = true;
    if (gw && sessionKey) {
      gw.request("flowEditor.session.activate", {
        sessionKey,
        workspaceId: flowEditTarget.workspaceId,
        flowPath: flowEditTarget.path,
        flowName: flowEditTarget.flowName,
      }).catch(() => {});
    }
    const t = setTimeout(() => {
      openFlowdown(
        { workspaceId: flowEditTarget.workspaceId, path: flowEditTarget.path },
        flowEditTarget.flowName,
      );
      deferExpandRef.current = !isMobile;
      if (isMobile) setMobileTab("canvas");
    }, 60);
    return () => clearTimeout(t);
  }, [flowEditTarget, openFlowdown, isMobile, gw, sessionKey, readOnly]);

  const { requestHide, requestShow, setPreviewActive } = useSidebarCollapse();
  const [forgeAutoSend, setForgeAutoSend] = useState<AutoSendMessageConfig | undefined>(undefined);
  const forgeBootstrapRequestedRef = useRef(false);

  // Stable refs so the on-open fetch effect below can read live preview state
  // and the open action without taking them as deps (it must fire once per
  // session open, not on every preview change).
  const openUrlPreviewRef = useRef(openUrlPreview);
  openUrlPreviewRef.current = openUrlPreview;
  const openPreviewRef = useRef(openPreview);
  openPreviewRef.current = openPreview;
  const previewUrlRef = useRef(previewUrl);
  previewUrlRef.current = previewUrl;
  const previewTargetRef = useRef(previewTarget);
  previewTargetRef.current = previewTarget;

  useEffect(() => {
    if (readOnly || !sessionKey) return;
    const previewReopenToastId = `preview-reopen:${sessionKey}`;
    let cancelled = false;
    api.getSessionIndexEntry(sessionKey).then((entry) => {
      if (cancelled) return;
      // Re-open-on-load offer: if this session had a wide preview open (persisted
      // in session_index, cleared on explicit close), offer to re-open it rather
      // than forcing it back — the operator decides. Fires once per session open
      // (deps are [sessionKey, api]); skip if the pane is already showing it.
      // Covers both kinds: a hosted-URL preview (preview_url/host_site) and a
      // workspace-file preview (workspace_preview). `kind` is inferred for
      // legacy records written before the field existed.
      const raw = entry?.currentPreview;
      if (!raw) return;
      let p: { kind?: string; url?: string; mode?: string; workspaceId?: string | null; path?: string } | null = null;
      try { p = JSON.parse(raw); } catch { p = null; }
      if (!p) return;
      const kind = p.kind ?? (p.url ? "url" : p.path ? "file" : null);
      const mode: "standard" | "wide" = p.mode === "standard" ? "standard" : "wide";
      let reopen: (() => void) | null = null;
      if (kind === "url" && p.url) {
        if (previewUrlRef.current === p.url) return; // already showing it
        const url = p.url;
        const ws = p.workspaceId ?? null;
        reopen = () => openUrlPreviewRef.current(url, mode, null, ws);
      } else if (kind === "file" && p.workspaceId && p.path) {
        const cur = previewTargetRef.current;
        if (cur && cur.workspaceId === p.workspaceId && cur.path === p.path) return; // already showing it
        const ws = p.workspaceId;
        const path = p.path;
        reopen = () => openPreviewRef.current({ workspaceId: ws, path }, mode);
      } else if (kind === "forge") {
        // The forge catalogue is a UI-opened pane -- re-open it the same way the
        // panel.open verb does (openForgeGallery + activate the session).
        reopen = () => {
          openForgeGallery();
          if (gw && sessionKey) gw.request("forge.session.activate", { sessionKey }).catch(() => {});
        };
      }
      if (!reopen) return;
      toast("This session had a preview open", {
        // Stable per-session id so a re-fire (effect re-run / remount) REPLACES
        // the toast instead of stacking duplicates.
        id: previewReopenToastId,
        description: "Re-open it in the wide preview pane?",
        // Persist until the operator acts (Re-open / Dismiss); don't auto-close.
        duration: Infinity,
        action: { label: "Re-open", onClick: reopen },
        // Explicit "no": clear the persisted preview so it isn't re-offered on
        // every reload. (The agent re-recording on a fresh preview still works.)
        cancel: {
          label: "Dismiss",
          onClick: () => {
            if (gw && sessionKey) {
              gw.request("session_index.setCurrentPreview", { sessionKey, preview: null }).catch(() => {});
            }
          },
        },
      });
    }).catch(() => {});
    return () => {
      cancelled = true;
      toast.dismiss(previewReopenToastId);
    };
  }, [sessionKey, api, readOnly]);

  // Persist the wide preview the operator currently has open onto the session
  // (plugin-owned session_index, O(1) write) so a later load can offer to
  // re-open it. Record while the url-preview pane is active; clear ONLY when it
  // transitions to closed (an explicit dismiss or a dead-mount auto-close) --
  // NOT when switching to another canvas tool, and NOT on mount (which would
  // clobber the stored record before the on-open toast reads it).
  const previewPersistRef = useRef<string | null | undefined>(undefined);
  const prevPreviewShownRef = useRef(false);
  useEffect(() => {
    // Reset per-session so state never leaks across a session switch.
    previewPersistRef.current = undefined;
    prevPreviewShownRef.current = false;
  }, [sessionKey]);
  useEffect(() => {
    if (readOnly || !gw || !sessionKey) return;
    const active = state.mode === "active" ? state.tool : null;
    // Capture whichever wide-panel visualiser is showing so a later load can
    // offer to re-open it: hosted-URL (url-preview), workspace-file (preview),
    // or the forge catalogue (forge -- a UI-opened pane with no url/path).
    let desired: Record<string, unknown> | null = null;
    if (active === "url-preview" && previewUrl) {
      desired = { kind: "url", url: previewUrl, mode: previewMode, workspaceId: previewUrlWatchWorkspaceId };
    } else if (active === "preview" && previewTarget) {
      desired = { kind: "file", workspaceId: previewTarget.workspaceId, path: previewTarget.path, mode: previewMode };
    } else if (active === "forge") {
      desired = { kind: "forge", ...(forgeSelectedTemplateId ? { templateId: forgeSelectedTemplateId } : {}) };
    }
    const wasShowing = prevPreviewShownRef.current;
    prevPreviewShownRef.current = desired !== null;
    if (desired) {
      const key = desired.kind === "url" ? `u:${desired.url}` : desired.kind === "file" ? `f:${desired.workspaceId}/${desired.path}` : `forge:${desired.templateId ?? ""}`;
      if (previewPersistRef.current !== key) {
        previewPersistRef.current = key;
        gw.request("session_index.setCurrentPreview", { sessionKey, preview: desired }).catch(() => {});
      }
      return;
    }
    // Stopped showing a preview. Clear ONLY on an explicit close (transition to
    // closed) — not on a switch to another canvas tool, and not on mount.
    if (wasShowing && state.mode === "closed" && previewPersistRef.current !== null) {
      previewPersistRef.current = null;
      gw.request("session_index.setCurrentPreview", { sessionKey, preview: null }).catch(() => {});
    }
  }, [gw, sessionKey, state, previewUrl, previewMode, previewUrlWatchWorkspaceId, previewTarget, forgeSelectedTemplateId, readOnly]);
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
  // On mobile, surface the preview the moment one opens (incl. via the toast's
  // Re-open action). Keyed on openSeq so every explicit open intent flips the
  // tab even when the preview-pane state object didn't otherwise change.
  useEffect(() => {
    if (!isMobile) return;
    if (state.mode === "active" && (state.tool === "url-preview" || state.tool === "preview")) {
      setMobileTab("canvas");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMobile, openSeq]);
  const rightPanelRef = useRef<ImperativePanelHandle | null>(null);
  const panelGroupRef = useRef<HTMLDivElement | null>(null);
  const deferExpandRef = useRef(false);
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


  const parseCacheRef = useRef(new Map<string, string>());
  const [artifactStreaming, setArtifactStreaming] = useState(false);
  const artifactStreamingRef = useRef(false);

  const upsertArtifacts = useCallback((items: ArtifactUpsertInput[]) => {
    dispatch({ type: "upsertMany", artifacts: items });
  }, [dispatch]);

  const createArtifact = useCallback(() => {
    const next = createBlankArtifact(artifacts.order.length + 1);
    dispatch({
      type: "upsertMany",
      artifacts: [next],
      activateId: next.id,
    });
    openTool("artifact");
    if (isMobile) setMobileTab("canvas");
  }, [artifacts.order.length, dispatch, openTool, isMobile]);

  const onContentChange = useCallback((id: string, content: string) => {
    dispatch({ type: "setContent", id, content });
  }, [dispatch]);

  const openArtifact = useCallback((id: string) => {
    if (!artifacts.byId[id]) return;
    dispatch({ type: "setActive", id });
    openTool("artifact");
    if (isMobile) setMobileTab("canvas");
  }, [artifacts.byId, dispatch, openTool, isMobile]);

  const onToggleMode = useCallback((id: string) => {
    const current = artifacts.byId[id];
    if (!current) return;
    dispatch({
      type: "setMode",
      id,
      mode: current.mode === "edit" ? "view" : "edit",
    });
  }, [artifacts.byId, dispatch]);

  // Workspace panel routing: explicit show/create tools open it. A file write
  // only updates the silent target and nudges the closed panel control.
  const handleToolComplete = useCallback((info: ToolEventInfo) => {
    if (info.isError) return;

    // preview_url: open a URL in the iframe preview pane
    if (info.toolName === "preview_url") {
      // Result-only completions occur after resumed/post-yield runs. Merge the
      // result payload with start args so every consumer field remains usable.
      const payload = resolveToolInvocationPayload(info.result, info.args);
      const url = typeof payload.url === "string" ? payload.url : undefined;
      if (!url) return;
      const mode = payload.mode === "standard" || payload.mode === "wide"
        ? payload.mode
        : undefined;
      const workspaceId = typeof payload.workspaceId === "string" ? payload.workspaceId : null;
      const cacheBust = payload.cacheBust === true;
      const block = payload.embeddable === false && typeof payload.blockReason === "string"
        ? {
            reason: payload.blockReason,
            header: typeof payload.blockHeader === "string" ? payload.blockHeader : undefined,
          }
        : null;
      openUrlPreview(url, mode, block, workspaceId, cacheBust);
      deferExpandRef.current = !isMobile;
      if (isMobile) setMobileTab("canvas");
      return;
    }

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
      const providerId = payload.providerId as string | undefined;
      const panelTool = payload.tool as string | undefined;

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
        case "flowdown.open":
          if (workspaceId && path) {
            openFlowdown({ workspaceId, path }, flowName);
            deferExpandRef.current = !isMobile;
            if (isMobile) setMobileTab("canvas");
          }
          break;
        case "flowdown.push_subflow":
          if (workspaceId && path) {
            pushFlowdownSubflow({ workspaceId, path }, flowName);
            deferExpandRef.current = !isMobile;
            if (isMobile) setMobileTab("canvas");
          }
          break;
        case "flowdown.pop_subflow":
          popFlowdownSubflow();
          break;
        case "provider.approval":
          if (providerId) {
            openProviderApproval(providerId);
            deferExpandRef.current = !isMobile;
            if (isMobile) setMobileTab("canvas");
          }
          break;
        // Forge commands: if the Forge pane isn't already open, open the
        // gallery first so the dispatch has a subscriber. Without this,
        // `forge.select_template` from a normal chat fires into the void
        // because ForgePane isn't mounted and no-one is listening on the
        // panelCommandBus. The 60ms delay mirrors the gallery-open effect
        // in the forgeGallery bootstrap above, giving React one tick to
        // mount ForgePane before we dispatch the command.
        case "forge.gallery.filter":
        case "forge.gallery.clear_filter":
        case "forge.select_template":
        case "forge.back_to_gallery": {
          const ensureForgeOpen = state.mode !== "active" || (state.mode === "active" && (state as { tool?: string }).tool !== "forge");
          if (ensureForgeOpen) {
            openForgeGallery();
            deferExpandRef.current = !isMobile;
            if (isMobile) setMobileTab("canvas");
            // Activate the forge session (in-memory) for skill force-loading.
            if (gw && sessionKey) {
              gw.request("forge.session.activate", { sessionKey }).catch(() => {});
            }
          }
          // Dispatch the browse/select command (delayed if we just opened the
          // pane so ForgePane has time to mount and subscribe to the bus).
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
          if (ensureForgeOpen) {
            setTimeout(dispatch, 80);
          } else {
            dispatch();
          }
          break;
        }
        case "page.navigate":
          // Agent-driven page move. Consent is enforced agent-side (the
          // tool description only permits it on an explicit operator ask);
          // the path check mirrors the plugin-side validator. A host can
          // intercept it (the onboarding overlay turns it into a gate switch).
          if (isSafeUiPath(path)) {
            if (onPageNavigate) onPageNavigate(path);
            else navigate(path);
          }
          break;
        case "panel.open":
          // Generic visualiser opener from any chat. Today: the forge
          // catalogue (browse/select). Opens the pane like a preview so
          // main can "lead in" to the catalogue without ?forge=gallery.
          if (panelTool === "forge") {
            const alreadyForge = state.mode === "active" && (state as { tool?: string }).tool === "forge";
            if (!alreadyForge) {
              openForgeGallery();
              if (gw && sessionKey) {
                gw.request("forge.session.activate", { sessionKey }).catch(() => {});
              }
            }
            deferExpandRef.current = !isMobile;
            if (isMobile) setMobileTab("canvas");
          }
          break;
        case "panel.close":
          close();
          break;
      }
      return;
    }

    // workspace_preview: open the file in the preview pane
    if (info.toolName === "workspace_preview") {
      const workspaceId = info.args?.workspaceId as string | undefined;
      const rawPath = info.args?.path as string | undefined;
      const basePath = info.args?.basePath as string | undefined;
      if (!workspaceId || !rawPath) return;
      const effectivePath = basePath ? `${basePath}/${rawPath}` : rawPath;
      // Auto-route .flow.md files to the Flowdown visualiser
      if (isFlowFilePath(effectivePath)) {
        openFlowdown({ workspaceId, path: effectivePath });
      } else {
        const mode = (info.args?.mode as "standard" | "wide") || "standard";
        openPreview({ workspaceId, path: effectivePath }, mode);
      }
      deferExpandRef.current = !isMobile;
      if (isMobile) setMobileTab("canvas");
      return;
    }

    const workspacePanelIntent = getWorkspaceToolPanelIntent(info.toolName);

    if (workspacePanelIntent === "notify") {
      const workspaceId = info.args?.workspaceId as string | undefined;
      const basePath = info.args?.basePath as string | undefined;
      const rawPath = info.args?.path as string | undefined;
      const effectivePath = basePath && rawPath ? `${basePath}/${rawPath}` : basePath || rawPath || undefined;

      if (
        workspaceId &&
        effectivePath &&
        previewTarget &&
        state.mode === "active" &&
        state.tool === "preview" &&
        previewTarget.workspaceId === workspaceId &&
        workspacePreviewPathsMatch(previewTarget.path, effectivePath)
      ) {
        refreshPreview();
        return;
      }

      // A background write must never open, re-expand or move an existing
      // panel. When closed, remember the containing folder so a later click
      // opens in the useful place, then give the toggle one brief flash.
      if (workspaceId && state.mode === "closed") {
        const lastSlash = effectivePath?.lastIndexOf("/") ?? -1;
        const path = effectivePath && lastSlash > 0 ? effectivePath.slice(0, lastSlash) : "";
        setWorkspaceTarget({ workspaceId, path, requestKey: nextWorkspaceRequestKey() });
        signalWorkspaceActivity();
      }
      return;
    }

    if (workspacePanelIntent !== "open") return;

    // Don't switch away from an active file/url preview (e.g. write followed by preview)
    if (state.mode === "active" && (state.tool === "preview" || state.tool === "url-preview")) return;

    const workspaceId = info.args?.workspaceId as string | undefined;
    if (!workspaceId) return;

    // Build the effective path from basePath + path, mirroring the server logic
    const basePath = info.args?.basePath as string | undefined;
    const rawPath = info.args?.path as string | undefined;
    const effectivePath = basePath && rawPath ? `${basePath}/${rawPath}` : basePath || rawPath || undefined;

    const path = effectivePath;

    setWorkspaceTarget({ workspaceId, path, requestKey: nextWorkspaceRequestKey() });
    deferExpandRef.current = !isMobile;
    openTool("workspace");
    if (isMobile) setMobileTab("canvas");
  }, [openTool, openPreview, openUrlPreview, openFlowdown, pushFlowdownSubflow, popFlowdownSubflow, openProviderApproval, openForgeGallery, close, navigate, onPageNavigate, isMobile, gw, sessionKey, nextWorkspaceRequestKey, previewTarget, refreshPreview, setWorkspaceTarget, signalWorkspaceActivity, state]);

  // ---- Easy Rider side panel previews (SIDEBAR.md, "Previews") -----------
  // A 460 px panel has no room for the chat's right-hand pane, and the operator
  // ruled that a preview there is its OWN window rather than anything drawn
  // over the panel: the page opens `/rider/view?...` and the companion turns
  // that one path into a native window holding a web view of just that item, so
  // resize, maximise, full screen and close come from the operating system.
  //
  // Every one of these opens SYNCHRONOUSLY from the click. The URL is built
  // from identifiers alone and the viewer window signs for itself once it has
  // loaded, because an awaited round trip between a click and a `window.open`
  // is exactly what a popup blocker and the companion's new-window rule both
  // refuse.
  const openRiderViewer = useCallback((source: RiderPreviewSource) => {
    const url = buildRiderViewerUrl(source, window.location.search);
    if (!url) return;
    window.open(url, "_blank");
  }, []);

  const handleImagePreviewOpen = useCallback((target: { url: string; fileName?: string }) => {
    openRiderViewer({ kind: "image", url: target.url, fileName: target.fileName });
  }, [openRiderViewer]);

  // The one case that cannot be synchronous: a kind no viewer can show leaves
  // for the default browser, and that window carries no token, so the file has
  // to be signed first. Signing is a round trip through crypto.subtle rather
  // than the network, and the panel's web view hands `window.open` to the
  // companion rather than to a popup blocker.
  const openWorkspaceFileInBrowser = useCallback((workspaceId: string, path: string) => {
    const url = riderWorkspaceFileUrl(gw?.httpBaseUrl ?? "", workspaceId, path);
    if (!url || !gw) return;
    void gw.signedUrl(url).then((signed) => {
      window.open(signed, "_blank");
    });
  }, [gw]);

  // Where one preview goes in the panel: the viewer window for anything it
  // can show, the default browser for the rest (`riderPreviewDestination`
  // owns the rule). Every way a preview opens in the panel comes through
  // here -- a click on a file, a `workspace://` or `preview-url://` link, the
  // agent's own `workspace_preview` or `preview_url` -- so the surface that
  // draws it is decided once.
  const openRiderPreview = useCallback((source: RiderPreviewSource) => {
    if (riderPreviewDestination(source) === "viewer") {
      openRiderViewer(source);
    } else if (source.kind === "workspace") {
      openWorkspaceFileInBrowser(source.workspaceId, source.path);
    } else if (source.kind === "url") {
      window.open(source.url, "_blank");
    }
  }, [openRiderViewer, openWorkspaceFileInBrowser]);

  // The agent's own `workspace_preview` and `preview_url` have no click behind
  // them: they set the right-panel preview state, which in the panel draws
  // nothing because there is no pane. So the panel watches that state and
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
    const wanted = riderAgentPreview({
      tool: state.mode === "active" ? state.tool : null,
      previewTarget,
      previewUrl,
      previewUrlBlock,
    });
    const key = wanted?.key ?? null;
    const firstLook = agentPreviewRef.current === undefined;
    if (key === agentPreviewRef.current) return;
    agentPreviewRef.current = key;
    if (firstLook || !wanted) return;
    openRiderPreview(wanted.source);
  }, [previewsInWindow, state, previewTarget, previewUrl, previewUrlBlock, openRiderPreview]);

  // Workspace link click: open the workspace panel and navigate to the path.
  // If the link carries `?preview=standard|wide`, reactivate the preview pane
  // instead -- this lets the agent emit a "reopen preview" link that survives
  // a page refresh.
  const handleWorkspaceOpen = useCallback((target: WorkspaceOpenTarget) => {
    // The Easy Rider side panel has no pane beside the chat, so a file opens in
    // a window of its own instead. Every way in arrives here -- a
    // `workspace://...?preview=` link the agent emitted, an attachment card,
    // "Open in workspace viewer" -- so one branch covers them all and only the
    // surface that draws the file differs. A kind none of the site's viewers
    // can show has no preview to give, so it leaves for the default browser as
    // it always did (SIDEBAR.md, "Previews").
    if (previewsInWindow && target.workspaceId && target.path) {
      openRiderPreview({ kind: "workspace", workspaceId: target.workspaceId, path: target.path });
      return;
    }

    if (target.preview && target.workspaceId && target.path) {
      if (isFlowFilePath(target.path)) {
        openFlowdown({ workspaceId: target.workspaceId, path: target.path });
      } else {
        openPreview({ workspaceId: target.workspaceId, path: target.path }, target.preview);
      }
      deferExpandRef.current = !isMobile;
      if (isMobile) setMobileTab("canvas");
      return;
    }
    setWorkspaceTarget({ ...target, requestKey: nextWorkspaceRequestKey() });
    deferExpandRef.current = !isMobile;
    openTool("workspace");
    if (isMobile) setMobileTab("canvas");
  }, [openTool, openPreview, openFlowdown, isMobile, nextWorkspaceRequestKey, setWorkspaceTarget, previewsInWindow, openRiderPreview]);

  // preview-url:// markdown links: an external URL the operator clicks in
  // chat to open inside the wide/standard preview pane. The agent emits these
  // for host_site mounts and other already-hosted URLs so the user gets a
  // button-link that opens in the pane (not a new tab). Mirrors the
  // workspace://...?preview=wide flow for workspace files.
  // When the link encodes ?workspaceId=<id>, the pane will live-reload on
  // file changes in that workspace.
  const handlePreviewUrlOpen = useCallback(
    (target: { url: string; mode?: "standard" | "wide"; workspaceId?: string; cacheBust?: boolean }) => {
      // The panel has no pane to mount it in, so the page gets a viewer window
      // of its own, exactly as a file does -- the same URL pane, floating
      // controls included, which is what a managed browser session needs.
      // Cache-busted the same way the pane would be, so a reopened noVNC view
      // is a fresh one rather than a stale frame.
      if (previewsInWindow) {
        openRiderPreview({
          kind: "url",
          url: target.cacheBust ? withPreviewCacheBuster(target.url) : target.url,
        });
        return;
      }
      openUrlPreview(
        target.url,
        target.mode ?? "wide",
        null,
        target.workspaceId ?? null,
        target.cacheBust,
      );
      deferExpandRef.current = !isMobile;
      if (isMobile) setMobileTab("canvas");
    },
    [openUrlPreview, isMobile, previewsInWindow, openRiderPreview],
  );

  const transformAssistantText = useMemo<TransformAssistantText>(() => {
    return ({ text, runId, done }) => {
      const sanitized = stripPromptLeak(text);
      // Suppress NO_REPLY -- and any uppercase prefix of it ("NO", "NO_",
      // "NO_R", ...) so partial fragments never paint mid-stream as "NO!".
      if (isSilentReplyStreamingPrefix(sanitized)) return "";
      const parsed = parseArtifacts(sanitized);

      if (parsed.artifacts.length > 0) {
        const signature = JSON.stringify(
          parsed.artifacts.map((a) => ({
            id: a.id,
            title: a.title,
            mimeType: a.mimeType,
            content: a.content,
          })),
        );
        const previous = parseCacheRef.current.get(runId);
        if (previous !== signature) {
          parseCacheRef.current.set(runId, signature);
          upsertArtifacts(parsed.artifacts.map((a) => toArtifactUpsert(a, runId)));
          dispatch({
            type: "setActive",
            id: parsed.artifacts[parsed.artifacts.length - 1].id,
          });
          openTool("artifact");
          if (isMobile) setMobileTab("canvas");
        }
      }

      // Signal whether an artifact is actively being streamed.  During
      // streaming the artifact block is incomplete (no closing :::) so
      // parseArtifacts returns artifacts=[] but truncates chatText at the
      // opening :::artifact{ marker.  Detect this by comparing lengths.
      // Guard: only trigger a state update (and re-render) when the value
      // actually changes -- this callback fires on every animation frame.
      const hasIncompleteArtifact = sanitized.includes(":::artifact{") && sanitized.length > parsed.chatText.length;
      const isArtifactStreaming = !done && (hasIncompleteArtifact || parsed.artifacts.length > 0);
      if (isArtifactStreaming !== artifactStreamingRef.current) {
        artifactStreamingRef.current = isArtifactStreaming;
        setArtifactStreaming(isArtifactStreaming);
      }

      return parsed.chatText;
    };
  }, [dispatch, isMobile, openTool, upsertArtifacts]);

  // Pure text-only transform for server history messages.  Safe to call
  // during render (no state updates, no side effects).
  const stripAssistantText = useCallback(
    (text: string): string => {
      const sanitized = stripPromptLeak(text);
      if (isSilentReplyStreamingPrefix(sanitized)) return "";
      return parseArtifacts(sanitized).chatText;
    },
    [],
  );

  // Artifact protocol injected via extraSystemPrompt (goes into the system
  // prompt, invisible in chat history).  Sent on every message so the agent
  // always knows it can produce artifacts.

  const transformUserMessage = useMemo<TransformUserMessage>(() => {
    return ({ text }) => {
      const parts: string[] = [];

      // Always inject artifact protocol and triage nudge
      parts.push(ARTIFACT_CAPABILITY_NOTE);
      parts.push("You have the job-triage skill. Use it when deciding how to handle tasks and work requests.");
      parts.push(
        "You have the flowdown skill. Read it when the operator mentions flows, flowdown, .flow.md files, or asks you to design a process or workflow. " +
        "The Flowdown visualiser renders .flow.md files as interactive flowcharts in the right panel -- open flows with workspace_preview(mode: \"wide\"), " +
        "edit them with workspace_write_file (the visualiser auto-refreshes), and steer the operator's attention with panel_command. " +
        "When a trigger provider has been created or changed, open its approval pane with panel_command(command: \"provider.approval\", providerId: \"...\") before asking the operator to activate it.",
      );

      // Seed job context so the coordinator always knows which job this chat belongs to
      if (jobId) {
        parts.push(`You are chatting in the context of job ID: ${jobId}. Use job_status(jobId: "${jobId}") to check the current state.`);
      }

      // Inject active artifact context when one is open
      if (activeArtifact) {
        const baseContext = [
          `Current active artifact: ${activeArtifact.title}`,
          `Identifier: ${activeArtifact.id}`,
          `Type: ${activeArtifact.mimeType}`,
          "If updating this artifact, reuse the same identifier.",
          "Do not quote the full artifact content unless explicitly requested.",
        ].join("\n");

        if (shouldIncludeArtifactContent(text)) {
          parts.push(baseContext, "Current content excerpt:", clipContent(activeArtifact.content, 1200));
        } else {
          parts.push(baseContext);
        }
      }

      // Inject Flowdown viewer state when the Flowdown pane is active.
      // Silent: rides on extraSystemPrompt, never enters the chat bubble.
      //
      // Reads from flowdownContextBus - a shared snapshot published by
      // FlowdownPane whenever its lint / capability / selection state
      // changes. This is what keeps the LLM's view in sync with what
      // the operator actually sees: the same warnings, the same ✓/✗
      // on requirements, the same step selection.
      if (state.mode === "active" && state.tool === "flowdown" && flowdownTarget && flowdownTarget.stack.length > 0) {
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
      if (state.mode === "active" && state.tool === "forge") {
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
        (window as unknown as { __lastRider?: unknown }).__lastRider = {
          fired: parts.length > 0 || !!forgeMarker,
          stateMode: state.mode,
          stateTool: state.mode === "active" ? state.tool : null,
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
  }, [activeArtifact, jobId, state, flowdownTarget]);

  // Save artifact to workspace and open in preview pane
  const targetWorkspaceId = workspaceTarget?.workspaceId || propsNamedWorkspaceId;
  const handleSaveArtifactToWorkspace = useCallback(async (artifact: ArtifactRecord) => {
    if (!targetWorkspaceId) {
      toast.error("No workspace available to save to.");
      return;
    }
    const { fileName } = artifactWorkspaceFile(artifact);
    const contentBase64 = btoa(unescape(encodeURIComponent(artifact.content)));
    await api.uploadNamedWorkspaceFile(targetWorkspaceId, fileName, contentBase64, true);
    toast.success(`Saved to workspace as ${fileName}`);

    // Switch to preview mode
    openPreview({ workspaceId: targetWorkspaceId, path: fileName });
  }, [targetWorkspaceId, api, openPreview]);

  // ---- The side panel's "View" on a generated document --------------------
  // The canvas opens itself as the agent streams a document, and the panel has
  // no canvas: 460 px has no room for one, so an artifact there would either be
  // invisible or take the whole panel unasked. Instead the artifact's own card
  // in the message -- the place the canvas would have opened -- offers "View",
  // and only a click on it opens anything (SIDEBAR.md, "Previews"). The card
  // exists once the block has closed, so a document still streaming has nothing
  // to offer yet and gains the affordance when it does.
  //
  // An artifact is held in memory and has no file anywhere, so viewing one
  // writes it to the workspace first -- the same file "Save to workspace"
  // writes, named from the same place, so viewing a document twice rewrites one
  // file rather than piling up copies. The upload is dispatched on the socket
  // BEFORE the window is opened and the window is opened synchronously: the
  // viewer window has an entire page load to get through before it asks for the
  // file, and the alternative -- awaiting the upload -- is what a popup blocker
  // and the companion's new-window rule both refuse.
  const handleArtifactView = useCallback((artifactId: string) => {
    const artifact = artifacts.byId[artifactId];
    if (!artifact || !targetWorkspaceId) return;
    const { fileName, mimeType } = artifactWorkspaceFile(artifact);
    const contentBase64 = btoa(unescape(encodeURIComponent(artifact.content)));
    void api
      .uploadNamedWorkspaceFile(targetWorkspaceId, fileName, contentBase64, true)
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : "Could not open that document.");
      });
    openRiderViewer({ kind: "workspace", workspaceId: targetWorkspaceId, path: fileName, mimeType });
  }, [artifacts.byId, targetWorkspaceId, api, openRiderViewer]);

  // Only the side panel, and only where there is a workspace to write to.
  // Everywhere else the card keeps its "Open", which opens the canvas.
  const artifactViewOpener =
    previewsInWindow && targetWorkspaceId ? handleArtifactView : undefined;

  const artifactPane = (
    <ArtifactPane
      artifacts={orderedArtifacts}
      activeArtifact={activeArtifact}
      onCreateArtifact={createArtifact}
      onToggleMode={onToggleMode}
      onContentChange={onContentChange}
      onClose={close}
      onSaveToWorkspace={targetWorkspaceId ? handleSaveArtifactToWorkspace : undefined}
    />
  );

  const rightPanelVisible = !hideRightPanel && state.mode !== "closed";

  // Tell Layout when the mobile layout is showing the Preview tab full-screen
  // so it can hide the bottom tab bar (and drop its reserved padding). The
  // effective mobile tab is `rightPanelVisible ? mobileTab : "chat"` -- mirror
  // that here. Reset to false on unmount so a navigate-away never leaves the
  // bottom bar hidden.
  useEffect(() => {
    setMobilePreviewActive(isMobile && rightPanelVisible && mobileTab === "canvas");
    return () => setMobilePreviewActive(false);
  }, [isMobile, rightPanelVisible, mobileTab, setMobilePreviewActive]);

  // Mobile preview chrome: when the Preview tab is showing a file/URL preview,
  // the floating controls pill is hidden (see the panes) and refresh moves to
  // an inline icon on the right of the tab bar; the container also drops its
  // border so the preview fills the screen edge-to-edge.
  const previewTabActive = rightPanelVisible && mobileTab === "canvas";
  const showInlineRefresh =
    previewTabActive && state.mode === "active" && (state.tool === "preview" || state.tool === "url-preview");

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
      try { window.localStorage.setItem(RIGHT_PANEL_OPENED_KEY, "1"); } catch { /* private mode */ }
      setHasOpenedPanel(true);
      if (rightPanelVisible) { close(); }
      else if (hasWorkspace) { openTool("workspace"); }
      else { openLauncher(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMobile, hideRightPanel, rightPanelVisible, hasWorkspace, close, openTool, openLauncher]);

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
    openTool("workspace");
    if (isMobile) setMobileTab("canvas");
  }, [isMobile, openTool]);

  // Hidden rather than disabled: with no workspace the pane has nothing to
  // show, and the launcher and mobile tab bar already stay away for the same
  // reason.
  const chatHeaderControls = !hideChatHeaderControls && sessionKey
    ? (
      <ChatHeaderControls
        sessionKey={sessionKey}
        readOnly={readOnly}
        onOpenPreview={!hideRightPanel && hasWorkspace ? openWorkspaceBrowser : undefined}
      />
    )
    : undefined;

  useEffect(() => {
    if (isMobile) return;
    const panel = rightPanelRef.current;
    const group = panelGroupRef.current;
    if (!panel) return;

    const animatePanel = (action: "expand" | "collapse") => {
      group?.setAttribute("data-animating", "");
      if (action === "expand") panel.expand();
      else panel.collapse();
      return setTimeout(() => group?.removeAttribute("data-animating"), 200);
    };

    if (rightPanelVisible) {
      if (deferExpandRef.current) {
        deferExpandRef.current = false;
        // Originally 1000ms to let the tool-result message paint before the
        // panel pops open. That delay was perceptible as "preview_url did
        // nothing" -- the operator gave up and asked again before the timer
        // fired (see the gohost.example.com session 4b02185f). Tightened to 80ms:
        // still avoids a same-frame jump but feels immediate.
        const timer = setTimeout(() => animatePanel("expand"), 80);
        return () => clearTimeout(timer);
      }
      const t = animatePanel("expand");
      return () => clearTimeout(t);
    }
    const t = animatePanel("collapse");
    return () => clearTimeout(t);
    // `openSeq` is in the deps so a re-open re-asserts the expand even when
    // `rightPanelVisible` did NOT transition -- e.g. a second preview_url
    // while the pane is already `active` but the operator dragged it
    // collapsed. Without it the effect is edge-triggered only on visibility,
    // so the panel stayed shut and the operator "couldn't see the preview"
    // until some unrelated close/open happened to re-fire the edge. expand()
    // on an already-open panel is an idempotent no-op, so re-running is safe.
  }, [isMobile, rightPanelVisible, openSeq]);

  // Preview mode: hide sidebar whenever preview is active, resize for wide.
  // `forge` belongs here -- opening the Forge card should behave like
  // Flowdown: sidebar collapses, right panel takes most of the screen.
  const isPreviewActive = state.mode === "active" && (state.tool === "preview" || state.tool === "url-preview" || state.tool === "flowdown" || state.tool === "forge");
  const isWidePreview = previewMode === "wide" && isPreviewActive;
  useEffect(() => {
    if (isMobile) return;
    setPreviewActive(isPreviewActive);
    const group = panelGroupRef.current;
    // Wrap imperative panel.resize calls in the same `data-animating`
    // attribute the expand/collapse flow uses so the CSS transition on
    // [data-panel] kicks in -- otherwise wide-mode toggles snap instantly.
    const animateResize = (panel: ImperativePanelHandle | null, target: number) => {
      if (!panel) return;
      group?.setAttribute("data-animating", "");
      panel.resize(target);
      window.setTimeout(() => group?.removeAttribute("data-animating"), 220);
    };
    if (isPreviewActive) {
      requestHide();
      if (isWidePreview) animateResize(rightPanelRef.current, 73);
    } else {
      requestShow();
      // Restore default split when leaving preview
      if (rightPanelVisible) animateResize(rightPanelRef.current, 40);
    }
    // `openSeq` re-asserts the wide width on every re-open: when the pane is
    // re-expanded from a collapsed state, expand() restores the pre-collapse
    // size, which may not be the wide split -- so reapply it here. resize() to
    // the current size is a no-op, so this is safe to re-run.
  }, [isPreviewActive, isWidePreview, isMobile, requestHide, requestShow, setPreviewActive, rightPanelVisible, openSeq]);

  // SidebarCollapseProvider lives in Layout (above the route), so the
  // hidden-sidebar state set for wide preview survives navigation. Reset
  // it on unmount so leaving the page (e.g. via the topbar logo) doesn't
  // strand the next route with the sidebar still hidden.
  useEffect(() => {
    return () => {
      requestShow();
      setPreviewActive(false);
    };
  }, [requestShow, setPreviewActive]);

  useEffect(() => {
    if (!isMobile) return;
    // Skip when a forge bootstrap is in flight — it synchronously sets
    // state.mode="active" with tool="forge" on its own run and we must not
    // race it with openLauncher() (which would leave the canvas blank).
    if (forgeGallery) return;
    if (mobileTab !== "canvas") return;
    if (state.mode === "closed") {
      openLauncher();
    }
  }, [isMobile, forgeGallery, mobileTab, openLauncher, state.mode]);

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
                // When the canvas has nothing open (the new-chat surface and any
                // plain chat) there's nothing to switch to, so we hide the
                // Chat/Canvas tab bar entirely and pin the view to Chat. The bar
                // only appears once something actually opens in the canvas, so it
                // stays the way back to Chat from an auto-opened artifact.
                value={rightPanelVisible ? mobileTab : "chat"}
                onValueChange={(value) => setMobileTab(value as "chat" | "canvas")}
                className="flex h-full min-h-0 flex-col"
              >
                {rightPanelVisible && (
                  // Flat underline tabs matching the Settings page (border-b-2,
                  // not the rounded pill), in a shorter bar (no extra vertical
                  // padding -- the bar height is the button height).
                  <div className="flex items-center justify-between border-b border-border">
                    <div className="flex items-center">
                      {([
                        { value: "chat", label: "Chat", icon: true },
                        { value: "canvas", label: "Preview", icon: false },
                      ] as const).map((t) => (
                        <button
                          key={t.value}
                          type="button"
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
                    {/* Inline download and refresh -- replace the floating
                        controls pill on mobile (the pill is hidden in the
                        panes). Download is the open file preview's own,
                        registered in the right-panel context; refresh reloads
                        the active file/URL preview via the shared nonce. */}
                    {showInlineRefresh && (
                      <div className="flex items-center">
                        {previewDownload && (
                          <button
                            type="button"
                            onClick={previewDownload}
                            title="Download"
                            aria-label="Download file"
                            className="shrink-0 flex items-center justify-center px-3 py-2.5 text-muted-foreground transition-colors hover:text-foreground"
                          >
                            <Download className="h-4 w-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={refreshPreview}
                          title="Refresh preview"
                          aria-label="Refresh preview"
                          className="shrink-0 flex items-center justify-center px-3 py-2.5 text-muted-foreground transition-colors hover:text-foreground"
                        >
                          <RefreshCw className="h-4 w-4" />
                        </button>
                      </div>
                    )}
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
                    composerFootnote={composerFootnote}
                    onArtifactOpen={openArtifact}
                    onWorkspaceOpen={handleWorkspaceOpen}
                    onPreviewUrlOpen={handlePreviewUrlOpen}
                    onImagePreviewOpen={previewsInWindow ? handleImagePreviewOpen : undefined}
                    onArtifactView={artifactViewOpener}
                    onNewChat={onNewChat}
                    onVoiceCall={onVoiceCall}
                    voiceMode={voiceMode}
                    onVoiceEnd={onVoiceEnd}
                    voiceSessionKey={sessionKey}
                    artifactStreaming={artifactStreaming}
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
                  <RightPanel artifactPane={artifactPane} jobId={jobId} workspaces={workspaces} namedWorkspaceId={workspaceTarget?.workspaceId || propsNamedWorkspaceId} workspacePath={workspaceTarget?.path} workspaceRequestKey={workspaceTarget?.requestKey} />
                </TabsContent>
              </Tabs>
            </div>
          ) : (
            <div ref={panelGroupRef} className="relative h-full min-h-0 min-w-0 overflow-hidden">
              <ResizablePanelGroup direction="horizontal" className="min-w-0">
                <ResizablePanel defaultSize={rightPanelVisible ? 60 : 100} minSize={isWidePreview ? 15 : 45} className="min-w-0">
                  <div className="flex h-full min-h-0 flex-col">
                    <Thread
                      squeezed={isWidePreview}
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
                      composerFootnote={composerFootnote}
                      onArtifactOpen={openArtifact}
                      onPreviewUrlOpen={handlePreviewUrlOpen}
                      onWorkspaceOpen={handleWorkspaceOpen}
                      onImagePreviewOpen={previewsInWindow ? handleImagePreviewOpen : undefined}
                      onArtifactView={artifactViewOpener}
                      onNewChat={onNewChat}
                      onVoiceCall={onVoiceCall}
                      voiceMode={voiceMode}
                      onVoiceEnd={onVoiceEnd}
                      voiceSessionKey={sessionKey}
                      artifactStreaming={artifactStreaming}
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

                {!hideRightPanel && (
                  <>
                    <div className="relative flex w-px">
                      <PanelResizeHandle
                        disabled={!rightPanelVisible}
                        className={cn(
                          "flex w-px bg-border",
                          "after:absolute after:inset-y-0 after:left-1/2 after:w-1 after:-translate-x-1/2",
                          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          !rightPanelVisible && "pointer-events-none",
                        )}
                      />
                      <button
                      type="button"
                      onClick={() => {
                        // First-discovery: mark the toggle as "found" so the
                        // attention-grabbing pulse stops on subsequent reloads.
                        try { window.localStorage.setItem(RIGHT_PANEL_OPENED_KEY, "1"); } catch { /* private mode etc. */ }
                        setHasOpenedPanel(true);
                        if (rightPanelVisible) { close(); }
                        else if (hasWorkspace) { openTool("workspace"); }
                        else { openLauncher(); }
                      }}
                      className={cn(
                        // Brand-accent fill so the toggle reads clearly
                        // against the white chat background. Bookmark-tab
                        // geometry: when collapsed we sit flush against
                        // the right edge with only LEFT corners rounded
                        // (poking into the chat area). When expanded we
                        // straddle the resize handle so all four corners
                        // round.
                        "absolute top-[20%] z-[60] flex h-14 w-6 items-center justify-center bg-card text-muted-foreground shadow-raised hover:bg-accent hover:text-foreground transition-all cursor-pointer",
                        rightPanelVisible
                          ? "left-1/2 -translate-x-1/2 rounded-lg"
                          : "right-0 rounded-l-lg rounded-r-none",
                        // Pulse + idle nudge for first-time users only.
                        // Gone the moment the operator opens the panel
                        // (or has opened it in any previous session per
                        // the persisted flag) so it doesn't keep yelling
                        // at returning users. Each time it appears it
                        // breathes three times and then rests on its ring
                        // (B50); `pulse-soft` in ui/src/index.css.
                        !rightPanelVisible && !hasOpenedPanel && "panel-nudge-pulse ring-2 ring-[hsl(var(--brand-icon))]/40",
                        !rightPanelVisible && hasOpenedPanel && workspaceActivityAttention && "panel-activity-flash",
                      )}
                      title={rightPanelVisible ? `Close panel (${PANEL_SHORTCUT_LABEL})` : `Open panel (${PANEL_SHORTCUT_LABEL})`}
                      aria-label={rightPanelVisible ? "Close right panel" : "Open right panel"}
                    >
                      {rightPanelVisible
                        ? <ChevronRight className="h-4 w-4" strokeWidth={3.5} />
                        : <ChevronLeft className="h-4 w-4" strokeWidth={3.5} />}
                      </button>
                    </div>

                    <ResizablePanel
                      ref={rightPanelRef}
                      defaultSize={rightPanelVisible ? (isWidePreview ? 73 : 40) : 0}
                      minSize={isWidePreview ? 50 : 25}
                      collapsible
                      collapsedSize={0}
                      className="min-w-0 overflow-hidden"
                    >
                      <RightPanel artifactPane={artifactPane} jobId={jobId} workspaces={workspaces} namedWorkspaceId={workspaceTarget?.workspaceId || propsNamedWorkspaceId} workspacePath={workspaceTarget?.path} workspaceRequestKey={workspaceTarget?.requestKey} />
                    </ResizablePanel>
                  </>
                )}
              </ResizablePanelGroup>

            </div>
          )}
        </div>
      </div>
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

  const [artifacts, dispatch] = useReducer(
    artifactReducer,
    hydration,
    (seed) => {
      if (seed.artifacts.length === 0) return initialArtifactState;
      return artifactReducer(initialArtifactState, {
        type: "upsertMany",
        artifacts: seed.artifacts,
        activateId: seed.activeId,
      });
    },
  );

  const activeArtifact = useMemo<ArtifactRecord | null>(() => {
    if (!artifacts.activeId) return null;
    return artifacts.byId[artifacts.activeId] ?? null;
  }, [artifacts.activeId, artifacts.byId]);

  const orderedArtifacts = useMemo<ArtifactRecord[]>(() => {
    return artifacts.order
      .map((id) => artifacts.byId[id])
      .filter((artifact): artifact is ArtifactRecord => Boolean(artifact));
  }, [artifacts.byId, artifacts.order]);

  // Workspace target set by explicit show events, or silently remembered after
  // a write while the panel is closed so the next operator open lands usefully.
  const [workspaceTarget, setWorkspaceTarget] = useState<WorkspaceTarget | null>(null);

  const hasWorkspace = Boolean(jobId && workspaces && workspaces.length > 0) || Boolean(workspaceTarget) || Boolean(propsNamedWorkspaceId);

  return (
    <ChatModelProvider agentId={agentName}>
    <RightPanelProvider
      artifactCount={orderedArtifacts.length}
      hasWorkspace={hasWorkspace}
    >
      <ChatArtifactWorkspaceView
        agentName={agentName}
        sessionKey={effectiveSessionKey}
        readOnly={readOnly}
        readOnlyNotice={readOnlyNotice}
        composerDraftId={composerDraftId}
        hydration={hydration}
        autoSendMessage={effectiveAutoSend}
        artifacts={artifacts}
        dispatch={dispatch}
        orderedArtifacts={orderedArtifacts}
        activeArtifact={activeArtifact}
        welcomeMessage={welcomeMessage}
        composerExtra={composerExtra}
        placeholder={placeholder}
        centerOnEmpty={centerOnEmpty}
        historyLoading={historyLoading}
        historyLoadingStartedAt={historyLoadingStartedAt}
        centerFooter={centerFooter}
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
    </RightPanelProvider>
    </ChatModelProvider>
  );
}
