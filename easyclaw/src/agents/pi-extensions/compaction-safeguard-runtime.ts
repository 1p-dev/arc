import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentCompactionIdentifierPolicy } from "../../config/types.agent-defaults.js";
import type { CompactionCoveredRange } from "../compaction-prompt.js";
import type { CompactionQuality } from "../compaction.js";
import { createSessionManagerRuntimeRegistry } from "./session-manager-runtime-registry.js";

export type CompactionSafeguardRuntimeValue = {
  /** Exact direct-compaction operation currently invoking session_before_compact. */
  activeOperationId?: string;
  /** Exact raw user-entry turn start selected by Easy's complete-turn policy. */
  forcedFirstKeptEntryId?: string;
  safeguardEnabled?: boolean;
  maxHistoryShare?: number;
  contextWindowTokens?: number;
  identifierPolicy?: AgentCompactionIdentifierPolicy;
  identifierInstructions?: string;
  customInstructions?: string;
  /**
   * Model to use for compaction summarization.
   * Passed through runtime because `ctx.model` is undefined in the compact.ts workflow
   * (extensionRunner.initialize() is never called in that path).
   */
  model?: Model<Api>;
  recentTurnsPreserve?: number;
  qualityGuardEnabled?: boolean;
  qualityGuardMaxRetries?: number;
  checkpointOutputAllowanceTokens?: number;
  reportOutputAllowanceTokens?: number;
  reportInstructions?: string;
};

export type CompactionReportHandoff = {
  operationId: string;
  coveredRange: CompactionCoveredRange;
  report: string | null;
  reportStatus: "valid" | "reportless";
  quality: Exclude<CompactionQuality, "unsafe_to_discard">;
};

const registry = createSessionManagerRuntimeRegistry<CompactionSafeguardRuntimeValue>();
const reportHandoffRegistry = createSessionManagerRuntimeRegistry<CompactionReportHandoff>();

export const setCompactionSafeguardRuntime = registry.set;

export const getCompactionSafeguardRuntime = registry.get;

export function setCompactionReportHandoff(
  sessionManager: unknown,
  handoff: CompactionReportHandoff | null,
): void {
  reportHandoffRegistry.set(sessionManager, handoff);
}

export function takeCompactionReportHandoff(
  sessionManager: unknown,
  operationId: string,
): CompactionReportHandoff | null {
  const handoff = reportHandoffRegistry.get(sessionManager);
  if (!handoff || handoff.operationId !== operationId) return null;
  reportHandoffRegistry.set(sessionManager, null);
  return handoff;
}

/**
 * Bind the exact operation around `session.compact()` without replacing the
 * session's configured compaction runtime. The returned cleanup restores the
 * previous value and will not clobber a newer nested binding.
 */
export function setActiveCompactionOperationId(
  sessionManager: unknown,
  operationId: string,
  options?: { forcedFirstKeptEntryId?: string },
): () => void {
  const previous = registry.get(sessionManager);
  const next = { ...(previous ?? {}), activeOperationId: operationId };
  if (options?.forcedFirstKeptEntryId) {
    next.forcedFirstKeptEntryId = options.forcedFirstKeptEntryId;
  } else {
    delete next.forcedFirstKeptEntryId;
  }
  registry.set(sessionManager, next);
  return () => {
    const current = registry.get(sessionManager);
    if (current?.activeOperationId !== operationId) {
      return;
    }
    registry.set(sessionManager, previous);
  };
}
