/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { FlowShape } from "@flowdown/types.js";
import { useBrowserBackStack } from "@/hooks/useBrowserBackStack";

export type RightPanelTool = "artifact" | "workspace" | "search" | "preview" | "url-preview" | "flowdown" | "forge" | "provider-approval";

/**
 * Agent draft -- the state of the right-panel Forge card while the operator
 * designs a new agent (or edits an existing one). Source of truth lives in
 * the UI; every edit bumps `version`. When the user sends a chat message,
 * the current draft (serialised YAML) rides along as `extraSystemPrompt`
 * so main sees the latest state on its next turn without per-keystroke
 * token cost. See planning/forge-redesign/README.md.
 */
export interface AgentDraftSkills {
  forceLoaded?: string[];
  hinted?: string[];
}

export interface AgentDraftKnowledgeFile {
  path: string;      // relative to workspace, e.g. "KNOWLEDGE/product-faqs.md"
  content: string;   // file contents verbatim (text only for v1)
}

export interface AgentDraft {
  /** Monotonic counter bumped on every edit. Used by the message rider
   *  to detect whether a fresh draft needs to be serialised into the
   *  next extraSystemPrompt. */
  version: number;
  /** Template pack this draft was seeded from, if any (empty for "start blank"). */
  sourceTemplateId?: string;
  /** Shared fields (both standard and sandbox agents). */
  id: string;
  /** Friendly personal label (e.g. "Jake"). Editable without affecting routing. */
  name: string;
  /** Structural role label (e.g. "Coder", "Writer"). Shown alongside `name`. */
  title: string;
  description: string;
  domain: string;
  emoji?: string;
  roleBody: string;        // becomes the new agent's ROLE.md
  avatarDataUrl?: string;  // data URL set by the avatar tile; committed via avatar_set
  skills: AgentDraftSkills;
  /** True = customer-facing / sandboxed. Shifts the card layout and drives
   *  main into the `sandboxed-agent` lifecycle. */
  sandbox: boolean;
  /** Sandbox-only fields (ignored when `sandbox === false`). */
  owner?: string;
  channel?: string;
  knowledge?: AgentDraftKnowledgeFile[];
  /** Unparsed dynamic-tool definitions bundled from a pack; tool-author
   *  reviews each during the forge conversation. */
  tools?: unknown[];
}

export const EMPTY_AGENT_DRAFT: AgentDraft = {
  version: 0,
  id: "",
  name: "",
  title: "",
  description: "",
  domain: "general",
  roleBody: "",
  skills: { forceLoaded: [], hinted: [] },
  sandbox: false,
};

export type PreviewMode = "standard" | "wide";

/**
 * Forge view state. `gallery` browses templates, `preview` shows one
 * template's card (read-only), `building` activates edits and the LLM-
 * driven draft mutation flow. See planning/forge-redesign/README.md.
 */
export type ForgeMode = "gallery" | "preview" | "blank" | "building";

export interface ForgeFilter {
  query?: string;
  domains?: string[];
  templateIds?: string[];
}

/**
 * Minimal snapshot of the template currently being previewed or built.
 * Set when the operator clicks a gallery tile so the extraSystemPrompt
 * rider can tell the LLM exactly which character the operator is looking
 * at -- name, role, description -- without a separate gateway lookup.
 */
export interface ForgeSelectedTemplate {
  id: string;
  name: string;
  title: string;
  description: string;
  domain?: string;
  sandbox?: boolean;
}

export interface PreviewTarget {
  workspaceId: string;
  path: string;
}

export interface FlowdownStackFrame {
  workspaceId: string;
  path: string;
  /** Human-readable flow name. Best-effort - set from the file name initially, replaced once the flow is parsed. */
  flowName: string;
  /** v6 shape, set once the flow is parsed. Drives the breadcrumb shape badge. */
  shape?: FlowShape | null;
  /** Step currently selected in the detail panel. */
  selectedStep: string | null;
}

export interface FlowdownTarget {
  /** Stack frames. Top of stack = currently viewed flow. */
  stack: FlowdownStackFrame[];
}

export interface ProviderApprovalTarget {
  providerId: string;
}

export type RightPanelState =
  | { mode: "closed" }
  | { mode: "launcher" }
  | { mode: "active"; tool: RightPanelTool };

