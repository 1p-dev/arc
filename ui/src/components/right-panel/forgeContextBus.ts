// ---------------------------------------------------------------------------
// forgeContextBus
// ---------------------------------------------------------------------------
//
// Shared read-only snapshot of the Forge pane's current state (mode,
// selected template, filter, draft summary). Same pattern as
// flowdownContextBus: a module-level mutable ref, published imperatively
// by the pane and read synchronously by ChatArtifactWorkspace when
// building `extraSystemPrompt` on every user turn.
//
// Why a module-level ref instead of React context:
//   - transformUserMessage is built inside useMemo; adding another context
//     dep re-runs the memo on every state tick (the infinite-loop risk
//     we hit when mixing React state + effects for rider data)
//   - The read is imperative (once per user turn), not reactive
//   - Avoids prop-drilling and render-cycle timing issues
//
// The snapshot is best-effort: if stale by a few hundred ms it still
// beats the LLM fetching template metadata again, and a fresh user turn
// always flushes it.

import type { AgentDraft } from "./RightPanelContext";

export type ForgeMode = "gallery" | "preview" | "blank" | "building";

export interface ForgeTemplateSummary {
  id: string;
  name: string;
  title: string;
  description: string;
  domain?: string;
  sandbox?: boolean;
}

export interface ForgeFilterSnapshot {
  query?: string;
  domains?: string[];
  templateIds?: string[];
}

export interface ForgeContextSnapshot {
  /** Which mode the pane is in. null when the Forge isn't active. */
  mode: ForgeMode | null;
  /** Selected template summary (preview + building modes). null otherwise. */
  selectedTemplate: ForgeTemplateSummary | null;
  /** Current gallery filter. null when none is active. */
  filter: ForgeFilterSnapshot | null;
  /** Current AgentDraft (building + blank modes only). null otherwise. */
  draft: AgentDraft | null;
}

const EMPTY: ForgeContextSnapshot = {
  mode: null,
  selectedTemplate: null,
  filter: null,
  draft: null,
};

let current: ForgeContextSnapshot = EMPTY;

export const forgeContextBus = {
  /** Publisher: called by ForgePane whenever its state changes. */
  publish(snapshot: Partial<ForgeContextSnapshot>): void {
    current = { ...current, ...snapshot };
    // Debug: expose latest snapshot on window for live inspection.
    try {
      (window as unknown as { __forgeBus?: ForgeContextSnapshot }).__forgeBus = current;
    } catch { /* SSR safety */ }
  },

  /** Consumer: read the current snapshot. */
  read(): ForgeContextSnapshot {
    return current;
  },

  /** Clear state when the Forge pane closes. */
  clear(): void {
    current = EMPTY;
    try {
      (window as unknown as { __forgeBus?: ForgeContextSnapshot }).__forgeBus = current;
    } catch { /* SSR safety */ }
  },
};
