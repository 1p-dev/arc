import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

export type RightPanelTool = "artifact" | "workspace" | "search";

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
}

const RightPanelContext = createContext<RightPanelContextValue | null>(null);

interface RightPanelProviderProps {
  artifactCount: number;
  hasWorkspace: boolean;
  children: ReactNode;
}

export function RightPanelProvider({ artifactCount, hasWorkspace, children }: RightPanelProviderProps) {
  const [state, setState] = useState<RightPanelState>({ mode: "closed" });

  const value = useMemo<RightPanelContextValue>(() => ({
    state,
    openTool: (tool) => setState({ mode: "active", tool }),
    openLauncher: () => setState({ mode: "launcher" }),
    close: () => setState({ mode: "closed" }),
    artifactCount,
    hasWorkspace,
  }), [artifactCount, hasWorkspace, state]);

  return <RightPanelContext.Provider value={value}>{children}</RightPanelContext.Provider>;
}

export function useRightPanel(): RightPanelContextValue {
  const ctx = useContext(RightPanelContext);
  if (!ctx) {
    throw new Error("useRightPanel must be used inside RightPanelProvider.");
  }
  return ctx;
}