export interface RightPanelContextValue {
  state: RightPanelState;
  openTool: (tool: RightPanelTool) => void;
  openLauncher: () => void;
  close: () => void;
  artifactCount: number;
  hasWorkspace: boolean;
  /** File preview target (workspaceId + path). */
  previewTarget: PreviewTarget | null;
  /** URL preview target (external/served URL for iframe). */
  previewUrl: string | null;
  /**
   * Server-detected reason the URL cannot be embedded in an iframe (e.g. the
   * origin sets `X-Frame-Options: SAMEORIGIN` or a restrictive
   * `Content-Security-Policy: frame-ancestors`). When set, `UrlPreviewPane`
   * renders a fallback card with an "Open in new tab" button instead of the
   * iframe — otherwise the browser would block the load silently.
   */
  previewUrlBlock: { reason: string; header?: string } | null;
  /**
   * Optional workspaceId to watch for file changes while this URL is being
   * previewed. When set, `UrlPreviewPane` subscribes to
   * `workspace.files.updated` events for that workspace and reloads the
   * iframe (debounced) on each change — so host_site mounts auto-refresh
   * when the agent edits backing files. Null = no live-reload.
   */
  previewUrlWatchWorkspaceId: string | null;
  /** Preview display mode: standard (60/40) or wide (20/80 + sidebar collapse). */
  previewMode: PreviewMode;
  /** Incrementing token used to force the active preview pane to reload. */
  previewRefreshNonce: number;
  /**
   * Monotonic counter bumped on EVERY explicit open intent (openTool,
   * openPreview, openUrlPreview, openFlowdown, openForge, ...). The panel
   * expand/collapse is otherwise edge-triggered on `state.mode !== "closed"`,
   * so a second "open" while the pane is already active (but the operator has
   * dragged it collapsed, or it's showing something else) never re-expands it
   * -- the classic "preview_url did nothing, eventually showed" bug. The
   * expand effect depends on this so each open re-asserts `panel.expand()`.
   */
  openSeq: number;
  /** Open a workspace file in the preview pane. */
  openPreview: (target: PreviewTarget, mode?: PreviewMode) => void;
  /**
   * Open a URL in an iframe preview pane (wide by default, or standard if
   * specified). `block` marks the URL as known-unembeddable up front, so the
   * pane skips the iframe and shows the operator an explicit fallback card.
   * `watchWorkspaceId` enables live-reload on workspace edits (for
   * workspace-backed URLs like host_site mounts).
   */
  openUrlPreview: (
    url: string,
    mode?: PreviewMode,
    block?: { reason: string; header?: string } | null,
    watchWorkspaceId?: string | null,
  ) => void;
  refreshPreview: () => void;
  setPreviewMode: (mode: PreviewMode) => void;

  // --- Flowdown visualiser ---
  /** Current flowdown target (stack + selected step), or null when not active. */
  flowdownTarget: FlowdownTarget | null;
  /** Open a .flow.md file in the flowdown pane. Resets the sub-flow stack. */
  openFlowdown: (target: PreviewTarget, flowName?: string) => void;
  /** Push a sub-flow onto the stack (RUN FLOW navigation). */
  pushFlowdownSubflow: (target: PreviewTarget, flowName?: string) => void;
  /** Pop the top frame off the stack. If the stack would be empty, closes the pane. */
  popFlowdownSubflow: () => void;
  /** Update the selectedStep on the top stack frame. */
  setFlowdownSelectedStep: (stepName: string | null) => void;
  /** Replace the flowName on the top stack frame (called after parsing succeeds). */
  setFlowdownFlowName: (flowName: string) => void;
  /** Set the v6 shape on the top stack frame (called after parsing succeeds). */
  setFlowdownShape: (shape: FlowShape | null) => void;

  // --- Flowdown provider approval ---
  providerApprovalTarget: ProviderApprovalTarget | null;
  /** Open the approval/review pane for a trigger provider. */
  openProviderApproval: (providerId: string) => void;

