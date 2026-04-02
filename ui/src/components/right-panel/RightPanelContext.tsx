import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

export type RightPanelTool = "artifact" | "workspace" | "search" | "preview" | "url-preview";

export type PreviewMode = "standard" | "wide";

export interface PreviewTarget {
  workspaceId: string;
  path: string;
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
}

const RightPanelContext = createContext<RightPanelContextValue | null>(null);

interface RightPanelProviderProps {
  artifactCount: number;
  hasWorkspace: boolean;
  children: ReactNode;
}

export function RightPanelProvider({ artifactCount, hasWorkspace, children }: RightPanelProviderProps) {
  const [state, setState] = useState<RightPanelState>({ mode: "closed" });
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<PreviewMode>("standard");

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
  }), [artifactCount, hasWorkspace, state, previewTarget, previewUrl, previewMode, openPreview, openUrlPreview, close]);

  return <RightPanelContext.Provider value={value}>{children}</RightPanelContext.Provider>;
}

export function useRightPanel(): RightPanelContextValue {
  const ctx = useContext(RightPanelContext);
  if (!ctx) {
    throw new Error("useRightPanel must be used inside RightPanelProvider.");
  }
  return ctx;
}
