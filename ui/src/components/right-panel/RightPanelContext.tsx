/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { FlowShape } from "@flowdown/types.js";

/**
 * The state the tabs beside a chat share inside the page (private-repo/1p/plans/panels/):
 * the flow a flow tab shows, with the sub-flows stacked on it, and what the
 * Forge catalogue is showing. One provider per chat (ChatArtifactWorkspace).
 * It is what is left of the single-slot right pane, which is gone (ruling 27):
 * which tab is open, and where, is the runtime's panels state.
 */

/** How wide a pane draws itself. Tabs always draw wide. */
export type PreviewMode = "standard" | "wide";

/**
 * Forge view state. `gallery` browses template tiles, `preview` shows one
 * template's card. Both are read-only -- creation happens in chat via the
 * `agent_forge` tool, not an editable card.
 */
export type ForgeMode = "gallery" | "preview";

export interface ForgeFilter {
  query?: string;
  domains?: string[];
  templateIds?: string[];
}

/**
 * Minimal snapshot of the template currently being previewed or built.
 * Set when the operator clicks a gallery tile so the site-context marker can
 * tell the LLM exactly which character the operator is looking at -- name,
 * role, description -- without a separate runtime lookup.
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

export interface RightPanelContextValue {
  // --- Flowdown visualiser ---
  /** The flow the visible flow tab shows (stack + selected step), or null before one has shown. */
  flowdownTarget: FlowdownTarget | null;
  /** Show a flow file. Resets the sub-flow stack. */
  openFlowdown: (target: PreviewTarget, flowName?: string) => void;
  /** Push a sub-flow onto the stack (RUN FLOW navigation). */
  pushFlowdownSubflow: (target: PreviewTarget, flowName?: string) => void;
  /** Pop the top frame off the stack. The root flow stays. */
  popFlowdownSubflow: () => void;
  /** Update the selectedStep on the top stack frame. */
  setFlowdownSelectedStep: (stepName: string | null) => void;
  /** Replace the flowName on the top stack frame (called after parsing succeeds). */
  setFlowdownFlowName: (flowName: string) => void;
  /** Set the v6 shape on the top stack frame (called after parsing succeeds). */
  setFlowdownShape: (shape: FlowShape | null) => void;

  // --- Forge (read-only agent catalogue) ---
  /** Which sub-view the Forge catalogue is showing (gallery or preview). */
  forgeMode: ForgeMode;
  /** Current gallery filter (gallery mode only). Null when no filter is active. */
  forgeFilter: ForgeFilter | null;
  /** Template currently being previewed. */
  forgeSelectedTemplateId: string | null;
  /** Summary of the template currently being previewed (populated when the
   *  operator clicks a tile). Feeds the site-context marker so the agent
   *  sees the template's human-readable name + role + description. */
  forgeSelectedTemplate: ForgeSelectedTemplate | null;
  /** Set the Forge's view mode. */
  setForgeMode: (mode: ForgeMode) => void;
  /** Replace the gallery filter (null clears it). */
  setForgeFilter: (filter: ForgeFilter | null) => void;
  /** Record which template is being previewed. */
  setForgeSelectedTemplateId: (id: string | null) => void;
  setForgeSelectedTemplate: (template: ForgeSelectedTemplate | null) => void;
}

const RightPanelContext = createContext<RightPanelContextValue | null>(null);

function deriveFlowName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  const file = parts[parts.length - 1] || path;
  return file.replace(/\.flow\.md$/i, "").replace(/\.md$/i, "");
}

function frameFor(target: PreviewTarget, flowName?: string): FlowdownStackFrame {
  return { workspaceId: target.workspaceId, path: target.path, flowName: flowName || deriveFlowName(target.path), selectedStep: null };
}

