// ---------------------------------------------------------------------------
// flowdownContextBus
// ---------------------------------------------------------------------------
//
// Shared read-only snapshot of the Flowdown visualiser's current state
// (lint warnings, capability check, selected step, flow metadata).
//
// Publisher: FlowdownPane updates this whenever its lint/caps hook produces
// new data or the operator selects a different step.
//
// Consumer: ChatArtifactWorkspace.transformUserMessage reads it synchronously
// when building `extraSystemPrompt` so the LLM sees the same lint state the
// operator is looking at.
//
// Why a module-level ref instead of React context:
//   - transformUserMessage is built inside useMemo; adding another context
//     dep would re-run the memo on every state tick
//   - The read is imperative (once per user turn), not reactive
//   - Avoids prop-drilling through FlowdownPane -> RightPanel -> ChatArtifactWorkspace
//
// The snapshot is best-effort: if stale by a few hundred ms it still beats
// the LLM fetching lint again, and a fresh user turn always flushes it.

export interface FlowdownContextSnapshot {
  /** Currently active flow (top of sub-flow stack). null when the pane is closed. */
  flowName: string | null;
  /** Absolute workspace path to the .flow.md file. */
  flowPath: string | null;
  /** Workspace ID the flow lives in. */
  workspaceId: string | null;
  /** Sub-flow breadcrumb stack (oldest first). Excludes the current flow. */
  parentFlows: string[];
  /** Currently selected step (null if nothing selected). */
  selectedStep: string | null;

  /** Capability check summary. null if not yet fetched. */
  capabilities: {
    ready: boolean;
    missing: number;
    declared: Array<{ id: string; available: boolean; description: string }>;
    implicit: Array<{ id: string; available: boolean; description: string }>;
  } | null;

  /** Lint summary. null if not yet fetched. */
  lint: {
    result: "PASS" | "FAIL";
    errors: number;
    warnings: number;
    /** All lint issues keyed by step name -> array of { rule, message }. */
    issuesByStep: Record<string, Array<{ rule: string; message: string }>>;
    /** Flow-level issues (not tied to a specific step). */
    flowLevel: Array<{ rule: string; message: string }>;
  } | null;
}

const EMPTY: FlowdownContextSnapshot = {
  flowName: null,
  flowPath: null,
  workspaceId: null,
  parentFlows: [],
  selectedStep: null,
  capabilities: null,
  lint: null,
};

let current: FlowdownContextSnapshot = EMPTY;

export const flowdownContextBus = {
  /** Publisher: called by FlowdownPane whenever its state changes. */
  publish(snapshot: FlowdownContextSnapshot): void {
    current = snapshot;
  },

  /** Consumer: read the current snapshot. Returns a stable reference; callers
   *  should not mutate it. */
  read(): FlowdownContextSnapshot {
    return current;
  },

  /** Clear state when the Flowdown pane closes. */
  clear(): void {
    current = EMPTY;
  },
};
