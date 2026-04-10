import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export type RightPanelTool = "artifact" | "workspace" | "search" | "preview" | "url-preview" | "flowdown";

export type PreviewMode = "standard" | "wide";

export interface PreviewTarget {
  workspaceId: string;
  path: string;
}

export interface FlowdownStackFrame {
  workspaceId: string;
  path: string;
  /** Human-readable flow name. Best-effort - set from the file name initially, replaced once the flow is parsed. */
  flowName: string;
  /** Step currently selected in the detail panel. */
  selectedStep: string | null;
}

export interface FlowdownTarget {
  /** Stack frames. Top of stack = currently viewed flow. */
  stack: FlowdownStackFrame[];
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
  /** Preview display mode: standard (60/40) or wide (20/80 + sidebar collapse). */
  previewMode: PreviewMode;
  /** Open a workspace file in the preview pane. */
  openPreview: (target: PreviewTarget, mode?: PreviewMode) => void;
  /** Open a URL in an iframe preview pane (wide by default, or standard if specified). */
  openUrlPreview: (url: string, mode?: PreviewMode) => void;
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
  const [previewMode, setPreviewMode] = useState<PreviewMode>("standard");
  const [flowdownTarget, setFlowdownTarget] = useState<FlowdownTarget | null>(null);

  const openPreview = useCallback((target: PreviewTarget, mode?: PreviewMode) => {
    setPreviewTarget(target);
    setPreviewUrl(null);
    if (mode) setPreviewMode(mode);
    setState({ mode: "active", tool: "preview" });
  }, []);

  const openUrlPreview = useCallback((url: string, mode?: PreviewMode) => {
    setPreviewUrl(url);
    setPreviewTarget(null);
    setPreviewMode(mode ?? "wide");
    setState({ mode: "active", tool: "url-preview" });
  }, []);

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
    setState({ mode: "active", tool: "flowdown" });
  }, []);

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
    setState({ mode: "active", tool: "flowdown" });
  }, []);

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

  const close = useCallback(() => {
    setState({ mode: "closed" });
    // Reset preview mode when panel closes so sidebar re-expands
    if (previewMode === "wide") setPreviewMode("standard");
  }, [previewMode]);

  const value = useMemo<RightPanelContextValue>(() => ({
    state,
    openTool: (tool) => setState({ mode: "active", tool }),
    openLauncher: () => setState({ mode: "launcher" }),
    close,
    artifactCount,
    hasWorkspace,
    previewTarget,
    previewUrl,
    previewMode,
    openPreview,
    openUrlPreview,
    setPreviewMode,
    flowdownTarget,
    openFlowdown,
    pushFlowdownSubflow,
    popFlowdownSubflow,
    setFlowdownSelectedStep,
    setFlowdownFlowName,
  }), [
    artifactCount,
    hasWorkspace,
    state,
    previewTarget,
    previewUrl,
    previewMode,
    openPreview,
    openUrlPreview,
    close,
    flowdownTarget,
    openFlowdown,
    pushFlowdownSubflow,
    popFlowdownSubflow,
    setFlowdownSelectedStep,
    setFlowdownFlowName,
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