/** Change the top frame of the flow stack, or nothing when there is none or nothing changes. */
function withTopFrame(
  current: FlowdownTarget | null,
  change: (top: FlowdownStackFrame) => FlowdownStackFrame,
): FlowdownTarget | null {
  if (!current || current.stack.length === 0) return current;
  const top = current.stack[current.stack.length - 1];
  const next = change(top);
  if (next === top) return current;
  return { stack: [...current.stack.slice(0, -1), next] };
}

export function RightPanelProvider({ children }: { children: ReactNode }) {
  const [flowdownTarget, setFlowdownTarget] = useState<FlowdownTarget | null>(null);
  const [forgeMode, setForgeMode] = useState<ForgeMode>("gallery");
  const [forgeFilter, setForgeFilter] = useState<ForgeFilter | null>(null);
  const [forgeSelectedTemplateId, setForgeSelectedTemplateIdState] = useState<string | null>(null);
  const [forgeSelectedTemplate, setForgeSelectedTemplateState] = useState<ForgeSelectedTemplate | null>(null);

  const setForgeSelectedTemplateId = useCallback((id: string | null) => {
    setForgeSelectedTemplateIdState(id);
    if (id === null) setForgeSelectedTemplateState(null);
  }, []);

  const setForgeSelectedTemplate = useCallback((template: ForgeSelectedTemplate | null) => {
    setForgeSelectedTemplateState(template);
    if (template) setForgeSelectedTemplateIdState(template.id);
  }, []);

  const openFlowdown = useCallback((target: PreviewTarget, flowName?: string) => {
    setFlowdownTarget({ stack: [frameFor(target, flowName)] });
  }, []);

  const pushFlowdownSubflow = useCallback((target: PreviewTarget, flowName?: string) => {
    setFlowdownTarget((current) => ({ stack: [...(current?.stack ?? []), frameFor(target, flowName)] }));
  }, []);

  const popFlowdownSubflow = useCallback(() => {
    setFlowdownTarget((current) => (current && current.stack.length > 1 ? { stack: current.stack.slice(0, -1) } : current));
  }, []);

  const setFlowdownSelectedStep = useCallback((stepName: string | null) => {
    setFlowdownTarget((current) => withTopFrame(current, (top) => (top.selectedStep === stepName ? top : { ...top, selectedStep: stepName })));
  }, []);

  const setFlowdownFlowName = useCallback((flowName: string) => {
    setFlowdownTarget((current) => withTopFrame(current, (top) => (top.flowName === flowName ? top : { ...top, flowName })));
  }, []);

  const setFlowdownShape = useCallback((shape: FlowShape | null) => {
    setFlowdownTarget((current) => withTopFrame(current, (top) => (top.shape === shape ? top : { ...top, shape })));
  }, []);

  const value = useMemo<RightPanelContextValue>(
    () => ({
      flowdownTarget,
      openFlowdown,
      pushFlowdownSubflow,
      popFlowdownSubflow,
      setFlowdownSelectedStep,
      setFlowdownFlowName,
      setFlowdownShape,
      forgeMode,
      forgeFilter,
      forgeSelectedTemplateId,
      forgeSelectedTemplate,
      setForgeMode,
      setForgeFilter,
      setForgeSelectedTemplateId,
      setForgeSelectedTemplate,
    }),
    [
      flowdownTarget,
      openFlowdown,
      pushFlowdownSubflow,
      popFlowdownSubflow,
      setFlowdownSelectedStep,
      setFlowdownFlowName,
      setFlowdownShape,
      forgeMode,
      forgeFilter,
      forgeSelectedTemplateId,
      forgeSelectedTemplate,
      setForgeSelectedTemplateId,
      setForgeSelectedTemplate,
    ],
  );

  return <RightPanelContext.Provider value={value}>{children}</RightPanelContext.Provider>;
}

export function useRightPanel(): RightPanelContextValue {
  const ctx = useContext(RightPanelContext);
  if (!ctx) {
    throw new Error("useRightPanel must be used inside RightPanelProvider.");
  }
  return ctx;
}