  // --- Forge (agent design card) ---
  /** Current agent draft, or null when the Forge pane isn't in building mode. */
  forgeDraft: AgentDraft | null;
  /** Which sub-view the Forge pane is showing. */
  forgeMode: ForgeMode;
  /** Current gallery filter (gallery mode only). Null when no filter is active. */
  forgeFilter: ForgeFilter | null;
  /** Template currently being previewed or built from (preview/building modes). */
  forgeSelectedTemplateId: string | null;
  /** Summary of the template currently being previewed/built (populated
   *  when the operator clicks a tile). Used by the chat rider so the LLM
   *  sees the template's human-readable name + role + description. */
  forgeSelectedTemplate: ForgeSelectedTemplate | null;
  /** Open the Forge pane in gallery mode (default entry). */
  openForgeGallery: () => void;
  /**
   * Open the Forge pane seeded with a draft in building mode.
   * Used by the AgentForge form handoff and by the "Create new" tile
   * (blank draft). Gaps are filled from EMPTY_AGENT_DRAFT.
   */
  openForge: (draft?: Partial<AgentDraft>) => void;
  /** Set the Forge's view mode. */
  setForgeMode: (mode: ForgeMode) => void;
  /** Replace the gallery filter (null clears it). */
  setForgeFilter: (filter: ForgeFilter | null) => void;
  /** Record which template is being previewed/built. */
  setForgeSelectedTemplateId: (id: string | null) => void;
  setForgeSelectedTemplate: (template: ForgeSelectedTemplate | null) => void;
  /** Patch the current draft. Bumps `version`. No-op when draft is null. */
  updateForgeDraft: (patch: Partial<AgentDraft>) => void;
  /** Replace the current draft outright (used by LLM-driven `forge.set_field` commands). Bumps `version`. */
  setForgeDraft: (draft: AgentDraft) => void;
}

const RightPanelContext = createContext<RightPanelContextValue | null>(null);

interface RightPanelProviderProps {
  artifactCount: number;
  hasWorkspace: boolean;
  children: ReactNode;
}

function deriveFlowName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  const file = parts[parts.length - 1] || path;
  return file.replace(/\.flow\.md$/i, "").replace(/\.md$/i, "");
}

export function RightPanelProvider({ artifactCount, hasWorkspace, children }: RightPanelProviderProps) {
  const [state, setState] = useState<RightPanelState>({ mode: "closed" });
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewUrlBlock, setPreviewUrlBlock] = useState<{ reason: string; header?: string } | null>(null);
  const [previewUrlWatchWorkspaceId, setPreviewUrlWatchWorkspaceId] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<PreviewMode>("standard");
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);
  const [flowdownTarget, setFlowdownTarget] = useState<FlowdownTarget | null>(null);
  const [forgeDraft, setForgeDraftState] = useState<AgentDraft | null>(null);
  const [forgeMode, setForgeModeState] = useState<ForgeMode>("gallery");
  const [forgeFilter, setForgeFilterState] = useState<ForgeFilter | null>(null);
  const [forgeSelectedTemplateId, setForgeSelectedTemplateIdState] = useState<string | null>(null);
  const [forgeSelectedTemplate, setForgeSelectedTemplateState] = useState<ForgeSelectedTemplate | null>(null);
  const [providerApprovalTarget, setProviderApprovalTarget] = useState<ProviderApprovalTarget | null>(null);
  const [openSeq, setOpenSeq] = useState(0);

  // Every explicit "open the pane as X" goes through here so the expand effect
  // (which is edge-triggered on visibility) re-fires even when the pane was
  // already active. Bumping openSeq alongside the state set means a re-open
  // while collapsed/showing-something-else still re-expands the panel.
  const activate = useCallback((next: RightPanelState) => {
    setOpenSeq((s) => s + 1);
    setState(next);
  }, []);

  const openForgeGallery = useCallback(() => {
    setForgeDraftState(null);
    setForgeModeState("gallery");
    setForgeFilterState(null);
    setForgeSelectedTemplateIdState(null);
    setPreviewMode("wide");
    activate({ mode: "active", tool: "forge" });
  }, [activate]);

  const openForge = useCallback((draft?: Partial<AgentDraft>) => {
    setForgeDraftState({
      ...EMPTY_AGENT_DRAFT,
      ...draft,
      // Always use the latest sandbox boolean + force a version bump on open
      version: (draft?.version ?? 0) + 1,
    });
    setForgeModeState("building");
    setForgeSelectedTemplateIdState(draft?.sourceTemplateId ?? null);
    setPreviewMode("wide");
    activate({ mode: "active", tool: "forge" });
  }, [activate]);

  const setForgeMode = useCallback((mode: ForgeMode) => {
    setForgeModeState(mode);
  }, []);

  const setForgeFilter = useCallback((filter: ForgeFilter | null) => {
    setForgeFilterState(filter);
  }, []);

  const setForgeSelectedTemplateId = useCallback((id: string | null) => {
    setForgeSelectedTemplateIdState(id);
    if (id === null) setForgeSelectedTemplateState(null);
  }, []);

  const setForgeSelectedTemplate = useCallback((template: ForgeSelectedTemplate | null) => {
    setForgeSelectedTemplateState(template);
    if (template) setForgeSelectedTemplateIdState(template.id);
  }, []);

  const updateForgeDraft = useCallback((patch: Partial<AgentDraft>) => {
    setForgeDraftState((current) => {
      if (!current) return current;
      return { ...current, ...patch, version: current.version + 1 };
    });
  }, []);

  const setForgeDraft = useCallback((draft: AgentDraft) => {
    setForgeDraftState({ ...draft, version: draft.version + 1 });
  }, []);

  // Show a file in the preview pane WITHOUT touching browser history (used both
  // by openPreview and by the Back/Forward restore path).
  const applyPreview = useCallback((target: PreviewTarget, mode?: PreviewMode) => {
    setPreviewTarget(target);
    setPreviewUrl(null);
    setPreviewUrlBlock(null);
    if (mode) setPreviewMode(mode);
    // Bump the refresh nonce so the preview pane reloads even when the operator
    // re-opens the same file (same workspaceId + path). Without this, the
    // FilePreviewPane fetch useEffect dedupes on the unchanged target strings
    // and the pane keeps showing whatever state it was last in -- "click the
    // reopen-preview link, get a blank pane" was the symptom.
    setPreviewRefreshNonce((current) => current + 1);
    activate({ mode: "active", tool: "preview" });
  }, [activate]);

  // Close the preview pane state (no history side-effects -- the caller decides
  // whether to also unwind history).
  const closePreviewState = useCallback(() => {
    setState({ mode: "closed" });
    setPreviewMode((m) => (m === "wide" ? "standard" : m));
  }, []);

  // Back/Forward navigation for the preview pane. Each openPreview pushes a
  // same-URL history entry carrying the target, so the browser Back button walks
  // back through previewed files (e.g. after clicking relative links inside a
  // markdown preview) and a final Back closes the pane.
  const previewBack = useBrowserBackStack<{ target: PreviewTarget; mode?: PreviewMode }>({
    key: "aaPreview",
    onRestore: ({ target, mode }) => applyPreview(target, mode),
    onClose: closePreviewState,
  });

  const openPreview = useCallback((target: PreviewTarget, mode?: PreviewMode) => {
    previewBack.push({ target, mode });
    applyPreview(target, mode);
  }, [previewBack, applyPreview]);

  const openUrlPreview = useCallback(
    (
      url: string,
      mode?: PreviewMode,
      block?: { reason: string; header?: string } | null,
      watchWorkspaceId?: string | null,
    ) => {
      setPreviewUrl(url);
      setPreviewUrlBlock(block ?? null);
      setPreviewUrlWatchWorkspaceId(watchWorkspaceId ?? null);
      setPreviewTarget(null);
      setPreviewMode(mode ?? "wide");
      // Same as openPreview: bump the refresh nonce so the iframe reloads
      // even when the URL is identical to the previous open. Without this,
      // clicking a reopen-preview button or having the agent retry
      // preview_url with the same URL was a silent no-op.
      setPreviewRefreshNonce((current) => current + 1);
      activate({ mode: "active", tool: "url-preview" });
    },
    [activate],
  );

  const openFlowdown = useCallback((target: PreviewTarget, flowName?: string) => {
    setFlowdownTarget({
      stack: [
        {
          workspaceId: target.workspaceId,
          path: target.path,
          flowName: flowName || deriveFlowName(target.path),
          selectedStep: null,
        },
      ],
    });
    setPreviewMode("wide");
    activate({ mode: "active", tool: "flowdown" });
  }, [activate]);

  const pushFlowdownSubflow = useCallback((target: PreviewTarget, flowName?: string) => {
    setFlowdownTarget((current) => {
      const frame: FlowdownStackFrame = {
        workspaceId: target.workspaceId,
        path: target.path,
        flowName: flowName || deriveFlowName(target.path),
        selectedStep: null,
      };
      if (!current) return { stack: [frame] };
      return { stack: [...current.stack, frame] };
    });
    activate({ mode: "active", tool: "flowdown" });
  }, [activate]);

  const popFlowdownSubflow = useCallback(() => {
    setFlowdownTarget((current) => {
      if (!current || current.stack.length <= 1) {
        // Popping the root closes the pane
        setState({ mode: "closed" });
        return null;
      }
      return { stack: current.stack.slice(0, -1) };
    });
  }, []);

  const setFlowdownSelectedStep = useCallback((stepName: string | null) => {
    setFlowdownTarget((current) => {
      if (!current || current.stack.length === 0) return current;
      const next = [...current.stack];
      const top = next[next.length - 1];
      if (top.selectedStep === stepName) return current;
      next[next.length - 1] = { ...top, selectedStep: stepName };
      return { stack: next };
    });
  }, []);

  const setFlowdownFlowName = useCallback((flowName: string) => {
    setFlowdownTarget((current) => {
      if (!current || current.stack.length === 0) return current;
      const next = [...current.stack];
      const top = next[next.length - 1];
      if (top.flowName === flowName) return current;
      next[next.length - 1] = { ...top, flowName };
      return { stack: next };
    });
  }, []);

  const setFlowdownShape = useCallback((shape: FlowShape | null) => {
    setFlowdownTarget((current) => {
      if (!current || current.stack.length === 0) return current;
      const next = [...current.stack];
      const top = next[next.length - 1];
      if (top.shape === shape) return current;
      next[next.length - 1] = { ...top, shape };
      return { stack: next };
    });
  }, []);

  const openProviderApproval = useCallback((providerId: string) => {
    setProviderApprovalTarget({ providerId });
    setPreviewMode("wide");
    activate({ mode: "active", tool: "provider-approval" });
  }, [activate]);

  const close = useCallback(() => {
    // Closing the preview by hand (X / Escape) rather than Back: unwind the
    // history entries it pushed so a later Back doesn't re-open it.
    if (state.mode === "active" && state.tool === "preview") previewBack.reset();
    setState({ mode: "closed" });
    // Reset preview mode when panel closes so sidebar re-expands
    if (previewMode === "wide") setPreviewMode("standard");
  }, [previewMode, state, previewBack]);

  const refreshPreview = useCallback(() => {
    setPreviewRefreshNonce((current) => current + 1);
  }, []);

  const value = useMemo<RightPanelContextValue>(() => ({
    state,
    openTool: (tool) => activate({ mode: "active", tool }),
    openLauncher: () => activate({ mode: "launcher" }),
    close,
    artifactCount,
    hasWorkspace,
    previewTarget,
    previewUrl,
    previewUrlBlock,
    previewUrlWatchWorkspaceId,
    previewMode,
    previewRefreshNonce,
    openSeq,
    openPreview,
    openUrlPreview,
    refreshPreview,
    setPreviewMode,
    flowdownTarget,
    openFlowdown,
    pushFlowdownSubflow,
    popFlowdownSubflow,
    setFlowdownSelectedStep,
    setFlowdownFlowName,
    setFlowdownShape,
    providerApprovalTarget,
    openProviderApproval,
    forgeDraft,
    forgeMode,
    forgeFilter,
    forgeSelectedTemplateId,
    forgeSelectedTemplate,
    openForgeGallery,
    openForge,
    setForgeMode,
    setForgeFilter,
    setForgeSelectedTemplateId,
    setForgeSelectedTemplate,
    updateForgeDraft,
    setForgeDraft,
  }), [
    artifactCount,
    hasWorkspace,
    activate,
    state,
    previewTarget,
    previewUrl,
    previewUrlBlock,
    previewUrlWatchWorkspaceId,
    previewMode,
    previewRefreshNonce,
    openSeq,
    openPreview,
    openUrlPreview,
    refreshPreview,
    close,
    flowdownTarget,
    openFlowdown,
    pushFlowdownSubflow,
    popFlowdownSubflow,
    setFlowdownSelectedStep,
    setFlowdownFlowName,
    setFlowdownShape,
    providerApprovalTarget,
    openProviderApproval,
    forgeDraft,
    forgeMode,
    forgeFilter,
    forgeSelectedTemplateId,
    forgeSelectedTemplate,
    openForgeGallery,
    openForge,
    setForgeMode,
    setForgeFilter,
    setForgeSelectedTemplateId,
    setForgeSelectedTemplate,
    updateForgeDraft,
    setForgeDraft,
  ]);

  return <RightPanelContext.Provider value={value}>{children}</RightPanelContext.Provider>;
}

export function useRightPanel(): RightPanelContextValue {
  const ctx = useContext(RightPanelContext);
  if (!ctx) {
    throw new Error("useRightPanel must be used inside RightPanelProvider.");
  }
  return ctx;
}